'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, posix } = require('node:path');
const tar = require('tar');
const { downloadFromMirror } = require('./release-engine-sdk');
const { receiptName, platformNpmRoot, platformReleaseLockDirectory, platformReleaseLockUrl, parsePlatformReleaseLock, maxLockBytes,
    validatePlatformNpmRecord, platformNpmFilename, sha256File } = require('./platform-npm-record.cjs');

const probeIds = new Set(['dist/cocos-protection-probe.js', 'dist/_verify.js']);
const probePaths = new Set([...probeIds].map(id => id.slice(0, -3) + '.ccc'));

class StalePlatformNpmError extends Error {}

/**
 * Platforms the release workflow does not always build from the default branch of their repository, and the
 * releases it builds from another one. The check here has to follow the same rule as the workflow that writes
 * the release lock, or a release that is current would be refused as stale.
 *
 * sudv2 (the openpaas plugin): PinK keeps the default branch, and every other partner takes the npm branch. A
 * package says which it is in `cocosPlatformKey` of its package.json, where `channelCode` is the partner it was
 * released for. A package without that entry has no server-managed key, and is built from the default branch
 * as before.
 */
const platformReleaseBranches = { sudv2: { branch: 'npm', appliesTo: key => Boolean(key) && key.channelCode !== 'pink' } };

function readSourceToken() {
    try {
        return execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
        }).trim();
    } catch {
        throw new Error('Set COCOS_SOURCE_READ_TOKEN or sign in with gh auth login to verify platform repository commits');
    }
}

async function readPlatformHead(repository, branch, token, fetchHead) {
    const where = branch ? 'HEAD of branch ' + branch : 'default-branch HEAD';
    // The full name of the branch: a tag of the same name is not what the packages are released from.
    const url = 'https://api.github.com/repos/' + repository + '/commits?per_page=1' + (branch ? '&sha=' + encodeURIComponent('refs/heads/' + branch) : '');
    const response = await fetchHead(url, {
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'Cache-Control': 'no-cache' },
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
    }).catch(error => { throw new Error('Cannot verify the ' + where + ' of ' + repository + ': ' + error.message); });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Cannot verify the ' + where + ' of ' + repository + ' (GitHub HTTP ' + response.status + ')');
    }
    const commits = await response.json();
    const head = commits[0]?.sha;
    if (typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head)) {
        throw new Error('GitHub did not report a valid ' + where + ' for ' + repository);
    }
    return head;
}

/**
 * `keys` is what each downloaded package names as its key (`cocosPlatformKey`), by platform. Without it the
 * packages have not been read yet, and a platform that is built from one of two branches passes with the HEAD of
 * either; the call after the download holds it to the branch its package belongs to.
 */
async function assertCurrentPlatformCommits(lock, token, fetchHead, keys) {
    const comparisons = await Promise.all(Object.entries(lock).map(async ([name, published]) => {
        const repository = 'cocos/cocos-pal-' + name;
        const rule = Object.hasOwn(platformReleaseBranches, name) ? platformReleaseBranches[name] : undefined;
        const branches = !rule ? [undefined]
            : !keys ? [undefined, rule.branch]
                : [rule.appliesTo(Object.hasOwn(keys, name) ? keys[name] : undefined) ? rule.branch : undefined];
        const heads = await Promise.all(branches.map(branch => readPlatformHead(repository, branch, token, fetchHead)));
        if (heads.includes(published)) return;
        return `${repository}: CDN ${published}, ` + branches.map((branch, index) =>
            `HEAD ${heads[index]}` + (branch ? ` (branch ${branch})` : rule ? ' (default branch)' : '')).join(' and ');
    }));
    const stale = comparisons.filter(Boolean);
    if (stale.length) {
        throw new StalePlatformNpmError('Platform npm packages do not match the current HEAD of the branch they are released from. Publish updated packages.\n' + stale.join('\n'));
    }
}

