/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { readPolicy } = require('../engine-compatibility');
const { packSdk, REQUIRED, buildEngineSimulator } = require('../pack-sdk');
const { resolveReleaseZipLevel, zipArchive } = require('../utils');
const { hashReleaseZip, writeReleaseInfo } = require('../release-info');
const { validateReleaseEngine, expectedEngineCommit, downloadEngineSdk, sourceIdentity, engineRecordName,
    prepareReleaseEngineArchive, prepareReleaseSource, verifyPinnedExternal, releaseArtifactName } = require('../release-engine-sdk');

const root = path.resolve(__dirname, '../..');
const policy = readPolicy(root);

async function stampSimulator(engine) {
    const { simulatorSourceCommit, writeArtifactManifest } = require('../simulator-artifact');
    const commit = simulatorSourceCommit(engine);
    assert.ok(commit);
    await writeArtifactManifest(path.join(engine, 'bin/simulator'), engine, 'runtime', commit);
    await writeArtifactManifest(path.join(engine, 'native/simulator/Release'), engine, 'native', commit);
}

test('pinned engine parts verify the selected source and native dependency without updating either checkout', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-engine-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'packages/engine');
    const external = path.join(source, 'native/external');
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(source, '.gitignore'), 'native/external/\n');
    fs.writeFileSync(path.join(source, 'package.json'), '{"version":"4.0.0-beta.3"}');
    fs.writeFileSync(path.join(source, 'native/external-config.json'), JSON.stringify({
        from: { type: 'github', owner: 'cocos', name: 'cocos-engine-external', checkout: 'v4.0.0-9' },
    }));
    fs.writeFileSync(path.join(external, 'fixture'), 'test');
    for (const dir of [source, external]) {
        git(dir, 'init', '-q');
        git(dir, 'add', '.');
        git(dir, 'commit', '-qm', 'fixture');
    }
    git(external, 'remote', 'add', 'origin', 'git@github.com:cocos/cocos-engine-external.git');
    const pinnedCommit = git(source, 'rev-parse', 'HEAD');
    const externalCommit = git(external, 'rev-parse', 'HEAD');
    const calls = [];
    const options = { root, source, pinnedCommit, publishing: true, run: async (...args) => calls.push(args) };
    await assert.rejects(prepareReleaseSource({ ...options, pinnedCommit: 'f'.repeat(40) }), /clean source checkout/);
    assert.throws(() => verifyPinnedExternal(root, source), /native\/external at v4\.0\.0-9/);
    // A clone may only have a local tag. After a fetch the updater preserves this tag
    // even if the upstream tag has moved to another commit.
    git(external, 'tag', '--no-sign', '-a', 'v4.0.0-9', '-m', 'original');
    assert.equal(verifyPinnedExternal(root, source), externalCommit);
    git(external, 'commit', '--allow-empty', '-qm', 'moved tag');
    const moved = git(external, 'rev-parse', 'HEAD');
    git(external, 'tag', '--no-sign', '-a', 'upstream', '-m', 'new target');
    git(external, 'update-ref', 'refs/cocos/repo-tags/v4.0.0-9', 'refs/tags/upstream');
    assert.equal(verifyPinnedExternal(root, source), moved);
    assert.throws(() => verifyPinnedExternal(root, source, externalCommit), /native\/external changed during release/);
    git(external, 'checkout', '--detach', externalCommit);
    assert.throws(() => verifyPinnedExternal(root, source), /native\/external at v4\.0\.0-9/);
    git(external, 'update-ref', 'refs/cocos/repo-tags/v4.0.0-9', externalCommit);
    verifyPinnedExternal(root, source);
    assert.equal((await prepareReleaseSource(options)).commitId, pinnedCommit);
    fs.writeFileSync(path.join(external, 'fixture'), 'edited');
    assert.throws(() => verifyPinnedExternal(root, source), /Local changes/);
    assert.equal(fs.readFileSync(path.join(external, 'fixture'), 'utf8'), 'edited');
    assert.equal(git(external, 'rev-parse', 'HEAD'), externalCommit);
    assert.equal(git(source, 'rev-parse', 'HEAD'), pinnedCommit);
    assert.deepEqual(calls, []);
    await prepareReleaseSource({ ...options, pinnedCommit: undefined });
    assert.deepEqual(calls, [['npm', ['run', 'update:repos', '--', '--verify-engine-external'], { cwd: root }]]);
});

test('both simulator builds receive the selected custom engine path as a single argument', async t => {
    const cli = fs.mkdtempSync(path.join(os.tmpdir(), 'simulator-release-'));
    t.after(() => fs.rmSync(cli, { recursive: true, force: true }));
    fs.writeFileSync(path.join(cli, 'config.local.json'), JSON.stringify({ enginePath: 'my custom engine' }));
    const calls = [];
    await buildEngineSimulator(require('../engine-path').resolveEnginePath(cli), async (command, args, options) => {
        assert.equal(command, process.execPath);
        assert.equal(options.shell, false);
        assert.deepEqual(args.slice(1), ['--enginePath', path.join(cli, 'my custom engine')]);
        calls.push(path.basename(args[0]));
    });
    assert.deepEqual(calls, ['build-simulator-runtime.js', 'build-simulator.js']);
});

test('release resolves the current target of annotated and moved engine tags', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-engine-ref-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init');
    git('commit', '--allow-empty', '--no-gpg-sign', '-m', 'first');
    const first = git('rev-parse', 'HEAD');
    const version = '4.0.0-beta.3';
    git('tag', '--no-sign', '-a', 'v' + version, '-m', 'annotated');
    assert.equal(expectedEngineCommit(root, version, undefined, dir), first);
    git('commit', '--allow-empty', '--no-gpg-sign', '-m', 'fix');
    git('tag', '-f', 'v' + version);
    assert.equal(expectedEngineCommit(root, version, undefined, dir), git('rev-parse', 'HEAD'));
    assert.equal(expectedEngineCommit(root, version, first, 'unused'), first);
    assert.throws(() => expectedEngineCommit(root, version, 'main'), /40-character/);
});

test('release checks local compatibility and SDK identities before validating payload files', { skip: !['win32', 'darwin'].includes(process.platform) }, async t => {
    const work = fs.mkdtempSync(path.join(root, '.release-test-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const source = path.join(work, 'source');
    const sdk = path.join(work, 'local sdk');
    const receipt = path.join(work, 'selection record.json');
    const publishDir = path.join(work, 'publish');
    for (const file of [...REQUIRED.engine, ...policy.requiredFiles.source]) {
        fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
        fs.writeFileSync(path.join(source, file), '{}');
    }
    const version = '4.0.0-beta.3';
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'engine', version }));
    require('./engine-output-fixture.cjs')(source, version);
    const commitId = 'a'.repeat(40);
    const check = (pattern, { expectedCommit = commitId, withReceipt = false } = {}) => {
        const result = spawnSync(process.execPath, [path.join(root, 'node_modules/gulp/bin/gulp.js'), 'release',
            '--gulpfile', 'workflow/release.js', '--nodejs', '--zip', '--engine-sdk', path.relative(root, sdk),
            '--publish-dir', publishDir, ...(expectedCommit ? ['--engine-commit', expectedCommit] : []),
            ...(withReceipt ? ['--engine-sdk-receipt', path.relative(root, receipt)] : [])],
        { cwd: root, encoding: 'utf8', env: { ...process.env, INIT_CWD: root, GIT_ALLOW_PROTOCOL: '' }, timeout: 30000 });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        const log = result.stdout + result.stderr;
        assert.match(log, pattern);
        assert.equal(fs.existsSync(publishDir), false);
    };
    await packSdk({ kind: 'engine', source, output: sdk });
    const file = path.join(sdk, 'engine-sdk.json');
    const stampCommit = () => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), commitId }));
    stampCommit();
    const manifest = JSON.parse(fs.readFileSync(file));
    const packageFile = path.join(sdk, 'package.json');
    const packageJson = fs.readFileSync(packageFile);
    const unsupportedVersion = '4.0.0-alpha.31';
    fs.writeFileSync(packageFile, JSON.stringify({ ...JSON.parse(packageJson), version: unsupportedVersion }));
    fs.writeFileSync(file, JSON.stringify({ ...manifest, engineVersion: unsupportedVersion }));
    check(/\[Engine compatibility\].*4\.0\.0-alpha\.31.*N >= 32/, { expectedCommit: null });
    fs.writeFileSync(packageFile, packageJson);
    fs.writeFileSync(file, JSON.stringify(manifest));

    fs.writeFileSync(receipt, '{}');
    check(/no longer matches the downloaded artifact/, { withReceipt: true });
    // A stale SDK should report its commit even when its payload would also fail validation.
    fs.writeFileSync(path.join(sdk, 'bin/.declarations/cc.d.ts'), '[]');
    const nextCommit = 'b'.repeat(40);
    const mismatch = new RegExp(`expected commit ${nextCommit}, found ${commitId}`);
    check(mismatch, { expectedCommit: nextCommit });
    const action = spawnSync(process.execPath, [path.join(root, '.github/actions/release/release-build.js')], {
        cwd: root, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, GITHUB_WORKSPACE: root, GITHUB_OUTPUT: path.join(work, 'github-output'), PUBLISH_DIR: publishDir,
            NODEJS: 'true', ELECTRON: 'false', UPLOAD: 'false', CREATE_ZIP: 'true', RELEASE_ENGINE_SDK: sdk,
            RELEASE_ENGINE_SDK_RECEIPT: '', RELEASE_ENGINE_COMMIT: nextCommit },
    });
    assert.ifError(action.error);
    assert.equal(action.status, 1);
    assert.match(action.stderr, mismatch);
    assert.equal(fs.existsSync(publishDir), false);
    check(/SDK content SHA256 mismatch: .*cc\.d\.ts/);

    // With a receipt, reject a stale ZIP even when the prepared directory has corrupt payload files.
    const archive = new (require('jszip'))();
    const artifactName = 'engine.zip';
    const writeArchive = async archiveCommit => {
        archive.file('engine-sdk.json', JSON.stringify({ ...manifest, commitId: archiveCommit }));
        const bytes = await archive.generateAsync({ type: 'nodebuffer' });
        fs.writeFileSync(path.join(work, artifactName), bytes);
        fs.writeFileSync(receipt, JSON.stringify({
            version, commitId, platform: manifest.platform, arch: manifest.arch, nodeAbi: manifest.nodeAbi,
            revision: manifest.revision, artifactName, zipSha256: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'),
        }));
    };
    await writeArchive(nextCommit);
    check(new RegExp('expected commit ' + commitId + ', found ' + nextCommit), { withReceipt: true });
    await writeArchive(commitId);
    check(/SDK content SHA256 mismatch: .*cc\.d\.ts/, { withReceipt: true });

    fs.rmSync(sdk, { recursive: true });
    fs.rmSync(path.join(source, 'native/simulator/Release'), { recursive: true });
    await packSdk({ kind: 'engine', source, output: sdk });
    stampCommit();
    check(/Missing Engine SDK build artifact: native\/simulator/);
    // Adding loose files after packing cannot repair a manifest that omits the simulator.
    require('./engine-output-fixture.cjs')(sdk, version);
    check(/Missing Engine SDK manifest entry: native\/simulator/);
});

