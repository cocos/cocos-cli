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

test('bounded release work preserves input order and drains outstanding writes on failure', async () => {
    const { mapReleaseItems } = require('../utils');
    const gate = Promise.withResolvers();
    const started = [];
    const output = await mapReleaseItems([0, 1, 2], 2, async index => {
        started.push(index);
        if (index === 0) await gate.promise;
        if (index === 2) gate.resolve();
        return 'file-' + index;
    });
    assert.deepEqual(started, [0, 1, 2]);
    assert.deepEqual(output, ['file-0', 'file-1', 'file-2']);
    const failure = new Error('copy failed');
    const events = [];
    await assert.rejects(mapReleaseItems([0, 1, 2], 2, async index => {
        events.push(index);
        if (index === 0) throw failure;
        await new Promise(resolve => setImmediate(resolve));
        events.push('closed');
    }), error => error === failure);
    assert.deepEqual(events, [0, 1, 'closed']);
});

test('concurrent platform failures report the first error in lock order, not the fastest response', async () => {
    const { mapReleaseItems } = require('../utils');
    const { StalePlatformNpmError } = require('../release-platform-npm.cjs');
    const unavailable = new Error('HTTP 503');
    const stale = new StalePlatformNpmError('Missing PinK entry');
    stale.forceRebuild = true;
    for (const slow of ['sud', 'wechat']) {
        const finished = [];
        await assert.rejects(mapReleaseItems(['sud', 'wechat', 'pending'], 2, async platform => {
            if (platform === slow) await new Promise(resolve => setImmediate(resolve));
            finished.push(platform);
            throw platform === 'sud' ? unavailable : stale;
        }), error => error === unavailable);
        assert.deepEqual(finished, slow === 'sud' ? ['wechat', 'sud'] : ['sud', 'wechat']);
    }
});

test('the CLI npm platform release verifies its exact lock and accepts a published build if the branch moves', async () => {
    const npmReleaseId = 'cli-123-2';
    const sha = 'a'.repeat(40);
    const lock = Buffer.from(JSON.stringify({ releaseId: npmReleaseId, platforms: {
        sudv2: { commit: sha, sha256: 'b'.repeat(64) },
        wechat: { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) },
    } }));
    const lockSha256 = digest(lock);
    const request = {
        files: [], dryRun: true, downloadBase: env.COCOS_NPM_URL, npmReleaseId, npmComponents: true, releaseLockSha256: lockSha256,
        fetcher: async url => {
            assert.equal(url.href, platformReleaseLockUrl(env.COCOS_NPM_URL, lockSha256).href);
            return new Response(lock);
        },
        sourceFetcher: async () => assert.fail('A pinned npm platform release must not consult the current branch HEAD'),
    };
    const { metadata } = await preparePlatformNpmFiles(request);
    assert.equal(metadata.platformReleaseLockSha256, lockSha256);
    assert.deepEqual(metadata.protectedPlatforms.map(item => item.name), ['sudv2', 'wechat']);
    await assert.rejects(preparePlatformNpmFiles({ ...request, npmReleaseId: 'cli-123-1' }), /Expected a versioned platform release lock/);
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256: '' }), /requires its published lock/);
});