async function downloadPlatformReleaseLock(downloadBase, sha256, fetcher) {
    const workspace = await fs.mkdtemp(join(tmpdir(), 'cocos-platform-lock-'));
    try {
        if (!sha256) {
            const directory = platformReleaseLockDirectory(downloadBase);
            const latest = join(workspace, 'latest.json');
            try {
                await downloadFromMirror(directory.href, 'latest.json', latest, (url, options) =>
                    fetcher(url, { ...options, headers: { 'Cache-Control': 'no-cache' } }));
            } catch (error) {
                throw new Error('Cannot download the platform release index. Publish a platform release or set ' +
                    'COCOS_PLATFORM_RELEASE_LOCK_SHA256. ' + error.message, { cause: error });
            }
            if ((await fs.stat(latest)).size > maxLockBytes) throw new Error('Oversized platform release index');
            const index = JSON.parse(await fs.readFile(latest, 'utf8'));
            if (typeof index?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(index.sha256)) {
                throw new Error('Invalid SHA-256 in platform release index');
            }
            sha256 = index.sha256;
        }
        const url = platformReleaseLockUrl(downloadBase, sha256);
        const file = join(workspace, 'release-lock.json');
        await downloadFromMirror(new URL('.', url).href, posix.basename(url.pathname), file, fetcher);
        if ((await fs.stat(file)).size > maxLockBytes || await sha256File(file) !== sha256) {
            throw new Error('Platform release lock size or SHA-256 mismatch: ' + sha256);
        }
        return { ...parsePlatformReleaseLock(await fs.readFile(file)), sha256 };
    } finally {
        await fs.rm(workspace, { recursive: true, force: true });
    }
}

async function archiveFiles(archive) {
    const entries = [];
    const names = new Set();
    let invalid;
    await tar.t({
        file: archive, strict: true,
        onReadEntry(entry) {
            const path = entry.path;
            const key = path.toLowerCase();
            if (entry.type !== 'File' || names.has(key) || !path.startsWith('package/') || /[\\:\x00-\x1f]/.test(path) ||
                path.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) ||
                    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
                invalid ??= path;
                return;
            }
            names.add(key);
            entries.push({ path: path.slice('package/'.length), mode: entry.mode & 0o777 });
        },
    });
    if (invalid !== undefined) throw new Error('Invalid platform npm archive member: ' + invalid);
    for (const name of names) {
        const parts = name.split('/');
        while (parts.length > 1) {
            parts.pop();
            if (names.has(parts.join('/'))) throw new Error('Conflicting platform archive member: ' + name);
        }
    }
    return entries;
}

