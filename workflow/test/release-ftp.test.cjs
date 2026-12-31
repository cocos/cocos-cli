const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const { uploadReleaseArchives, checkEngineRebuild } = require('../release-ftp');
const { engineRecordName } = require('../release-engine-sdk');
const receipt = { version: '4.0.0-beta.3', platform: 'win32', arch: 'x64', nodeAbi: '127', commitId: 'a'.repeat(40),
    revision: 'sha256:' + 'b'.repeat(64), zipSha256: 'sha256:' + 'c'.repeat(64) };

test('rejects invalid concurrency, FTP ports and unsafe decoded paths before connecting', async () => {
    const env = { ORG_UPLOAD_URL: 'ftp.example.test', ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture',
        DOWNLOAD_BASE_URL: 'https://cdn.example.test/' };
    const client = { access: () => assert.fail('unexpected FTP connection'), close() {} };
    const zip = { type: 'npm-parts', zipFile: 'parts.zip', zipSha256: 'a'.repeat(64) };
    for (const value of ['0', '9', '-1', '1.5', 'bad']) {
        await assert.rejects(uploadReleaseArchives({ reused: true }, [zip],
            { ...env, COCOS_NPM_UPLOAD_CONCURRENCY: value }, client), /COCOS_NPM_UPLOAD_CONCURRENCY/);
    }
    for (const port of ['invalid', '0', '65536']) {
        await assert.rejects(uploadReleaseArchives({ reused: true }, [], { ...env, ORG_FTP_PORT: port }, client), /ORG_FTP_PORT/);
    }
    for (const suffix of ['abc%0d%0a', '%2f..%2f', '%5c']) {
        await assert.rejects(uploadReleaseArchives({ reused: true }, [],
            { ...env, DOWNLOAD_BASE_URL: env.DOWNLOAD_BASE_URL + suffix }, client), /DOWNLOAD_BASE_URL/);
    }
});

