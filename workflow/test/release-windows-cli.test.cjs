'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const { createHash } = require('node:crypto');
const { publishWindowsCliManifest } = require('../release-ftp');
const { shouldPromote, windowsCliRecord, verifyMiniGameEntries } = require('../release-windows-cli');

const base = 'https://download.cocos.org/';
const name = 'latest-win.json';
const env = { DOWNLOAD_BASE_URL: base, ORG_UPLOAD_URL: 'ftp.example.test', ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
const hash = data => createHash('sha256').update(data).digest('hex');
const record = (version = '0.2.0-beta.5', stamp = '261229134751') => ({
    schemaVersion: 1, releaseType: 'nodejs', platform: 'win32', arch: 'x64', version,
    url: base + 'CocosSDK/cocos-cli-win-' + stamp + '-' + version + '.zip', sha256: hash(stamp),
});

test('same-version rebuilds advance by build stamp and retries never roll back the channel', () => {
    const current = record();
    assert(shouldPromote(undefined, current));
    assert(!shouldPromote(current, current));
    assert(shouldPromote(current, record(current.version, '261230000001')));
    assert(!shouldPromote(current, record(current.version, '261228000001')));
    assert(!shouldPromote(current, record('0.2.0-beta.4', '261230000001')));
    assert(shouldPromote(current, record('0.2.0-beta.10')));
    assert(shouldPromote(current, record('0.2.0')));
    assert.throws(() => shouldPromote(current, { ...current, sha256: hash('other') }), /Conflicting/);
    for (const bad of [null, {}, { ...current, url: 'https://other.invalid/file.zip' },
        { ...current, version: '0.2.1' }, { ...current, sha256: 'abc' }]) {
        assert.throws(() => shouldPromote(bad, current), /Invalid/);
    }
});

function windows(t) {
    for (const [key, value] of Object.entries({ platform: 'win32', arch: 'x64' })) {
        const original = Object.getOwnPropertyDescriptor(process, key);
        Object.defineProperty(process, key, { value });
        t.after(() => Object.defineProperty(process, key, original));
    }
}

test('only uploaded production Windows Node releases with matching metadata are eligible', t => {
    const candidate = record();
    const zipFile = path.basename(candidate.url);
    const release = { type: 'nodejs', zipFile, zipUrl: candidate.url, zipSha256: candidate.sha256 };
    if (process.platform !== 'win32') assert.equal(windowsCliRecord(release, base), undefined);
    windows(t);
    for (const change of [{ type: 'electron' }, { type: 'npm-components' }, { zipUrl: null },
        { zipFile: 'custom.zip' }, { zipFile: zipFile.replace('win-', 'mac-') }]) {
        assert.equal(windowsCliRecord({ ...release, ...change }, base), undefined);
    }
    assert.equal(windowsCliRecord(release, 'https://cdn.example.test/'), undefined);
    const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-info-'));
    t.after(() => fs.rmSync(releaseDir, { recursive: true, force: true }));
    const info = { ...candidate, hash: 'sha256:' + candidate.sha256, download_url: candidate.url };
    for (const change of [{ releaseType: 'electron' }, { arch: 'arm64' }, { version: '0.2.0' },
        { hash: hash('md5') }, { download_url: 'https://other.invalid/' }]) {
        fs.writeFileSync(path.join(releaseDir, 'cli-info-win.json'), JSON.stringify({ ...info, ...change }));
        assert.throws(() => windowsCliRecord({ ...release, releaseDir }, base), /Invalid|mismatch/);
    }
});

async function zipFixture(t) {
    const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-cli-'));
    t.after(() => fs.rmSync(releaseDir, { recursive: true, force: true }));
    const zip = new JSZip();
    zip.file('dist/cli.js', 'cli').file('packages/engine-compiler/dist/index.js', 'compiler');
    for (const [id, platform] of Object.entries({ wechat: 'wechatgame', bytedance: 'bytedance-mini-game', taobao: 'taobao-mini-game' })) {
        const dir = zip.folder('packages/platforms/' + id);
        const builder = { platform, register: true, config: './loader/config.cjs', hooks: './loader/hooks.cjs' };
        dir.file('package.json', JSON.stringify({ contributes: { builder }, cocosPlatformTargets: ['win32-x64'] }));
        dir.file('loader/config.cjs', 'config').file('loader/hooks.cjs', 'hooks').file('loader/win32-x64/platform-loader.node', 'native');
        dir.file('loader/loader.cjs', 'loader').file('loader/modules.json', JSON.stringify(['dist/main.js']));
        dir.file('dist/main.ccc', 'protected');
    }
    const candidate = record();
    const zipFile = path.join(releaseDir, path.basename(candidate.url));
    const data = await zip.generateAsync({ type: 'nodebuffer' });
    fs.writeFileSync(zipFile, data);
    candidate.sha256 = hash(data);
    fs.writeFileSync(path.join(releaseDir, 'cli-info-win.json'), JSON.stringify({
        version: candidate.version, platform: 'win32', arch: 'x64', releaseType: 'nodejs',
        hash: 'sha256:' + candidate.sha256, download_url: candidate.url,
    }));
    const release = { type: 'nodejs', zipFile, zipUrl: candidate.url, zipSha256: candidate.sha256, releaseDir };
    return { release, candidate, zip, bytes: data.length };
}

// macOS and Windows both provide a ZIP-capable bsdtar.
const zipHost = ['darwin', 'win32'].includes(process.platform);
test('rejects an incomplete or login-dependent platform in the final ZIP', { skip: !zipHost }, async t => {
    const { release, zip } = await zipFixture(t);
    const manifest = 'packages/platforms/taobao/package.json';
    const original = JSON.parse(await zip.file(manifest).async('string'));
    for (const change of [{ cocosPlatformKey: {} }, { cocosPlatformTargets: ['darwin-arm64'] }, { contributes: {} }]) {
        zip.file(manifest, JSON.stringify({ ...original, ...change }));
        fs.writeFileSync(release.zipFile, await zip.generateAsync({ type: 'nodebuffer' }));
        assert.throws(() => verifyMiniGameEntries(release.zipFile), /plugin|host/);
    }
    zip.file(manifest, JSON.stringify(original));
    zip.remove('packages/platforms/wechat/loader/hooks.cjs');
    fs.writeFileSync(release.zipFile, await zip.generateAsync({ type: 'nodebuffer' }));
    assert.throws(() => verifyMiniGameEntries(release.zipFile), /hooks.cjs/);
});

test('rejects plaintext or missing modules in a protected plugin ZIP', { skip: !zipHost }, async t => {
    const { release, zip } = await zipFixture(t);
    const dir = zip.folder('packages/platforms/bytedance');
    const reject = async () => {
        fs.writeFileSync(release.zipFile, await zip.generateAsync({ type: 'nodebuffer' }));
        assert.throws(() => verifyMiniGameEntries(release.zipFile), /missing encrypted modules.*bytedance/);
    };
    dir.file('dist/main.js', 'plain');
    await reject();
    dir.remove('dist/main.js');
    dir.remove('dist/main.ccc');
    dir.file('dist/other.ccc', 'unrelated');
    await reject();
});

test('checks public availability, verifies a temporary manifest and renames under the FTP lock', { skip: !zipHost }, async t => {
    const { release, candidate, bytes } = await zipFixture(t);
    windows(t);
    const files = new Map(), locks = new Set();
    const lockPath = '/CocosSDK/.lock-' + name;
    function assertOwnership() {
        assert(locks.has(lockPath));
        assert([...locks].some(key => key.startsWith(lockPath + '/owner-')));
    }
    let corrupt = false, failRename = false, writes = 0;
    const client = {
        async access() {}, close() {},
        async cd(dir) { assert.equal(dir, '/CocosSDK/'); },
        async list() { assertOwnership(); return [...files.keys()].map(name => ({ name })); },
        async send(cmd) {
            if (!cmd.startsWith('MKD ')) throw Object.assign(new Error('unsupported'), { code: 502 });
            const lock = cmd.slice(4);
            if (locks.has(lock)) throw new Error('busy');
            locks.add(lock);
        },
        async removeEmptyDir(lock) { assert(locks.delete(lock)); },
        async uploadFrom(input, tmp) {
            assertOwnership();
            assert.match(tmp, /^\.upload-/);
            let data = '';
            for await (const chunk of input) data += chunk;
            files.set(tmp, corrupt ? 'truncated' : data);
        },
        async downloadTo(output, key) { output.end(Buffer.from(files.get(key))); },
        async remove(tmp) { assert.notEqual(tmp, name); files.delete(tmp); },
        async rename(tmp, key) {
            assertOwnership();
            assert.equal(key, name);
            if (failRename) throw new Error('rename failed');
            files.set(key, files.get(tmp));
            files.delete(tmp);
            writes++;
        },
    };
    let length = bytes;
    t.mock.method(global, 'fetch', async (url, opts) => {
        assert.equal(url, candidate.url);
        assert.equal(opts.method, 'HEAD');
        assert.equal(opts.redirect, 'error');
        return new Response(null, { headers: { 'content-length': String(length) } });
    });
    const publish = () => publishWindowsCliManifest(release, env, client);
    const old = JSON.stringify(record('0.2.0-beta.4'));
    files.set(name, old);
    locks.add(lockPath);
    await assert.rejects(publish(), /busy/);
    assert.deepEqual([...locks], [lockPath]);
    locks.clear();
    length--;
    await assert.rejects(publish(), /incomplete/);
    length++;
    corrupt = true;
    await assert.rejects(publish(), /SHA-256/);
    corrupt = false;
    failRename = true;
    await assert.rejects(publish(), /rename failed/);
    assert.deepEqual([...files], [[name, old]]);
    assert.equal(locks.size, 0);
    failRename = false;
    await publish();
    assert.deepEqual(JSON.parse(files.get(name)), candidate);
    await publish();
    assert.equal(writes, 1);
    assert.equal(locks.size, 0);
});
