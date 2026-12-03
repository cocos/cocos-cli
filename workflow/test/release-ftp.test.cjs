const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const { uploadReleaseArchives } = require('../release-ftp');

test('publishes the original Engine ZIP once and both CLI ZIPs to their download directories', async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const uploaded = [];
    let directory, pending, closed;
    const client = {
        async access(options) { assert.equal(options.host, env.ORG_UPLOAD_URL); },
        async ensureDir(dir) { directory = dir; },
        async list() { return []; },
        async send(command) { assert.equal(command, 'MKD .lock-original.zip'); },
        async removeEmptyDir(name) { assert.equal(name, '.lock-original.zip'); },
        async uploadFrom(source, temp) { pending = { source, temp }; },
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
    await uploadReleaseArchives('download/original.zip', cli, env, client);
    assert.deepEqual(uploaded, [
        ['download/original.zip', '/releases/pink/engine-sdk/original.zip'],
        ['out/node.zip', '/releases/CocosSDK/node.zip'],
        ['out/electron.zip', '/releases/pink/cli-sdk/electron.zip'],
    ]);
    assert.equal(closed, true);
    client.rename = async () => { throw new Error('FTP denied rename'); };
    closed = false;
    await assert.rejects(uploadReleaseArchives('download/original.zip', cli, env, client), /denied rename/);
    assert.equal(pending, undefined);
    assert.equal(uploaded.length, 3);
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
    let hashSupported = true, remote = 'original', visible = true, locked = false, downloads = 0;
    const client = {
        async access() {}, async ensureDir() {}, close() {},
        async list() { return visible ? [{ name }] : []; },
        async send(command) {
            if (command.startsWith('MKD ')) { locked = true; visible = true; return; }
            if (!hashSupported) throw Object.assign(new Error('unsupported'), { code: 502 });
            if (command === 'OPTS HASH SHA-256') return;
            assert.equal(command, 'HASH ' + name);
            return { message: '213 SHA-256 0-8 ' + digest + ' ' + name };
        },
        async downloadTo(output) { downloads++; output.end(Buffer.from(remote)); },
        async removeEmptyDir() { assert(locked); locked = false; },
        async uploadFrom() { assert.fail('must not overwrite an existing ZIP'); },
    };
    await uploadReleaseArchives(file, [], env, client);
    assert.equal(downloads, 0);
    hashSupported = false;
    await uploadReleaseArchives(file, [], env, client);
    assert.equal(downloads, 1);
    remote = 'modified';
    visible = false;
    await assert.rejects(uploadReleaseArchives(file, [], env, client), /different contents/);
    assert.equal(downloads, 2);
    assert.equal(locked, false);
});