test('release Engine downloads require HTTPS or certificate-verified FTPS', async t => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-mirror-'));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const identity = { version: '4.0.0-beta.3', commitId: 'a'.repeat(40), platform: process.platform,
        arch: process.arch, nodeAbi: process.versions.modules };
    const fetcher = () => assert.fail('Unexpected download request');
    const { Client } = require('basic-ftp');
    const access = t.mock.method(Client.prototype, 'access', async () => {});
    await assert.rejects(downloadEngineSdk({ root, identity, tempDir, downloadBase: 'ftp://mirror.example/', fetcher }), /HTTPS or FTPS/);
    assert.equal(access.mock.callCount(), 0);
    assert.equal(await downloadEngineSdk({ root, identity, tempDir, downloadBase: '', fetcher }), undefined);

    const requests = [];
    await assert.rejects(downloadEngineSdk({ root, identity, tempDir, downloadBase: 'https://mirror.example/',
        fetcher: async (url, options) => {
            assert.equal(options.redirect, 'manual');
            requests.push(url.href);
            return new Response(null, { status: 302, headers: { location: 'http://mirror.example/record.json' } });
        } }), /redirect must use HTTPS/);
    assert.equal(requests.length, 1);

    t.mock.method(Client.prototype, 'downloadTo', async () => { throw Object.assign(new Error('missing'), { code: 550 }); });
    t.mock.method(Client.prototype, 'list', async () => []);
    assert.equal(await downloadEngineSdk({ root, identity, tempDir, downloadBase: 'ftps://mirror.example/', fetcher }), undefined);
    assert.deepEqual(access.mock.calls[0].arguments, [{ host: 'mirror.example', port: 21, secure: true,
        secureOptions: { rejectUnauthorized: true } }]);
});

