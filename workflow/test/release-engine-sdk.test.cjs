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
const { packSdk, REQUIRED } = require('../pack-sdk');
const { zipArchive } = require('../utils');
const { hashReleaseZip, writeReleaseInfo } = require('../release-info');
const { validateReleaseEngine, expectedEngineCommit, downloadEngineSdk, selectForPublish, findEngineArtifact, prepareReleaseEngineArchive, releaseArtifactName, selectEngineArtifact } = require('../release-engine-sdk');

const root = path.resolve(__dirname, '../..');
const policy = readPolicy(root);
const windows = { platform: 'win32', arch: 'x64', nodeAbi: '127' };
const mac = { platform: 'darwin', arch: 'arm64', nodeAbi: '127' };
const trustedRun = { id: 1, event: 'workflow_dispatch', head_branch: 'main', status: 'completed', conclusion: 'success',
    path: '.github/workflows/sdk-tag-matrix.yml@main' };
const approvalJob = { name: 'Engine SDK compatibility gate', conclusion: 'success',
    steps: [{ name: 'Approve Engine SDK artifacts for CLI publishing', conclusion: 'success' }] };
const api = { apiUrl: 'https://api.github.com', repo: 'cocos/cocos-cli', branch: 'main', token: 'fixture' };

function artifact(id, version, platform = windows, extra = {}) {
    return { id, name: releaseArtifactName({ ...platform, version }, '26112712', 'target-0-engine-0'),
        digest: 'sha256:' + 'a'.repeat(64), size_in_bytes: 10, expired: false, created_at: '2026-11-27T08:00:00Z',
        workflow_run: { id: trustedRun.id }, ...extra };
}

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

test('release selects the highest compatible non-experimental version and newest matching build', () => {
    const candidates = [
        artifact(1, '4.0.0-beta.4', mac),
        artifact(2, '4.0.1', { ...windows, nodeAbi: '137' }),
        artifact(3, '4.1.0-alpha.2'),
        artifact(4, '4.0.1', windows, { expired: true }),
        artifact(5, '4.0.0-beta.3'),
        artifact(6, '4.0.0-beta.3', windows, { created_at: '2026-11-27T09:00:00Z' }),
        artifact(7, '4.0.0-beta.2', windows, { created_at: '2026-11-27T10:00:00Z' }),
        artifact(8, '4.0.2', windows, { name: 'engine-sdk-4.0.2-win32-x64-node127-target-0-engine-0.zip' }),
    ].map(value => ({ run: trustedRun, artifact: value }));
    assert.equal(selectEngineArtifact(candidates, policy, windows).artifactId, 6);
    assert.equal(selectEngineArtifact(candidates, policy, mac).artifactId, 1);
    assert.equal(candidates[5].artifact.name, 'cocos-engine-sdk-win-26112712-4.0.0-beta.3-x64-node127-target-0-engine-0.zip');
});

test('release consumes artifacts only from successful default-branch runs and supports an exact artifact ID', async () => {
    const tested = artifact(20, '4.0.0-beta.3');
    const fetcher = async url => {
        const request = new URL(url);
        if (request.pathname.endsWith('/workflows/sdk-tag-matrix.yml/runs')) {
            assert.equal(request.searchParams.get('branch'), 'main');
            return Response.json({ workflow_runs: [trustedRun, { ...trustedRun, id: 2, head_branch: 'feature' },
                { ...trustedRun, id: 3, conclusion: 'failure' }, { ...trustedRun, id: 4 }] });
        }
        if (request.pathname.endsWith('/runs/1/artifacts')) return Response.json({ artifacts: [tested] });
        if (request.pathname.endsWith('/runs/1/jobs')) return Response.json({ jobs: [approvalJob] });
        if (request.pathname.endsWith('/runs/4/artifacts')) return Response.json({ artifacts: [artifact(21, '4.0.1')] });
        if (request.pathname.endsWith('/runs/4/jobs')) return Response.json({ jobs: [{ ...approvalJob, steps: [] }] });
        if (request.pathname.endsWith('/artifacts/20')) return Response.json(tested);
        if (request.pathname.endsWith('/runs/1')) return Response.json(trustedRun);
        assert.fail('Unexpected request: ' + request.pathname);
    };
    assert.equal((await findEngineArtifact({ ...api, policy, platform: windows, fetcher })).artifactId, 20);
    assert.equal((await findEngineArtifact({ ...api, policy, platform: windows, artifactId: '20', fetcher })).runId, 1);
    await assert.rejects(findEngineArtifact({ ...api, policy, platform: mac, artifactId: '20', fetcher }), /No compatible Engine SDK artifact/);
});