test('a rebuild after CDN validation failure checks the FTP record without writing to the origin', async () => {
    const env = { ORG_UPLOAD_URL: 'ftp.example.test', ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture',
        DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/' };
    const key = engineRecordName(receipt);
    const current = { ...receipt, artifactName: 'old.zip' };
    const entries = [];
    let closed = 0;
    const client = {
        async access() {},
        async cd(dir) { assert.equal(dir, '/releases/pink/engine-sdk/'); },
        async list() { return entries; },
        async downloadTo(stream, name) {
            assert.equal(name, key);
            stream.end(JSON.stringify(current));
        },
        close() { closed++; },
    };
    await checkEngineRebuild(receipt, env, client);
    entries.push({ name: key });
    await checkEngineRebuild(receipt, env, client);
    entries.push({ name: 'old.zip' });
    await assert.rejects(checkEngineRebuild(receipt, env, client), /Conflicting Engine SDK record/);
    current.commitId = 'f'.repeat(40);
    entries.pop();
    await assert.rejects(checkEngineRebuild(receipt, env, client), /Conflicting Engine SDK record/);
    assert.equal(closed, 4);
});

test('engine preflight distinguishes missing directories from denied access without creating them', async () => {
    const env = { ORG_UPLOAD_URL: 'ftp.example.test', ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture',
        DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/' };
    const entries = [];
    const denied = Object.assign(new Error('FTP directory unavailable'), { code: 550 });
    const client = {
        async access() {},
        async cd(dir) { if (dir !== '/releases') throw denied; },
        async list() { return entries; },
        close() {},
    };
    await checkEngineRebuild(receipt, env, client);
    entries.push({ name: 'pink' });
    await assert.rejects(checkEngineRebuild(receipt, env, client), error => error === denied);
    client.cd = async () => { throw Object.assign(new Error('Connection closed'), { code: 421 }); };
    await assert.rejects(checkEngineRebuild(receipt, env, client), /Connection closed/);
});

test('publishes the Engine, CLI and npm components ZIPs to their download directories', async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture', COCOS_NPM_UPLOAD_CONCURRENCY: '1' };
    const uploaded = [];
    const locks = [];
    let directory, pending, closed;
    const client = {
        async access(options) { assert.equal(options.host, env.ORG_UPLOAD_URL); },
        async ensureDir(dir) { directory = dir; },
        async list() { return []; },
        async send(command) {
            if (command === 'OPTS HASH SHA-256') return;
            if (command.startsWith('HASH ')) {
                assert.equal(command, 'HASH ' + pending.temp);
                return { message: '213 ' + (pending.source.endsWith('original.zip') ? 'c' : 'd').repeat(64) };
            }
            if (locks.length % 2 === 0) {
                const target = {
                    '/releases/CocosSDK/': 'node.zip',
                    '/releases/pink/cli-sdk/': 'electron.zip',
                    '/releases/npm/component/': uploaded.some(([source]) => source === 'out/components.zip') ? 'parts.zip' : 'components.zip',
                }[directory] ?? (locks.length ? 'original.zip' : engineRecordName(receipt));
                assert.equal(command, 'MKD ' + directory + '.lock-' + target);
            } else {
                assert(command.startsWith('MKD ' + locks.at(-1) + '/owner-'));
            }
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
    const cli = [
        { type: 'nodejs', zipFile: 'out/node.zip', zipSha256: 'd'.repeat(64) },
        { type: 'electron', zipFile: 'out/electron.zip', zipSha256: 'd'.repeat(64) },
        { type: 'npm-components', zipFile: 'out/components.zip', zipSha256: 'd'.repeat(64) },
        { type: 'npm-parts', zipFile: 'out/parts.zip', zipSha256: 'd'.repeat(64) },
    ];
    const upload = archive => uploadReleaseArchives(archive, cli, env, client, undefined, () => ({ ...client }));
    await upload({ file: 'download/original.zip', receipt });
    assert.deepEqual(uploaded, [
        ['download/original.zip', '/releases/pink/engine-sdk/original.zip'],
        ['record', '/releases/pink/engine-sdk/' + engineRecordName(receipt)],
        ['out/node.zip', '/releases/CocosSDK/node.zip'],
        ['out/electron.zip', '/releases/pink/cli-sdk/electron.zip'],
        ['out/components.zip', '/releases/npm/component/components.zip'],
        ['out/parts.zip', '/releases/npm/component/parts.zip'],
    ]);
    assert.equal(closed, true);
    uploaded.length = 0;
    await upload({ reused: true });
    assert.deepEqual(uploaded.map(([source]) => source), ['out/node.zip', 'out/electron.zip', 'out/components.zip', 'out/parts.zip']);
    client.rename = async () => { throw new Error('FTP denied rename'); };
    closed = false;
    await assert.rejects(upload({ file: 'download/original.zip', receipt }), /denied rename/);
    assert.equal(pending, undefined);
    assert.deepEqual(locks, []);
    assert.equal(uploaded.length, 4);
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
    const matchingReceipt = { ...receipt, zipSha256: 'sha256:' + digest };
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
    await uploadReleaseArchives({ file, receipt: matchingReceipt }, [], env, client);
    assert.equal(downloads, 0);
    hashSupported = false;
    await uploadReleaseArchives({ file, receipt: matchingReceipt }, [], env, client);
    assert.equal(downloads, 1);
    remote = 'modified';
    visible = false;
    await assert.rejects(uploadReleaseArchives({ file, receipt: matchingReceipt }, [], env, client), /different contents/);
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
            assert(locks.has('/pink/engine-sdk/.lock-' + key));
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
    assert.match(competing[1].reason.message, /Cannot lock SDK upload/);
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

test('losing the first MKD reply reports the unconfirmed lock and leaves it untouched', async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const key = '/pink/engine-sdk/.lock-' + engineRecordName(receipt);
    const locks = new Set();
    const replyLost = new Error('connection closed before MKD reply');
    const client = {
        closed: false,
        async access() {},
        async ensureDir() {},
        async send(command) {
            assert.equal(command, 'MKD ' + key);
            locks.add(key);
            this.closed = true;
            throw replyLost;
        },
        async removeEmptyDir() { assert.fail('must not remove a lock without proof of ownership'); },
        async uploadFrom() { assert.fail('must not publish without the lock'); },
        close() {},
    };
    await assert.rejects(uploadReleaseArchives({ file: 'original.zip', receipt }, [], env, client), error => {
        assert(error.message.includes(key));
        assert.match(error.message, /Check active publishers before manual cleanup/);
        assert.equal(error.cause, replyLost);
        return true;
    });
    assert.deepEqual([...locks], [key]);
});

test('FTP reconnect releases both owned locks without deleting a replacement lock', async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const archive = { file: 'original.zip', receipt };
    for (const scenario of ['disconnect', 'replacement', 'offline', 'lost-reply']) {
        const locks = new Set();
        const outer = '/releases/pink/engine-sdk/.lock-' + engineRecordName(receipt);
        const inner = '/releases/pink/engine-sdk/.lock-original.zip';
        let temporary;
        let connections = 0;
        let directory;
        const client = {
            closed: false,
            async access(options) {
                assert.equal(options.host, env.ORG_UPLOAD_URL);
                if (++connections > 1 && scenario === 'offline') throw new Error('server offline');
                this.closed = false;
                directory = '/';
            },
            async ensureDir(dir) { directory = dir; },
            async cd(dir) { directory = dir; },
            async list() { return []; },
            async send(command) {
                if (command === 'OPTS HASH SHA-256') return;
                if (command.startsWith('HASH ')) return { message: '213 ' + receipt.zipSha256.slice(7) };
                assert.match(command, /^MKD /);
                locks.add(command.slice(4));
            },
            async uploadFrom(file, tmp) {
                temporary = tmp;
                if (scenario === 'lost-reply') return;
                this.closed = true;
                if (scenario === 'replacement') {
                    for (const name of locks) if (name.startsWith(inner + '/')) locks.delete(name);
                    locks.add(inner + '/owner-another-job');
                }
                throw new Error('transfer interrupted');
            },
            async rename() { temporary = undefined; },
            async remove(name) {
                assert.equal(this.closed, false);
                assert.equal(directory, '/releases/pink/engine-sdk/');
                assert.equal(name, temporary);
                temporary = undefined;
            },
            async removeEmptyDir(name) {
                if (this.closed) throw new Error('closed');
                assert.equal(directory, '/releases/pink/engine-sdk/');
                if (!locks.delete(name)) throw new Error('not owner');
                if (scenario === 'lost-reply' && name === inner) {
                    locks.add(inner);
                    locks.add(inner + '/owner-another-job');
                    this.closed = true;
                    throw new Error('reply lost');
                }
            },
            close() { this.closed = true; },
        };
        await assert.rejects(uploadReleaseArchives(archive, [], env, client), error => {
            if (scenario !== 'lost-reply') assert.match(error.message, /transfer interrupted/);
            if (scenario !== 'disconnect') assert.match(error.message, /Cannot release FTP lock .*\.lock-original\.zip/);
            return true;
        });
        assert(connections >= 2);
        if (scenario !== 'offline') assert.equal(temporary, undefined);
        if (scenario === 'offline') {
            assert(locks.has(outer) && locks.has(inner));
        } else if (scenario === 'disconnect') {
            assert.equal(locks.size, 0);
        } else {
            assert.deepEqual(locks, new Set([inner, inner + '/owner-another-job']));
        }
    }
});

test('corrupt ZIPs are never renamed or registered and CLI cleanup reconnects to the right directory', async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    for (const scenario of ['engine', 'electron', 'disconnect', 'cleanup-disconnect']) {
        const engine = scenario === 'engine';
        const archive = engine ? { file: 'engine.zip', receipt } : { reused: true };
        const cli = engine ? [] : [{ type: 'electron', zipFile: 'cli.zip', zipSha256: 'd'.repeat(64) }];
        const locks = new Set();
        let directory, pending, uploads = 0, renames = 0, removals = 0;
        const client = {
            async access() { this.closed = false; directory = '/'; },
            async ensureDir(dir) { directory = dir; },
            async cd(dir) { directory = dir; },
            async list() { return []; },
            async send(command) {
                if (command.startsWith('MKD ')) locks.add(command.slice(4));
                if (command.startsWith('HASH ')) {
                    assert.equal(command, 'HASH ' + pending);
                    return { message: '213 ' + '0'.repeat(64) };
                }
            },
            async uploadFrom(file, tmp) {
                uploads++;
                pending = tmp;
                if (scenario === 'disconnect') {
                    this.closed = true;
                    throw new Error('CLI disconnected');
                }
            },
            async rename() { renames++; },
            async remove(tmp) {
                assert.equal(this.closed, false);
                if (++removals === 1 && scenario === 'cleanup-disconnect') {
                    this.closed = true;
                    throw new Error('connection lost during cleanup');
                }
                assert.equal(directory, engine ? '/pink/engine-sdk/' : '/pink/cli-sdk/');
                assert.match(tmp, /^\.upload-/);
                assert.equal(tmp, pending);
                pending = undefined;
            },
            async removeEmptyDir(name) { assert(locks.delete(name)); },
            close() {},
        };
        await assert.rejects(uploadReleaseArchives(archive, cli, env, client),
            scenario === 'disconnect' ? /CLI disconnected/ : /ZIP SHA-256 mismatch/);
        assert.equal(removals, scenario === 'cleanup-disconnect' ? 2 : 1);
        assert.equal(uploads, 1);
        assert.equal(renames, 0);
        assert.equal(pending, undefined);
        assert.equal(locks.size, 0);
    }
});

test('CLI ZIP names are immutable across retries and competing uploads', async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const name = 'same-name.zip';
    const files = new Map();
    const locks = new Set();
    let writes = 0;
    const client = {
        async access() {}, async ensureDir() {}, close() {},
        async list() { return [...files.keys()].map(name => ({ name })); },
        async send(command) {
            if (command.startsWith('HASH ')) return { message: '213 ' + files.get(command.slice(5)) };
            if (!command.startsWith('MKD ')) return;
            const lock = command.slice(4);
            if (locks.has(lock)) throw new Error('busy');
            locks.add(lock);
        },
        async removeEmptyDir(lock) { assert(locks.delete(lock)); },
        async uploadFrom(source, tmp) {
            assert(locks.has('/pink/cli-sdk/.lock-' + name));
            files.set(tmp, source.split('/')[0]);
        },
        async rename(tmp, dest) {
            writes++;
            files.set(dest, files.get(tmp));
            files.delete(tmp);
        },
    };
    const publish = zipSha256 => uploadReleaseArchives({ reused: true }, [
        { type: 'electron', zipFile: zipSha256 + '/' + name, zipSha256 },
    ], env, client);
    const first = 'a'.repeat(64), second = 'b'.repeat(64);
    const results = await Promise.allSettled([publish(first), publish(second)]);
    assert.equal(results[0].status, 'fulfilled');
    assert.match(results[1].reason.message, /Cannot lock SDK upload/);
    await publish(first);
    await assert.rejects(publish(second), /different contents/);
    assert.equal(writes, 1);
    assert.equal(files.get(name), first);
    assert.equal(locks.size, 0);
});

test('publishes the expanded npm layout atomically and verifies it on retry', async t => {
    const { finishNpmLayout, npmLayoutName, readNpmLayout } = require('../npm-release-layout');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-layout-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'staging');
    const files = ['cli-registry/index.json', 'engine-registry/index.json', 'npm/cocos-cli.tgz'];
    for (const name of files) {
        const file = path.join(source, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, name);
    }
    assert.equal(npmLayoutName('cocos-cli-mac-261220210000-0.2.0-beta.5', '0.2.0-beta.5', 'darwin'), 'mac-20261220210000-beta.5');
    const name = 'win-20261220210000-beta.5';
    const layout = await finishNpmLayout(root, source, name);
    assert.deepEqual(await readNpmLayout(root), layout);

    const base = '/releases/npm/component';
    const remote = new Map();
    const dirs = new Set([base]);
    let failFile, failListing, active = 0, peak = 0, renamed = 0, hashing = 0, hashPeak = 0;
    function client() {
        let cwd;
        const resolve = name => path.posix.resolve(cwd, name);
        return {
            async access() { this.closed = false; cwd = '/'; },
            async ensureDir(dir) {
                cwd = resolve(dir);
                for (let parent = cwd; parent !== '/'; parent = path.posix.dirname(parent)) dirs.add(parent);
            },
            async cd(dir) {
                // A failed CWD leaves the session inside the published layout.
                if (cwd.startsWith(base + '/' + name + '/') && resolve(dir) === base) throw Error('450 Cannot return to parent');
                cwd = resolve(dir);
            },
            async list(dir) {
                if (cwd === failListing) throw Error('450 Listing interrupted');
                assert.equal(dir, undefined); // LIST -a with a path is not portable.
                return [...dirs, ...remote.keys()].filter(entry => path.posix.dirname(entry) === cwd && !path.posix.basename(entry).startsWith('.'))
                    .map(entry => ({ name: path.posix.basename(entry), isDirectory: dirs.has(entry), isFile: remote.has(entry) }));
            },
            async send(command) {
                if (command.startsWith('MKD ')) {
                    const dir = resolve(command.slice(4));
                    assert(!dirs.has(dir));
                    dirs.add(dir);
                } else if (command.startsWith('HASH ')) {
                    hashPeak = Math.max(hashPeak, ++hashing);
                    await new Promise(resolve => setImmediate(resolve));
                    hashing--;
                    const contents = remote.get(resolve(command.slice(5)));
                    return { message: '213 ' + createHash('sha256').update(contents).digest('hex') };
                }
            },
            async uploadFrom(sourceFile, file) {
                control.closed = true; // Simulate an idle disconnect during parallel transfers.
                active++;
                peak = Math.max(peak, active);
                try {
                    assert(!dirs.has(base + '/' + name));
                    await new Promise(resolve => setImmediate(resolve));
                    if (file === failFile) throw Error('transfer failed');
                    remote.set(resolve(file), fs.readFileSync(sourceFile));
                } finally { active--; }
            },
            async rename(from, to) {
                assert.equal(this.closed, false);
                assert.equal(active, 0);
                assert(to === name);
                assert.equal(remote.size, files.length);
                const prefix = resolve(from);
                for (const store of [dirs, remote]) {
                    for (const key of [...store.keys()]) {
                        if (key !== prefix && !key.startsWith(prefix + '/')) continue;
                        const target = resolve(to) + key.slice(prefix.length);
                        if (store === dirs) store.add(target);
                        else store.set(target, store.get(key));
                        store.delete(key);
                    }
                }
                renamed++;
            },
            async removeDir(dir) {
                assert.equal(this.closed, false);
                assert.ok(dir.startsWith(base + '/.upload-'));
                assert.equal(active, 0);
                for (const store of [dirs, remote]) {
                    for (const key of store.keys()) if (key === dir || key.startsWith(dir + '/')) store.delete(key);
                }
            },
            async removeEmptyDir(dir) { assert(dirs.delete(resolve(dir))); },
            close() {},
        };
    }
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const control = client();
    const upload = () => uploadReleaseArchives({ reused: true }, [], env, control, layout, client);
    failFile = 'cocos-cli.tgz';
    await assert.rejects(upload(), /transfer failed/);
    assert.equal(remote.size, 0);
    assert.deepEqual([...dirs].filter(dir => dir.includes('.upload-') || dir.includes('.lock-')), []);
    assert.equal(peak, 3);
    failFile = undefined;
    peak = 0;
    env.COCOS_NPM_UPLOAD_CONCURRENCY = '2';
    await upload();
    assert.equal(peak, 2);
    // A nested listing failure must preserve the original error and allow an immediate retry.
    failListing = base + '/' + name + '/cli-registry';
    await assert.rejects(upload(), /450 Listing interrupted/);
    assert.deepEqual([...dirs].filter(dir => dir.includes('.lock-')), []);
    failListing = undefined;
    hashPeak = 0;
    await upload();
    assert.equal(hashPeak, 2);
    assert.equal(renamed, 1);
    assert.deepEqual([...remote.keys()].sort(), files.map(file => base + '/' + name + '/' + file).sort());
    // A valid subset of the remote files does not identify the same release.
    const foreign = base + '/' + name + '/npm/older-entry.tgz';
    remote.set(foreign, Buffer.from('other release'));
    await assert.rejects(upload(), /already exists with different contents/);
    assert.equal(remote.get(foreign).toString(), 'other release');
    remote.delete(foreign);
    const engineOnly = { ...layout, files: layout.files.filter(file => file.name.startsWith('engine-registry/')) };
    await assert.rejects(uploadReleaseArchives({ reused: true }, [], env, control, engineOnly, client), /already exists with different contents/);
    const entry = base + '/' + name + '/' + files[2];
    remote.delete(entry);
    await assert.rejects(upload(), /already exists with different contents/);
    dirs.add(entry);
    await assert.rejects(upload(), /already exists with different contents/);
    dirs.delete(entry);
    remote.set(entry, Buffer.from(files[2]));
    assert.equal(renamed, 1);
    assert.deepEqual([...dirs].filter(dir => dir.includes('.lock-')), []);
    remote.set(base + '/' + name + '/' + files[0], Buffer.from('changed'));
    await assert.rejects(upload(), /already exists with different contents/);
    fs.writeFileSync(path.join(layout.root, files[0]), 'changed');
    await assert.rejects(readNpmLayout(root), /contents changed/);
});

