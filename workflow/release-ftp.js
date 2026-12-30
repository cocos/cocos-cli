const path = require('node:path');
const { engineRecordName } = require('./release-engine-sdk');
const { windowsCliRecord, verifyMiniGameEntries, shouldPromote } = require('./release-windows-cli');
const { statSync } = require('node:fs');
const { Readable, Writable } = require('node:stream');
const { createHash, randomUUID } = require('node:crypto');
const { Client } = require('basic-ftp');
const { npmUploadConcurrency } = require('./utils');
const { downloadRoot, sdkArchiveRoot, sdkArchiveUrl } = require('./sdk-archive-url');
const { receiptName, platformNpmRoot, platformReleaseLockUrl, parsePlatformReleaseLock,
    validatePlatformNpmRecord, platformNpmFilename } = require('./platform-npm-record.cjs');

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

async function existingZipMatches(client, name, sha256) {
    if (!(await client.list()).some(entry => entry.name === name)) return false;
    if (await remoteSha256(client, name) !== sha256) {
        throw new Error(`SDK ZIP already exists with different contents: ${name}. Publish the new build under a different filename.`);
    }
    return true;
}

async function removeTemporary({ client, reconnect }, temporary) {
    if (!client.closed) {
        try {
            await client.remove(temporary);
            return;
        } catch (error) {
            if (!client.closed) throw error;
        }
    }
    await reconnect();
    await client.remove(temporary);
}

async function uploadFile(session, file, name, expectedSha256) {
    const { client, directory } = session;
    const temporary = `.upload-${randomUUID()}`;
    try {
        await client.uploadFrom(file, temporary);
        if (expectedSha256 && await remoteSha256(client, temporary) !== expectedSha256) {
            const type = name === 'latest-win.json' ? 'CLI manifest'
                : name.endsWith('.zip') ? 'ZIP' : name.endsWith('.tgz') ? 'npm archive' : 'platform lock';
            throw new Error('Uploaded ' + type + ' SHA-256 mismatch: ' + name);
        }
        await client.rename(temporary, name);
    } catch (error) {
        try {
            await removeTemporary(session, temporary);
        } catch (cleanupError) {
            const message = error.message + ' Cannot remove temporary FTP file ' + directory + temporary + ': ' + cleanupError.message;
            throw new AggregateError([error, cleanupError], message);
        }
        throw error;
    }
}

async function withUploadLock(session, name, action) {
    const { client, reconnect, directory } = session;
    // Verification and cleanup can leave the session in a subdirectory, even on failure.
    const lock = path.posix.join(directory, '.lock-' + name);
    const owner = lock + '/owner-' + randomUUID();
    try {
        await client.send('MKD ' + lock);
    } catch (error) {
        const detail = client.closed
            ? ' The server may have created the lock before the connection closed. Check active publishers before manual cleanup.'
            : '';
        throw new Error(`Cannot lock SDK upload: ${lock}. ${error.message}${detail}`, { cause: error });
    }
    let marked = false;
    let failure;
    try {
        await client.send('MKD ' + owner);
        marked = true;
        return await action();
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        try {
            if (marked || client.closed) {
                // Removing our unique marker proves ownership even after reconnecting.
                // Never retry RMD on the shared directory if its reply was lost.
                try {
                    await client.removeEmptyDir(owner);
                } catch (error) {
                    if (!client.closed) throw error;
                    await reconnect();
                    await client.removeEmptyDir(owner);
                }
            }
            await client.removeEmptyDir(lock);
        } catch (error) {
            const detail = `Cannot release FTP lock ${lock} (${path.posix.basename(owner)}). ${error.message} Check active publishers before manual cleanup.`;
            if (failure) throw new AggregateError([failure, error], failure.message + ' ' + detail);
            throw new Error(detail, { cause: error });
        }
    }
}

async function uploadZip(session, file, name, sha256) {
    const { client } = session;
    if (await existingZipMatches(client, name, sha256)) return false;
    return withUploadLock(session, name, async () => {
        if (await existingZipMatches(client, name, sha256)) return false;
        await uploadFile(session, file, name, sha256);
        return true;
    });
}