test('release verifies the downloaded ZIP digest, manifest and host, and records its provenance', { skip: !['win32', 'darwin'].includes(process.platform) }, async t => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'release-engine-test-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const engine = path.join(work, 'source');
    for (const file of [...REQUIRED.engine, ...policy.requiredFiles.source]) {
        const destination = path.join(engine, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, '{}');
    }
    const git = (...args) => execFileSync('git', args, { cwd: engine, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init');
    require('./engine-output-fixture.cjs')(engine, '4.0.0-beta.3');
    fs.writeFileSync(path.join(engine, 'build-min.cjs'),
        "require('fs').mkdirSync('bin/dev/cc-min', {recursive:true}); require('fs').writeFileSync('bin/dev/cc-min/min.js', 'minified');");
    fs.writeFileSync(path.join(engine, 'package.json'), JSON.stringify({ name: 'engine', version: '4.0.0-beta.3', scripts: { 'build:min': 'node build-min.cjs' } }));
    fs.writeFileSync(path.join(engine, '.gitignore'), 'native/simulator/Release/\nbin/simulator/\n');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'Engine fixture');
    const commitId = git('rev-parse', 'HEAD');
    await stampSimulator(engine);
    const sdk = path.join(work, 'sdk');
    const packed = await packSdk({ kind: 'engine', source: engine, output: sdk,
        build: true, compiledInThisRun: true, skipSimulator: true });
    // A clean Git checkout can still contain stale ignored loader files.
    const raw = path.join(work, 'unverified');
    await packSdk({ kind: 'engine', source: engine, output: raw, build: false });
    const rawIdentity = await validateReleaseEngine(root, raw);
    assert.equal(rawIdentity.commitId, commitId);
    await assert.rejects(prepareReleaseEngineArchive({ root, source: raw, receipt: rawIdentity, publishDir: work }), /build provenance/);
    const repacked = path.join(work, 'repacked');
    await packSdk({ kind: 'engine', source: raw, output: repacked, build: false });
    await assert.rejects(validateReleaseEngine(root, repacked, undefined, { requireClean: true }), /build provenance/);
    const incompleteMarker = path.join(sdk, '.sdk-incomplete');
    const descriptor = await require('../sdk-matrix').describeArtifact(sdk, 'engine');
    fs.writeFileSync(incompleteMarker, 'Packing in progress');
    await assert.rejects(validateReleaseEngine(root, sdk), /Incomplete SDK.*sdk-incomplete/);
    await assert.rejects(prepareReleaseEngineArchive({ root, source: sdk, receipt: descriptor, publishDir: work }), /Incomplete SDK/);
    await assert.rejects(packSdk({ kind: 'engine', source: sdk, output: path.join(work, 'repack') }), /Incomplete SDK/);
    await assert.rejects(require('../sdk-matrix').materialize(descriptor, 'engine', path.join(work, 'cache'), path.join(work, 'copy')), /Incomplete SDK/);
    assert(!fs.readdirSync(work).some(name => name.endsWith('.zip')));
    fs.unlinkSync(incompleteMarker);
    const declaration = path.join(sdk, 'bin/.declarations/cc.d.ts');
    const originalDeclaration = fs.readFileSync(declaration);
    fs.writeFileSync(declaration, '[]');
    await assert.rejects(validateReleaseEngine(root, sdk), /SHA256 mismatch: .*cc\.d\.ts/);
    fs.writeFileSync(declaration, originalDeclaration);
    const archive = await zipArchive(sdk, path.join(work, 'sdk.zip'), { includeRoot: false });
    const payload = fs.readFileSync(archive);
    const platform = { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules };
    const identity = { ...platform, version: packed.version, commitId };
    const released = { name: releaseArtifactName(identity, '26112712', 'target-0-engine-0', commitId),
        digest: 'sha256:' + crypto.createHash('sha256').update(payload).digest('hex') };
    const receipt = { ...identity, revision: packed.revision, artifactName: released.name, zipSha256: released.digest };
    const downloadBase = 'https://mirror.example/cdn/';
    const base = downloadBase + 'pink/engine-sdk/';
    const key = engineRecordName(identity);
    assert(key.includes(commitId));
    const objects = new Map();
    const fetcher = async (url, options) => {
        assert.equal(options.headers, undefined);
        assert(url.href.startsWith(base));
        return objects.get(url.href)?.() ?? new Response(null, { status: 404 });
    };
    const args = { root, identity, downloadBase, tempDir: work, fetcher };
    const checks = [];
    const beforeRebuild = async value => checks.push(value);
    assert.equal(await downloadEngineSdk({ ...args, beforeRebuild }), undefined);
    assert.deepEqual(checks, [identity]);
    objects.set(base + key, () => Response.json(receipt));
    assert.equal(await downloadEngineSdk({ ...args, beforeRebuild }), undefined);
    assert.deepEqual(checks, [identity, identity]);
    objects.set(base + released.name, () => new Response(payload));
    // Local read failures must not be masked by an origin conflict during the rebuild check.
    const read = fs.createReadStream;
    const busy = Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    const verifyBusy = async (name = 'cc.d.ts') => {
        await assert.rejects(downloadEngineSdk({ ...args, fallbackOnInvalid: true, beforeRebuild }), error => {
            assert.equal(error.cause, busy);
            assert.equal(error.code, 'EBUSY');
            assert.match(error.message, /Cannot read SDK file .*EBUSY.*resource busy or locked/);
            assert.ok(error.message.includes(name));
            return true;
        });
        assert.deepEqual(checks, [identity, identity]);
    };
    const readFile = fs.promises.readFile;
    const recordRead = t.mock.method(fs.promises, 'readFile', async (file, ...options) => {
        if (path.basename(file) === key) throw busy;
        return readFile(file, ...options);
    });
    try { await verifyBusy(key); } finally { recordRead.mock.restore(); }
    const zipRead = t.mock.method(require('fs-extra'), 'createReadStream', () => { throw busy; });
    try { await verifyBusy(released.name); } finally { zipRead.mock.restore(); }
    const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    const mkdir = fs.promises.mkdir;
    const createSnapshot = t.mock.method(fs.promises, 'mkdir', async (dir, ...options) => {
        if (path.basename(dir) === 'engine') throw full;
        return mkdir(dir, ...options);
    });
    try {
        await assert.rejects(downloadEngineSdk({ ...args, fallbackOnInvalid: true, beforeRebuild }), error => error === full);
        assert.deepEqual(checks, [identity, identity]);
    } finally {
        createSnapshot.mock.restore();
    }
    const stream = t.mock.method(fs, 'createReadStream', (file, ...options) => {
        if (path.basename(file) === 'cc.d.ts') return require('node:stream').Readable.from([Promise.reject(busy)]);
        return read(file, ...options);
    });
    try {
        await verifyBusy();
        const remove = t.mock.method(fs.promises, 'rm', async () => { throw new Error('archive still locked'); });
        const warn = t.mock.method(console, 'warn', () => {});
        try {
            await verifyBusy();
            assert.match(warn.mock.calls[0].arguments.join(' '), /archive still locked/);
        } finally {
            remove.mock.restore();
            warn.mock.restore();
        }
    } finally {
        stream.mock.restore();
    }
    const manifestFile = path.join(sdk, 'engine-sdk.json');
    const originalManifest = fs.readFileSync(manifestFile);
    const unstamped = JSON.parse(originalManifest);
    delete unstamped.buildProvenance;
    fs.writeFileSync(manifestFile, JSON.stringify(unstamped));
    await assert.rejects(validateReleaseEngine(root, sdk, undefined, { requireClean: true }), /build provenance/);
    const legacyZip = fs.readFileSync(await zipArchive(sdk, path.join(work, 'legacy.zip'), { includeRoot: false }));
    objects.set(base + key, () => Response.json({ ...receipt, zipSha256: 'sha256:' + crypto.createHash('sha256').update(legacyZip).digest('hex') }));
    objects.set(base + released.name, () => new Response(legacyZip));
    const legacyArchive = await downloadEngineSdk(args);
    fs.rmSync(legacyArchive.workspace, { recursive: true });
    const legacyReceipt = { ...receipt, artifactName: 'legacy.zip',
        zipSha256: 'sha256:' + crypto.createHash('sha256').update(legacyZip).digest('hex') };
    const legacyInput = { root, receiptPath: path.join(work, 'legacy-receipt.json'), receipt: legacyReceipt };
    await assert.rejects(prepareReleaseEngineArchive(legacyInput), /build provenance/);
    const localArchive = await prepareReleaseEngineArchive({ ...legacyInput, localOnly: true });
    t.after(() => fs.rmSync(localArchive.workspace, { recursive: true, force: true }));
    assert.deepEqual(localArchive.receipt, legacyReceipt);
    assert.deepEqual(fs.readFileSync(localArchive.file), legacyZip);
    await assert.rejects(prepareReleaseEngineArchive({ ...legacyInput, localOnly: true,
        receipt: { ...legacyReceipt, zipSha256: 'sha256:' + '0'.repeat(64) } }), /SHA-256 mismatch/);
    const unverifiedZip = path.join(work, 'unverified.zip');
    await zipArchive(raw, unverifiedZip, { includeRoot: false });
    const { sha256: unverifiedDigest } = await hashReleaseZip(unverifiedZip);
    await assert.rejects(prepareReleaseEngineArchive({ ...legacyInput, localOnly: true,
        receipt: { ...rawIdentity, artifactName: 'unverified.zip', zipSha256: 'sha256:' + unverifiedDigest } }), /build provenance/);
    for (const relative of ['native/external/CMakeLists.txt', ...(process.platform === 'darwin'
        ? ['scripts/native-pack-tool/xcode/package.json', 'scripts/native-pack-tool/xcode/index.js'] : [])]) {
        const missing = JSON.parse(originalManifest);
        missing.files = missing.files.filter(entry => entry.path !== relative);
        missing.revision = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(missing.files)).digest('hex');
        fs.writeFileSync(manifestFile, JSON.stringify(missing));
        await assert.rejects(validateReleaseEngine(root, sdk), /Missing Engine SDK manifest entry/);
        await assert.rejects(prepareReleaseEngineArchive({ root, source: sdk, receipt: { ...receipt, revision: missing.revision }, publishDir: work }),
            /Missing Engine SDK manifest entry/);
    }
    fs.writeFileSync(manifestFile, originalManifest);
    // Model an older SDK that legitimately recorded private files, including their correct hashes.
    for (const relative of ['node_modules/sample/.npmrc', '.env', 'nested/.ENV.local']) {
        const legacy = JSON.parse(originalManifest);
        const privateFile = path.join(sdk, relative);
        fs.mkdirSync(path.dirname(privateFile), { recursive: true });
        fs.writeFileSync(privateFile, 'dummy');
        legacy.files.push({ path: relative, bytes: 5, mode: fs.statSync(privateFile).mode & 0o777,
            sha256: crypto.createHash('sha256').update('dummy').digest('hex') });
        legacy.revision = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(legacy.files)).digest('hex');
        fs.writeFileSync(manifestFile, JSON.stringify(legacy));
        const selected = { ...receipt, revision: legacy.revision };
        await assert.rejects(validateReleaseEngine(root, sdk), /Private configuration in Engine SDK/);
        if (relative.endsWith('.npmrc')) {
            await assert.rejects(prepareReleaseEngineArchive({ root, source: sdk, receipt: selected, publishDir: work }),
                /Private configuration in Engine SDK/);
            const bytes = fs.readFileSync(await zipArchive(sdk, path.join(work, 'private.zip'), { includeRoot: false }));
            selected.zipSha256 = 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
            objects.set(base + key, () => Response.json(selected));
            objects.set(base + released.name, () => new Response(bytes));
            await assert.rejects(downloadEngineSdk(args), /Private configuration in Engine SDK/);
        }
        fs.unlinkSync(privateFile);
    }
    // A valid digest does not make a truncated build output usable.
    for (const relative of ['bin/.cache/dev-cli/web/loader.js', 'bin/.declarations/cc.d.ts']) {
        const damaged = JSON.parse(originalManifest);
        const file = path.join(sdk, relative);
        const original = fs.readFileSync(file);
        fs.writeFileSync(file, '');
        Object.assign(damaged.files.find(entry => entry.path === relative),
            { bytes: 0, sha256: crypto.createHash('sha256').digest('hex') });
        damaged.revision = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(damaged.files)).digest('hex');
        fs.writeFileSync(manifestFile, JSON.stringify(damaged));
        await assert.rejects(validateReleaseEngine(root, sdk, undefined, { strict: true }), /Missing Engine SDK build artifact/);
        await assert.rejects(prepareReleaseEngineArchive({ root, source: sdk, receipt: { ...receipt, revision: damaged.revision }, publishDir: work }),
            /Missing Engine SDK build artifact/);
        fs.writeFileSync(file, original);
    }
    const incomplete = JSON.parse(originalManifest);
    incomplete.files = incomplete.files.filter(entry => !entry.path.startsWith('native/simulator/Release/'));
    incomplete.revision = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(incomplete.files)).digest('hex');
    fs.writeFileSync(manifestFile, JSON.stringify(incomplete));
    const loose = fs.readFileSync(await zipArchive(sdk, path.join(work, 'loose.zip'), { includeRoot: false }));
    const incompleteReceipt = { ...receipt, revision: incomplete.revision,
        zipSha256: 'sha256:' + crypto.createHash('sha256').update(loose).digest('hex') };
    objects.set(base + key, () => Response.json(incompleteReceipt));
    objects.set(base + released.name, () => new Response(loose));
    await assert.rejects(downloadEngineSdk(args), /Missing Engine SDK manifest entry: native\/simulator/);
    assert.equal(await downloadEngineSdk({ ...args, fallbackOnInvalid: true }), undefined);
    await assert.rejects(downloadEngineSdk({ ...args, fallbackOnInvalid: true, fetcher: async () => new Response(null, { status: 403 }) }), /403/);
    fs.writeFileSync(manifestFile, originalManifest);
    // The ZIP hash can be correct even when the archive contains files outside the SDK manifest.
    const withExtra = await require('jszip').loadAsync(payload);
    withExtra.file('bin/.unlisted.js', 'unexpected');
    const extraBytes = await withExtra.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    const extraReceipt = { ...receipt, zipSha256: 'sha256:' + crypto.createHash('sha256').update(extraBytes).digest('hex') };
    objects.set(base + key, () => Response.json(extraReceipt));
    objects.set(base + released.name, () => new Response(extraBytes));
    await assert.rejects(downloadEngineSdk(args), /Unexpected SDK archive entry: bin\/\.unlisted.js/);
    fs.writeFileSync(path.join(work, released.name), extraBytes);
    await assert.rejects(prepareReleaseEngineArchive({ root, receiptPath: path.join(work, key), receipt: extraReceipt }),
        /Unexpected SDK archive entry: bin\/\.unlisted.js/);
    objects.set(base + key, () => Response.json(receipt));
    objects.set(base + released.name, () => new Response(payload));
    const downloaded = await downloadEngineSdk(args);
    assert.deepEqual(downloaded.receipt, { ...receipt, downloadSource: 'cdn' });
    const sdkPath = downloaded.snapshot;
    const receiptPath = path.join(downloaded.workspace, key);
    assert.equal(await downloadEngineSdk({ ...args, identity: { ...identity, commitId: 'b'.repeat(40) } }), undefined);
    objects.set(base + key, () => Response.json({ ...receipt, commitId: 'b'.repeat(40) }));
    objects.set(base + released.name, () => assert.fail('A stale CDN record must not download its ZIP'));
    await assert.rejects(downloadEngineSdk(args), /Invalid Engine SDK CDN record/);
    assert.equal(await downloadEngineSdk({ ...args, fallbackOnInvalid: true }), undefined);
    objects.set(base + key, () => Response.json(receipt));
    // A ZIP can have a valid recorded digest and still contain an older SDK than the receipt describes.
    const staleCommit = 'b'.repeat(40);
    const staleZip = await require('jszip').loadAsync(payload);
    staleZip.file('engine-sdk.json', JSON.stringify({ ...JSON.parse(originalManifest), commitId: staleCommit }));
    staleZip.remove('package.json');
    const staleBytes = await staleZip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    fs.writeFileSync(path.join(work, released.name), staleBytes);
    await assert.rejects(prepareReleaseEngineArchive({ root, receiptPath: path.join(work, key), receipt: {
        ...receipt, zipSha256: 'sha256:' + crypto.createHash('sha256').update(staleBytes).digest('hex'),
    } }), new RegExp(`expected commit ${commitId}, found ${staleCommit}`));
    objects.set(base + released.name, () => new Response('corrupted'));
    await assert.rejects(downloadEngineSdk(args), /ZIP SHA-256 mismatch/);
    objects.set(base + released.name, () => new Response(null, { status: 503 }));
    await assert.rejects(downloadEngineSdk(args), /503/);
    if (process.platform === 'darwin') {
        const executable = path.join(sdk, 'native/simulator/Release', require('../build-simulator').platformArtifacts.darwin.entry);
        fs.chmodSync(executable, 0o644);
        await assert.rejects(validateReleaseEngine(root, sdk), /not executable/);
        fs.chmodSync(executable, 0o755);
        fs.chmodSync(declaration, fs.statSync(declaration).mode ^ 0o100);
        await assert.rejects(validateReleaseEngine(root, sdk), /permissions mismatch/);
    }
    const original = await prepareReleaseEngineArchive({ receiptPath, receipt });
    t.after(() => fs.rmSync(original.workspace, { recursive: true, force: true }));
    assert.deepEqual(fs.readFileSync(path.join(original.snapshot, 'bin/.declarations/cc.d.ts')), originalDeclaration);
    await assert.rejects(prepareReleaseEngineArchive({ receiptPath, receipt: { ...receipt, revision: 'sha256:' + '0'.repeat(64) } }),
        /ZIP does not match/);
    assert.notEqual(original.file, path.join(path.dirname(receiptPath), receipt.artifactName));
    const nodeDir = path.join(work, 'node-release');
    const bundledEngine = path.join(nodeDir, 'packages', 'engine');
    fs.mkdirSync(path.dirname(bundledEngine), { recursive: true });
    await require('../release-engine-sdk').stageReleaseEngine({ archive: original, destination: bundledEngine });
    const bundled = require('../engine-path').resolveEngineSelection(nodeDir);
    assert.equal(bundled.source, 'default');
    assert.equal(bundled.revision, receipt.revision);
    assert(fs.existsSync(path.join(bundled.path, 'bin/.cache/dev-cli/web/loader.js')));
    assert.equal(path.basename(original.file), released.name);
    assert.deepEqual(fs.readFileSync(original.file), payload);
    await assert.rejects(prepareReleaseEngineArchive({ receiptPath, receipt: { ...receipt, zipSha256: 'sha256:' + '0'.repeat(64) } }), /SHA-256 mismatch/);
    await assert.rejects(prepareReleaseEngineArchive({ receiptPath, receipt: { ...receipt, artifactName: '../elsewhere.zip' } }), /filename/);
    await assert.rejects(prepareReleaseEngineArchive({ receiptPath, receipt: { ...receipt, artifactName: 'missing.zip' } }), /ENOENT/);
    // An extracted SDK can have local runtime caches. Rebuild its ZIP from the manifest.
    fs.writeFileSync(path.join(sdkPath, 'untracked-cache.txt'), 'cache');
    const standalone = await prepareReleaseEngineArchive({ root, source: sdkPath, receipt, publishDir: work });
    assert.equal(standalone.receipt.revision, receipt.revision);
    assert.equal(standalone.receipt.zipSha256, 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(standalone.file)).digest('hex'));
    const fromSource = await prepareReleaseEngineArchive({ root, source: engine, publishDir: work });
    assert.equal(fromSource.receipt.commitId, commitId);
    assert.equal(fromSource.receipt.artifactName, path.basename(fromSource.file));
    assert.match(fromSource.receipt.zipSha256, /^sha256:[a-f0-9]{64}$/);
    // First release uploads a ZIP and its record. The next one consumes those exact bytes.
    const { uploadReleaseArchives } = require('../release-ftp');
    const ftp = {
        async access() {}, async ensureDir(dir) { assert.equal(dir, '/cdn/pink/engine-sdk/'); },
        async list() { return []; }, async send(command) {
            if (command.startsWith('HASH ')) throw Object.assign(new Error('unsupported'), { code: 502 });
        },
        async downloadTo(output, name) { output.end(Buffer.from(await objects.get(base + name)().arrayBuffer())); },
        async removeEmptyDir() {}, close() {},
        async uploadFrom(file, tmp) {
            const bytes = typeof file === 'string' ? fs.readFileSync(file) : await require('node:stream/consumers').buffer(file);
            objects.set(base + tmp, () => new Response(bytes));
        },
        async rename(tmp, name) { objects.set(base + name, objects.get(base + tmp)); objects.delete(base + tmp); },
    };
    objects.clear();
    await uploadReleaseArchives(fromSource, [], {
        DOWNLOAD_BASE_URL: downloadBase, ORG_UPLOAD_URL: 'example.invalid', ORG_FTP_USER: 'test', ORG_FTP_PASS: 'test',
    }, ftp);
    assert.deepEqual([...objects.keys()], [base + fromSource.receipt.artifactName, base + key]);
    const reused = await downloadEngineSdk(args);
    assert.equal(reused.receipt.revision, fromSource.receipt.revision);
    assert.deepEqual(fs.readFileSync(reused.file), fs.readFileSync(fromSource.file));
    // A prepacked SDK must not bypass the clean-checkout gate, even with the expected HEAD.
    fs.writeFileSync(path.join(engine, 'bin/.declarations/cc.d.ts'), 'uncommitted');
    const dirty = path.join(work, 'dirty-sdk');
    await packSdk({ kind: 'engine', source: engine, output: dirty });
    const local = await validateReleaseEngine(root, dirty);
    assert.equal(local.commitId, commitId);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dirty, 'engine-sdk.json'))).sourceDirty, true);
    await assert.rejects(prepareReleaseEngineArchive({ root, source: dirty, receipt: local, publishDir: work }), /uncommitted changes/);
    fs.writeFileSync(path.join(engine, 'bin/.declarations/cc.d.ts'), originalDeclaration);
    fs.rmSync(path.join(engine, 'native/simulator/Release'), { recursive: true });
    const before = fs.readdirSync(work);
    await assert.rejects(prepareReleaseEngineArchive({ root, source: engine, publishDir: work }), /Missing Engine SDK build artifact: native\/simulator/);
    assert.deepEqual(fs.readdirSync(work), before, 'an incomplete SDK must not produce a ZIP');
    const infoDir = path.join(work, 'cli-release');
    fs.mkdirSync(infoDir);
    fs.writeFileSync(path.join(infoDir, 'package.json'), JSON.stringify({ name: 'cocos-cli', displayName: 'Cocos CLI', version: '0.2.0',
        engines: { pink: '>=0.0.2.3', vscode: '>=1.107.1' } }));
    const { md5, sha256 } = await hashReleaseZip(archive);
    assert.equal(md5, crypto.createHash('md5').update(payload).digest('hex'));
    const suffix = process.platform === 'win32' ? 'win' : 'mac';
    const readInfo = (dir, kind) => JSON.parse(fs.readFileSync(path.join(dir, `${kind}-info-${suffix}.json`)));
    await writeReleaseInfo(infoDir, { type: 'nodejs', receipt, zipSha256: sha256, downloadBase });
    assert.equal(readInfo(infoDir, 'cli').releaseType, 'nodejs');
    assert.equal(readInfo(infoDir, 'cli').download_url, downloadBase + 'CocosSDK/cli-release.zip');
    await writeReleaseInfo(infoDir, { type: 'electron', receipt, zipSha256: sha256, downloadBase });
    assert.deepEqual(readInfo(infoDir, 'engine'), {
        engineVersion: packed.version, commitId, revision: packed.revision, ...platform,
        url: downloadBase + 'pink/engine-sdk/' + released.name, sha256: released.digest.slice(7),
    });
    const cliInfo = readInfo(infoDir, 'cli');
    assert.equal(cliInfo.hash, released.digest);
    assert.equal(cliInfo.download_url, downloadBase + 'pink/cli-sdk/cli-release.zip');
    assert.equal(cliInfo.icon, downloadBase + 'pink/icons/cocos-icon-for-pink.png');
    assert.equal(cliInfo.recommended_engine_version, packed.version);
    assert.equal(cliInfo.version, '0.2.0');
    assert.equal(cliInfo.pink_version, '>=0.0.2.3');
    assert.equal(cliInfo.vscode_version_range, '>=1.107.1');

    const unpackedInfo = path.join(work, 'directory-only-release');
    fs.mkdirSync(unpackedInfo);
    fs.copyFileSync(path.join(infoDir, 'package.json'), path.join(unpackedInfo, 'package.json'));
    await writeReleaseInfo(unpackedInfo, { enginePath: engine, downloadBase });
    assert.deepEqual(readInfo(unpackedInfo, 'engine'), {
        engineVersion: packed.version, commitId, revision: '', ...platform, url: '', sha256: '',
    });
    assert.equal(readInfo(unpackedInfo, 'cli').hash, '');
    assert.equal(readInfo(unpackedInfo, 'cli').download_url, '');
    assert.equal(readInfo(infoDir, 'cli').hash, released.digest);
});

