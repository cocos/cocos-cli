'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { buffer } = require('node:stream/consumers');
const { test } = require('node:test');
const tar = require('tar');
const { uploadPlatformNpmArchives } = require('../release-ftp');
const { preparePlatformNpmFiles } = require('../release-platform-npm.cjs');
const { platformNpmFilename, platformReleaseLockUrl, sha256File } = require('../platform-npm-record.cjs');

const targets = ['darwin-arm64', 'win32-x64'];
const env = { ORG_UPLOAD_URL: 'ftp.example.test', ORG_FTP_USER: 'user', ORG_FTP_PASS: 'fixture',
    DOWNLOAD_BASE_URL: 'https://cdn.example.test/releases/' };
const digest = contents => createHash('sha256').update(contents).digest('hex');

test('the FTP origin reuses the verified archive for the same platform commit after re-encryption', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'platform-npm-cdn-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const platformDir = '/releases/pink/npm/v1/sud/' + 'a'.repeat(40) + '/';
    const locksDir = '/releases/pink/npm/v1/locks/';
    const directories = new Map([[platformDir, new Map()], [locksDir, new Map()]]);
    const lockContent = Buffer.from(JSON.stringify({ sud: 'a'.repeat(40) }));
    const lockSha256 = digest(lockContent);
    const uploaded = [], locks = new Set();
    let origin, directory;
    const client = {
        async access() {},
        async ensureDir(dir) {
            assert.ok(directories.has(dir), dir);
            directory = dir;
            origin = directories.get(dir);
        },
        async list() { return [...origin.keys()].map(name => ({ name })); },
        async send(command) {
            if (command.startsWith('MKD ')) {
                const lock = command.slice(4);
                assert.ok(!locks.has(lock));
                locks.add(lock);
            } else if (command.startsWith('HASH ')) {
                return { message: '213 ' + digest(origin.get(command.slice(5))) };
            }
        },
        async removeEmptyDir(name) { assert.ok(locks.delete(name)); },
        async uploadFrom(source, name) { origin.set(name, typeof source === 'string' ? await fs.readFile(source) : await buffer(source)); },
        async rename(temp, name) { uploaded.push(directory + name); origin.set(name, origin.get(temp)); origin.delete(temp); },
        async downloadTo(destination, name) { destination.end(origin.get(name)); },
        close() {},
    };
    async function publish(bytes) {
        const file = join(root, 'sud-1.0.0.tgz');
        await fs.writeFile(file, bytes);
        const record = { platform: 'sud', commit: 'a'.repeat(40), filename: 'sud-1.0.0.tgz', targets,
            sha256: digest(bytes), bytes: bytes.length };
        assert.deepEqual(await uploadPlatformNpmArchives([{ file, record }], { lockContent, env, client }), {
            lockSha256, lockUrl: platformReleaseLockUrl(env.DOWNLOAD_BASE_URL, lockSha256).href,
        });
        return record;
    }
    const first = await publish('first encrypted package');
    await publish('second encrypted package');
    const expected = [platformDir + platformNpmFilename(first), platformDir + 'release.json', locksDir + lockSha256 + '.json'];
    assert.deepEqual(uploaded, expected);
    assert.deepEqual(directories.get(locksDir).get(lockSha256 + '.json'), lockContent);
    directories.get(platformDir).set(platformNpmFilename(first), Buffer.from('corrupted'));
    await assert.rejects(publish('another package'), /SHA-256 mismatch/);
    assert.deepEqual(uploaded, expected);
    await assert.rejects(uploadPlatformNpmArchives([], { lockContent, env, client }), /Missing npm packages/);
});