// Before rebuilding there is no candidate record yet. Only a missing or dangling record can be replaced.
async function checkEngineRecord(client, key, record) {
    const entries = await client.list();
    if (!entries.some(entry => entry.name === key)) return false;
    const current = await readRecord(client, key);
    if (record && Object.entries(record).every(([field, value]) => current?.[field] === value)) return true;
    // A CDN miss alone is not proof of deletion. Only repair a dangling record at the FTP origin.
    if (current && engineRecordName(current) === key && /^[\w.+-]+\.zip$/i.test(current.artifactName)
        && !entries.some(entry => entry.name === current.artifactName)) return false;
    throw new Error(`Conflicting Engine SDK record: ${key}. The existing release has been preserved.`);
}

async function publishEngine(session, archive, name) {
    const { client } = session;
    if (!/^[\w.+-]+\.zip$/i.test(name)) throw new Error('Invalid Engine SDK ZIP filename');
    const { version, commitId, platform, arch, nodeAbi, revision, zipSha256 } = archive.receipt;
    const record = { version, commitId, platform, arch, nodeAbi, revision, zipSha256, artifactName: name };
    const key = engineRecordName(record);
    // Different ZIP digests can correspond to a single source commit. Lock the record first.
    return withUploadLock(session, key, async () => {
        const matches = await checkEngineRecord(client, key, record);
        const uploaded = await uploadZip(session, archive.file, name, zipSha256.slice(7));
        if (!matches) await uploadFile(session, Readable.from([JSON.stringify(record)]), key);
        return uploaded;
    });
}

function validateFtpEnvironment(env = process.env, baseVariable = 'DOWNLOAD_BASE_URL') {
    const base = env[baseVariable]?.trim();
    if (!env.ORG_UPLOAD_URL || !env.ORG_FTP_USER || !env.ORG_FTP_PASS || !base) {
        throw new Error('FTP publishing requires ORG_UPLOAD_URL, ORG_FTP_USER, ORG_FTP_PASS and ' + baseVariable);
    }
    const port = Number(env.ORG_FTP_PORT || 21);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid ORG_FTP_PORT');
    downloadRoot(base, baseVariable);
}

function connectFtp(client, env) {
    return client.access({
        host: env.ORG_UPLOAD_URL, port: Number(env.ORG_FTP_PORT || 21),
        user: env.ORG_FTP_USER, password: env.ORG_FTP_PASS, secure: env.FTP_SECURE === 'true',
    });
}

async function enterExistingDirectory(client, directory) {
    try {
        await client.cd(directory);
        return true;
    } catch (error) {
        // FTP 550 can also mean access denied. Confirm absence from the parent before treating it as a first publish.
        const parent = path.posix.dirname(directory);
        if (error.code !== 550 || parent === directory) throw error;
        if (!await enterExistingDirectory(client, parent)) return false;
        if ((await client.list()).some(entry => entry.name === path.posix.basename(directory))) throw error;
        return false;
    }
}

async function checkEngineRebuild(identity, env = process.env, client = new Client()) {
    try {
        validateFtpEnvironment(env);
        await connectFtp(client, env);
        const directory = decodeURIComponent(sdkArchiveRoot(env.DOWNLOAD_BASE_URL, 'engine').pathname);
        if (!await enterExistingDirectory(client, directory)) return;
        await checkEngineRecord(client, engineRecordName(identity));
    } finally {
        client.close();
    }
}

function validateNpmLayout({ name, files }) {
    if (!/^(?:mac|win)-\d{14}-[\w.+-]+$/.test(name) || !files.length ||
        files.some(file => !/^(?:[\w+-][\w.+-]*\/)+[\w+-][\w.+-]*$/.test(file.name) || !/^[a-f0-9]{64}$/.test(file.sha256))) {
        throw new Error('Invalid npm layout upload');
    }
}

