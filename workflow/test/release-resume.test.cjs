const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const ftp = require('../release-ftp');
const management = require('../upload-release-info');
const { resume } = require('../release-resume');
const { sdkArchiveUrl, enginePartsFilename } = require('../sdk-archive-url');

const base = 'https://cdn.example.test/';
const stamp = '261220121600';
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const hash = data => createHash('sha256').update(data).digest('hex');

function fixture(t, sdkStamp = stamp) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-resume-'));
    const oldBase = process.env.DOWNLOAD_BASE_URL;
    process.env.DOWNLOAD_BASE_URL = base;
    t.after(() => {
        if (oldBase === undefined) delete process.env.DOWNLOAD_BASE_URL;
        else process.env.DOWNLOAD_BASE_URL = oldBase;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const platform = process.platform === 'darwin' ? 'darwin' : 'win32';
    if (process.platform !== platform) {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: platform });
        t.after(() => Object.defineProperty(process, 'platform', original));
    }
    const suffix = platform === 'win32' ? 'win' : 'mac';
    const receipt = { artifactName: 'engine.zip', zipSha256: 'sha256:' + hash('engine'), version: '4.0.0',
        revision: 'sha256:' + hash('manifest'), arch: 'x64', platform, nodeAbi: '127', commitId: 'a'.repeat(40), downloadSource: 'cdn' };
    const engine = { engineVersion: receipt.version, platform, arch: receipt.arch, nodeAbi: receipt.nodeAbi,
        commitId: receipt.commitId, revision: receipt.revision, sha256: hash('engine'), url: sdkArchiveUrl(base, 'engine', receipt.artifactName) };
    function build(prefix, time, type) {
        const release = path.join(dir, 'cocos-' + prefix + '-' + suffix + '-' + time + '-0.2.0');
        fs.mkdirSync(release);
        fs.writeFileSync(release + '.zip', type);
        fs.copyFileSync(path.join(__dirname, '../../engine-compatibility.json'), path.join(release, 'engine-compatibility.json'));
        save(path.join(release, 'engine-sdk-selection.json'), receipt);
        save(path.join(release, 'engine-info-' + suffix + '.json'), engine);
        save(path.join(release, 'cli-info-' + suffix + '.json'), { releaseType: type, platform, arch: receipt.arch,
            version: '0.2.0', name: 'CLI', pink_version: '>=0.0.2.3', vscode_version_range: '>=1.107.1',
            recommended_engine_version: receipt.version, hash: 'sha256:' + hash(type),
            download_url: sdkArchiveUrl(base, type, path.basename(release) + '.zip') });
        return release;
    }
    const node = build('cli', stamp, 'nodejs');
    const sdk = build('sdk', sdkStamp, 'electron');
    const parts = enginePartsFilename(path.basename(node), receipt.version);
    const components = path.basename(node) + '-npm-components.zip';
    for (const [name, type] of [[components, 'npm-components'], [parts, 'npm-parts']]) {
        fs.writeFileSync(path.join(dir, name), type);
        save(path.join(node, type + '.json'), { zipFilename: name, zipSha256: hash(type) });
    }
    t.mock.method(ftp, 'validateFtpEnvironment', () => {});
    t.mock.method(management, 'validateManagementEnvironment', () => {});
    const upload = t.mock.method(ftp, 'uploadReleaseArchives', async () => {});
    const send = t.mock.method(management, 'sendRequests', async () => {});
    const publish = t.mock.method(ftp, 'publishWindowsCliManifest', async () => {});
    const run = (...args) => resume([stamp, '--publish-dir', dir, ...args]);
    return { dir, node, sdk, parts, components, receipt, run, upload, send, publish };
}

async function addLayout(node, overrides = {}) {
    const { finishNpmLayout, npmLayoutName } = require('../npm-release-layout');
    const name = npmLayoutName(path.basename(node), '0.2.0');
    const registryRoot = base + 'npm/component/' + name + '/';
    const staging = path.join(node, 'staging');
    for (const registry of ['cli-registry', 'engine-registry']) {
        fs.mkdirSync(path.join(staging, registry), { recursive: true });
        save(path.join(staging, registry, 'index.json'), {});
    }
    fs.mkdirSync(path.join(staging, 'npm'));
    fs.mkdirSync(path.join(node, 'package'));
    save(path.join(node, 'package/cli-entry.json'), {
        cliVersion: '0.2.0', registry: registryRoot + 'cli-registry/', engineRegistry: registryRoot + 'engine-registry/', ...overrides,
    });
    await require('tar').create({ cwd: node, file: path.join(staging, 'npm/entry.tgz'), gzip: true }, ['package/cli-entry.json']);
    return finishNpmLayout(node, staging, name);
}