test('CDN reuse requires a clean source checkout and is keyed by the complete commit', t => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-source-'));
    t.after(() => fs.rmSync(source, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: source, stdio: 'pipe' });
    assert.equal(sourceIdentity(source, false), undefined);
    git('init');
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version: '4.0.0-beta.3' }));
    git('add', 'package.json');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'test');
    const identity = sourceIdentity(source, true);
    assert.equal(identity.commitId, git('rev-parse', 'HEAD').toString().trim());
    assert.equal(identity.version, '4.0.0-beta.3');
    fs.writeFileSync(path.join(source, 'extra.ts'), 'modified');
    assert.equal(sourceIdentity(source, false), undefined);
    assert.throws(() => sourceIdentity(source, true), /clean Engine Git checkout/);
});

test('Publish delegates SDK reuse and compilation to release without Actions artifact access', () => {
    const yaml = require('js-yaml');
    const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8'));
    const attempt = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/publish-cli.yml'), 'utf8'));
    assert.deepEqual(Object.keys(workflow.jobs), ['publish']);
    assert.equal(workflow.on.workflow_dispatch.inputs['engine-sdk-artifact-id'], undefined);
    const steps = attempt.jobs.publish.steps;
    assert.equal(steps.some(step => step.id === 'engine-sdk'), false);
    assert.equal(steps.find(step => step.id === 'release').with['engine-sdk'], undefined);
    assert.equal(steps.find(step => step.uses === './.github/actions/setup-env').with['prepare-engine-source'], 'false');
    const releaseAction = yaml.load(fs.readFileSync(path.join(root, '.github/actions/release/action.yml'), 'utf8'));
    assert.equal(releaseAction.inputs['npm-platforms'].default, 'false');
    assert.equal(workflow.on.workflow_dispatch.inputs['npm-platforms'].default, false);
    assert.equal(attempt.on.workflow_call.inputs['npm-platforms'].default, false);
});

test('Publish setup builds Asset DB before engine selection tests when Engine preparation is skipped', () => {
    const yaml = require('js-yaml');
    const action = yaml.load(fs.readFileSync(path.join(root, '.github/actions/setup-env/action.yml'), 'utf8'));
    const steps = action.runs.steps;
    const installIndex = steps.findIndex(step => step.run === 'npm ci');
    const buildIndex = steps.findIndex(step => step.run === 'npm run build:asset-db');
    const testIndex = steps.findIndex(step => step.run?.includes('npm run test:engine-selection'));
    assert.ok(installIndex >= 0 && installIndex < buildIndex && buildIndex < testIndex);
    assert.equal(steps[buildIndex].if, "inputs.prepare-engine-source != 'true'");
});

test('Actions release reports a failed status when Engine SDK selection fails', t => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'release-action-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const output = path.join(work, 'github-output');
    const result = spawnSync(process.execPath, [path.join(root, '.github/actions/release/release-build.js')], {
        cwd: root, encoding: 'utf8', timeout: 20000,
        env: { ...process.env, GITHUB_WORKSPACE: root, GITHUB_OUTPUT: output, PUBLISH_DIR: path.join(work, 'publish'),
            NODEJS: 'true', ELECTRON: 'false', CREATE_ZIP: 'true', UPLOAD: 'false', RELEASE_ENGINE_SDK: path.join(work, 'missing') },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ENOENT/);
    assert.doesNotMatch(result.stderr, /ERR_UNHANDLED_ERROR/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'release_success=false\n');
});

test('release ZIP levels use platform defaults and accept only a single digit', () => {
    assert.equal(resolveReleaseZipLevel(undefined, 'win32'), 5);
    assert.equal(resolveReleaseZipLevel(undefined, 'darwin'), 9);
    for (let level = 0; level <= 9; level++) {
        assert.equal(resolveReleaseZipLevel(String(level), 'win32'), level);
        assert.equal(resolveReleaseZipLevel(String(level), 'darwin'), level);
    }
    for (const input of ['', ' ', '00', '-1', '10', '5.5', '3x', 'NaN']) {
        assert.throws(() => resolveReleaseZipLevel(input), /COCOS_RELEASE_ZIP_LEVEL/);
    }
});

