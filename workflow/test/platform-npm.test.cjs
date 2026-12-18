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
const { packSdk, REQUIRED } = require('../pack-sdk');
const { preparePlatformNpmFiles } = require('../release-platform-npm.cjs');
const { platformNpmFilename, platformReleaseLockUrl, sha256File } = require('../platform-npm-record.cjs');

const targets = ['darwin-arm64', 'win32-x64'];
const env = { ORG_UPLOAD_URL: 'ftp.example.test', ORG_FTP_USER: 'user', ORG_FTP_PASS: 'fixture',
    COCOS_NPM_URL: 'https://cdn.example.test/platform-fixtures' };
const digest = contents => createHash('sha256').update(contents).digest('hex');

test('the FTP origin reuses the verified archive for the same platform commit after re-encryption', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'platform-npm-cdn-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const platformDir = '/platform-fixtures/sud/' + 'a'.repeat(40) + '/';
    const locksDir = '/platform-fixtures/locks/';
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
            lockSha256, lockUrl: platformReleaseLockUrl(env.COCOS_NPM_URL, lockSha256).href,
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
    const dependencyDir = join(root, 'dependency');
    const dependencyArchive = join(root, 'runtime-dependency.tgz');
    await fs.mkdir(dependencyDir);
    await fs.writeFile(join(dependencyDir, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0' }));
    await fs.writeFile(join(dependencyDir, 'index.js'), 'module.exports = "runtime dependency";');
    await tar.c({ file: dependencyArchive, cwd: dependencyDir, prefix: 'package/', gzip: true }, ['package.json', 'index.js']);
    const unpacked = join(root, 'unpacked');
    const payload = {
        'package.json': JSON.stringify({ ...pkg, cocosPlatformTargets: targets, dependencies: { example: 'file:' + dependencyArchive.replaceAll('\\', '/') },
            contributes: { builder: { register: true, config: './loader/config.cjs', hooks: './loader/hooks.cjs' } } }),
        'loader/config.cjs': 'config', 'loader/hooks.cjs': 'hooks', 'loader/loader.cjs': 'loader',
        'loader/modules.json': JSON.stringify(['dist/config.js', 'dist/hooks.js', 'dist/cocos-protection-probe.js', 'dist/_verify.js']),
        'loader/darwin-arm64/platform-loader.node': 'mac loader',
        'loader/win32-x64/platform-loader.node': 'windows loader',
        'dist/config.ccc': 'encrypted config', 'dist/hooks.ccc': 'encrypted hooks', 'dist/adapter/web-adapter.js': 'browser',
        'dist/cocos-protection-probe.ccc': 'old verification probe', 'dist/_verify.ccc': 'new verification probe',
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
    let indexReads = 0;
    const mockFetch = async (url, options) => {
        if (url.href === env.COCOS_NPM_URL + '/locks/latest.json') {
            assert.equal(new Headers(options.headers).get('cache-control'), 'no-cache');
            indexReads++;
            return new Response(JSON.stringify({ sha256: releaseLockSha256 }));
        }
        if (url.href === platformReleaseLockUrl(env.COCOS_NPM_URL, releaseLockSha256).href) return new Response(lockContent);
        assert.ok(url.href.startsWith(env.COCOS_NPM_URL + '/sud/' + commit + '/'));
        if (url.pathname.endsWith('/release.json')) return new Response(JSON.stringify(record));
        assert.ok(url.pathname.endsWith('/' + (record.artifactName ?? platformNpmFilename(record))));
        return new Response(await fs.readFile(archive));
    };
    const mockSourceFetch = async (url, options) => {
        assert.equal(url, 'https://api.github.com/repos/cocos/cocos-pal-sud/commits?per_page=1');
        assert.equal(options.headers.Authorization, 'Bearer fixture-source-read-token');
        assert.equal(options.redirect, 'error');
        return new Response(JSON.stringify([{ sha: commit }]));
    };
    const original = ['package.json', 'dist/config.js', 'dist/hooks.js', 'node_modules/dependency/index.js'].map(path => ({ path: prefix + path }));
    const request = { files: original, downloadBase: env.COCOS_NPM_URL, target: 'darwin-arm64',
        fetcher: mockFetch, releaseLockSha256: '', sourceToken: 'fixture-source-read-token', sourceFetcher: mockSourceFetch };
    const { files, metadata } = await preparePlatformNpmFiles(request);
    assert.equal(metadata.platformReleaseLockSha256, releaseLockSha256);
    assert.equal(indexReads, 1);
    const archivePaths = files.map(file => file.path.slice(prefix.length));
    assert.equal(files.find(file => file.path === prefix + 'dist/config.ccc').content.toString(), 'encrypted config');
    assert.ok(archivePaths.includes('loader/darwin-arm64/platform-loader.node'));
    assert.ok(!archivePaths.includes('node_modules/dependency/index.js'));
    assert.ok(!archivePaths.includes('loader/win32-x64/platform-loader.node'));
    assert.ok(!archivePaths.includes('dist/config.js'));
    assert.ok(!archivePaths.includes('dist/_verify.ccc'));
    assert.ok(!archivePaths.includes('dist/cocos-protection-probe.ccc'));
    assert.deepEqual(JSON.parse(files.find(file => file.path === prefix + 'loader/modules.json').content),
        ['dist/config.js', 'dist/hooks.js']);
    record.artifactName = record.filename;
    const fresh = await preparePlatformNpmFiles({ ...request, files: [{ path: 'dist/index.js' }], releaseLockSha256 });
    assert.deepEqual(fresh.metadata.installPlatformDependencies, [prefix]);
    assert.ok(fresh.files.some(file => file.path === prefix + 'dist/config.ccc'));
    const stale = await preparePlatformNpmFiles({ ...request, files: [...original, { path: 'packages/platforms/stale/package.json' }],
        releaseLockSha256 });
    assert.equal(indexReads, 1);
    assert.ok(!stale.files.some(file => file.path.startsWith('packages/platforms/stale/') || file.path.includes('/node_modules/')));

    const releaseId = '123456789';
    const versionedLock = Buffer.from(JSON.stringify({ releaseId, platforms: { sud: { commit, sha256: record.sha256 } } }));
    const versionedSha = digest(versionedLock);
    const versionedFetch = async (url, options, receipt = record) => {
        if (url.href === env.COCOS_NPM_URL + '/locks/latest.json') {
            assert.equal(new Headers(options.headers).get('cache-control'), 'no-cache');
            return new Response(JSON.stringify({ sha256: versionedSha }));
        }
        if (url.href === platformReleaseLockUrl(env.COCOS_NPM_URL, versionedSha).href) return new Response(versionedLock);
        const directory = env.COCOS_NPM_URL + '/' + releaseId + '/sud/';
        if (url.href === directory + 'release.json') return new Response(JSON.stringify(receipt));
        assert.equal(url.href, directory + filename);
        return new Response(await fs.readFile(archive));
    };
    const versioned = await preparePlatformNpmFiles({ ...request, fetcher: versionedFetch, releaseLockSha256: versionedSha });
    assert.equal(versioned.metadata.platformReleaseLockSha256, versionedSha);
    assert.ok(versioned.files.some(file => file.path === prefix + 'dist/config.ccc'));
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256: versionedSha,
        fetcher: (url, options) => versionedFetch(url, options, { ...record, sha256: '0'.repeat(64) }),
    }), /digest does not match the release lock/);

    const host = process.platform + '-' + process.arch;
    if (targets.includes(host)) {
        const sdkSource = join(root, 'cli-source');
        await fs.mkdir(sdkSource);
        await fs.writeFile(join(sdkSource, 'package.json'), JSON.stringify({ name: 'test-cli', version: '4.0.0' }));
        for (const relative of REQUIRED.cli) {
            const file = join(sdkSource, relative);
            await fs.mkdir(dirname(file), { recursive: true });
            await fs.writeFile(file, 'prepared');
        }
        const config = { COCOS_NPM_URL: env.COCOS_NPM_URL, COCOS_PLATFORM_RELEASE_LOCK_SHA256: '',
            COCOS_RELEASE_EXTENSION_REPO: 'https://example.invalid/protection', DOWNLOAD_BASE_URL: 'https://sdk.example.test/',
            COCOS_SOURCE_READ_TOKEN: request.sourceToken, npm_config_offline: 'true' };
        const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
        t.after(() => {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        });
        Object.assign(process.env, config);
        t.mock.method(globalThis, 'fetch', (url, options) => new URL(url).hostname === 'api.github.com'
            ? mockSourceFetch(url, options) : versionedFetch(url, options));
        const output = join(root, 'cli-sdk');
        await packSdk({ kind: 'cli', source: sdkSource, output });
        const manifest = JSON.parse(await fs.readFile(join(output, 'cli-sdk.json'), 'utf8'));
        assert.deepEqual(manifest.releaseExtension.protectedPlatforms, [{ name: 'sud', commit, target: host }]);
        assert.equal(manifest.releaseExtension.platformReleaseLockSha256, versionedSha);
        const entry = prefix + 'node_modules/example/index.js';
        assert.match(await fs.readFile(join(output, entry), 'utf8'), /runtime dependency/);
        assert.ok(manifest.files.some(file => file.path === entry));
        assert.ok(!manifest.files.some(file => file.path.endsWith('/dist/_verify.ccc')));
        assert.ok(manifest.files.some(file => file.path === prefix + 'loader/' + host + '/platform-loader.node'));
    }

    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256: '', fetcher: async () => new Response('{}') }),
        /Invalid SHA-256 in platform release index/);
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256: '',
        fetcher: async () => new Response(null, { status: 404 }) }), /Cannot download the platform release index/);
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256,
        fetcher: async () => new Response(JSON.stringify({ sud: 'f'.repeat(40) })) }), /lock size or SHA-256 mismatch/);
    const newHead = 'f'.repeat(40);
    const staleHead = () => new Response(JSON.stringify([{ sha: newHead }]));
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256, sourceFetcher: async () => staleHead(),
        fetcher: async (url, options) => {
            assert.equal(url.href, platformReleaseLockUrl(env.COCOS_NPM_URL, releaseLockSha256).href);
            return mockFetch(url, options);
        },
    }), new RegExp('cocos/cocos-pal-sud: CDN ' + commit + ', HEAD ' + newHead));
    await assert.rejects(preparePlatformNpmFiles({ ...request, sourceFetcher: async () => new Response(null, { status: 404 }) }),
        /Cannot verify the default-branch HEAD of cocos\/cocos-pal-sud \(GitHub HTTP 404\)/);
    let checked = false;
    await assert.rejects(preparePlatformNpmFiles({ ...request, sourceFetcher: async (url, options) => {
        if (checked) return staleHead();
        checked = true;
        return mockSourceFetch(url, options);
    } }), /Platform npm packages do not match the current HEAD of the branch they are released from/);
    record.artifactName = '../other.tgz';
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256 }), /Invalid platform npm release record/);
    record.artifactName = record.filename;
    record.sha256 = '0'.repeat(64);
    await assert.rejects(preparePlatformNpmFiles(request), /digest or size mismatch/);
});