// A connection has one working directory and can only process one FTP command at a time.
async function transferNpmFiles(items, { connect, createClient, concurrency }, transfer) {
    const pending = items.values();
    let failed = false;
    async function worker() {
        let client;
        try {
            client = createClient();
            await connect(client);
            const session = { client };
            while (!failed) {
                const next = pending.next();
                if (next.done) return;
                await transfer(session, next.value);
            }
        } catch (error) {
            failed = true;
            throw error;
        } finally { client?.close(); }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
}

// Hashing only the requested files would accept a different release with extra registries or entries.
async function verifyNpmDirectory({ client, directory }, layout) {
    const directories = new Map();
    for (const { name } of layout.files) {
        let parent = layout.name;
        for (const part of name.split('/')) {
            if (!directories.has(parent)) directories.set(parent, new Set());
            directories.get(parent).add(part);
            parent += '/' + part;
        }
    }
    // Some LIST-only servers handle "-a" but interpret "-a <path>" as a literal filename.
    for (const [dir, expected] of directories) {
        await client.cd(path.posix.join(directory, dir));
        for (const entry of await client.list()) {
            const remote = dir + '/' + entry.name;
            const correctType = directories.has(remote) ? entry.isDirectory : entry.isFile;
            if (!correctType || !expected.delete(entry.name)) {
                throw new Error('Npm layout already exists with different contents: ' + remote);
            }
        }
        if (expected.size) {
            const missing = dir + '/' + expected.values().next().value;
            throw new Error('Npm layout already exists with different contents: missing ' + missing);
        }
    }
}

async function uploadNpmLayout(session, layout) {
    const { client, directory, reconnect } = session;
    await withUploadLock(session, layout.name, async () => {
        const existing = (await client.list()).find(entry => entry.name === layout.name);
        if (existing) {
            if (!existing.isDirectory) throw new Error('Npm layout already exists with different contents: ' + layout.name);
            await verifyNpmDirectory(session, layout);
            return transferNpmFiles(layout.files, session, async ({ client }, { name, sha256 }) => {
                const remote = layout.name + '/' + name;
                if (await remoteSha256(client, path.posix.join(directory, remote)) !== sha256) {
                    throw new Error('Npm layout already exists with different contents: ' + remote);
                }
            });
        }

        const staging = '.upload-' + randomUUID();
        await client.send('MKD ' + staging);
        try {
            await transferNpmFiles(layout.files, session, async (worker, { name, sha256 }) => {
                const parent = path.posix.join(directory, staging, path.posix.dirname(name));
                if (parent !== worker.directory) {
                    await worker.client.ensureDir(parent);
                    worker.directory = parent;
                }
                const file = path.posix.basename(name);
                await worker.client.uploadFrom(path.join(layout.root, ...name.split('/')), file);
                if (await remoteSha256(worker.client, file) !== sha256) throw new Error('Uploaded npm layout SHA-256 mismatch: ' + name);
            });
            if (client.closed) await reconnect();
            await client.rename(staging, layout.name);
        } catch (error) {
            try {
                if (client.closed) await reconnect();
                // LIST may hide dot directories. Only remove the unique staging path we created.
                await client.removeDir(path.posix.join(directory, staging));
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'Npm layout upload failed: ' + error.message + '. FTP staging cleanup failed: ' + cleanupError.message);
            }
            throw error;
        }
    });
}

