const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const { uploadReleaseArchives } = require('../release-ftp');
const { engineRecordName } = require('../release-engine-sdk');
const receipt = { version: '4.0.0-beta.3', platform: 'win32', arch: 'x64', nodeAbi: '127', commitId: 'a'.repeat(40),
    revision: 'sha256:' + 'b'.repeat(64), zipSha256: 'sha256:' + 'c'.repeat(64) };

test('publishes the original Engine ZIP once and both CLI ZIPs to their download directories', async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const uploaded = [];
    const locks = [];
    let directory, pending, closed;
    const client = {
        async access(options) { assert.equal(options.host, env.ORG_UPLOAD_URL); },
        async ensureDir(dir) { directory = dir; },
        async list() { return []; },
        async send(command) {
            assert.equal(command, 'MKD .lock-' + (locks.length ? 'original.zip' : engineRecordName(receipt)));
            locks.push(command.slice(4));
        },
        async removeEmptyDir(name) { assert.equal(locks.pop(), name); },
        async uploadFrom(source, temp) {
            if (typeof source !== 'string') {
                let json = '';
                for await (const data of source) json += data;
                assert.deepEqual(JSON.parse(json), { ...receipt, artifactName: 'original.zip' });
                source = 'record';
            }
            pending = { source, temp };
        },
        async rename(temp, name) {
            assert.equal(temp, pending.temp);
            assert.notEqual(temp, name);
            uploaded.push([pending.source, path.posix.join(directory, name)]);
            pending = undefined;
        },
        async remove(temp) { assert.equal(temp, pending.temp); pending = undefined; },
        close() { closed = true; },
    };
    const cli = [{ type: 'nodejs', zipFile: 'out/node.zip' }, { type: 'electron', zipFile: 'out/electron.zip' }];
    await uploadReleaseArchives({ file: 'download/original.zip', receipt }, cli, env, client);
    assert.deepEqual(uploaded, [
        ['download/original.zip', '/releases/pink/engine-sdk/original.zip'],
        ['record', '/releases/pink/engine-sdk/' + engineRecordName(receipt)],
        ['out/node.zip', '/releases/CocosSDK/node.zip'],
        ['out/electron.zip', '/releases/pink/cli-sdk/electron.zip'],
    ]);
    assert.equal(closed, true);
    uploaded.length = 0;
    await uploadReleaseArchives({ reused: true }, cli, env, client);
    assert.deepEqual(uploaded.map(([source]) => source), ['out/node.zip', 'out/electron.zip']);
    client.rename = async () => { throw new Error('FTP denied rename'); };
    closed = false;
    await assert.rejects(uploadReleaseArchives({ file: 'download/original.zip', receipt }, cli, env, client), /denied rename/);
    assert.equal(pending, undefined);
    assert.deepEqual(locks, []);
    assert.equal(uploaded.length, 2);
    assert.equal(closed, true);
});

test('reuses verified remote ZIPs and refuses same-name collisions even during upload setup', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftp-engine-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const name = 'engine.zip', file = path.join(dir, name);
    fs.writeFileSync(file, 'original');
    const digest = createHash('sha256').update('original').digest('hex');
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    let hashSupported = true, remote = 'original', visible = true, downloads = 0;
    const locks = new Set();
    const client = {
        async access() {}, async ensureDir() {}, close() {},
        async list() { return visible ? [{ name }] : []; },
        async send(command) {
            if (command.startsWith('MKD ')) {
                locks.add(command.slice(4));
                if (command.endsWith('.zip')) visible = true;
                return;
            }
            if (!hashSupported) throw Object.assign(new Error('unsupported'), { code: 502 });
            if (command === 'OPTS HASH SHA-256') return;
            assert.equal(command, 'HASH ' + name);
            return { message: '213 SHA-256 0-8 ' + digest + ' ' + name };
        },
        async downloadTo(output) { downloads++; output.end(Buffer.from(remote)); },
        async removeEmptyDir(lock) { assert(locks.delete(lock)); },
        async uploadFrom(source) { assert.notEqual(typeof source, 'string', 'must not overwrite an existing ZIP'); },
        async rename(temp, key) { assert.equal(key, engineRecordName(receipt)); },
    };
    await uploadReleaseArchives({ file, receipt }, [], env, client);
    assert.equal(downloads, 0);
    hashSupported = false;
    await uploadReleaseArchives({ file, receipt }, [], env, client);
    assert.equal(downloads, 1);
    remote = 'modified';
    visible = false;
    await assert.rejects(uploadReleaseArchives({ file, receipt }, [], env, client), /different contents/);
    assert.equal(downloads, 2);
    assert.equal(locks.size, 0);
});

test('the first publisher owns the CDN record across retries and competing ZIP names', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftp-record-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const key = engineRecordName(receipt);
    const files = new Map();
    const locks = new Set();
    const writes = [];
    const client = {
        async access() {}, async ensureDir() {}, close() {},
        async list() { return [...files.keys()].map(name => ({ name })); },
        async send(command) {
            if (!command.startsWith('MKD ')) throw Object.assign(new Error('unsupported'), { code: 502 });
            const lock = command.slice(4);
            if (locks.has(lock)) throw Object.assign(new Error('busy'), { code: 550 });
            locks.add(lock);
        },
        async removeEmptyDir(lock) { assert(locks.delete(lock)); },
        async downloadTo(out, name) { out.end(files.get(name)); },
        async uploadFrom(source, tmp) {
            assert(locks.has('.lock-' + key));
            files.set(tmp, typeof source === 'string' ? fs.readFileSync(source) : await require('node:stream/consumers').buffer(source));
        },
        async rename(tmp, name) {
            writes.push(name);
            files.set(name, files.get(tmp));
            files.delete(tmp);
        },
    };
    const publish = name => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, name);
        const zipSha256 = 'sha256:' + createHash('sha256').update(name).digest('hex');
        return uploadReleaseArchives({ file, receipt: { ...receipt, zipSha256 } }, [], env, client);
    };
    const competing = await Promise.allSettled([publish('first.zip'), publish('other.zip')]);
    assert.equal(competing[0].status, 'fulfilled');
    assert.match(competing[1].reason.message, /Cannot lock Engine SDK upload/);
    await publish('first.zip');
    await assert.rejects(publish('other.zip'), /Conflicting Engine SDK record/);
    assert.deepEqual(writes, ['first.zip', key]);
    assert.equal(JSON.parse(files.get(key)).artifactName, 'first.zip');
    assert.equal(locks.size, 0);
    files.delete('first.zip');
    await publish('repaired.zip');
    assert.deepEqual(writes, ['first.zip', key, 'repaired.zip', key]);
    assert.equal(JSON.parse(files.get(key)).artifactName, 'repaired.zip');
    assert.equal(locks.size, 0);
});