test('Electron release validates source, protects existing outputs and creates ZIPs for uploads', {
    skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-zip-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const source = path.join(work, 'packages/engine');
    const version = '4.0.0-beta.3';
    for (const file of [...REQUIRED.engine, ...policy.requiredFiles.source]) {
        fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
        fs.writeFileSync(path.join(source, file), '{}');
    }
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version, scripts: { 'build:min': 'stub' } }));
    require('./engine-output-fixture.cjs')(source, version);
    fs.writeFileSync(path.join(source, 'native/gulpfile.js'), 'require("gulp");');
    for (const name of ['gulp', 'del', 'which', 'fs-extra', 'gulp-dependency']) {
        const dir = path.join(source, 'node_modules', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0',
            dependencies: name === 'gulp' ? { 'gulp-dependency': '*' } : {} }));
        fs.writeFileSync(path.join(dir, 'index.js'), name === 'gulp' ? 'require("gulp-dependency");' : 'module.exports = {};');
    }
    const git = (...args) => execFileSync('git', args, { cwd: source, stdio: 'pipe' });
    git('init');
    fs.writeFileSync(path.join(source, '.gitignore'), 'native/simulator/Release/\nbin/simulator/\nnative/external/\nnode_modules/\n');
    fs.writeFileSync(path.join(source, 'native/external-config.json'), JSON.stringify({
        from: { type: 'github', owner: 'cocos', name: 'cocos-engine-external', checkout: 'v4.0.0-10' },
    }));
    const external = (...args) => git('-C', 'native/external', ...args);
    external('init');
    external('remote', 'add', 'origin', 'https://github.com/cocos/cocos-engine-external.git');
    external('add', '.');
    external('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'external');
    external('tag', '--no-sign', 'v4.0.0-10');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'test');
    git('tag', '--no-sign', version);
    await stampSimulator(source);
    // Run the real Gulp pipeline and ZIP writer, substituting only network and build prerequisites.
    const run = (output, mode = 'zip', githubActions = 'false', sdk = '') => spawnSync(process.execPath, ['-e', `
        const [source, publishDir, mode, sdk] = process.argv.slice(1);
        // The branch lookup is covered with a local Git remote. Keep this pipeline offline.
        let versionReads = 0;
        require('./workflow/release-version').mainReleaseVersion = () => {
            if (++versionReads > 1) throw Error('Release targets must share one version lookup');
            return mode === 'both' ? '0.2.0-beta.12' : undefined;
        };
        if (mode === 'mixed' || mode === 'sdk-platforms') process.env.COCOS_RELEASE_ZIP_LEVEL = '3';
        else delete process.env.COCOS_RELEASE_ZIP_LEVEL;
        require('./workflow/engine-path').resolveEnginePath = () => source;
        const fsExtra = require('fs-extra');
        const remove = fsExtra.remove;
        const compiler = require('node:path').resolve('packages/engine-compiler/dist');
        fsExtra.remove = (file, ...args) => file === compiler ? Promise.resolve() : remove(file, ...args);
        require('./workflow/utils').runTscCommand = () => {};
        const sourceSteps = [];
        require('./workflow/utils').runCommand = async (cmd, args, options) => {
            if (mode.startsWith('prepared') && args.includes('update:repos')) throw Error('Unexpected checkout of the default Engine tag');
            if (mode === 'prepared-offline' && args.includes('install:engine')) throw Error('Unexpected engine install during offline packaging');
            if (args.includes('install:engine')) sourceSteps.push('install');
            if (args.some(arg => arg.endsWith('compiler-engine.js')) && args.includes('--force') && args.includes(source)) sourceSteps.push('compile');
            if (args.includes('build:min') && options.cwd === source) sourceSteps.push('min');
            if (args.includes('--skip-engine')) {
                const input = args[args.indexOf('--engine-path') + 1];
                if (input === sdk || (mode.startsWith('prepared') && require('node:fs').existsSync(require('node:path').join(input, 'engine-sdk.json')))) {
                    sourceSteps.push('setup-cli');
                }
            }
            if (args.includes('setup:dev')) {
                if (options.env.COCOS_STRICT_TOOL_DOWNLOADS !== 'true' || options.env.MINIMAL_DOWNLOAD_TOOLS !== 'false') {
                    throw Error('Release must prepare the full tool set in strict mode');
                }
                if (mode === 'broken-tools') {
                    const { ToolDownloader } = require('./workflow/download-tools');
                    const downloader = new ToolDownloader();
                    const path = require('node:path');
                    Object.assign(downloader, {
                        toolsDir: path.join(publishDir, 'tools'), tempDir: path.join(publishDir, '.temp'),
                        checkExtractTools: () => true, processTool: async () => ({ success: false }),
                    });
                    process.env.COCOS_STRICT_TOOL_DOWNLOADS = options.env.COCOS_STRICT_TOOL_DOWNLOADS;
                    await downloader.run();
                }
            }
            if (!args.includes('--production')) return;
            const fs = require('node:fs'), path = require('node:path');
            if (mode === 'partial-build') {
                if (path.basename(options.cwd).startsWith('cocos-cli-')) throw Error('Node.js target failed');
                await new Promise(resolve => setTimeout(resolve, 100));
                const staging = fs.readdirSync(publishDir).find(name => name.startsWith('.engine-zip-'));
                if (!staging || !fs.existsSync(path.join(publishDir, staging, 'engine', 'engine-sdk.json'))) {
                    throw Error('Engine snapshot was removed before Electron finished');
                }
                console.log('Electron continued using the verified snapshot');
            }
            fs.cpSync(path.dirname(require.resolve('semver/package.json')), path.join(options.cwd, 'node_modules/semver'), { recursive: true });
            for (const name of ['.npmrc', 'node_modules/example/.env', 'node_modules/example/.env.local', 'node_modules/example/.npmrc']) {
                const file = path.join(options.cwd, name);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, 'private');
            }
        };
        require('./workflow/materialize-asset-db-workspace').materializeAssetDbWorkspace = async () => {};
        const releaseFiles = require('./workflow/release-files');
        if (sdk) {
            const engineSdk = require('./workflow/release-engine-sdk');
            if (mode.startsWith('prepared')) {
                // Resolve the SDK tag locally and use the fixture's packages/engine as the managed checkout.
                const { expectedEngineCommit, prepareReleaseSource } = engineSdk;
                engineSdk.expectedEngineCommit = (root, version, pin) => expectedEngineCommit(root, version, pin, source);
                engineSdk.prepareReleaseSource = options => prepareReleaseSource({ ...options, root: require('node:path').resolve(source, '../..') });
                engineSdk.downloadEngineSdk = async () => { throw Error('Unexpected CDN request for a selected SDK'); };
            } else {
                engineSdk.downloadEngineSdk = async ({ root }) => ({
                    snapshot: sdk, receipt: await engineSdk.validateReleaseEngine(root, sdk),
                });
            }
            releaseFiles.withTemporaryCcDeclaration = async (_, build) => build();
        }
        releaseFiles.collectReleaseFiles = async () => ({ files: ['package.json', 'package-lock.json', 'dist/scene-runtime/manifest.json',
            'engine-compatibility.json', 'engine-parts.json', 'packages/cc-module/package.json', 'packages/cc-module/cc.d.ts',
            'packages/cocos-cli-types/cc.d.ts', 'packages/cocos-cli-types/cc.editor.d.ts', 'dist/cli.js', 'dist/core/engine/selection.js',
            'workflow/engine-compatibility.js', 'workflow/engine-path.js', 'workflow/engine-parts.js'] });
        releaseFiles.copyReleaseFile = async (src, dest, relative) => {
            const fs = require('node:fs');
            if (relative === 'package.json' || relative === 'engine-compatibility.json' || relative === 'engine-parts.json' || relative.startsWith('workflow/')) fs.copyFileSync(src, dest);
            else if (relative === 'package-lock.json') fs.writeFileSync(dest, '{"packages":{"":{}}}');
            else if (relative.endsWith('selection.js')) fs.writeFileSync(dest, mode === 'broken-selection' ? 'module.exports = {}'
                : "exports.selectEnginePath = explicitPath => require('../../../workflow/engine-path').resolveEngineSelection(process.cwd(), { explicitPath });");
            else fs.writeFileSync(dest, '{}');
        };
        let componentsZip;
        const componentRelease = require('./workflow/release-cli-components');
        if (mode === 'parts-cleanup-fails') {
            const fs = require('node:fs/promises');
            const rm = fs.rm;
            fs.rm = async (file, options) => {
                if (require('node:path').basename(file).startsWith('.engine-parts-')) {
                    throw Object.assign(Error('Engine staging directory busy'), { code: 'EBUSY' });
                }
                return rm(file, options);
            };
        }
        const packParts = componentRelease.packReleaseEngineParts;
        componentRelease.packReleaseEngineParts = async options => {
            const assert = require('node:assert/strict');
            if (sdk && mode !== 'prepared-legacy') {
                assert.ok(options.sdkParts);
                assert.deepEqual(sourceSteps, ['setup-cli']);
            } else {
                assert.equal(options.source, source);
                if (sdk) assert.deepEqual(sourceSteps, ['install', 'compile', 'min', 'setup-cli']);
            }
            return packParts(options);
        };
        componentRelease.resolveNpmComponentsSource = ({ npmPlatforms, upload, notarize }) => {
            const rebuild = ['upload', 'upload-fails', 'conflicting-sdk', 'npm-platforms', 'component-collision', 'partial-build', 'both', 'mixed'].includes(mode);
            if (mode === 'mixed') require('node:assert/strict').equal(notarize, false);
            require('node:assert/strict').equal(npmPlatforms ?? upload, rebuild);
            return rebuild || mode === 'zip' ? { downloadBase: 'https://cdn.example.test/' } : undefined;
        };
        componentRelease.packReleaseCliComponents = async (sourceRelease, { platformSource, outputs, layout }) => {
            if (!platformSource) return;
            const { zipFile, releaseDir } = sourceRelease;
            const fs = require('node:fs');
            if (!fs.existsSync(zipFile)) throw Error('CLI components must use an already built release');
            componentsZip = releaseDir + '-npm-components.zip';
            fs.writeFileSync(componentsZip, 'components fixture', { flag: 'wx' });
            outputs.push(componentsZip);
            fs.mkdirSync(path.join(layout, 'cli-registry'));
            fs.writeFileSync(path.join(layout, 'cli-registry/index.json'), '{}');
            return { releaseDir, zipFile: componentsZip };
        };
        global.fetch = async url => {
            if (!url.href?.startsWith('https://cdn.example.test/pink/engine-sdk/')) throw Error('Unexpected request');
            if (mode === 'conflicting-sdk') return Response.json({ commitId: 'f'.repeat(40) });
            console.log('CDN miss');
            return new Response(null, { status: 404 });
        };
        const ftp = require('./workflow/release-ftp');
        let uploadedNode;
        ftp.checkEngineRebuild = async () => {
            console.log('Checked SDK origin');
            if (mode === 'conflicting-sdk') throw Error('Conflicting Engine SDK record at origin');
        };
        ftp.uploadReleaseArchives = async (archive, releases) => {
            for (const release of releases.filter(item => item.type.startsWith('npm-'))) {
                const receipt = release.zipFile.slice(0, -4) + '.json';
                if (require('node:fs').existsSync(receipt)) throw Error('Receipt visible before FTP completed');
            }
            if (mode === 'upload-fails') throw Error('FTP is unavailable');
            const fs = require('node:fs'), path = require('node:path');
            const uploadedComponents = releases.find(release => release.type === 'npm-components');
            const uploadedParts = releases.find(release => release.type === 'npm-parts');
            const selected = releases.find(release => release.type === (mode === 'both' ? 'nodejs' : 'electron'));
            const receipt = JSON.parse(fs.readFileSync(path.join(selected.releaseDir, 'npm-parts.json'), 'utf8'));
            const partsZip = path.join(publishDir, receipt.zipFilename);
            if (mode === 'mixed' && releases.some(release => release.type === 'nodejs')) throw Error('Local ZIP uploaded');
            if (componentsZip !== selected.releaseDir + '-npm-components.zip') throw Error('Wrong component source');
            const partsHash = await require('./workflow/release-info').hashReleaseZip(partsZip);
            const { sha256 } = await require('./workflow/release-info').hashReleaseZip(componentsZip);
            if (!['upload', 'both', 'mixed'].includes(mode) || !fs.existsSync(archive.file)
                || !fs.existsSync(selected.zipFile) || receipt.zipSha256 !== partsHash.sha256
                || uploadedParts?.zipFile !== partsZip || uploadedParts?.zipSha256 !== partsHash.sha256
                || uploadedComponents?.zipFile !== componentsZip
                || uploadedComponents?.zipSha256 !== sha256) throw Error('Unexpected FTP upload');
            uploadedNode = releases.find(release => release.type === 'nodejs');
            console.log('SDK and npm ZIPs ready for FTP');
        };
        require('./workflow/upload-release-info').sendRequests = async requests => {
            if (mode === 'both' || mode === 'mixed') {
                if (requests.some(request => JSON.stringify(request).includes('npm/component/'))) throw Error('Unexpected npm registration');
            } else if (mode !== 'upload' || requests.length !== 3) throw Error('Unexpected registration');
            await new Promise(resolve => setImmediate(resolve));
            console.log('Validated metadata ready');
        };
        ftp.publishWindowsCliManifest = async release => {
            const assert = require('node:assert/strict');
            assert.ok(uploadedNode, 'Only an uploaded Node ZIP can update the manifest');
            assert.deepEqual(release, { ...uploadedNode,
                zipUrl: process.env.DOWNLOAD_BASE_URL + 'CocosSDK/' + require('node:path').basename(uploadedNode.zipFile),
            });
            console.log('Verified Node CLI manifest');
        };
        const gulp = require('./workflow/release');
        const failed = error => { if (error) { console.error(error); process.exitCode = 1; } };
        if (['partial-build', 'both', 'mixed'].includes(mode)) {
            gulp.release({ publishDir, dependenciesInstalled: true,
                configs: ['nodejs', 'electron'].map(type => ({ type, zip: true,
                    upload: mode !== 'mixed' || type === 'electron', notarize: mode === 'mixed' && type === 'nodejs' }))
            }).catch(failed);
        } else if (mode.startsWith('prepared')) {
            process.argv = ['node', 'release', '--publish-dir', publishDir, mode === 'prepared-offline' ? '--electron' : '--nodejs', '--zip', '--engine-sdk', sdk];
            if (mode === 'prepared-required' || mode === 'prepared-legacy') process.argv.push('--engine-parts');
            if (mode === 'prepared-skip') process.argv.push('--no-engine-parts');
            if (mode === 'prepared-offline') process.argv.push('--no-npm-platforms', '--engine-commit', require(sdk + '/engine-sdk.json').commitId);
            gulp.series('release')(failed);
        } else if (mode === 'zip' || mode === 'nodejs') {
            gulp.release({ publishDir, dependenciesInstalled: true,
                configs: [{ type: mode === 'nodejs' ? 'nodejs' : 'electron', zip: true, upload: false, notarize: false }],
            }).catch(failed);
        } else {
            process.argv = ['node', 'release', '--publish-dir', publishDir, '--publish-name', 'custom',
                '--electron', ['upload', 'upload-fails', 'invalid-env', 'component-collision', 'conflicting-sdk'].includes(mode) ? '--upload' : '--zip'];
            if (mode === 'sdk-platforms') process.argv.push('--no-npm-platforms', '--zip-level', '0');
            if (mode === 'npm-platforms') process.argv.push('--npm-platforms');
            gulp.series('release')(failed);
        }
    `, source, output, mode, sdk], { cwd: root, encoding: 'utf8', timeout: 60000, env: { ...process.env,
        ORG_UPLOAD_URL: 'ftp.invalid', ORG_FTP_PORT: '21', ORG_FTP_USER: 'test', ORG_FTP_PASS: 'test',
        SUD_AUTH_CLIENT_SECRET: 'test', MANAGEMENT_URL_DEV: 'https://dev.invalid', MANAGEMENT_URL_FAT: 'https://fat.invalid',
        MANAGEMENT_URL_RELEASE: mode === 'invalid-env' ? 'invalid' : 'https://release.invalid',
        GITHUB_ACTIONS: githubActions,
        COCOS_STRICT_TOOL_DOWNLOADS: 'false', MINIMAL_DOWNLOAD_TOOLS: 'true',
        SKIP_SIMULATOR_BUILD: '1', DOWNLOAD_BASE_URL: 'https://cdn.example.test/', CODESIGN_IDENTITY: '', APPLE_DEVELOPER_ID: '',
        COCOS_NPM_URL: '', COCOS_RELEASE_EXTENSION_DIR: work, COCOS_RELEASE_EXTENSION_REQUIRED: '',
        COCOS_RELEASE_EXTENSION_REPO: '', COCOS_RELEASE_EXTENSION_REVISION: '',
    } });
    const invalidEnv = run(path.join(work, 'invalid-env'), 'invalid-env');
    assert.notEqual(invalidEnv.status, 0);
    assert.match(invalidEnv.stderr, /Invalid URL in MANAGEMENT_URL_RELEASE/);
    assert.doesNotMatch(invalidEnv.stdout, /CDN miss|ZIPs ready for FTP|Validated metadata/);
    const conflict = run(path.join(work, 'conflicting-sdk'), 'conflicting-sdk');
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /Conflicting Engine SDK record at origin/);
    assert.doesNotMatch(conflict.stdout, /Scanning project files|ZIP file:|ZIPs ready for FTP/);
    const brokenDir = path.join(work, 'broken-tools');
    const broken = run(brokenDir, 'broken-tools');
    assert.ifError(broken.error);
    assert.notEqual(broken.status, 0);
    assert.match(broken.stdout + broken.stderr, /ToolDownloader.run/);
    assert(!fs.readdirSync(brokenDir).some(name => name.endsWith('.zip')));
    const brokenSelectionDir = path.join(work, 'broken-selection');
    const brokenSelection = run(brokenSelectionDir, 'broken-selection');
    assert.notEqual(brokenSelection.status, 0);
    assert.match(brokenSelection.stdout + brokenSelection.stderr, /selectEnginePath/);
    assert.deepEqual(fs.readdirSync(brokenSelectionDir), []);
    const partialDir = path.join(work, 'partial-build');
    fs.mkdirSync(partialDir);
    fs.writeFileSync(path.join(partialDir, 'existing.txt'), 'preserve');
    const partial = run(partialDir, 'partial-build');
    assert.ifError(partial.error);
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /Node\.js target failed/);
    assert.match(partial.stdout, /Electron continued using the verified snapshot[\s\S]*ZIP file:/);
    assert.doesNotMatch(partial.stdout + partial.stderr, /removed before Electron finished|ERR_UNHANDLED_ERROR|Unexpected FTP upload/);
    assert.deepEqual(fs.readdirSync(partialDir), ['existing.txt']);
    const bothDir = path.join(work, 'both');
    const both = run(bothDir, 'both');
    assert.equal(both.status, 0, both.stdout + both.stderr);
    for (const prefix of ['cocos-cli-', 'cocos-sdk-']) {
        const name = fs.readdirSync(bothDir).find(file => file.startsWith(prefix) && file.endsWith('-0.2.0-beta.12'));
        assert.ok(name, prefix);
        const dir = path.join(bothDir, name);
        const zip = await require('jszip').loadAsync(fs.readFileSync(dir + '.zip'));
        const prefixInZip = process.platform === 'darwin' ? name + '/' : '';
        const read = async file => JSON.parse(await zip.file(prefixInZip + file).async('string'));
        assert.equal((await read('package.json')).version, '0.2.0-beta.12');
        const lock = await read('package-lock.json');
        assert.equal(lock.version, '0.2.0-beta.12');
        assert.equal(lock.packages[''].version, lock.version);
        assert.equal((await read('dist/scene-runtime/manifest.json')).cliVersion, lock.version);
        const info = fs.readdirSync(dir).find(file => file.startsWith('cli-info-'));
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, info))).version, lock.version);
    }
    for (const target of ['nodejs', 'electron']) {
        const prefix = '[release:' + target + '] ';
        assert.ok(both.stdout.includes(prefix + 'zip (level ' + (process.platform === 'win32' ? 5 : 9) + ')'));
        assert.ok(both.stdout.includes(prefix + 'hashReleaseZip '));
    }
    assert.match(both.stdout, /\[release:shared\] scanProjectFiles \d+\.\d+s/);
    assert.equal(fs.readdirSync(bothDir).filter(name => name.endsWith('-npm-parts.zip')).length, 1);
    assert.equal(fs.readdirSync(bothDir).filter(name => name.endsWith('-npm-parts.json')).length, 1);
    assert.match(both.stdout, /SDK and npm ZIPs ready for FTP[\s\S]*Validated metadata ready[\s\S]*Verified Node CLI manifest/);
    assert.match(both.stdout, /CDN miss[\s\S]*Checked SDK origin[\s\S]*Scanning project files/);
    const mixed = run(path.join(work, 'mixed'), 'mixed');
    assert.equal(mixed.status, 0, mixed.stdout + mixed.stderr);
    assert.match(mixed.stdout, /\[release:nodejs\] zip \(level 3\)/);
    assert.match(mixed.stdout, /\[release:electron\] zip \(level 3\)/);
    assert.match(mixed.stdout, /SDK and npm ZIPs ready for FTP[\s\S]*Validated metadata ready/);
    assert.doesNotMatch(mixed.stdout, /Verified Node CLI manifest/);
    const output = path.join(work, 'valid release');
    const result = run(output);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /CDN miss/);
    assert.doesNotMatch(result.stdout, /Checked SDK origin/);
    const archives = fs.readdirSync(output).filter(name => name.startsWith('cocos-sdk-') && name.endsWith('.zip') && !name.endsWith('-npm-components.zip'));
    assert.equal(archives.length, 1);
    assert.match(archives[0], /^cocos-sdk-(win|mac)-\d{12}-/);
    assert(fs.existsSync(path.join(output, path.basename(archives[0], '.zip') + '-npm-components.zip')));
    assert(!fs.existsSync(path.join(output, path.basename(archives[0], '.zip') + '-npm-components.json')));
    const zip = await require('jszip').loadAsync(fs.readFileSync(path.join(output, archives[0])));
    const entries = zip.file(/(^|\/)engine-sdk-selection\.json$/);
    assert.equal(entries.length, 1);
    const selection = JSON.parse(await entries[0].async('string'));
    assert.match(selection.revision, /^sha256:[a-f0-9]{64}$/);
    assert.equal(selection.commitId, git('rev-parse', 'HEAD').toString().trim());
    async function checkParts(dir, release) {
        const filename = release.replace(/^cocos-(?:cli|sdk)-((?:mac|win)-\d{12})-.*$/, 'cocos-engine-$1-' + version + '-npm-parts.zip');
        const bytes = fs.readFileSync(path.join(dir, filename));
        const parts = await require('jszip').loadAsync(bytes);
        const registry = JSON.parse(await parts.file('index.json').async('string'));
        const index = JSON.parse(await parts.file(registry.engines[version].index).async('string'));
        assert.equal(index.builtFrom.engineCommit, selection.commitId);
        assert.equal(index.standalone, true);
        assert.equal(registry.engines[version].standalone, true);
        assert.ok(!Object.hasOwn(index, 'revision'));
        assert.ok(!Object.hasOwn(registry.engines[version], 'revision'));
        assert.ok(index.parts.core.artifacts.any);
        assert.ok(index.parts.simulator.artifacts[process.platform + '-' + process.arch]);
        const tools = index.parts['build-tools'].artifacts[process.platform + '-' + process.arch];
        const files = [];
        const list = require('tar').t({ onReadEntry(entry) { files.push(entry.path.replace(/^\.\//, '')); } });
        await require('node:stream/promises').pipeline(parts.file(tools.file).nodeStream(), list);
        for (const name of ['gulp', 'del', 'which', 'fs-extra', 'gulp-dependency']) {
            assert.ok(files.includes('node_modules/' + name + '/index.js'), name);
        }
        for (const part of Object.values(index.parts)) {
            for (const artifact of Object.values(part.artifacts)) {
                const tarball = await parts.file(artifact.file).async('nodebuffer');
                assert.equal(crypto.createHash('sha256').update(tarball).digest('hex'), artifact.sha256);
            }
        }
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, release, 'npm-parts.json'))), {
            zipFilename: filename, zipSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
            layoutSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, release, 'npm-layout.json'))).digest('hex'),
        });
        assert(!fs.existsSync(path.join(dir, filename.replace(/\.zip$/, '.json'))));
    }
    await checkParts(output, path.basename(archives[0], '.zip'));
    assert(!Object.keys(zip.files).some(name => name.includes('packages/engine/')));
    const suffix = process.platform === 'win32' ? 'win' : 'mac';
    const info = JSON.parse(fs.readFileSync(path.join(output, path.basename(archives[0], '.zip'), 'engine-info-' + suffix + '.json')));
    assert.equal(info.revision, selection.revision);
    assert.equal(info.sha256, '');
    assert.equal(info.url, '');
    const nodeDir = path.join(work, 'nodejs');
    const node = run(nodeDir, 'nodejs');
    assert.equal(node.status, 0, node.stdout + node.stderr);
    assert.ok(!fs.readdirSync(nodeDir).some(name => name.endsWith('-npm-components.zip')));
    const nodeFile = fs.readdirSync(nodeDir).find(name => name.startsWith('cocos-cli-') && name.endsWith('.zip'));
    await checkParts(nodeDir, path.basename(nodeFile, '.zip'));
    const reusedDir = path.join(work, 'reused-sdk');
    const sdk = path.join(nodeDir, path.basename(nodeFile, '.zip'), 'packages/engine');
    const reused = run(reusedDir, 'zip', 'false', sdk);
    assert.equal(reused.status, 0, reused.stdout + reused.stderr);
    assert.match(reused.stdout, /Using verified CDN Engine SDK/);
    const reusedFile = fs.readdirSync(reusedDir).find(name => name.startsWith('cocos-sdk-') && name.endsWith('.zip') && !name.endsWith('-npm-components.zip'));
    await checkParts(reusedDir, path.basename(reusedFile, '.zip'));
    const preparedDir = path.join(work, 'prepared-sdk');
    const prepared = run(preparedDir, 'prepared', 'false', sdk);
    assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
    assert.match(prepared.stdout, /Using prepared Engine SDK/);
    const preparedFile = fs.readdirSync(preparedDir).find(name => name.startsWith('cocos-cli-') && name.endsWith('.zip'));
    await checkParts(preparedDir, path.basename(preparedFile, '.zip'));
    // A previous SDK has the simulator and commit stamps but lacks its build-time dependency tree.
    const lean = path.join(work, 'lean-sdk');
    fs.cpSync(sdk, lean, { recursive: true });
    const saveManifest = (dir, manifest) => {
        manifest.revision = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex');
        delete manifest.buildProvenance;
        fs.writeFileSync(path.join(dir, 'engine-sdk.json'), JSON.stringify(manifest));
    };
    const leanManifest = JSON.parse(fs.readFileSync(path.join(lean, 'engine-sdk.json')));
    assert.ok(leanManifest.files.some(file => file.path === 'node_modules/gulp-dependency/index.js'));
    fs.rmSync(path.join(lean, 'node_modules'), { recursive: true });
    leanManifest.files = leanManifest.files.filter(file => !file.path.startsWith('node_modules/'));
    leanManifest.dependencies = [];
    saveManifest(lean, leanManifest);
    const overlayDir = path.join(work, 'supplement');
    const overlay = run(overlayDir, 'prepared', 'false', lean);
    assert.equal(overlay.status, 0, overlay.stdout + overlay.stderr);
    assert.ok(!fs.existsSync(path.join(lean, 'node_modules')));
    const overlayFile = fs.readdirSync(overlayDir).find(name => name.startsWith('cocos-cli-') && name.endsWith('.zip'));
    await checkParts(overlayDir, path.basename(overlayFile, '.zip'));

    const checkOfflineZip = (name, input) => {
        const dir = path.join(work, name);
        const result = run(dir, 'prepared-offline', 'false', input);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stderr, /Skipping engine npm parts/);
        const outputs = fs.readdirSync(dir);
        assert.ok(outputs.some(file => file.startsWith('cocos-sdk-') && file.endsWith('.zip')));
        assert.ok(!outputs.some(file => file.endsWith('-npm-parts.zip')));
    };
    // Even a matching checkout may lack installed dependencies or the toolchain to rebuild the simulator.
    const modules = path.join(source, 'node_modules');
    const saved = path.join(work, 'saved-modules');
    fs.renameSync(modules, saved);
    try {
        checkOfflineZip('offline-no-dependencies', lean);
    } finally {
        fs.renameSync(saved, modules);
    }

    const old = path.join(work, 'old-sdk');
    fs.cpSync(lean, old, { recursive: true });
    const stamp = leanManifest.files.find(file => file.path === 'bin/simulator/simulator-artifact.json');
    const oldMarker = JSON.parse(fs.readFileSync(path.join(old, stamp.path)));
    delete oldMarker.commitId;
    const bytes = Buffer.from(JSON.stringify(oldMarker));
    fs.writeFileSync(path.join(old, stamp.path), bytes);
    Object.assign(stamp, { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
    saveManifest(old, leanManifest);
    checkOfflineZip('offline-no-stamp', old);
    external('tag', '-d', 'v4.0.0-10');
    external('tag', '--no-sign', 'v4.0.0-9');
    const local = run(path.join(work, 'wrong-external-local'));
    assert.notEqual(local.status, 0);
    assert.match(local.stderr, /native\/external at v4\.0\.0-10/);
    for (const mode of ['prepared-legacy', 'zip']) {
        const stale = run(path.join(work, 'wrong-external-' + mode), mode, 'false', old);
        assert.notEqual(stale.status, 0);
        assert.match(stale.stderr, /native\/external at v4\.0\.0-10/);
    }
    external('tag', '--no-sign', 'v4.0.0-10');
    const fallback = run(path.join(work, 'from-source'), 'prepared-legacy', 'false', old);
    assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
    assert.match(fallback.stdout, /Building engine npm parts from source/);
    const skipDir = path.join(work, 'without-parts');
    const skip = run(skipDir, 'prepared-skip', 'false', sdk);
    assert.equal(skip.status, 0, skip.stdout + skip.stderr);
    assert.ok(!fs.readdirSync(skipDir).some(name => name.endsWith('-npm-parts.zip')));
    const nodeZip = await require('jszip').loadAsync(fs.readFileSync(path.join(nodeDir, nodeFile)));
    for (const archive of [zip, nodeZip]) {
        assert.deepEqual(archive.file(/(^|\/)\.(?:npmrc$|env(?:\.|$))/i), []);
        const [declarations] = archive.file(/packages\/cc-module\/cc\.d\.ts$/);
        const references = [...(await declarations.async('string')).matchAll(/reference path="([^"]+)"/g)];
        assert.equal(references.length, 2);
        for (const [, target] of references) {
            assert(archive.file(path.posix.join(path.posix.dirname(declarations.name), target)), target);
        }
    }
    const customDir = path.join(output, 'custom');
    fs.mkdirSync(customDir);
    const important = path.join(customDir, 'my-file.txt');
    fs.writeFileSync(important, 'preserve');
    const collision = run(output, 'custom');
    assert.notEqual(collision.status, 0);
    assert.match(collision.stdout + collision.stderr, /EEXIST|already exists/);
    assert.equal(fs.readFileSync(important, 'utf8'), 'preserve');
    const retryDir = path.join(work, 'retry after staging cleanup failure');
    const busy = run(retryDir, 'parts-cleanup-fails');
    assert.notEqual(busy.status, 0);
    assert.match(busy.stdout + busy.stderr, /Engine staging directory busy/);
    assert.ok(!fs.existsSync(path.join(retryDir, 'custom-npm-parts.zip')));
    const sdkPlatforms = run(retryDir, 'sdk-platforms');
    assert.equal(sdkPlatforms.status, 0, sdkPlatforms.stdout + sdkPlatforms.stderr);
    assert.match(sdkPlatforms.stdout, /\[release:electron\] zip \(level 0\)/);
    const stored = await require('jszip').loadAsync(fs.readFileSync(path.join(retryDir, 'custom.zip')), { checkCRC32: true });
    assert.equal(stored.file(/(^|\/)engine-sdk-selection\.json$/).length, 1);
    assert.ok(fs.existsSync(path.join(retryDir, 'custom-npm-parts.zip')));
    const explicit = run(path.join(work, 'explicit npm platforms'), 'npm-platforms');
    assert.equal(explicit.status, 0, explicit.stdout + explicit.stderr);
    for (const extension of ['components.zip', 'components.json', 'parts.zip', 'parts.json']) {
        const collisionDir = path.join(work, 'component-' + extension + '-collision');
        fs.mkdirSync(collisionDir);
        const file = 'custom-npm-' + extension;
        fs.writeFileSync(path.join(collisionDir, file), 'keep');
        const blocked = run(collisionDir, 'component-collision');
        assert.equal(blocked.status, 1);
        assert.ok(blocked.stderr.includes('Release output already exists: ' + path.join(collisionDir, file)));
        assert.doesNotMatch(blocked.stdout, /CDN miss|Scanning project files|ZIPs ready for FTP/);
        assert.deepEqual(fs.readdirSync(collisionDir), [file]);
        assert.equal(fs.readFileSync(path.join(collisionDir, file), 'utf8'), 'keep');
    }
    const uploadedDir = path.join(work, 'upload with spaces');
    const upload = run(uploadedDir, 'upload');
    assert.equal(upload.status, 0, upload.stdout + upload.stderr);
    assert.match(upload.stdout, /SDK and npm ZIPs ready for FTP[\s\S]*Validated metadata ready/);
    assert.doesNotMatch(upload.stdout, /Verified Node CLI manifest/);
    const zipFilename = 'custom-npm-components.zip';
    const zipUrl = 'https://cdn.example.test/npm/component/' + zipFilename;
    const { sha256: zipSha256 } = await hashReleaseZip(path.join(uploadedDir, zipFilename));
    const infoName = 'custom-npm-components.json';
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(uploadedDir, infoName), 'utf8')), { zipFilename, zipUrl, zipSha256 });
    const layoutSha256 = crypto.createHash('sha256').update(fs.readFileSync(path.join(uploadedDir, 'custom/npm-layout.json'))).digest('hex');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(uploadedDir, 'custom/npm-components.json'), 'utf8')), { zipFilename, zipSha256, layoutSha256 });
    assert.ok(upload.stdout.includes(zipUrl));
    const partsFilename = 'custom-npm-parts.zip';
    const partsUrl = 'https://cdn.example.test/npm/component/' + partsFilename;
    const partsInfo = 'custom-npm-parts.json';
    const partsReceipt = JSON.parse(fs.readFileSync(path.join(uploadedDir, partsInfo)));
    assert.deepEqual(partsReceipt, { zipFilename: partsFilename, zipUrl: partsUrl,
        zipSha256: (await hashReleaseZip(path.join(uploadedDir, partsFilename))).sha256 });
    assert.ok(upload.stdout.includes(partsUrl));
    const actionsDir = path.join(work, 'actions upload');
    const actions = run(actionsDir, 'upload', 'true');
    assert.equal(actions.status, 0, actions.stdout + actions.stderr);
    assert.match(actions.stdout, /Uploaded npm components ZIP/);
    assert.ok(!(actions.stdout + actions.stderr).includes(zipUrl));
    assert.ok(!(actions.stdout + actions.stderr).includes(partsUrl));
    assert.equal(JSON.parse(fs.readFileSync(path.join(actionsDir, partsInfo))).zipUrl, partsUrl);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(actionsDir, infoName), 'utf8')), { zipFilename, zipUrl, zipSha256 });
    const failedUploadDir = path.join(work, 'failed upload');
    const failedUpload = run(failedUploadDir, 'upload-fails');
    assert.ifError(failedUpload.error);
    assert.equal(failedUpload.status, 1);
    assert.match(failedUpload.stderr, /FTP is unavailable/);
    assert(fs.existsSync(path.join(failedUploadDir, 'custom.zip')));
    assert(fs.existsSync(path.join(failedUploadDir, 'custom-npm-components.zip')));
    assert(!fs.existsSync(path.join(failedUploadDir, infoName)));
    assert(fs.existsSync(path.join(failedUploadDir, partsFilename)));
    assert(!fs.existsSync(path.join(failedUploadDir, partsInfo)));
    assert(fs.readdirSync(failedUploadDir).some(name => /^cocos-engine-sdk-.*\.zip$/.test(name)));
    fs.writeFileSync(path.join(source, 'cocos/core/platform/macro.ts'), '// changed without bumping version');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'engine fix');
    const changedHead = git('rev-parse', 'HEAD').toString().trim();
    const independent = run(path.join(work, 'prepared-independent'), 'prepared', 'false', sdk);
    assert.equal(independent.status, 0, independent.stdout + independent.stderr);
    assert.match(independent.stdout, /Using verified Engine SDK for engine npm parts/);
    checkOfflineZip('offline-different-commit', lean);
    const mismatch = run(path.join(work, 'prepared-mismatch'), 'prepared-required', 'false', lean);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, new RegExp('clean source checkout at ' + selection.commitId));
    assert.equal(git('rev-parse', 'HEAD').toString().trim(), changedHead);
    const staleDir = path.join(work, 'stale');
    const stale = run(staleDir, 'upload');
    assert.notEqual(stale.status, 0);
    assert.match(stale.stdout + stale.stderr, /Simulator commit mismatch/);
    assert(!fs.readdirSync(staleDir).some(name => name.endsWith('.zip')));
    const { simulatorSourceCommit, writeArtifactManifest } = require('../simulator-artifact');
    await writeArtifactManifest(path.join(source, 'bin/simulator'), source, 'runtime', simulatorSourceCommit(source));
    const raw = { kind: 'engine', source, output: path.join(work, 'stale-native'), build: false };
    await assert.rejects(packSdk(raw), /Simulator commit mismatch in native\/simulator/);
    assert(!fs.existsSync(raw.output));
    await stampSimulator(source);
    const marker = path.join(source, 'bin/simulator/simulator-artifact.json');
    const legacy = JSON.parse(fs.readFileSync(marker));
    fs.unlinkSync(marker);
    await assert.rejects(packSdk(raw), /Missing Engine SDK build artifact.*simulator-artifact/);
    assert(!fs.existsSync(raw.output));
    delete legacy.commitId;
    fs.writeFileSync(marker, JSON.stringify(legacy));
    await assert.rejects(packSdk(raw), /Simulator commit mismatch in bin\/simulator.*missing/);
    await stampSimulator(source);
    fs.rmSync(path.join(source, 'native/simulator/Release'), { recursive: true });
    const invalid = path.join(work, 'invalid');
    const failed = run(invalid);
    assert.ifError(failed.error);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout + failed.stderr, /Missing Engine SDK build artifact/);
    assert(!fs.readdirSync(invalid).some(name => name.endsWith('.zip')));
});