async function uploadReleaseArchives(archive, cliReleases, env = process.env, client = new Client(), layout,
    createClient = () => new Client(300_000)) {
    try {
        validateFtpEnvironment(env);
        const connect = () => connectFtp(client, env);
        if (!archive.reused && !/^sha256:[a-f0-9]{64}$/.test(archive.receipt.zipSha256)) throw new Error('Missing Engine ZIP SHA-256');
        for (const release of cliReleases) {
            sdkArchiveUrl(env.DOWNLOAD_BASE_URL, release.type, path.basename(release.zipFile));
            if (!/^[a-f0-9]{64}$/.test(release.zipSha256)) throw new Error('Missing CLI ZIP SHA-256: ' + release.zipFile);
        }
        if (layout) validateNpmLayout(layout);
        const npmZips = cliReleases.filter(release => release.type === 'npm-components' || release.type === 'npm-parts');
        const mainZips = cliReleases.filter(release => !npmZips.includes(release));
        const concurrency = (layout || npmZips.length) && npmUploadConcurrency(env);
        await connect();
        const targets = archive.reused ? mainZips : [{ type: 'engine', zipFile: archive.file }, ...mainZips];
        for (const { type: kind, zipFile: file, zipSha256 } of targets) {
            const root = sdkArchiveRoot(env.DOWNLOAD_BASE_URL, kind);
            const directory = decodeURIComponent(root.pathname);
            await client.ensureDir(directory);
            const name = path.basename(file);
            const reconnect = async () => {
                await connect();
                await client.cd(directory);
            };
            const session = { client, reconnect, directory };
            if (kind === 'engine') {
                if (!await publishEngine(session, archive, name)) {
                    console.log(`Reusing existing Engine SDK ZIP (SHA-256 verified): ${name}`);
                    continue;
                }
            } else if (!await uploadZip(session, file, name, zipSha256)) {
                console.log(`Reusing existing ${kind} ZIP (SHA-256 verified): ${name}`);
                continue;
            }
            console.log(`Uploaded ${kind} SDK: ${sdkArchiveUrl(env.DOWNLOAD_BASE_URL, kind, name)}`);
        }
        if (layout || npmZips.length) {
            const root = sdkArchiveRoot(env.DOWNLOAD_BASE_URL, 'npm-components');
            const directory = decodeURIComponent(root.pathname);
            const pool = { connect: worker => connectFtp(worker, env), createClient, concurrency };
            const reconnect = async worker => {
                await pool.connect(worker);
                await worker.cd(directory);
            };
            await transferNpmFiles(npmZips, pool, async ({ client }, { type, zipFile, zipSha256 }) => {
                await client.ensureDir(directory);
                const name = path.basename(zipFile);
                if (!await uploadZip({ client, directory, reconnect: () => reconnect(client) }, zipFile, name, zipSha256)) {
                    console.log(`Reusing existing ${type} ZIP (SHA-256 verified): ${name}`);
                }
            });
            if (layout) {
                if (client.closed) await connect();
                await client.ensureDir(directory);
                await uploadNpmLayout({ ...pool, client, directory, reconnect: () => reconnect(client) }, layout);
                console.log('Uploaded npm component registries:', new URL(layout.name + '/', root).href);
            }
        }
    } finally {
        client.close();
    }
}

async function readRecord(client, name) {
    const chunks = [];
    let bytes = 0;
    await client.downloadTo(new Writable({
        write(chunk, encoding, done) {
            bytes += chunk.length;
            if (bytes > 64 * 1024) return done(new Error('Oversized FTP record: ' + name));
            chunks.push(chunk);
            done();
        },
    }), name);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Called only after the SDK upload (including its remote SHA-256 check) and registration.
async function publishWindowsCliManifest(release, env = process.env, client) {
    const record = windowsCliRecord(release, env.DOWNLOAD_BASE_URL);
    if (!record) return;
    validateFtpEnvironment(env);
    verifyMiniGameEntries(release.zipFile);
    client ??= new Client(300_000);
    const name = 'latest-win.json';
    const directory = sdkArchiveRoot(env.DOWNLOAD_BASE_URL, 'nodejs').pathname;
    const reconnect = async () => {
        await connectFtp(client, env);
        await client.cd(directory);
    };
    try {
        await reconnect();
        const session = { client, reconnect, directory };
        await withUploadLock(session, name, async () => {
            const entries = await client.list();
            const current = entries.some(entry => entry.name === name) ? await readRecord(client, name) : undefined;
            if (!shouldPromote(current, record)) {
                console.log('Keeping current ' + name + ' for an older or identical Windows CLI');
                return;
            }
            // FTP has verified the bytes. Check public availability without downloading a second 1 GB ZIP.
            const response = await fetch(record.url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(30000) });
            if (response.status !== 200 || response.headers.get('content-length') !== String(statSync(release.zipFile).size)) {
                throw new Error('Public Windows CLI ZIP unavailable or incomplete. Retry with release:resume after CDN propagation.');
            }
            const data = JSON.stringify(record, null, 2) + '\n';
            await uploadFile(session, Readable.from([data]), name, createHash('sha256').update(data).digest('hex'));
            console.log('Updated ' + directory + name + ' for ' + path.basename(release.zipFile));
        });
    } finally {
        client.close();
    }
}

