'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, posix } = require('node:path');
const tar = require('tar');
const { isQuickGameCache, requiredQuickGameTool, loadToolArchive } = require('./host-tools');
const { mapReleaseItems } = require('./utils');
const { downloadFromMirror } = require('./release-engine-sdk');
const { assertPinkBuildEntries, MissingPinkEntryError } = require('./pink-build-entries.cjs');
const { receiptName, platformNpmRoot, platformReleaseLockDirectory, platformReleaseLockUrl, parsePlatformReleaseLock, maxLockBytes,
    validatePlatformNpmRecord, assertEncryptedModules, platformNpmFilename, sha256File, npmComponentsDefaults, npmComponentsChannel } = require('./platform-npm-record.cjs');

const probeIds = new Set(['dist/cocos-protection-probe.js', 'dist/_verify.js']);
const probePaths = new Set([...probeIds].map(id => id.slice(0, -3) + '.ccc'));

class StalePlatformNpmError extends Error {}

function readSourceToken() {
    try {
        return execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
        }).trim();
    } catch {
        throw new Error('Set COCOS_SOURCE_READ_TOKEN or sign in with gh auth login to verify platform repository commits');
    }
}

async function assertCurrentPlatformCommits(lock, token, fetchHead) {
    const comparisons = await Promise.all(Object.entries(lock).map(async ([name, published]) => {
        const repository = 'cocos/cocos-pal-' + name;
        const url = 'https://api.github.com/repos/' + repository + '/commits?per_page=1';
        const response = await fetchHead(url, {
            headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'Cache-Control': 'no-cache' },
            redirect: 'error',
            signal: AbortSignal.timeout(20000),
        }).catch(error => { throw new Error('Cannot verify the default-branch HEAD of ' + repository + ': ' + error.message); });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error('Cannot verify the default-branch HEAD of ' + repository + ' (GitHub HTTP ' + response.status + ')');
        }
        const commits = await response.json();
        const head = commits[0]?.sha;
        if (typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head)) {
            throw new Error('GitHub did not report a valid default-branch HEAD for ' + repository);
        }
        if (published !== head) return `${repository}: CDN ${published}, HEAD ${head}`;
    }));
    const stale = comparisons.filter(Boolean);
    if (stale.length) {
        throw new StalePlatformNpmError('Platform npm packages do not match the current default-branch HEAD. Publish updated packages.\n' + stale.join('\n'));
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

function matchesKeyIdentity(actual, expected) {
    return Object.entries(expected).every(([name, value]) => actual?.[name] === value);
}

async function readPlatformNpm(archive, workspace, plugin, record, target, keyIdentity, allowRebuild = !keyIdentity) {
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
    if (!keyIdentity && (record.keyIdentity || packaged.cocosPlatformKey)) {
        throw new Error('Unexpected server-managed platform package without a key identity: ' + platform);
    }
    if (keyIdentity && (!matchesKeyIdentity(packaged.cocosPlatformKey, keyIdentity)
        || packaged.contributes?.builder?.platform !== keyIdentity.platformCode)) {
        throw new Error('Platform archive is missing its server-managed key identity: ' + platform);
    }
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
    // A current source commit can still point to an older package in a cached lock.
    // Dropping a cached JS module alone would leave a dangling loader entry.
    const ids = JSON.parse(await fs.readFile(join(output, moduleList), 'utf8'));
    assertEncryptedModules(ids, paths, platform);
    const tool = requiredQuickGameTool(packaged, platform);
    function rejectStaleTool(message) {
        if (!allowRebuild) throw new Error(message);
        const stale = new StalePlatformNpmError(message + '. Rebuild with the updated platform packer.');
        stale.forceRebuild = true;
        throw stale;
    }
    if (tool && !packaged.dependencies?.['v-unzip']) rejectStaleTool('Missing v-unzip runtime dependency in platform package: ' + platform);
    if (tool && !selectedNames.has(tool.archive)) rejectStaleTool('Missing platform tool ZIP: ' + tool.path);
    if (ids.some(id => isQuickGameCache(id, tool))) rejectStaleTool('Unexpected game cache in platform modules: ' + platform);
    // Partner packages are staged and signed before the npm component walker runs.
    // Keep old build output out of staging and validate entries against what will ship.
    if (tool) {
        for (const path of selectedNames) {
            if (isQuickGameCache(path, tool)) selectedNames.delete(path);
        }
    }
    const runtimeIds = ids.filter(id => !probeIds.has(id));
    try {
        assertPinkBuildEntries(packaged, platform, entry => selectedNames.has(entry));
    } catch (error) {
        // Older packers sealed these modules without rewriting the PinK manifest. The PAL commit may still be current.
        if (!(error instanceof MissingPinkEntryError) || !allowRebuild) throw error;
        if (error.file !== 'package.nls.json' && !runtimeIds.includes(error.file) && !runtimeIds.includes(error.file + '.js')) throw error;
        const stale = new StalePlatformNpmError(error.message + '. Rebuild the SDK platform packages with the updated packer.');
        stale.forceRebuild = true;
        throw stale;
    }
    if (!runtimeIds.length) throw new Error('Platform archive is missing runtime modules: ' + platform);
    const browserView = packaged.contributes.pinkBuilder?.customView?.replace(/^\.\//, '');
    const extensionHost = packaged.contributes.pinkBuilder?.customExtensionHost?.replace(/^\.\//, '');
    for (const entry of [browserView, extensionHost]) {
        if (entry && !selectedNames.has(entry)) throw new Error(`Platform archive ${platform} is missing ${entry}`);
    }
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
    // Only the SDK packer may opt the finished artifact into extension-host authentication.
    delete packaged.cocosPlatformAuth;
    const overrides = {
        'package.json': Buffer.from(JSON.stringify(packaged, null, 4) + '\n'),
        ...(runtimeIds.length !== ids.length && { [moduleList]: Buffer.from(JSON.stringify(runtimeIds) + '\n') }),
    };
    const inputs = [];
    for (const { path, mode } of selected) {
        if (!selectedNames.has(path)) continue;
        const content = Object.hasOwn(overrides, path) ? overrides[path] : await fs.readFile(join(output, path));
        // Signing can normalize duplicate names or rewrite a broken local header.
        // SDK releases already validate the original bytes during host filtering.
        if (keyIdentity && path === tool?.archive) await loadToolArchive(tool.path, content, tool);
        inputs.push({ path, mode, content, bytes: content.length });
    }
    return { inputs, hasDependencies: [packaged.dependencies, packaged.optionalDependencies, packaged.peerDependencies]
        .some(dependencies => dependencies && Object.keys(dependencies).length) };
}

async function preparePlatformNpmFiles({ files, dryRun, downloadBase = process.env.COCOS_NPM_URL,
    target = process.platform + '-' + process.arch, fetcher = fetch,
    releaseLockSha256 = process.env.COCOS_PLATFORM_RELEASE_LOCK_SHA256, npmReleaseId, npmComponents = Boolean(npmReleaseId), verifyCommits = !npmComponents,
    partner = npmComponentsDefaults.partner, environment = npmComponentsDefaults.environment,
    sourceToken = process.env.COCOS_SOURCE_READ_TOKEN, sourceFetcher = fetch }) {
    if (!downloadBase?.trim()) throw new Error('Set COCOS_NPM_URL to the platform npm download directory');
    if (npmReleaseId && !releaseLockSha256) throw new Error('The npm platform release requires its published lock SHA-256');
    const { platforms: lock, releaseId, archiveDigests, sha256 } = await downloadPlatformReleaseLock(downloadBase, releaseLockSha256, fetcher);
    if (npmComponents && (!releaseId || (npmReleaseId && releaseId !== npmReleaseId))) {
        throw new Error('Expected a versioned platform release lock' + (npmReleaseId ? ' for ' + npmReleaseId : ''));
    }
    const token = verifyCommits ? sourceToken || readSourceToken() : undefined;
    if (verifyCommits) await assertCurrentPlatformCommits(lock, token, sourceFetcher);
    console.log('Platform release lock SHA-256: ' + sha256);
    const metadata = { platformReleaseLockSha256: sha256,
        protectedPlatforms: Object.entries(lock).map(([name, commit]) => ({ name, commit, target })),
        installPlatformDependencies: [] };
    if (dryRun) return { files, metadata };

    const result = files.filter(file => !file.path.startsWith('packages/platforms/'));
    // Each download has its own workspace. Merge verified inputs in lock order, independent of network timing.
    const packages = await mapReleaseItems(Object.entries(lock), 3, async ([platform, commit]) => {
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
            let keyIdentity;
            if (npmComponents) {
                // The builder's platform code can differ from the repository name.
                const platformCode = record.keyIdentity?.platformCode;
                keyIdentity = { environment, channelCode: npmComponentsChannel(partner), platformCode, releaseId };
                if (typeof platformCode !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(platformCode)
                    || !matchesKeyIdentity(record.keyIdentity, keyIdentity)) {
                    throw new Error('Platform release record is missing its server-managed key identity: ' + platform);
                }
            }
            const name = record.artifactName ?? platformNpmFilename(record);
            const archive = join(workspace, name);
            await downloadFromMirror(url, name, archive, fetcher);
            if ((await fs.stat(archive)).size !== record.bytes || await sha256File(archive) !== record.sha256) {
                throw new Error('Platform npm archive digest or size mismatch: ' + name);
            }
            const { inputs, hasDependencies } = await readPlatformNpm(archive, workspace, { platform }, record, target, keyIdentity, verifyCommits);
            return { prefix, inputs, hasDependencies };
        } finally {
            await fs.rm(workspace, { recursive: true, force: true });
        }
    });
    for (const { prefix, inputs, hasDependencies } of packages) {
        if (hasDependencies) metadata.installPlatformDependencies.push(prefix);
        for (const file of inputs) result.push({ ...file, path: prefix + file.path });
    }
    if (verifyCommits) await assertCurrentPlatformCommits(lock, token, sourceFetcher);
    return { files: result, metadata };
}

module.exports = { preparePlatformNpmFiles, readPlatformNpm, StalePlatformNpmError };