test('resume binds the npm layout to the ZIP records even if the entire expanded directory is lost', async t => {
    const { node, run, upload, send } = fixture(t);
    const layout = await addLayout(node);
    for (const type of ['npm-components', 'npm-parts']) {
        const record = path.join(node, type + '.json');
        save(record, { ...JSON.parse(fs.readFileSync(record)), layoutSha256: layout.layoutSha256 });
    }
    const file = path.join(node, 'npm-layout.json');
    const content = fs.readFileSync(file);
    fs.appendFileSync(file, ' ');
    await assert.rejects(run('--upload'), /layout record changed/);
    fs.unlinkSync(file);
    await assert.rejects(run('--upload'), /Missing npm-layout.json/);
    const moved = layout.root + '.saved';
    fs.renameSync(layout.root, moved);
    await assert.rejects(run('--upload'), /Missing npm-layout.json/);
    assert.equal(upload.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
    fs.renameSync(moved, layout.root);
    fs.writeFileSync(file, content);
    await run('--upload');
    assert.deepEqual(upload.mock.calls[0].arguments[4], layout);
    assert.equal(send.mock.callCount(), 1);
});

test('a layout without a recorded digest still has to match the original host, time and version', async t => {
    const { node, run, upload, send } = fixture(t);
    const layout = await addLayout(node);
    const file = path.join(node, 'npm-layout.json');
    const record = JSON.parse(fs.readFileSync(file));
    for (const name of [layout.name.replace('121600', '121601'), layout.name.replace('0.2.0', '0.2.1'),
        layout.name.replace(/^(win|mac)/, process.platform === 'win32' ? 'mac' : 'win')]) {
        save(file, { ...record, name });
        await assert.rejects(run('--upload'), /Unexpected npm layout destination/);
    }
    fs.unlinkSync(file);
    await assert.rejects(run('--upload'), /Missing npm-layout.json/);
    assert.equal(upload.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
});

test('resume checks both registry URLs and CLI version in the npm entry before publishing', async t => {
    for (const key of ['registry', 'engineRegistry', 'cliVersion']) {
        const { node, run, upload, send } = fixture(t);
        await addLayout(node, { [key]: 'wrong' });
        await assert.rejects(run('--upload'), /Npm entry .* mismatch/);
        assert.equal(upload.mock.callCount(), 0);
        assert.equal(send.mock.callCount(), 0);
    }
});

test('preview requires an explicit SDK timestamp when different and never publishes', async t => {
    const other = '261220121601';
    const { run, upload, send, publish, node } = fixture(t, other);
    await assert.rejects(run(), /--electron <timestamp>/);
    await run('--electron', other);
    assert.equal(fs.existsSync(node + '-npm-components.json'), false);
    assert.equal(upload.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(publish.mock.callCount(), 0);
});

test('resume publishes the Node manifest only after FTP, npm receipts and registration succeed', async t => {
    const { run, upload, send, publish, node, dir, parts, components } = fixture(t);
    const file = node + '-npm-components.json';
    const partsFile = path.join(dir, parts.replace(/\.zip$/, '.json'));
    upload.mock.mockImplementationOnce(async () => { throw new Error('Timeout (control socket)'); });
    await assert.rejects(run('--upload'), /Timeout/);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(publish.mock.callCount(), 0);
    assert(!fs.existsSync(file) && !fs.existsSync(partsFile));
    send.mock.mockImplementationOnce(async () => {
        assert(fs.existsSync(file) && fs.existsSync(partsFile));
        throw new Error('registration failed');
    });
    await assert.rejects(run('--upload'), /registration failed/);
    assert.equal(publish.mock.callCount(), 0);
    const [archive, targets, , client] = upload.mock.calls[1].arguments;
    assert.equal(archive.reused, true);
    assert.equal(client.ftp.timeout, 300_000);
    assert.deepEqual(targets.map(r => r.type), ['nodejs', 'electron', 'npm-components', 'npm-parts']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
        zipFilename: components, zipUrl: sdkArchiveUrl(base, 'npm-components', components), zipSha256: hash('npm-components'),
    });
    await run('--upload');
    assert.equal(publish.mock.callCount(), 1);
    assert.deepEqual(publish.mock.calls[0].arguments[0], {
        type: 'nodejs', releaseDir: node, zipFile: node + '.zip', zipSha256: hash('nodejs'),
        zipUrl: sdkArchiveUrl(base, 'nodejs', path.basename(node) + '.zip'),
    });
    assert.deepEqual(send.mock.calls[1].arguments[0].map(r => r.route),
        ['/v1/engine-sdk-artifacts', '/v1/cli-releases', '/v1/cli-releases/0.2.0/engine-compatibility']);
    save(file, { zipFilename: 'other.zip' });
    await assert.rejects(run('--upload'), /Conflicting upload receipt/);
    assert.equal(upload.mock.callCount(), 3);
    assert.equal(publish.mock.callCount(), 1);
});

test('resume repairs empty receipts left by an interrupted upload only after FTP succeeds', async t => {
    const { run, upload, send, node, components } = fixture(t);
    await addLayout(node);
    const file = node + '-npm-components.json';
    fs.writeFileSync(file, '');
    await run();
    assert.equal(upload.mock.callCount(), 0);
    upload.mock.mockImplementationOnce(async () => { throw new Error('FTP timeout'); });
    await assert.rejects(run('--upload'), /FTP timeout/);
    assert.equal(fs.statSync(file).size, 0);
    assert.equal(send.mock.callCount(), 0);
    await run('--upload');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
        zipFilename: components, zipUrl: sdkArchiveUrl(base, 'npm-components', components), zipSha256: hash('npm-components'),
    });
    assert.equal(send.mock.callCount(), 1);
});