test('temporary engine setup restores workspace declarations after success or failure', async t => {
    const { withTemporaryCcDeclaration } = require('../release-files');
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'release-cc-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const file = path.join(workspace, 'packages/cc-module/cc.d.ts');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const original of [undefined, Buffer.alloc(0), Buffer.from('/// <reference path="../engine/cc.d.ts"/>\r\n')]) {
        for (const fail of [false, true]) {
            if (original) fs.writeFileSync(file, original);
            const build = withTemporaryCcDeclaration(workspace, async () => {
                fs.writeFileSync(file, '/// <reference path="../../temporary/engine/cc.d.ts"/>');
                if (fail) throw new Error('setup failed');
            });
            if (fail) await assert.rejects(build, /setup failed/);
            else await build;
            if (original) assert.deepEqual(fs.readFileSync(file), original);
            else assert.equal(fs.existsSync(file), false);
        }
    }
});

test('only a release without business options defaults to uploading both targets', () => {
    // Stop the actual Gulp task immediately after parsing, even if a bad flag is accepted.
    const run = (flags, env = {}) => spawnSync(process.execPath, ['-e', `
        const gulp = require('gulp');
        const series = gulp.series;
        gulp.series = function (...steps) {
            if (steps[0]?.name === 'parseArgs') {
                return series.call(this, steps[0], function parsed(cb) { console.log('OPTIONS ACCEPTED'); cb(); });
            }
            return series.apply(this, steps);
        };
        require('./workflow/utils').runCommand = async () => { throw Error('Unexpected build'); };
        require('./workflow/release').series('release')(err => {
            if (err) { console.error(err); process.exitCode = 1; }
        });
    `, 'gulp', 'release', '--gulpfile', 'workflow/release.js', ...flags], {
        cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, npm_config_dry_run: 'false', ...env },
    });
    const implicit = run([]);
    assert.equal(implicit.status, 0, implicit.stderr);
    assert.match(implicit.stdout, /enabling default mode/);
    assert.match(implicit.stdout, /OPTIONS ACCEPTED/);
    const explicit = run(['--nodejs', '--zip']);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stdout, /OPTIONS ACCEPTED/);
    assert.doesNotMatch(explicit.stdout, /enabling default mode/);
    for (const env of [{ npm_config_upload: '' }, { npm_config_nodejs: 'true', npm_config_zip: 'true' },
        { npm_config_engine_sdk: 'custom' }, { npm_config_publish_dir: 'custom' }, { npm_config_zip_level: '3' }]) {
        const result = run([], env);
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /npm consumed a release option.*npm run release --/);
        assert.doesNotMatch(result.stdout, /enabling default mode|OPTIONS ACCEPTED/);
    }
    for (const flags of [['--dry-run'], ['--no-upload'], ['--elecron'], ['--nodejs', '--upload', '--dry-run'],
        ['typo'], ['--publish-dir', 'custom'], []]) {
        const result = run(flags, flags.length ? {} : { npm_config_dry_run: 'true' });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0, flags.join(' '));
        assert.match(result.stderr, /unknown option|too many arguments|specify a release type|does not support --dry-run/i);
        assert.doesNotMatch(result.stdout, /enabling default mode|OPTIONS ACCEPTED/);
    }
});