test('a CDN npm platform package must carry the matching server-managed key identity', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'platform-npm-key-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const releaseId = 'cli-123-2';
    const platform = 'sudv2';
    const commit = 'a'.repeat(40);
    const keyIdentity = { releaseId, channelCode: 'cocos-cli', platformCode: 'openpaas', environment: 'prod' };
    const manifest = { name: platform, version: '1.0.0', cocosPlatformTargets: targets,
        contributes: { builder: { register: true, platform: 'openpaas', config: './loader/config.cjs' } } };
    const payload = {
        'loader/loader.cjs': 'loader',
        'loader/config.cjs': 'config',
        'loader/modules.json': '["dist/config.js"]',
        'loader/darwin-arm64/platform-loader.node': 'mac loader',
        'loader/win32-x64/platform-loader.node': 'windows loader',
        'dist/config.ccc': 'encrypted config',
    };
    const filename = 'sudv2-1.0.0.tgz';
    const archive = join(root, filename);
    for (const [name, content] of Object.entries(payload)) {
        const file = join(root, name);
        await fs.mkdir(dirname(file), { recursive: true });
        await fs.writeFile(file, content);
    }
    async function unpack(archiveIdentity, receiptIdentity, npmComponents = true, release = {}) {
        await fs.writeFile(join(root, 'package.json'), JSON.stringify({ ...manifest, cocosPlatformKey: archiveIdentity, cocosPlatformAuth: 'pink' }));
        await tar.c({ file: archive, cwd: root, prefix: 'package/', gzip: true }, ['package.json', ...Object.keys(payload)]);
        const zip = await fs.readFile(archive);
        const record = { platform, commit, filename, artifactName: filename, targets,
            sha256: digest(zip), bytes: zip.length, keyIdentity: receiptIdentity };
        const lock = JSON.stringify({ releaseId, platforms: { [platform]: { commit, sha256: record.sha256 } } });
        const lockSha256 = digest(lock);
        const base = env.COCOS_NPM_URL;
        return preparePlatformNpmFiles({
            files: [{ path: 'packages/platforms/embedded/package.json' }], downloadBase: base, npmComponents, ...release,
            target: 'win32-x64', releaseLockSha256: '', sourceToken: 'fixture',
            sourceFetcher: () => npmComponents ? assert.fail('Use the published CDN lock') : Promise.resolve(Response.json([{ sha: commit }])),
            fetcher: async url => {
                if (url.href === base + '/locks/latest.json') return Response.json({ sha256: lockSha256 });
                if (url.href === platformReleaseLockUrl(base, lockSha256).href) return new Response(lock);
                if (url.href === base + '/' + releaseId + '/sudv2/release.json') return Response.json(record);
                assert.equal(url.href, base + '/' + releaseId + '/sudv2/' + filename);
                return new Response(zip);
            },
        });
    }
    const { files } = await unpack(keyIdentity, keyIdentity);
    const pinkIdentity = { ...keyIdentity, channelCode: 'pink' };
    const npmPink = await unpack(pinkIdentity, pinkIdentity, true, { partner: 'pink' });
    assert.equal(JSON.parse(npmPink.files.find(file => file.path === 'packages/platforms/sudv2/package.json').content).cocosPlatformAuth, undefined);
    assert.ok(files.some(file => file.path === 'packages/platforms/sudv2/loader/win32-x64/platform-loader.node'));
    assert.ok(files.every(file => file.path.startsWith('packages/platforms/sudv2/')));
    await assert.rejects(unpack(undefined, keyIdentity), /archive is missing its server-managed key identity/);
    await assert.rejects(unpack(keyIdentity, keyIdentity, false), /Unexpected server-managed platform package/);
    await assert.rejects(unpack(keyIdentity, undefined, false), /Unexpected server-managed platform package/);
    await assert.rejects(unpack(keyIdentity, { ...keyIdentity, environment: 'dev' }), /record is missing its server-managed key identity/);
    await assert.rejects(unpack(keyIdentity, { ...keyIdentity, environment: 'fat' }), /record is missing its server-managed key identity/);
    await assert.rejects(unpack(keyIdentity, { ...keyIdentity, channelCode: 'pink' }), /record is missing its server-managed key identity/);
    await assert.rejects(unpack(keyIdentity, { ...keyIdentity, platformCode: 'wechatgame' }), /archive is missing its server-managed key identity/);
    const wrongPlatform = { ...keyIdentity, platformCode: 'wechatgame' };
    await assert.rejects(unpack(wrongPlatform, wrongPlatform), /archive is missing its server-managed key identity/);
    const noCode = { ...keyIdentity, platformCode: undefined };
    await assert.rejects(unpack(noCode, noCode), /record is missing its server-managed key identity/);
    // The package of another partner or environment is taken only by a release that names them.
    const other = { ...keyIdentity, channelCode: 'partner-b', environment: 'fat' };
    await assert.rejects(unpack(other, other), /record is missing its server-managed key identity/);
    await assert.rejects(unpack(other, other, true, { partner: 'partner-b' }), /record is missing its server-managed key identity/);
    await assert.rejects(unpack(keyIdentity, other, true, { partner: 'partner-b', environment: 'fat' }), /archive is missing its server-managed key identity/);
    assert.ok((await unpack(other, other, true, { partner: 'partner-b', environment: 'fat' })).files.length);
    manifest.contributes.pinkBuilder = { customExtensionHost: './loader/extension-host.cjs' };
    await assert.rejects(unpack(keyIdentity, keyIdentity), /missing.*extension-host\.cjs/i);
    payload['loader/extension-host.cjs'] = 'host';
    await fs.writeFile(join(root, 'loader/extension-host.cjs'), 'host');
    assert.ok((await unpack(keyIdentity, keyIdentity)).files.some(file => file.path.endsWith('/loader/extension-host.cjs')));
    manifest.contributes.pinkBuildPlatforms = [{ config: './dist/config.js' }];
    await assert.rejects(unpack(undefined, undefined, false), error =>
        error instanceof require('../release-platform-npm.cjs').StalePlatformNpmError && error.forceRebuild);
    await assert.rejects(unpack(keyIdentity, keyIdentity), /Missing PinK platform entry: sudv2\/dist\/config.js/);
    manifest.contributes.pinkBuildPlatforms[0].config = './loader/config.cjs';
    manifest.contributes.pinkBuildPlugins = [{ hooks: './loader/config.cjs', editorHooks: './loader/pink-1.cjs' }];
    await assert.rejects(unpack(keyIdentity, keyIdentity), /Missing PinK platform entry: sudv2\/loader\/pink-1.cjs/);
    payload['loader/pink-1.cjs'] = 'editor';
    await fs.writeFile(join(root, 'loader/pink-1.cjs'), 'editor');
    assert.ok((await unpack(keyIdentity, keyIdentity)).files.some(file => file.path.endsWith('/loader/pink-1.cjs')));
    manifest.contributes.pinkBuilder.customView = './dist/view/build-config.js';
    await assert.rejects(unpack(keyIdentity, keyIdentity), /missing.*build-config\.js/i);
    delete manifest.contributes.pinkBuilder.customView;
    // Legacy packages may have dropped the runtime dependency with devDependencies.
    manifest.contributes.builder.platform = 'oppo-mini-game';
    const oppoIdentity = { ...keyIdentity, platformCode: 'oppo-mini-game' };
    await assert.rejects(unpack(undefined, undefined, false), error =>
        error instanceof require('../release-platform-npm.cjs').StalePlatformNpmError && error.forceRebuild && /v-unzip/.test(error.message));
    await assert.rejects(unpack(oppoIdentity, oppoIdentity), /Missing v-unzip runtime dependency/);
    manifest.dependencies = { 'v-unzip': '^1.1.0' };
    await assert.rejects(unpack(undefined, undefined, false), error =>
        error instanceof require('../release-platform-npm.cjs').StalePlatformNpmError && error.forceRebuild && /Missing platform tool ZIP/.test(error.message));
    await assert.rejects(unpack(oppoIdentity, oppoIdentity), /Missing platform tool ZIP: .*quickgame-toolkit\.zip/);

    // Signing can rewrite the ZIP and collapse duplicate entries. Check the original download.
    const toolPath = 'tools/quickgame-toolkit.zip';
    const JSZip = require('jszip');
    const tool = new JSZip().file('lib/bin/index.js', 'run()', { createFolders: false });
    const original = await tool.generateAsync({ type: 'nodebuffer' });
    payload[toolPath] = original;
    await fs.mkdir(join(root, 'tools'));
    await fs.writeFile(join(root, toolPath), await tool.file('./lib/bin/index.js', 'other()').generateAsync({ type: 'nodebuffer' }));
    await assert.rejects(unpack(oppoIdentity, oppoIdentity), /Duplicate ZIP entry lib\/bin\/index.js/);
    const badHeader = Buffer.from(original);
    badHeader[14] ^= 1; // Local CRC only. The central directory and file data still agree.
    await fs.writeFile(join(root, toolPath), badHeader);
    await assert.rejects(unpack(oppoIdentity, oppoIdentity), /Local header CRC mismatch/);
    await fs.writeFile(join(root, toolPath), original);

    // Old archives may still contain a previous game's assets. Don't stage those for signing.
    const cached = 'tools/quickgame-toolkit/old-game.zip';
    const staged = 'dist/builder/oppo-mini-game/remote/scene.bin';
    const siblingTool = 'tools/huawei-rpk-tools/keep.txt';
    for (const name of [cached, staged, siblingTool]) {
        payload[name] = 'fixture';
        await fs.mkdir(dirname(join(root, name)), { recursive: true });
        await fs.writeFile(join(root, name), payload[name]);
    }
    const partner = await unpack(oppoIdentity, oppoIdentity);
    assert.deepEqual(partner.metadata.installPlatformDependencies, ['packages/platforms/sudv2/']);
    assert.deepEqual(partner.files.find(file => file.path === 'packages/platforms/sudv2/' + toolPath).content, original);
    const stagedPaths = partner.files.map(file => file.path);
    assert.ok(!stagedPaths.includes('packages/platforms/sudv2/' + cached));
    assert.ok(!stagedPaths.includes('packages/platforms/sudv2/' + staged));
    assert.ok(stagedPaths.includes('packages/platforms/sudv2/' + siblingTool));

    const oldGame = 'dist/builder/oppo-mini-game/remote/bundle';
    payload[oldGame + '.ccc'] = 'old game';
    await fs.mkdir(dirname(join(root, oldGame)), { recursive: true });
    await fs.writeFile(join(root, oldGame + '.ccc'), 'old game');
    await fs.writeFile(join(root, 'loader/modules.json'), JSON.stringify(['dist/config.js', oldGame + '.js']));
    await assert.rejects(unpack(undefined, undefined, false), error =>
        error instanceof require('../release-platform-npm.cjs').StalePlatformNpmError && error.forceRebuild && /game cache/.test(error.message));
    await assert.rejects(unpack(oppoIdentity, oppoIdentity), /Unexpected game cache/);
});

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

    // Let the second platform start first on the mirror, but keep lock order in the result.
    const parallelLock = Buffer.from(JSON.stringify({ sud: commit, wechat: commit }));
    const parallelDigest = digest(parallelLock);
    const second = Promise.withResolvers();
    const parallel = await preparePlatformNpmFiles({
        ...request, releaseLockSha256: parallelDigest, sourceFetcher: async () => Response.json([{ sha: commit }]),
        fetcher: async url => {
            if (url.href === platformReleaseLockUrl(env.COCOS_NPM_URL, parallelDigest).href) return new Response(parallelLock);
            const platform = url.href.includes('/wechat/') ? 'wechat' : 'sud';
            if (url.pathname.endsWith('/release.json')) {
                if (platform === 'sud') await second.promise;
                return Response.json({ ...record, platform });
            }
            if (platform === 'wechat') second.resolve();
            return new Response(await fs.readFile(archive));
        },
    });
    assert.deepEqual(parallel.metadata.installPlatformDependencies, [prefix, 'packages/platforms/wechat/']);
    assert.deepEqual(parallel.files.filter(file => file.path.endsWith('/package.json')).map(file => file.path),
        [prefix + 'package.json', 'packages/platforms/wechat/package.json']);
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
            COCOS_SDK_PLATFORM_PARTNER: 'pink', COCOS_NPM_COMPONENTS_ENVIRONMENT: 'fat',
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
        await assert.rejects(packSdk({ kind: 'cli', source: sdkSource, output }), /missing its server-managed key identity/);
        const keyIdentity = { releaseId, channelCode: 'pink', environment: 'fat', platformCode: 'sud' };
        const originalArchive = await fs.readFile(archive);
        const remote = JSON.parse(payload['package.json']);
        remote.cocosPlatformKey = keyIdentity;
        remote.contributes.builder.platform = 'sud';
        await fs.writeFile(join(unpacked, 'package.json'), JSON.stringify(remote));
        await tar.c({ file: archive, cwd: unpacked, prefix: 'package/', gzip: true }, Object.keys(payload));
        const remoteRecord = { ...record, keyIdentity, sha256: await sha256File(archive), bytes: (await fs.stat(archive)).size };
        const remoteLock = JSON.stringify({ releaseId, platforms: { sud: { commit, sha256: remoteRecord.sha256 } } });
        const remoteSha = digest(remoteLock);
        process.env.COCOS_PLATFORM_RELEASE_LOCK_SHA256 = remoteSha;
        t.mock.method(globalThis, 'fetch', async (url, options) => {
            if (new URL(url).hostname === 'api.github.com') return mockSourceFetch(url, options);
            if (url.href === platformReleaseLockUrl(env.COCOS_NPM_URL, remoteSha).href) return new Response(remoteLock);
            return versionedFetch(url, options, remoteRecord);
        });
        await packSdk({ kind: 'cli', source: sdkSource, output });
        const manifest = JSON.parse(await fs.readFile(join(output, 'cli-sdk.json'), 'utf8'));
        assert.deepEqual(manifest.releaseExtension.protectedPlatforms, [{ name: 'sud', commit, target: host }]);
        assert.equal(manifest.releaseExtension.platformReleaseLockSha256, remoteSha);
        await fs.writeFile(archive, originalArchive);
        const packaged = JSON.parse(await fs.readFile(join(output, prefix, 'package.json'), 'utf8'));
        assert.deepEqual(packaged.cocosPlatformKey, keyIdentity);
        assert.equal(packaged.cocosPlatformAuth, 'pink');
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
    } }), /Platform npm packages do not match the current default-branch HEAD/);
    record.artifactName = '../other.tgz';
    await assert.rejects(preparePlatformNpmFiles({ ...request, releaseLockSha256 }), /Invalid platform npm release record/);
    record.artifactName = record.filename;
    record.sha256 = '0'.repeat(64);
    await assert.rejects(preparePlatformNpmFiles(request), /digest or size mismatch/);
});