test('independent npm ZIPs upload concurrently and finish before layout publication begins', { timeout: 5000 }, async () => {
    const env = { DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/', ORG_UPLOAD_URL: 'ftp.example.test',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'fixture' };
    const names = ['components.zip', 'parts.zip'];
    const releases = names.map((name, index) => ({
        type: index ? 'npm-parts' : 'npm-components', zipFile: name, zipSha256: 'd'.repeat(64),
    }));
    const layout = { name: 'win-20261220210000-beta.5', files: [{ name: 'cli-registry/index.json', sha256: 'a'.repeat(64) }] };
    const attempts = [];
    const finished = [];
    const gate = Promise.withResolvers();
    const root = {
        async access() {},
        async ensureDir() { assert.fail('A failed ZIP upload must stop before publishing registries'); },
        close() {},
    };
    function client() {
        let source;
        return {
            async access() {},
            async ensureDir(directory) { assert.equal(directory, '/releases/npm/component/'); },
            async list() { return []; },
            async send(command) {
                if (command.startsWith('HASH ')) return { message: '213 ' + 'd'.repeat(64) };
            },
            async uploadFrom(file) {
                source = file;
                attempts.push(file);
                if (attempts.length === releases.length) gate.resolve();
                await gate.promise;
                if (file === names[0]) throw Error('ZIP unavailable');
            },
            async rename(_temporary, name) { assert.equal(name, source); finished.push(name); },
            async remove() {},
            async removeEmptyDir() {},
            close() {},
        };
    }
    await assert.rejects(uploadReleaseArchives({ reused: true }, releases, env, root, layout, client), /ZIP unavailable/);
    assert.deepEqual([...attempts].sort(), [...names].sort());
    assert.deepEqual(finished, [names[1]]);
});