// The workflow that writes the release lock builds the openpaas plugin (repository cocos-pal-sudv2) from its
// default branch for PinK and for packages without a server-managed key, and from its npm branch for every other partner.
test('sudv2 is held to the branch its release was built from: the default branch for PinK, npm for every other partner', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'platform-npm-branch-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const onDefault = 'a'.repeat(40);
    const onNpm = 'b'.repeat(40);
    const neither = 'c'.repeat(40);
    const defaultUrl = 'https://api.github.com/repos/cocos/cocos-pal-sudv2/commits?per_page=1';
    const npmUrl = defaultUrl + '&sha=refs%2Fheads%2Fnpm';
    let asked = [];
    const sourceFetcher = async url => {
        asked.push(url);
        assert.ok(url === defaultUrl || url === npmUrl, url);
        return new Response(JSON.stringify([{ sha: url === npmUrl ? onNpm : onDefault }]));
    };
    /** A release of sudv2 built from `commit`, whose package names `key` as its key (or none). */
    let count = 0;
    async function release(commit, key) {
        const unpacked = join(root, 'package-' + count++);
        const payload = {
            'package.json': JSON.stringify({ name: 'openpaas', version: '1.0.0', cocosPlatformTargets: targets, ...(key ? { cocosPlatformKey: key } : {}),
                contributes: { builder: { register: true, platform: 'openpaas', config: './loader/config.cjs', hooks: './loader/hooks.cjs' } } }),
            'loader/config.cjs': 'config', 'loader/hooks.cjs': 'hooks', 'loader/loader.cjs': 'loader',
            'loader/modules.json': JSON.stringify(['dist/config.js', 'dist/hooks.js']),
            'loader/darwin-arm64/platform-loader.node': 'mac loader', 'loader/win32-x64/platform-loader.node': 'windows loader',
            'dist/config.ccc': 'encrypted config', 'dist/hooks.ccc': 'encrypted hooks',
        };
        for (const [name, content] of Object.entries(payload)) {
            await fs.mkdir(dirname(join(unpacked, name)), { recursive: true });
            await fs.writeFile(join(unpacked, name), content);
        }
        const filename = 'openpaas-1.0.0.tgz';
        const archive = join(unpacked, filename);
        await tar.c({ file: archive, cwd: unpacked, prefix: 'package/', gzip: true }, Object.keys(payload));
        const record = { platform: 'sudv2', commit, filename, targets, sha256: await sha256File(archive), bytes: (await fs.stat(archive)).size };
        const lockContent = Buffer.from(JSON.stringify({ sudv2: commit }));
        const releaseLockSha256 = digest(lockContent);
        return {
            files: [], downloadBase: env.COCOS_NPM_URL, target: 'darwin-arm64', releaseLockSha256, sourceToken: 'fixture-source-read-token', sourceFetcher,
            fetcher: async url => {
                if (url.href === platformReleaseLockUrl(env.COCOS_NPM_URL, releaseLockSha256).href) return new Response(lockContent);
                if (url.pathname.endsWith('/release.json')) return new Response(JSON.stringify(record));
                return new Response(await fs.readFile(archive));
            },
        };
    }
    const keyOf = channelCode => ({ environment: 'dev', releaseId: 'r1', channelCode, platformCode: 'openpaas' });
    const staleLine = (commit, heads) => new RegExp('do not match the current HEAD of the branch they are released from[^]*\ncocos/cocos-pal-sudv2: CDN ' + commit + ', ' + heads + '$');

    // A release for a partner other than PinK: built from npm, and held to it.
    for (const partner of ['opengame', 'cocos-cli']) {
        asked = [];
        await preparePlatformNpmFiles(await release(onNpm, keyOf(partner)));
        // Before the package is read either branch could be the one; once it is read, only its own is asked.
        assert.deepEqual(asked, [defaultUrl, npmUrl, npmUrl]);
        await assert.rejects(preparePlatformNpmFiles(await release(onDefault, keyOf(partner))), staleLine(onDefault, 'HEAD ' + onNpm + ' \\(branch npm\\)'));
    }

    // PinK keeps the default branch, and so does a package without a server-managed key, which names no partner.
    for (const key of [keyOf('pink'), undefined]) {
        asked = [];
        await preparePlatformNpmFiles(await release(onDefault, key));
        assert.deepEqual(asked, [defaultUrl, npmUrl, defaultUrl]);
        await assert.rejects(preparePlatformNpmFiles(await release(onNpm, key)), staleLine(onNpm, 'HEAD ' + onDefault + ' \\(default branch\\)'));
    }

    // A release built from neither is refused before anything is downloaded, and both branches are named.
    const behind = await release(neither, keyOf('opengame'));
    await assert.rejects(preparePlatformNpmFiles({ ...behind, fetcher: async url => {
        assert.ok(url.pathname.includes('/locks/'), 'nothing but the lock is downloaded');
        return behind.fetcher(url);
    } }), staleLine(neither, 'HEAD ' + onDefault + ' \\(default branch\\) and HEAD ' + onNpm + ' \\(branch npm\\)'));
    // A dry run does not download the package, so it cannot tell the two apart and takes either.
    await preparePlatformNpmFiles({ ...await release(onDefault, keyOf('opengame')), dryRun: true });
    await preparePlatformNpmFiles({ ...await release(onNpm, undefined), dryRun: true });

    await assert.rejects(preparePlatformNpmFiles({ ...await release(onNpm, keyOf('opengame')), sourceFetcher: async url => (url === npmUrl
        ? new Response(null, { status: 404 }) : sourceFetcher(url)) }), /Cannot verify the HEAD of branch npm of cocos\/cocos-pal-sudv2 \(GitHub HTTP 404\)/);
});

test('a platform without a branch rule is asked for its default branch only, and reported as before', async () => {
    const commit = 'a'.repeat(40);
    const moved = 'b'.repeat(40);
    const lockContent = Buffer.from(JSON.stringify({ sud: commit }));
    const releaseLockSha256 = digest(lockContent);
    const asked = [];
    await assert.rejects(preparePlatformNpmFiles({
        files: [], downloadBase: env.COCOS_NPM_URL, target: 'darwin-arm64', releaseLockSha256, sourceToken: 'fixture-source-read-token',
        fetcher: async () => new Response(lockContent),
        sourceFetcher: async url => {
            asked.push(url);
            return new Response(JSON.stringify([{ sha: moved }]));
        },
    }), error => error.message.endsWith('\ncocos/cocos-pal-sud: CDN ' + commit + ', HEAD ' + moved));
    assert.deepEqual(asked, ['https://api.github.com/repos/cocos/cocos-pal-sud/commits?per_page=1']);
});
