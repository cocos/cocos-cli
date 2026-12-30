'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const semver = require('semver');
const { windowsTar } = require('./utils');
const { sdkArchiveRoot, sdkArchiveUrl } = require('./sdk-archive-url');
const { assertEncryptedModules } = require('./platform-npm-record.cjs');

const publicRoot = 'https://download.cocos.org/CocosSDK/';
const archiveName = /^cocos-cli-win-(\d{12})-(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)\.zip$/;
const archiveTar = process.platform === 'win32' ? windowsTar : 'tar';
const platforms = { wechat: 'wechatgame', bytedance: 'bytedance-mini-game', taobao: 'taobao-mini-game' };

function buildStamp(record) {
    const match = typeof record?.url === 'string' && record.url.startsWith(publicRoot)
        && archiveName.exec(record.url.slice(publicRoot.length));
    if (!match || record.schemaVersion !== 1 || record.releaseType !== 'nodejs'
        || record.platform !== 'win32' || record.arch !== 'x64'
        || record.version !== match[2] || !semver.valid(record.version)
        || typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) {
        throw new Error('Invalid latest-win.json record');
    }
    return match[1];
}

// Compare the immutable archive names under the FTP lock, including same-version rebuilds.
function shouldPromote(current, candidate) {
    const stamp = buildStamp(candidate);
    if (current === undefined) return true;
    const previous = buildStamp(current);
    if (current.url === candidate.url && current.sha256 !== candidate.sha256) {
        throw new Error('Conflicting SHA-256 for the same Windows CLI archive');
    }
    const order = semver.compare(candidate.version, current.version);
    return order > 0 || (order === 0 && stamp > previous);
}

// Inspect the exact ZIP on resume too. The staging directory can change after packaging.
function verifyMiniGameEntries(file) {
    const read = (...args) => execFileSync(archiveTar, args, { encoding: 'utf8', timeout: 120000, windowsHide: true });
    const json = entry => JSON.parse(read('-xOf', file, entry).replace(/^\uFEFF/, ''));
    const required = ['dist/cli.js', 'packages/engine-compiler/dist/index.js'];
    const protectedPlugins = [];
    for (const [dir, platform] of Object.entries(platforms)) {
        const prefix = 'packages/platforms/' + dir + '/';
        const pkg = json(prefix + 'package.json');
        const builder = pkg.contributes?.builder;
        if (builder?.platform !== platform || !builder.register || Object.hasOwn(pkg, 'cocosPlatformKey')) {
            throw new Error('Expected an offline Windows CLI plugin for ' + platform);
        }
        for (const entry of [builder.config, builder.hooks]) {
            if (typeof entry !== 'string' || !/^(?:\.\/)?[\w/-]+\.c?js$/.test(entry)) {
                throw new Error('Invalid builder entry for ' + platform);
            }
            required.push(prefix + entry.replace(/^\.\//, ''));
        }
        if (pkg.cocosPlatformTargets !== undefined && (!Array.isArray(pkg.cocosPlatformTargets)
            || !pkg.cocosPlatformTargets.includes('win32-x64'))) throw new Error('Unsupported host for ' + platform);
        if (pkg.cocosPlatformTargets || builder.config.endsWith('loader/config.cjs')) {
            required.push(prefix + 'loader/win32-x64/platform-loader.node', prefix + 'loader/loader.cjs');
            protectedPlugins.push({ prefix, platform, ids: json(prefix + 'loader/modules.json') });
        }
    }
    // Include each protected dist tree so the release checks also catch plaintext or missing modules on resume.
    const dirs = protectedPlugins.map(({ prefix }) => prefix + 'dist/');
    const found = new Set(read('-tf', file, ...required, ...dirs).split(/\r?\n/));
    for (const entry of required) {
        if (!found.has(entry)) throw new Error('Missing Windows CLI entry: ' + entry);
    }
    for (const { prefix, platform, ids } of protectedPlugins) assertEncryptedModules(ids, found, platform, prefix);
}

function windowsCliRecord(release, base) {
    if (process.platform !== 'win32' || process.arch !== 'x64' || release?.type !== 'nodejs'
        || !release.zipUrl || sdkArchiveRoot(base, 'nodejs').href !== publicRoot) return;
    const name = path.basename(release.zipFile);
    if (!archiveName.test(name)) return; // Local, custom or non-versioned packages never become the default.
    const info = JSON.parse(fs.readFileSync(path.join(release.releaseDir, 'cli-info-win.json'), 'utf8'));
    const { releaseType, platform, arch, version } = info;
    const record = { schemaVersion: 1, releaseType, platform, arch, version, url: release.zipUrl, sha256: release.zipSha256 };
    if (info.download_url !== record.url || sdkArchiveUrl(base, 'nodejs', name) !== record.url
        || info.hash !== 'sha256:' + record.sha256) throw new Error('Windows CLI ZIP metadata mismatch');
    buildStamp(record);
    return record;
}

module.exports = { windowsCliRecord, verifyMiniGameEntries, shouldPromote };