async function uploadPlatformNpmArchives(packages, { lockContent, env = process.env, client = new Client() } = {}) {
    try {
        validateFtpEnvironment(env, 'COCOS_NPM_URL');
        const downloadBase = env.COCOS_NPM_URL;
        const { platforms, releaseId, archiveDigests } = parsePlatformReleaseLock(lockContent);
        const locked = new Map(Object.entries(platforms));
        const lockSha256 = createHash('sha256').update(lockContent).digest('hex');
        const lockUrl = platformReleaseLockUrl(downloadBase, lockSha256);
        const connect = () => connectFtp(client, env);
        const plans = packages.map(({ record, file }) => {
            const url = platformNpmRoot(downloadBase, record.platform, record.commit, releaseId);
            validatePlatformNpmRecord(record, { ...record, targets: ['win32-x64', 'darwin-arm64'] });
            if (locked.get(record.platform) !== record.commit ||
                (releaseId !== undefined && archiveDigests[record.platform] !== record.sha256)) {
                throw new Error('npm package does not match the platform release lock: ' + record.platform);
            }
            locked.delete(record.platform);
            const published = releaseId === undefined ? record : { ...record, artifactName: record.filename };
            return { record: published, file, url };
        });
        if (locked.size) throw new Error('Missing npm packages for the platform release lock: ' + [...locked.keys()].join(', '));
        await connect();
        async function sessionFor(url) {
            const directory = decodeURIComponent(url.pathname);
            await client.ensureDir(directory);
            const reconnect = async () => {
                await connect();
                await client.cd(directory);
            };
            return { client, reconnect, directory };
        }
        for (const { record, file, url } of plans) {
            const session = await sessionFor(url);
            await withUploadLock(session, receiptName, async () => {
                const entries = await client.list();
                if (entries.some(entry => entry.name === receiptName)) {
                    const published = validatePlatformNpmRecord(await readRecord(client, receiptName), record);
                    if (releaseId !== undefined && published.sha256 !== record.sha256) {
                        throw new Error('Platform npm release record digest does not match the release lock: ' + record.platform);
                    }
                    const name = published.artifactName ?? platformNpmFilename(published);
                    if (entries.some(entry => entry.name === name)) {
                        if (await remoteSha256(client, name) !== published.sha256) {
                            throw new Error('Platform npm archive SHA-256 mismatch: ' + name);
                        }
                        console.log('Reusing platform npm package: ' + new URL(name, url));
                        return;
                    }
                }
                const name = record.artifactName ?? platformNpmFilename(record);
                if (entries.some(entry => entry.name === name)) {
                    if (await remoteSha256(client, name) !== record.sha256) {
                        throw new Error('Platform npm archive SHA-256 mismatch: ' + name);
                    }
                } else {
                    await uploadFile(session, file, name, record.sha256);
                }
                await uploadFile(session, Readable.from([JSON.stringify(record)]), receiptName);
                console.log('Uploaded platform npm package: ' + new URL(name, url));
            });
        }
        const session = await sessionFor(new URL('.', lockUrl));
        const name = path.posix.basename(lockUrl.pathname);
        await withUploadLock(session, name, async () => {
            if ((await client.list()).some(entry => entry.name === name)) {
                if (await remoteSha256(client, name) !== lockSha256) throw new Error('Platform release lock SHA-256 mismatch: ' + name);
                return;
            }
            await uploadFile(session, Readable.from([lockContent]), name, lockSha256);
        });
        return { lockSha256, lockUrl: lockUrl.href };
    } finally {
        client.close();
    }
}

module.exports = { uploadReleaseArchives, publishWindowsCliManifest, uploadPlatformNpmArchives, validateFtpEnvironment, checkEngineRebuild };
