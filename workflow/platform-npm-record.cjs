'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { downloadRoot } = require('./sdk-archive-url');

const receiptName = 'release.json';
const targetPattern = /^(?:win32|darwin)-(?:x64|arm64)$/;
const platformPattern = /^[a-z0-9][a-z0-9-]*$/;
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const releaseIdPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const maxLockBytes = 64 * 1024;

function validReleaseId(id) {
    return typeof id === 'string' && releaseIdPattern.test(id) && id !== 'locks';
}

function platformNpmRoot(base, platform, commit, releaseId) {
    if (typeof platform !== 'string' || !platformPattern.test(platform) ||
        typeof commit !== 'string' || !commitPattern.test(commit)) {
        throw new Error('Invalid platform npm identity');
    }
    if (releaseId !== undefined && !validReleaseId(releaseId)) throw new Error('Invalid platform npm release ID');
    const directory = releaseId === undefined ? platform + '/' + commit : releaseId + '/' + platform;
    return new URL(directory + '/', downloadRoot(base, 'COCOS_NPM_URL'));
}

function platformReleaseLockDirectory(base) {
    return new URL('locks/', downloadRoot(base, 'COCOS_NPM_URL'));
}

function platformReleaseLockUrl(base, sha256) {
    if (typeof sha256 !== 'string' || !digestPattern.test(sha256)) {
        throw new Error('Expected a full SHA-256 in COCOS_PLATFORM_RELEASE_LOCK_SHA256');
    }
    return new URL(sha256 + '.json', platformReleaseLockDirectory(base));
}

function parsePlatformReleaseLock(contents) {
    if (!Buffer.isBuffer(contents) || contents.length > maxLockBytes) throw new Error('Invalid platform release lock size');
    const lock = JSON.parse(contents.toString('utf8'));
    if (!lock || Array.isArray(lock) || typeof lock !== 'object') throw new Error('Invalid platform release lock');
    if (Object.hasOwn(lock, 'releaseId')) {
        const { releaseId, platforms } = lock;
        if (!validReleaseId(releaseId) || !platforms || Array.isArray(platforms) || typeof platforms !== 'object') {
            throw new Error('Invalid platform release ID or platform list');
        }
        const entries = Object.entries(platforms);
        if (!entries.length || entries.some(([name, record]) => !platformPattern.test(name) ||
            typeof record?.commit !== 'string' || !commitPattern.test(record.commit) ||
            typeof record.sha256 !== 'string' || !digestPattern.test(record.sha256))) {
            throw new Error('Invalid platform commit or archive digest in the release lock');
        }
        return { releaseId, platforms: Object.fromEntries(entries.map(([name, record]) => [name, record.commit])),
            archiveDigests: Object.fromEntries(entries.map(([name, record]) => [name, record.sha256])) };
    }
    const entries = Object.entries(lock);
    if (!entries.length || entries.some(([name, sha]) => !platformPattern.test(name) || typeof sha !== 'string' || !commitPattern.test(sha))) {
        throw new Error('The platform release lock must map platform directory names to full Git commit SHAs');
    }
    return { platforms: lock };
}

function validatePlatformNpmRecord(record, { platform, commit, targets }) {
    if (record?.platform !== platform || record.commit !== commit ||
        typeof record.filename !== 'string' || !/^[\w.+-]+\.tgz$/.test(record.filename) ||
        (record.artifactName !== undefined && record.artifactName !== record.filename) ||
        typeof record.sha256 !== 'string' || !digestPattern.test(record.sha256) ||
        !Number.isSafeInteger(record.bytes) || record.bytes <= 0 ||
        !Array.isArray(record.targets) || record.targets.some(target => typeof target !== 'string' || !targetPattern.test(target)) ||
        new Set(record.targets).size !== record.targets.length || !targets.every(target => record.targets.includes(target))) {
        throw new Error('Invalid platform npm release record for ' + platform + '@' + commit);
    }
    return record;
}

function assertEncryptedModules(ids, paths, platform, prefix = '') {
    const message = 'Platform archive is missing encrypted modules: ' + platform;
    if (!Array.isArray(ids) || !ids.length) throw new Error(message);
    for (const id of ids) {
        if (typeof id !== 'string' || !/^dist\/.+\.(?:js|cjs)$/.test(id) || paths.has(prefix + id)) {
            throw new Error(message);
        }
        const encrypted = id.endsWith('.cjs') ? id + '.ccc' : id.slice(0, -3) + '.ccc';
        if (!paths.has(prefix + encrypted)) throw new Error(message + ' / ' + encrypted);
    }
}

/**
 * The platform package of an npm components release is encrypted for one partner, in one environment.
 * These are used when a release names neither (COCOS_NPM_COMPONENTS_PARTNERS, COCOS_NPM_COMPONENTS_ENVIRONMENT).
 */
const npmComponentsDefaults = Object.freeze({ partner: 'npm', environment: 'prod' });
// Publication uses the CDN partner. Installed components use the login channel from the package key.
function npmComponentsChannel(partner) {
    return partner === 'npm' ? 'cocos-cli' : partner;
}
/** A partner is a key of the component index, a part of a directory name and of a download path. */
const partnerName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function platformNpmFilename(record) {
    return record.filename.slice(0, -4) + '-' + record.sha256 + '.tgz';
}

async function sha256File(file) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

module.exports = { receiptName, platformNpmRoot, platformReleaseLockDirectory, platformReleaseLockUrl, parsePlatformReleaseLock, maxLockBytes,
    validatePlatformNpmRecord, assertEncryptedModules, platformNpmFilename, sha256File, npmComponentsDefaults, npmComponentsChannel, partnerName };
