'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { sdkArchiveRoot } = require('./sdk-archive-url');

const receiptName = 'release.json';
const targetPattern = /^(?:win32|darwin)-(?:x64|arm64)$/;
const platformPattern = /^[a-z0-9][a-z0-9-]*$/;
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const maxLockBytes = 64 * 1024;

function platformNpmRoot(base, platform, commit) {
    if (typeof platform !== 'string' || !platformPattern.test(platform) ||
        typeof commit !== 'string' || !commitPattern.test(commit)) {
        throw new Error('Invalid platform npm identity');
    }
    return new URL(platform + '/' + commit + '/', sdkArchiveRoot(base, 'platformNpm'));
}

function platformReleaseLockDirectory(base) {
    return new URL('locks/', sdkArchiveRoot(base, 'platformNpm'));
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
    if (!lock || Array.isArray(lock) || typeof lock !== 'object' || !Object.keys(lock).length ||
        Object.entries(lock).some(([name, sha]) => !platformPattern.test(name) || typeof sha !== 'string' || !commitPattern.test(sha))) {
        throw new Error('The platform release lock must map platform directory names to full Git commit SHAs');
    }
    return lock;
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

function platformNpmFilename(record) {
    return record.filename.slice(0, -4) + '-' + record.sha256 + '.tgz';
}

async function sha256File(file) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

module.exports = { receiptName, platformNpmRoot, platformReleaseLockDirectory, platformReleaseLockUrl, parsePlatformReleaseLock, maxLockBytes,
    validatePlatformNpmRecord, platformNpmFilename, sha256File };