async function readPlatformNpm(archive, workspace, plugin, record, target) {
    const { manifest, platform } = plugin;
    const { targets } = record;
    const entries = await archiveFiles(archive);
    const paths = new Set(entries.map(entry => entry.path));
    const moduleList = 'loader/modules.json';
    const nativePath = item => 'loader/' + item + '/platform-loader.node';
    const loaders = entries.filter(entry => /^loader\/.*\.node$/i.test(entry.path)).map(entry => entry.path);
    if (!targets.includes(target) || loaders.length !== targets.length ||
        !targets.every(item => paths.has(nativePath(item))) || !paths.has('package.json') ||
        !paths.has('loader/loader.cjs') || !paths.has(moduleList)) {
        throw new Error('Incomplete platform npm package: ' + platform);
    }
    const selected = entries.filter(entry => !probePaths.has(entry.path) &&
        (!loaders.includes(entry.path) || entry.path === nativePath(target)));
    const selectedNames = new Set(selected.map(entry => entry.path));
    const output = join(workspace, 'extracted');
    await fs.mkdir(output);
    await tar.x({ file: archive, cwd: output, strip: 1, strict: true,
        filter: name => selectedNames.has(name.slice('package/'.length)) });

    const packaged = JSON.parse(await fs.readFile(join(output, 'package.json'), 'utf8'));
    const npmName = typeof packaged.name === 'string' && /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(packaged.name)
        && packaged.name.replace(/^@/, '').replace('/', '-');
    const npmVersion = typeof packaged.version === 'string' && packaged.version.split('+')[0];
    if (!npmName || !npmVersion || npmName + '-' + npmVersion + '.tgz' !== record.filename ||
        (manifest && (packaged.name !== manifest.name || packaged.version !== manifest.version)) ||
        !Array.isArray(packaged.cocosPlatformTargets) || packaged.cocosPlatformTargets.length !== targets.length ||
        !targets.every(item => packaged.cocosPlatformTargets.includes(item)) ||
        packaged.contributes?.builder?.register !== true || packaged.scripts ||
        packaged.contributes?.builder?.config !== './loader/config.cjs' ||
        !paths.has('loader/config.cjs') ||
        ((manifest?.contributes.builder.hooks || packaged.contributes.builder.hooks) &&
            (packaged.contributes.builder.hooks !== './loader/hooks.cjs' ||
            !paths.has('loader/hooks.cjs')))) {
        throw new Error('Platform archive manifest does not match release: ' + platform);
    }
    const ids = JSON.parse(await fs.readFile(join(output, moduleList), 'utf8'));
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string' && /^dist\/.+\.(?:js|cjs)$/.test(id) &&
        !paths.has(id) && paths.has(id.endsWith('.cjs') ? id + '.ccc' : id.slice(0, -3) + '.ccc'))) {
        throw new Error('Platform archive is missing encrypted modules: ' + platform);
    }
    const runtimeIds = ids.filter(id => !probeIds.has(id));
    if (!runtimeIds.length) throw new Error('Platform archive is missing runtime modules: ' + platform);
    const browserView = packaged.contributes.pinkBuilder?.customView?.replace(/^\.\//, '');
    for (const { path } of entries) {
        if (/^(?:src|scripts|node_modules)\//.test(path) || /\.(?:tsx?|mts|cts|map)$/i.test(path) ||
            (/^dist\/.*\.(?:[cm]?js|jsx)$/i.test(path) && path !== browserView && path !== 'dist/view/build-config.js' &&
                !/^dist\/(?:adapter|browser)\//i.test(path))) {
            throw new Error('Unexpected source in platform archive: ' + path);
        }
    }
    const [os, arch] = target.split('-');
    packaged.os = [os];
    packaged.cpu = [arch];
    packaged.cocosPlatformTargets = [target];
    const overrides = {
        'package.json': Buffer.from(JSON.stringify(packaged, null, 4) + '\n'),
        ...(runtimeIds.length !== ids.length && { [moduleList]: Buffer.from(JSON.stringify(runtimeIds) + '\n') }),
    };
    const inputs = [];
    for (const { path, mode } of selected) {
        const content = Object.hasOwn(overrides, path) ? overrides[path] : await fs.readFile(join(output, path));
        inputs.push({ path, mode, content, bytes: content.length });
    }
    return { inputs, key: packaged.cocosPlatformKey, hasDependencies: [packaged.dependencies, packaged.optionalDependencies, packaged.peerDependencies]
        .some(dependencies => dependencies && Object.keys(dependencies).length) };
}

async function preparePlatformNpmFiles({ files, dryRun, downloadBase = process.env.COCOS_NPM_URL,
    target = process.platform + '-' + process.arch, fetcher = fetch,
    releaseLockSha256 = process.env.COCOS_PLATFORM_RELEASE_LOCK_SHA256,
    sourceToken = process.env.COCOS_SOURCE_READ_TOKEN, sourceFetcher = fetch }) {
    if (!downloadBase?.trim()) throw new Error('Set COCOS_NPM_URL to the platform npm download directory');
    const { platforms: lock, releaseId, archiveDigests, sha256 } = await downloadPlatformReleaseLock(downloadBase, releaseLockSha256, fetcher);
    const token = sourceToken || readSourceToken();
    await assertCurrentPlatformCommits(lock, token, sourceFetcher);
    console.log('Platform release lock SHA-256: ' + sha256);
    const metadata = { platformReleaseLockSha256: sha256,
        protectedPlatforms: Object.entries(lock).map(([name, commit]) => ({ name, commit, target })),
        installPlatformDependencies: [] };
    if (dryRun) return { files, metadata };

    const result = files.filter(file => !file.path.startsWith('packages/platforms/'));
    const keys = {};
    for (const [platform, commit] of Object.entries(lock)) {
        const prefix = 'packages/platforms/' + platform + '/';
        const url = platformNpmRoot(downloadBase, platform, commit, releaseId).href;
        const workspace = await fs.mkdtemp(join(tmpdir(), 'cocos-platform-npm-'));
        try {
            const recordFile = join(workspace, receiptName);
            await downloadFromMirror(url, receiptName, recordFile, fetcher);
            if ((await fs.stat(recordFile)).size > 64 * 1024) throw new Error('Oversized platform npm release record');
            const record = validatePlatformNpmRecord(JSON.parse(await fs.readFile(recordFile, 'utf8')), {
                platform, commit, targets: [target, 'win32-x64', 'darwin-arm64'],
            });
            if (releaseId !== undefined && record.sha256 !== archiveDigests[platform]) {
                throw new Error('Platform npm release record digest does not match the release lock: ' + platform);
            }
            const name = record.artifactName ?? platformNpmFilename(record);
            const archive = join(workspace, name);
            await downloadFromMirror(url, name, archive, fetcher);
            if ((await fs.stat(archive)).size !== record.bytes || await sha256File(archive) !== record.sha256) {
                throw new Error('Platform npm archive digest or size mismatch: ' + name);
            }
            const { inputs, hasDependencies, key } = await readPlatformNpm(archive, workspace, { platform }, record, target);
            keys[platform] = key;
            if (hasDependencies) metadata.installPlatformDependencies.push(prefix);
            for (const file of inputs) {
                result.push({ ...file, path: prefix + file.path });
            }
        } finally {
            await fs.rm(workspace, { recursive: true, force: true });
        }
    }
    await assertCurrentPlatformCommits(lock, token, sourceFetcher, keys);
    return { files: result, metadata };
}

module.exports = { preparePlatformNpmFiles, readPlatformNpm, StalePlatformNpmError };
