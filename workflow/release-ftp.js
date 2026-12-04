const path = require('node:path');
const { Writable } = require('node:stream');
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

async function uploadZip(client, file, name) {
    const temporary = `.upload-${randomUUID()}`;
    try {
        await client.uploadFrom(file, temporary);
        await client.rename(temporary, name);
    } catch (error) {
        await client.remove(temporary, true).catch(() => {});
        throw error;
    }
}

async function uploadEngineZip(client, file, name) {
    if (!/^[\w.+-]+\.zip$/i.test(name)) throw new Error('Invalid Engine SDK ZIP filename');
    if (await existingEngineMatches(client, file, name)) return false;
    // FTP rename may replace its destination. Serialize publishers of this ZIP across runners.
    const lock = '.lock-' + name;
    try {
        await client.send('MKD ' + lock);
    } catch (error) {
        if (error.code === 550 && await existingEngineMatches(client, file, name)) return false;
        throw new Error(`Cannot lock Engine SDK ZIP for upload: ${name}. ${error.message}`);
    }
    try {
        if (await existingEngineMatches(client, file, name)) return false;
        await uploadZip(client, file, name);
        return true;
    } finally {
        await client.removeEmptyDir(lock);
    }
}

async function uploadReleaseArchives(engineFile, cliReleases, env = process.env, client = new Client()) {
    try {
        if (!env.ORG_UPLOAD_URL || !env.ORG_FTP_USER || !env.ORG_FTP_PASS || !env.DOWNLOAD_BASE_URL) {
            throw new Error('FTP publishing requires ORG_UPLOAD_URL, ORG_FTP_USER, ORG_FTP_PASS and DOWNLOAD_BASE_URL');
        }
        await client.access({
            host: env.ORG_UPLOAD_URL, port: Number(env.ORG_FTP_PORT || 21),
            user: env.ORG_FTP_USER, password: env.ORG_FTP_PASS, secure: env.FTP_SECURE === 'true',
        });
        for (const { type: kind, zipFile: file } of [{ type: 'engine', zipFile: engineFile }, ...cliReleases]) {
            const root = sdkArchiveRoot(env.DOWNLOAD_BASE_URL, kind);
            await client.ensureDir(decodeURIComponent(root.pathname));
            const name = path.basename(file);
            if (kind === 'engine') {
                if (!await uploadEngineZip(client, file, name)) {
                    console.log(`Reusing existing Engine SDK ZIP (SHA-256 verified): ${name}`);
                    continue;
                }
            } else {
                await uploadZip(client, file, name);
            }
            console.log(`Uploaded ${kind} SDK: ${sdkArchiveUrl(env.DOWNLOAD_BASE_URL, kind, name)}`);
        }
    } finally {
        client.close();
    }
}

module.exports = { uploadReleaseArchives };