test('release resolves relative SDK and receipt paths before installing dependencies', { skip: !['win32', 'darwin'].includes(process.platform) }, async t => {
    const work = fs.mkdtempSync(path.join(root, '.release-test-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const source = path.join(work, 'source');
    const sdk = path.join(work, 'local sdk');
    const receipt = path.join(work, 'selection record.json');
    for (const file of [...REQUIRED.engine, ...policy.requiredFiles.source]) {
        fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
        fs.writeFileSync(path.join(source, file), '{}');
    }
    const version = '4.0.0-beta.3';
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'engine', version }));
    require('./engine-output-fixture.cjs')(source, version);
    const commitId = 'a'.repeat(40);
    const check = pattern => {
        const result = spawnSync(process.execPath, [path.join(root, 'node_modules/gulp/bin/gulp.js'), 'release',
            '--gulpfile', 'workflow/release.js', '--nodejs', '--zip', '--engine-sdk', path.relative(root, sdk),
            '--engine-sdk-receipt', path.relative(root, receipt), '--engine-commit', commitId],
        { cwd: root, encoding: 'utf8', env: { ...process.env, INIT_CWD: root }, timeout: 30000 });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        const log = result.stdout + result.stderr;
        assert.match(log, pattern);
        assert.doesNotMatch(log, /Starting 'installDeps'/);
    };
    await packSdk({ kind: 'engine', source, output: sdk });
    const file = path.join(sdk, 'engine-sdk.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), commitId }));
    fs.writeFileSync(receipt, '{}');
    check(/no longer matches the downloaded artifact/);
    fs.rmSync(sdk, { recursive: true });
    fs.rmSync(path.join(source, 'native/simulator/Release'), { recursive: true });
    await packSdk({ kind: 'engine', source, output: sdk });
    check(/Missing Engine SDK build artifact: native\/simulator/);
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
    fs.writeFileSync(path.join(engine, 'package.json'), JSON.stringify({ name: 'engine', version: '4.0.0-beta.3' }));
    const git = (...args) => execFileSync('git', args, { cwd: engine, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '--allow-empty', '-m', 'Engine fixture');
    const commitId = git('rev-parse', 'HEAD');
    require('./engine-output-fixture.cjs')(engine, '4.0.0-beta.3');
    const sdk = path.join(work, 'sdk');
    const packed = await packSdk({ kind: 'engine', source: engine, output: sdk });
    const declaration = path.join(sdk, 'bin/.declarations/cc.d.ts');
    const originalDeclaration = fs.readFileSync(declaration);
    fs.writeFileSync(declaration, '[]');
    await assert.rejects(validateReleaseEngine(root, sdk), /SHA256 mismatch: .*cc\.d\.ts/);
    fs.writeFileSync(declaration, originalDeclaration);
    const archive = await zipArchive(sdk, path.join(work, 'sdk.zip'), { includeRoot: false });
    const payload = fs.readFileSync(archive);
    const platform = { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules };
    const released = artifact(20, packed.version, platform, {
        size_in_bytes: payload.length, digest: 'sha256:' + crypto.createHash('sha256').update(payload).digest('hex'),
    });
    let listed = [];
    const stale = 'b'.repeat(40);
    const newerStale = artifact(21, packed.version, platform, {
        name: releaseArtifactName({ ...platform, version: packed.version }, '26112713', 'target-0-engine-0', stale),
    });
    let artifactStatus = 200;
    let downloadStatus = 302;
    let logsStatus = 302;
    let archivedBytes = payload;
    let originalMirrorStatus = 200;
    const mirrorNames = [];
    const hashedName = `cocos-engine-sdk-${packed.version}-${platform.platform}-${platform.arch}-node${platform.nodeAbi}-${released.digest.slice(7)}.zip`;
    let approved = true;
    const logRequests = [];
    const uploadJob = { id: 9, conclusion: 'success', steps: [
        { name: 'Upload verified Engine SDK ZIP', number: 11, conclusion: 'success' },
    ] };
    const fetcher = async (url, options) => {
        const request = new URL(url);
        if (request.hostname === 'mirror.example') {
            assert.equal(options.headers, undefined, 'Do not forward the GitHub token to the archive mirror');
            const name = path.posix.basename(request.pathname);
            assert.equal(request.pathname, '/cdn/pink/engine-sdk/' + name);
            assert([released.name, hashedName].includes(name));
            mirrorNames.push(name);
            if (name === released.name && originalMirrorStatus !== 200) return new Response(null, { status: originalMirrorStatus });
            return new Response(archivedBytes);
        }
        if (request.hostname === 'storage.example') {
            assert.equal(options.headers, undefined, 'Do not forward the GitHub token to storage');
            if (request.pathname === '/upload.log') return new Response([
                `2026-11-27T08:00:00.0000000Z SHA256 digest of uploaded artifact is ${mirrorDigest.slice(7)}`,
                '2026-11-27T08:00:00.0000000Z Finalizing artifact upload',
                `2026-11-27T08:00:01.0000000Z Artifact ${released.name} successfully finalized. Artifact ID 20`,
            ].join('\r\n'));
            return new Response(payload);
        }
        if (request.pathname.endsWith('/artifacts/20/zip')) {
            return downloadStatus === 302 ? Response.redirect('https://storage.example/engine.zip') : new Response(null, { status: downloadStatus });
        }
        if (request.pathname.endsWith('/artifacts/20')) return Response.json(released, { status: artifactStatus });
        if (request.pathname.endsWith('/jobs/9/steps/11/logs')) {
            assert.equal(options.headers['X-GitHub-Api-Version'], '2026-03-10');
            logRequests.push(request.pathname);
            return logsStatus === 302 ? Response.redirect('https://storage.example/upload.log') : new Response(null, { status: logsStatus });
        }
        if (request.pathname.endsWith('/workflows/sdk-tag-matrix.yml/runs')) return Response.json({ workflow_runs: [trustedRun] });
        if (request.pathname.endsWith('/runs/1/artifacts')) return Response.json({ artifacts: listed });
        if (request.pathname.endsWith('/runs/1')) return Response.json(trustedRun);
        if (request.pathname.endsWith('/runs/1/jobs')) return Response.json({ jobs: approved ? [approvalJob, uploadJob] : [uploadJob] });
        assert.fail('Unexpected request: ' + request.pathname);
    };
    const mirrorDigest = released.digest;
    const calls = [];
    const mirrorDownload = async (ftpRoot, remote, destination) => {
        assert.equal(ftpRoot, 'ftp://mirror.example/pink/engine-sdk/');
        assert.equal(remote, released.name);
        calls.push(remote);
        fs.writeFileSync(destination, archivedBytes);
        return 'ftp';
    };
    const args = { ...api, root, engineCommit: commitId, artifactId: '20', tempDir: work, fetcher, mirrorDownload, downloadBase: 'ftp://mirror.example/' };
    const { sdkPath, receiptPath, receipt } = await downloadEngineSdk(args);
    assert(fs.existsSync(path.join(sdkPath, 'bin/.cache/dev-cli/web/loader.js')));
    assert.equal(receipt.revision, packed.revision);
    assert.equal(receipt.commitId, commitId);
    assert.equal(receipt.artifactId, 20);
    assert.equal(receipt.artifactName, released.name);
    assert.equal(receipt.downloadSource, 'github');
    assert.deepEqual(JSON.parse(fs.readFileSync(receiptPath)), receipt);
    await assert.rejects(downloadEngineSdk({ ...args, engineCommit: stale }), error =>
        error.message.includes(stale) && error.message.includes(commitId) && error.message.includes('Rebuild'));
    listed = [newerStale, released];
    assert.equal((await downloadEngineSdk({ ...args, artifactId: undefined })).receipt.artifactId, released.id);
    listed = [newerStale];
    await assert.rejects(downloadEngineSdk({ ...args, artifactId: undefined, downloadBase: '' }), /Rebuild the Engine SDK/);
    const automatic = { ...args, artifactId: undefined, downloadBase: '' };
    // A stable tag retires the untagged baseline that produced the beta artifact.
    const sourcePolicy = require('../engine-source-policy.json');
    const repository = sourcePolicy.repository;
    try {
        sourcePolicy.repository = engine;
        git('tag', '--no-sign', '4.0.0');
        const unpinned = { ...automatic, engineCommit: undefined };
        await assert.rejects(selectForPublish(unpinned, false), /Cannot resolve the engine source ref/);
        assert.deepEqual(await selectForPublish(unpinned, true), { build: { version: '4.0.0', commit: commitId } });
        await assert.rejects(selectForPublish({ ...unpinned, artifactId: '20' }, true), /Cannot resolve/);
        git('tag', '--no-sign', '4.0.0-beta.2');
        git('tag', '--no-sign', packed.version);
        listed = [artifact(22, '4.0.0-beta.2', platform, {
            name: releaseArtifactName({ ...platform, version: '4.0.0-beta.2' }, '26112713', 'target-0-engine-0', stale),
        })];
        const recovered = await selectForPublish({ ...unpinned, downloadBase: args.downloadBase }, true);
        assert.equal(recovered.receipt.version, packed.version);
        assert.deepEqual(calls.splice(0), [released.name]);
        assert.equal(logRequests.splice(0).length, 1);
        listed = [newerStale];
    } finally {
        sourcePolicy.repository = repository;
    }
    assert.deepEqual(await selectForPublish(automatic, true), { build: { version: packed.version, commit: commitId } });
    await assert.rejects(selectForPublish({ ...args, engineCommit: stale }, true), /Rebuild/);
    const resumed = { ...automatic, runId: '1', engineVersion: packed.version };
    await assert.rejects(selectForPublish(resumed, true), /Rebuild/);
    listed = [released];
    assert.equal((await selectForPublish(resumed, false)).receipt.artifactId, released.id);
    approved = false;
    await assert.rejects(selectForPublish(resumed, true), /did not pass the release gate/);
    approved = true;
    const validDigest = released.digest;
    released.digest = 'sha256:' + '0'.repeat(64);
    await assert.rejects(selectForPublish(automatic, true), /ZIP SHA-256 mismatch/);
    released.digest = validDigest;
    listed = [];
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
    fs.writeFileSync(path.join(engine, 'build-min.cjs'),
        "require('fs').mkdirSync('bin/dev/cc-min', {recursive:true}); require('fs').writeFileSync('bin/dev/cc-min/min.js', 'minified');");
    fs.writeFileSync(path.join(engine, 'package.json'), JSON.stringify({ name: 'engine', version: packed.version, scripts: { 'build:min': 'node build-min.cjs' } }));
    const fromSource = await prepareReleaseEngineArchive({ root, source: engine, publishDir: work });
    assert.equal(fromSource.receipt.commitId, commitId);
    assert.equal(fromSource.receipt.artifactName, path.basename(fromSource.file));
    assert.match(fromSource.receipt.zipSha256, /^sha256:[a-f0-9]{64}$/);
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
    const downloadBase = 'https://mirror.example/cdn/';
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
    assert.deepEqual(calls, []);
    released.digest = 'sha256:' + '0'.repeat(64);
    await assert.rejects(downloadEngineSdk(args), /ZIP SHA-256 mismatch/);
    assert.deepEqual(calls, []);
    released.digest = mirrorDigest;

    downloadStatus = 410;
    await assert.rejects(downloadEngineSdk({ ...args, engineCommit: stale }), /Rebuild the Engine SDK/);
    assert.deepEqual(calls.splice(0), [released.name]);
    assert.equal((await downloadEngineSdk(args)).receipt.downloadSource, 'ftp');
    assert.deepEqual(calls.splice(0), [released.name]);
    assert.deepEqual(logRequests, []);
    const https = await downloadEngineSdk({ ...args, mirrorDownload: undefined, downloadBase });
    assert.equal(https.receipt.downloadSource, 'https');
    assert.equal(https.receipt.zipSha256, mirrorDigest);
    assert.deepEqual(mirrorNames.splice(0), [released.name]);
    originalMirrorStatus = 404;
    const hashed = await downloadEngineSdk({ ...args, mirrorDownload: undefined, downloadBase });
    assert.deepEqual(mirrorNames.splice(0), [released.name, hashedName]);
    assert.equal(hashed.receipt.artifactName, hashedName);
    assert.equal(hashed.receipt.githubArtifactName, released.name);
    assert.equal(path.basename((await prepareReleaseEngineArchive(hashed)).file), hashedName);
    archivedBytes = Buffer.from('wrong zip');
    await assert.rejects(downloadEngineSdk({ ...args, mirrorDownload: undefined, downloadBase }), /ZIP SHA-256 mismatch/);
    assert.deepEqual(mirrorNames.splice(0), [released.name, hashedName]);
    archivedBytes = payload;
    originalMirrorStatus = 403;
    await assert.rejects(downloadEngineSdk({ ...args, mirrorDownload: undefined, downloadBase }), /403/);
    assert.deepEqual(mirrorNames.splice(0), [released.name]);
    originalMirrorStatus = 200;

    downloadStatus = 302;
    released.expired = true;
    released.size_in_bytes = 0;
    assert.equal((await downloadEngineSdk(args)).receipt.downloadSource, 'ftp');
    assert.deepEqual(calls.splice(0), [released.name]);
    assert.deepEqual(logRequests, []);

    artifactStatus = 404;
    const recovered = await downloadEngineSdk(args);
    assert.equal(recovered.receipt.downloadSource, 'ftp');
    assert.equal(recovered.receipt.zipSha256, mirrorDigest);
    assert.deepEqual(calls.splice(0), [released.name]);
    assert.equal(logRequests.length, 1);
    assert.equal((await downloadEngineSdk({ ...args, artifactId: undefined })).receipt.downloadSource, 'ftp');
    assert.deepEqual(calls.splice(0), [released.name]);
    assert.equal(logRequests.length, 2);

    archivedBytes = Buffer.from('unrelated archive');
    await assert.rejects(downloadEngineSdk(args), /ZIP SHA-256 mismatch/);
    assert.deepEqual(calls.splice(0), [released.name]);

    logsStatus = 404;
    await assert.rejects(downloadEngineSdk(args), /retained logs of approved GitHub Actions runs/);
    assert.deepEqual(calls, []);
    approved = false;
    const previousLogRequests = logRequests.length;
    await assert.rejects(downloadEngineSdk(args), /retained logs of approved GitHub Actions runs/);
    assert.equal(logRequests.length, previousLogRequests);
    assert.deepEqual(calls, []);
});

test('Publish skips Engine source preparation and passes the selected SDK and receipt to release', () => {
    const yaml = require('js-yaml');
    const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8'));
    const attempt = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/publish-cli.yml'), 'utf8'));
    const steps = attempt.jobs.publish.steps;
    assert.equal(workflow.jobs.publish.with['allow-build'], true);
    const build = workflow.jobs['build-engine'];
    assert.equal(build.if, "needs.publish.outputs.build == 'true'");
    assert.equal(build.permissions.actions, 'write');
    assert.equal(build['runs-on'], 'ubuntu-latest');
    const resume = workflow.jobs['resume-publish'];
    assert.deepEqual(resume.needs, ['publish', 'build-engine']);
    assert.equal(resume.with['matrix-run'], '${{ needs.build-engine.outputs.run-id }}');
    assert.equal(resume.with['expected-commit'], '${{ needs.publish.outputs.commit }}');
    assert.equal(attempt.on.workflow_call.inputs['allow-build'].default, false);
    assert.equal(resume.with['allow-build'], undefined);
    const setup = steps.findIndex(step => step.uses === './.github/actions/setup-env');
    const download = steps.findIndex(step => step.id === 'engine-sdk');
    const release = steps.findIndex(step => step.id === 'release');
    assert(setup >= 0 && setup < download && download < release);
    assert.equal(workflow.permissions.actions, 'read');
    assert.equal(steps[setup].with['prepare-engine-source'], 'false');
    assert.equal(steps[download].env.DOWNLOAD_BASE_URL, undefined, 'inherit the archive base from the runner');
    assert.equal(steps[release].with['engine-sdk'], '${{ steps.engine-sdk.outputs.path }}');
    assert.equal(steps[release].with['engine-sdk-receipt'], '${{ steps.engine-sdk.outputs.receipt }}');
});