test('invalid ZIP configuration stops before release preparation', () => {
    for (const [options, level, message] of [
        [['--zip-level', '5'], '5', /--zip-level requires a ZIP target/],
        [['--zip'], '10', /COCOS_RELEASE_ZIP_LEVEL/],
        [['--zip', '--zip-level', '-1'], '5', /COCOS_RELEASE_ZIP_LEVEL/],
    ]) {
        const result = spawnSync(process.execPath, [path.join(root, 'node_modules/gulp/bin/gulp.js'), 'release',
            '--gulpfile', 'workflow/release.js', '--nodejs', ...options, '--engine-commit', 'invalid'],
        { cwd: root, encoding: 'utf8', timeout: 30000, env: { ...process.env, COCOS_RELEASE_ZIP_LEVEL: level } });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        assert.match(result.stdout + result.stderr, message);
        assert.doesNotMatch(result.stdout, /Project Version:|Using publish directory/);
    }
});

test('validate only enabled npm concurrency settings before engine preparation', () => {
    const env = {
        ...process.env, DOWNLOAD_BASE_URL: 'https://cdn.example.test/', ORG_UPLOAD_URL: 'ftp.invalid',
        ORG_FTP_USER: 'test', ORG_FTP_PASS: 'test', ORG_FTP_PORT: '21', SUD_AUTH_CLIENT_SECRET: 'test',
        MANAGEMENT_URL_DEV: 'https://dev.invalid', MANAGEMENT_URL_FAT: 'https://fat.invalid', MANAGEMENT_URL_RELEASE: 'https://release.invalid',
    };
    for (const [options, pack, upload, message] of [
        [['--zip'], '0', '', /COCOS_NPM_PACK_CONCURRENCY/],
        [['--upload'], '', '9', /COCOS_NPM_UPLOAD_CONCURRENCY/],
        [['--zip'], '4', '9', /--engine-commit requires --engine-sdk/],
        [['--upload', '--no-engine-parts'], '0', '9', /--engine-commit requires --engine-sdk/],
    ]) {
        const result = spawnSync(process.execPath, [path.join(root, 'node_modules/gulp/bin/gulp.js'), 'release',
            '--gulpfile', 'workflow/release.js', '--nodejs', '--no-npm-platforms', ...options, '--engine-commit', 'invalid'],
        { cwd: root, encoding: 'utf8', timeout: 30000, env: { ...env, COCOS_NPM_PACK_CONCURRENCY: pack, COCOS_NPM_UPLOAD_CONCURRENCY: upload } });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        assert.match(result.stdout + result.stderr, message);
    }
});