test('resume preserves a conflicting receipt written during FTP', async t => {
    const { run, upload, send, node } = fixture(t);
    const file = node + '-npm-components.json';
    for (const empty of [false, true]) {
        if (empty) fs.writeFileSync(file, '');
        upload.mock.mockImplementationOnce(async () => save(file, { zipFilename: 'other.zip' }));
        await assert.rejects(run('--upload'), /EEXIST|Conflicting upload receipt/);
        assert.deepEqual(JSON.parse(fs.readFileSync(file)), { zipFilename: 'other.zip' });
    }
    assert.equal(send.mock.callCount(), 0);
});

test('different engines, missing records and modified ZIPs stop before any upload', async t => {
    const { run, upload, send, node, sdk, dir, parts, receipt } = fixture(t);
    const selection = path.join(sdk, 'engine-sdk-selection.json');
    save(selection, { ...receipt, commitId: 'b'.repeat(40) });
    await assert.rejects(run('--upload'), /Engine selection mismatch/);
    save(selection, receipt);
    fs.writeFileSync(path.join(dir, parts), 'changed');
    await assert.rejects(run('--upload'), /SHA-256 mismatch/);
    fs.unlinkSync(path.join(node, 'npm-components.json'));
    await assert.rejects(run('--upload'), /npm-components.json/);
    fs.writeFileSync(sdk + '.zip', 'changed');
    await assert.rejects(run('--upload'), /SHA-256 mismatch/);
    assert.equal(upload.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
});

test('a local engine must pass the original SDK verification', async t => {
    const { run, upload, dir, node, receipt } = fixture(t);
    save(path.join(node, 'engine-sdk-selection.json'), { ...receipt, downloadSource: undefined });
    fs.writeFileSync(path.join(dir, receipt.artifactName), 'changed');
    await assert.rejects(run('--node-only', '--upload'), /Engine SDK ZIP SHA-256 mismatch/);
    assert.equal(upload.mock.callCount(), 0);
});

test('single targets follow the original registration rules and cannot be combined across npm releases', async t => {
    const { run, upload, send, publish, sdk, dir } = fixture(t, '261220121602');
    await assert.rejects(run('--node-only', '--electron-only', '--upload'), /Usage|npm run/);
    await run('--node-only', '--upload');
    assert.equal(publish.mock.callCount(), 1);
    assert.deepEqual(send.mock.calls[0].arguments[0].map(r => r.route), ['/v1/engine-sdk-artifacts']);
    fs.writeFileSync(sdk + '-npm-components.zip', 'standalone');
    save(path.join(sdk, 'npm-components.json'), {
        zipFilename: path.basename(sdk) + '-npm-components.zip', zipSha256: hash('standalone'),
    });
    await assert.rejects(run('--electron', '261220121602', '--upload'), /same release/);
    await resume(['261220121602', '--publish-dir', dir, '--electron-only', '--upload']);
    assert.deepEqual(upload.mock.calls[1].arguments[1].map(r => r.type), ['electron', 'npm-components']);
    assert.equal(send.mock.calls[1].arguments[0].length, 3);
    assert.equal(publish.mock.callCount(), 1);
});