test('the SDK consumes the verified npm archive and keeps only its target loader', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'platform-npm-sdk-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const prefix = 'packages/platforms/sud/';
    const source = join(root, prefix);
    await fs.mkdir(source, { recursive: true });
    const pkg = { name: 'sud', version: '1.0.0', contributes: { builder: { register: true, config: './dist/config', hooks: './dist/hooks' } } };
    await fs.writeFile(join(source, 'package.json'), JSON.stringify(pkg));
    const git = (...args) => execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q');
    git('add', 'package.json');
    git('commit', '-qm', 'Platform fixture');
    const commit = git('rev-parse', 'HEAD');
    const lockContent = Buffer.from(JSON.stringify({ sud: commit }));
    const releaseLockSha256 = digest(lockContent);
    const unpacked = join(root, 'unpacked');
    const payload = {
        'package.json': JSON.stringify({ ...pkg, cocosPlatformTargets: targets, dependencies: { example: '1.0.0' },
            contributes: { builder: { register: true, config: './protected-loader/config.cjs', hooks: './protected-loader/hooks.cjs' } } }),
        'protected-loader/config.cjs': 'config', 'protected-loader/hooks.cjs': 'hooks', 'protected-loader/loader.cjs': 'loader',
        'protected-loader/modules.json': JSON.stringify(['dist/config.js', 'dist/hooks.js']),
        'protected-loader/darwin-arm64/platform-loader.node': 'mac loader',
        'protected-loader/win32-x64/platform-loader.node': 'windows loader',
        'dist/config.ccc': 'encrypted config', 'dist/hooks.ccc': 'encrypted hooks', 'dist/adapter/web-adapter.js': 'browser',
    };
    for (const [name, content] of Object.entries(payload)) {
        const path = join(unpacked, name);
        await fs.mkdir(dirname(path), { recursive: true });
        await fs.writeFile(path, content);
    }
    const filename = 'sud-1.0.0.tgz';
    const archive = join(root, filename);
    await tar.c({ file: archive, cwd: unpacked, prefix: 'package/', gzip: true }, Object.keys(payload));
    const record = { platform: 'sud', commit, filename, targets, sha256: await sha256File(archive), bytes: (await fs.stat(archive)).size };
    const mockFetch = async url => {
        if (url.href === platformReleaseLockUrl(env.DOWNLOAD_BASE_URL, releaseLockSha256).href) return new Response(lockContent);
        assert.ok(url.pathname.startsWith('/releases/pink/npm/v1/sud/' + commit + '/'));
        if (url.pathname.endsWith('/release.json')) return new Response(JSON.stringify(record));
        assert.ok(url.pathname.endsWith('/' + platformNpmFilename(record)));
        return new Response(await fs.readFile(archive));
    };
    const original = ['package.json', 'dist/config.js', 'dist/hooks.js', 'node_modules/dependency/index.js'].map(path => ({ path: prefix + path }));
    const request = { root, files: original, downloadBase: env.DOWNLOAD_BASE_URL, target: 'darwin-arm64', fetcher: mockFetch };
    const { files } = await preparePlatformNpmFiles(request);
    const archivePaths = files.map(file => file.path.slice(prefix.length));
    assert.equal(files.find(file => file.path === prefix + 'dist/config.ccc').content.toString(), 'encrypted config');
    assert.ok(archivePaths.includes('protected-loader/darwin-arm64/platform-loader.node'));
    assert.ok(archivePaths.includes('node_modules/dependency/index.js'));
    assert.ok(!archivePaths.includes('protected-loader/win32-x64/platform-loader.node'));
    assert.ok(!archivePaths.includes('dist/config.js'));
    const fresh = await preparePlatformNpmFiles({ ...request, files: [{ path: 'dist/index.js' }],
        allowArchivedPlatforms: true, releaseLockSha256 });
    assert.deepEqual(fresh.metadata.installPlatformDependencies, [prefix]);
    assert.ok(fresh.files.some(file => file.path === prefix + 'dist/config.ccc'));
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256,
        fetcher: async () => new Response(JSON.stringify({ sud: 'f'.repeat(40) })) }), /lock size or SHA-256 mismatch/);
    record.sha256 = '0'.repeat(64);
    await assert.rejects(preparePlatformNpmFiles(request), /digest or size mismatch/);
});
