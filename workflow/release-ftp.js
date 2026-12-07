const path = require('node:path');
const { engineRecordName } = require('./release-engine-sdk');
const { Readable, Writable } = require('node:stream');
const { hashReleaseZip } = require('./release-info');
const { createHash, randomUUID } = require('node:crypto');
const { Client } = require('basic-ftp');
const { sdkArchiveRoot, sdkArchiveUrl } = require('./sdk-archive-url');

async function remoteSha256(client, name) {
    try {
        await client.send('OPTS HASH SHA-256');
        const { message } = await client.send('HASH ' + name);
        const match = /^213 (?:SHA-256 \d+-\d+ )?([a-f0-9]{64})(?: |$)/i.exec(message.trim());
        if (match) return match[1].toLowerCase();
    } catch (error) {
        if (![500, 501, 502, 504, 550].includes(error.code)) throw error;
    }
    const hash = createHash('sha256');
    await client.downloadTo(new Writable({
        write(chunk, encoding, done) { hash.update(chunk); done(); },
    }), name);
    return hash.digest('hex');
}

async function existingEngineMatches(client, file, name) {
    if (!(await client.list()).some(entry => entry.name === name)) return false;
    const { sha256 } = await hashReleaseZip(file);
    if (await remoteSha256(client, name) !== sha256) {
        throw new Error(`Engine SDK ZIP already exists with different contents: ${name}. Publish the new build under a different filename.`);
    }
    return true;
}

async function uploadFile(client, file, name) {
    const temporary = `.upload-${randomUUID()}`;
    try {
        await client.uploadFrom(file, temporary);
        await client.rename(temporary, name);
    } catch (error) {
        await client.remove(temporary, true).catch(() => {});
        throw error;
    }
}

async function withUploadLock(client, name, action) {
    // FTP rename may replace its destination. MKD serializes writers across runners.
    const lock = '.lock-' + name;
    try {
        await client.send('MKD ' + lock);
    } catch (error) {
        throw new Error(`Cannot lock Engine SDK upload: ${name}. ${error.message}`);
    }
    try {
        return await action();
    } finally {
        await client.removeEmptyDir(lock);
    }
}

async function uploadEngineZip(client, file, name) {
    if (await existingEngineMatches(client, file, name)) return false;
    return withUploadLock(client, name, async () => {
        if (await existingEngineMatches(client, file, name)) return false;
        await uploadFile(client, file, name);
        return true;
    });
}

async function hasMatchingRecord(client, key, record) {
    const entries = await client.list();
    if (!entries.some(entry => entry.name === key)) return false;
    const chunks = [];
    let bytes = 0;
    await client.downloadTo(new Writable({
        write(chunk, encoding, done) {
            bytes += chunk.length;
            if (bytes > 64 * 1024) return done(new Error('Oversized Engine SDK record: ' + key));
            chunks.push(chunk);
            done();
        },
    }), key);
    const current = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (Object.entries(record).every(([field, value]) => current?.[field] === value)) return true;
    // A CDN miss alone is not proof of deletion. Only repair a dangling record at the FTP origin.
    if (current && engineRecordName(current) === key && /^[\w.+-]+\.zip$/i.test(current.artifactName)
        && !entries.some(entry => entry.name === current.artifactName)) return false;
    throw new Error(`Conflicting Engine SDK record: ${key}. The existing release has been preserved.`);
}

async function publishEngine(client, archive, name) {
    if (!/^[\w.+-]+\.zip$/i.test(name)) throw new Error('Invalid Engine SDK ZIP filename');
    const { version, commitId, platform, arch, nodeAbi, revision, zipSha256 } = archive.receipt;
    const record = { version, commitId, platform, arch, nodeAbi, revision, zipSha256, artifactName: name };
    const key = engineRecordName(record);
    // Different ZIP digests can correspond to a single source commit. Lock the record first.
    return withUploadLock(client, key, async () => {
        const matches = await hasMatchingRecord(client, key, record);
        const uploaded = await uploadEngineZip(client, archive.file, name);
        if (!matches) await uploadFile(client, Readable.from([JSON.stringify(record)]), key);
        return uploaded;
    });
}

async function uploadReleaseArchives(archive, cliReleases, env = process.env, client = new Client()) {
    try {
        if (!env.ORG_UPLOAD_URL || !env.ORG_FTP_USER || !env.ORG_FTP_PASS || !env.DOWNLOAD_BASE_URL) {
            throw new Error('FTP publishing requires ORG_UPLOAD_URL, ORG_FTP_USER, ORG_FTP_PASS and DOWNLOAD_BASE_URL');
        }
        await client.access({
            host: env.ORG_UPLOAD_URL, port: Number(env.ORG_FTP_PORT || 21),
            user: env.ORG_FTP_USER, password: env.ORG_FTP_PASS, secure: env.FTP_SECURE === 'true',
        });
        const targets = archive.reused ? cliReleases : [{ type: 'engine', zipFile: archive.file }, ...cliReleases];
        for (const { type: kind, zipFile: file } of targets) {
            const root = sdkArchiveRoot(env.DOWNLOAD_BASE_URL, kind);
            await client.ensureDir(decodeURIComponent(root.pathname));
            const name = path.basename(file);
            if (kind === 'engine') {
                if (!await publishEngine(client, archive, name)) {
                    console.log(`Reusing existing Engine SDK ZIP (SHA-256 verified): ${name}`);
                    continue;
                }
            } else {
                await uploadFile(client, file, name);
            }
            console.log(`Uploaded ${kind} SDK: ${sdkArchiveUrl(env.DOWNLOAD_BASE_URL, kind, name)}`);
        }
    } finally {
        client.close();
    }
}

module.exports = { uploadReleaseArchives };
