'use strict';

const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, posix } = require('node:path');
const tar = require('tar');
const { downloadFromMirror } = require('./release-engine-sdk');
const { hasGitChanges, readGitCommit } = require('./utils');
const { receiptName, platformNpmRoot, platformReleaseLockUrl, parsePlatformReleaseLock, maxLockBytes,
    validatePlatformNpmRecord, platformNpmFilename, sha256File } = require('./platform-npm-record.cjs');

const probeIds = new Set(['dist/cocos-protection-probe.js', 'dist/_verify.js']);
const probePaths = new Set([...probeIds].map(id => id.slice(0, -3) + '.ccc'));

async function downloadPlatformReleaseLock(downloadBase, sha256, fetcher) {
    const url = platformReleaseLockUrl(downloadBase, sha256);
    const workspace = await fs.mkdtemp(join(tmpdir(), 'cocos-platform-lock-'));
    try {
        const file = join(workspace, 'release-lock.json');
        await downloadFromMirror(new URL('.', url).href, posix.basename(url.pathname), file, fetcher);
        if ((await fs.stat(file)).size > maxLockBytes || await sha256File(file) !== sha256) {
            throw new Error('Platform release lock size or SHA-256 mismatch: ' + url);
        }
        return parsePlatformReleaseLock(await fs.readFile(file));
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
    const loaders = entries.filter(entry => /^protected-loader\/.*\.node$/i.test(entry.path)).map(entry => entry.path);
    if (!targets.includes(target) || loaders.length !== targets.length ||
        !targets.every(item => paths.has('protected-loader/' + item + '/platform-loader.node')) ||
        !paths.has('package.json') || !paths.has('protected-loader/modules.json') || !paths.has('protected-loader/loader.cjs')) {
        throw new Error('Incomplete platform npm package: ' + platform);
    }
    const selected = entries.filter(entry => !probePaths.has(entry.path) &&
        (!loaders.includes(entry.path) || entry.path === 'protected-loader/' + target + '/platform-loader.node'));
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
        packaged.contributes?.builder?.config !== './protected-loader/config.cjs' ||
        !paths.has('protected-loader/config.cjs') ||
        ((manifest?.contributes.builder.hooks || packaged.contributes.builder.hooks) &&
            (packaged.contributes.builder.hooks !== './protected-loader/hooks.cjs' ||
            !paths.has('protected-loader/hooks.cjs')))) {
        throw new Error('Platform archive manifest does not match release: ' + platform);
    }
    const ids = JSON.parse(await fs.readFile(join(output, 'protected-loader/modules.json'), 'utf8'));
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
        ...(runtimeIds.length !== ids.length && { 'protected-loader/modules.json': Buffer.from(JSON.stringify(runtimeIds) + '\n') }),
    };
    const inputs = [];
    for (const { path, mode } of selected) {
        const content = Object.hasOwn(overrides, path) ? overrides[path] : await fs.readFile(join(output, path));
        inputs.push({ path, mode, content, bytes: content.length });
    }
    return { inputs, hasDependencies: [packaged.dependencies, packaged.optionalDependencies, packaged.peerDependencies]
        .some(dependencies => dependencies && Object.keys(dependencies).length) };
}

async function preparePlatformNpmFiles({ root, files, dryRun, downloadBase = process.env.DOWNLOAD_BASE_URL,
    target = process.platform + '-' + process.arch, fetcher = fetch,
    releaseLockSha256 = process.env.COCOS_PLATFORM_RELEASE_LOCK_SHA256 }) {
    if (!downloadBase) throw new Error('Set DOWNLOAD_BASE_URL to use protected platform npm packages');
    const lock = releaseLockSha256 ? await downloadPlatformReleaseLock(downloadBase, releaseLockSha256, fetcher) : undefined;
    const plugins = new Map();
    for (const file of lock ? [] : files) {
        const match = /^packages\/platforms\/([^/]+)\/package\.json$/.exec(file.path);
        if (!match) continue;
        const manifest = JSON.parse(await fs.readFile(join(root, file.path), 'utf8'));
        if (manifest.contributes?.builder?.register !== true) continue;
        const directory = join(root, 'packages/platforms', match[1]);
        const commit = readGitCommit(directory);
        if (!commit || hasGitChanges(directory)) throw new Error('Protected npm releases require a clean platform checkout: ' + match[1]);
        const url = platformNpmRoot(downloadBase, match[1], commit).href;
        plugins.set(match[1], { platform: match[1], commit, manifest, url, prefix: 'packages/platforms/' + match[1] + '/' });
    }
    for (const [platform, commit] of Object.entries(lock ?? {})) {
        const url = platformNpmRoot(downloadBase, platform, commit).href;
        plugins.set(platform, { platform, commit, url, prefix: 'packages/platforms/' + platform + '/' });
    }
    if (!plugins.size) throw new Error('No platform inputs found; set COCOS_PLATFORM_RELEASE_LOCK_SHA256 for a release from CDN archives');
    const metadata = { protectedPlatforms: [...plugins.values()].map(({ platform, commit }) => ({ name: platform, commit, target })),
        installPlatformDependencies: [] };
    if (dryRun) return { files, metadata };

    const prefixes = new Set([...plugins.values()].map(plugin => plugin.prefix));
    const installed = new Set();
    const result = files.filter(file => {
        if (lock) return !file.path.startsWith('packages/platforms/');
        const prefix = file.path.split('/').slice(0, 3).join('/') + '/';
        if (!prefixes.has(prefix)) return true;
        if (!file.path.startsWith(prefix + 'node_modules/')) return false;
        installed.add(prefix);
        return true;
    });
    for (const plugin of plugins.values()) {
        const workspace = await fs.mkdtemp(join(tmpdir(), 'cocos-platform-npm-'));
        try {
            const recordFile = join(workspace, receiptName);
            await downloadFromMirror(plugin.url, receiptName, recordFile, fetcher);
            if ((await fs.stat(recordFile)).size > 64 * 1024) throw new Error('Oversized platform npm release record');
            const record = validatePlatformNpmRecord(JSON.parse(await fs.readFile(recordFile, 'utf8')), {
                ...plugin, targets: [target, 'win32-x64', 'darwin-arm64'],
            });
            const name = record.artifactName ?? platformNpmFilename(record);
            const archive = join(workspace, name);
            await downloadFromMirror(plugin.url, name, archive, fetcher);
            if ((await fs.stat(archive)).size !== record.bytes || await sha256File(archive) !== record.sha256) {
                throw new Error('Platform npm archive digest or size mismatch: ' + name);
            }
            const { inputs, hasDependencies } = await readPlatformNpm(archive, workspace, plugin, record, target);
            if (hasDependencies && !installed.has(plugin.prefix)) metadata.installPlatformDependencies.push(plugin.prefix);
            for (const file of inputs) {
                result.push({ ...file, path: plugin.prefix + file.path });
            }
        } finally {
            await fs.rm(workspace, { recursive: true, force: true });
        }
    }
    return { files: result, metadata };
}

module.exports = { preparePlatformNpmFiles, readPlatformNpm };