test('explicit part and component requests cannot silently succeed without a ZIP target', () => {
    for (const option of ['--engine-parts', '--npm-platforms']) {
        const result = spawnSync(process.execPath, [path.join(root, 'node_modules/gulp/bin/gulp.js'), 'release',
            '--gulpfile', 'workflow/release.js', '--electron', option, '--engine-commit', 'invalid'],
        { cwd: root, encoding: 'utf8', timeout: 30000 });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        assert.match(result.stdout + result.stderr, new RegExp(option + ' requires a ZIP target'));
        assert.doesNotMatch(result.stdout, /Project Version:|Using publish directory/);
    }
});

test('custom publish names require a single release target before any build starts', () => {
    for (const flags of [[], ['--nodejs', '--electron', '--zip']]) {
        const result = spawnSync(process.execPath, [path.join(root, 'node_modules/gulp/bin/gulp.js'), 'release',
            '--gulpfile', 'workflow/release.js', '--publish-name', 'shared', ...flags, '--engine-commit', 'invalid'],
        { cwd: root, encoding: 'utf8', timeout: 30000 });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        assert.match(result.stdout + result.stderr, /--publish-name requires exactly one target/);
        assert.doesNotMatch(result.stdout, /Starting 'selectPreparedEngine'/);
    }
});

test('cleanup preserves unrelated outputs and an Engine ZIP shared with a newer release', t => {
    const { cleanupOldPublishFiles } = require('../../.github/scripts/cleanup-publish-dir');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-retention-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sha256 = 'a'.repeat(64);
    const engine = 'cocos-engine-sdk-4.0.0-win32-x64-node127-' + sha256 + '.zip';
    const older = 'cocos-cli-win-26120208-0.2.0';
    const newer = 'cocos-sdk-win-261202090102-0.2.0';
    for (const name of [older, newer]) {
        const output = path.join(dir, name);
        fs.mkdirSync(output);
        const info = path.join(output, 'cli-info-win.json');
        fs.writeFileSync(info, JSON.stringify({ platform: 'win32', version: '0.2.0',
            releaseType: name === older ? 'nodejs' : 'electron', hash: 'sha256:' + sha256 }));
        fs.writeFileSync(path.join(output, 'engine-info-win.json'), JSON.stringify({
            platform: 'win32', arch: 'x64', nodeAbi: '127', engineVersion: '4.0.0', sha256,
        }));
        fs.writeFileSync(output + '.zip', 'archive');
        fs.writeFileSync(output + '-npm-components.zip', 'components');
        const record = {
            zipFilename: name + '-npm-components.zip',
            zipSha256: crypto.createHash('sha256').update('components').digest('hex'),
        };
        fs.writeFileSync(path.join(output, 'npm-components.json'), JSON.stringify(record));
        fs.writeFileSync(output + '-npm-components.json', JSON.stringify(record));
        if (name === newer) {
            const parts = { zipFilename: 'cocos-engine-win-261202090102-4.0.0-npm-parts.zip',
                zipSha256: crypto.createHash('sha256').update('parts').digest('hex') };
            fs.writeFileSync(path.join(output, 'npm-parts.json'), JSON.stringify(parts));
            fs.writeFileSync(path.join(dir, parts.zipFilename), 'parts');
            fs.writeFileSync(path.join(dir, parts.zipFilename.replace(/\.zip$/, '.json')), JSON.stringify(parts));
        }
        fs.writeFileSync(output + '.txt', 'a'.repeat(32));
        if (name === older) fs.utimesSync(info, 10000, 10000);
    }
    fs.writeFileSync(path.join(dir, engine), 'engine');
    const other = 'cocos-sdk-win-26120111-0.2.0';
    fs.mkdirSync(path.join(dir, other));
    fs.writeFileSync(path.join(dir, 'unrelated.zip'), 'user file');
    const before = fs.readdirSync(dir).sort();
    cleanupOldPublishFiles(dir, 2);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    cleanupOldPublishFiles(dir, 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), [
        engine, newer, newer + '.zip', newer + '-npm-components.zip', newer + '-npm-components.json', newer + '.txt', other, 'unrelated.zip',
        'cocos-engine-win-261202090102-4.0.0-npm-parts.zip', 'cocos-engine-win-261202090102-4.0.0-npm-parts.json',
    ].sort());
    cleanupOldPublishFiles(dir, 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), [other, 'unrelated.zip'].sort());
});

test('cleanup can retry after a locked npm receipt or ZIP is released', t => {
    const { cleanupOldPublishFiles } = require('../../.github/scripts/cleanup-publish-dir');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-retention-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const name = 'cocos-cli-win-261202090102-0.2.0';
    const release = path.join(dir, name);
    fs.mkdirSync(release);
    fs.writeFileSync(path.join(release, 'cli-info-win.json'), JSON.stringify({
        platform: 'win32', version: '0.2.0', releaseType: 'nodejs',
    }));
    fs.writeFileSync(path.join(release, 'engine-info-win.json'), '{}');
    const zip = release + '-npm-components.zip';
    const receipt = release + '-npm-components.json';
    const record = JSON.stringify({
        zipFilename: path.basename(zip), zipSha256: crypto.createHash('sha256').update('components').digest('hex'),
    });
    fs.writeFileSync(path.join(release, 'npm-components.json'), record);
    fs.writeFileSync(zip, 'components');
    fs.writeFileSync(receipt, record);
    const recordPath = path.join(release, 'npm-components.json');
    for (const [method, locked] of [['readFileSync', recordPath], ['readFileSync', receipt], ['unlinkSync', receipt], ['unlinkSync', zip]]) {
        const original = fs[method];
        const mock = t.mock.method(fs, method, (file, ...args) => {
            if (file === locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
            return original(file, ...args);
        });
        cleanupOldPublishFiles(dir, 0);
        mock.mock.restore();
        assert.ok(fs.existsSync(locked));
        assert.ok(fs.existsSync(zip));
        assert.ok(fs.existsSync(release));
    }
    cleanupOldPublishFiles(dir, 0);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('cleanup preserves npm component files whose release does not own them', t => {
    const { cleanupOldPublishFiles } = require('../../.github/scripts/cleanup-publish-dir');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-retention-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sha256 = 'a'.repeat(64);
    for (const [index, scenario] of ['receipt only', 'no record', 'wrong archive digest', 'unrelated receipt'].entries()) {
        const name = 'cocos-cli-win-26120209010' + index + '-0.2.0';
        const release = path.join(dir, name);
        fs.mkdirSync(release);
        fs.writeFileSync(path.join(release, 'cli-info-win.json'), JSON.stringify({
            platform: 'win32', version: '0.2.0', releaseType: 'nodejs', hash: 'sha256:' + sha256,
        }));
        fs.writeFileSync(path.join(release, 'engine-info-win.json'), '{}');
        const zipFilename = name + '-npm-components.zip';
        const zipSha256 = scenario === 'wrong archive digest' ? sha256 : crypto.createHash('sha256').update('components').digest('hex');
        const infoFilename = name + '-npm-components.json';
        const record = { zipFilename, zipSha256 };
        if (scenario !== 'receipt only') fs.writeFileSync(path.join(dir, zipFilename), 'components');
        if (scenario !== 'no record' && scenario !== 'receipt only') {
            fs.writeFileSync(path.join(release, 'npm-components.json'), JSON.stringify(record));
        }
        fs.writeFileSync(path.join(dir, infoFilename), scenario === 'unrelated receipt' ? '{}' : JSON.stringify(record));
    }
    cleanupOldPublishFiles(dir, 0);
    assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.json')).length, 4);
    assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.zip')).length, 2);
});

test('a concurrent ZIP cannot be overwritten when promoting a staged CLI archive', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-archive-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const staged = path.join(dir, 'staged.zip');
    const destination = path.join(dir, 'final.zip');
    fs.writeFileSync(staged, 'new');
    fs.writeFileSync(destination, 'old');
    await assert.rejects(require('../utils').publishArchive(staged, destination), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(destination, 'utf8'), 'old');
});
