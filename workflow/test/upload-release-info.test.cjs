const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

const run = promisify(execFile);
const root = path.resolve(__dirname, '../..');

test('publishes the release to each environment and can retry a single failed request', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-cli-'));
    t.after(() => fs.rm(dir, { force: true, recursive: true }));
    const hash = 'a'.repeat(64);
    const engine = { engineVersion: '4.0.0', platform: 'darwin', arch: 'arm64', nodeAbi: '127', commitId: 'a'.repeat(40),
        revision: 'sha256:' + hash, sha256: hash, url: '' };
    const cli = { releaseType: 'electron', version: '0.2.0', platform: 'darwin', arch: 'arm64', name: 'CLI', hash: 'sha256:' + hash,
        pink_version: '>=0.0.2.3', vscode_version_range: '>=1.107.1', recommended_engine_version: '4.0.0', download_url: '' };
    const save = (name, data) => fs.writeFile(path.join(dir, name), JSON.stringify(data));
    await save('engine-info-mac.json', engine);
    await save('cli-info-mac.json', cli);
    await save('engine-sdk-selection.json', { artifactName: 'original-engine.zip', zipSha256: engine.revision });
    await fs.copyFile(path.join(root, 'engine-compatibility.json'), path.join(dir, 'engine-compatibility.json'));

    const env = { ...process.env, DOWNLOAD_BASE_URL: 'https://cdn.example.test/prefix/', SUD_AUTH_CLIENT_SECRET: 'test-shared' };
    const calls = {};
    let failFat = false;
    for (const name of ['DEV', 'FAT', 'RELEASE']) {
        calls[name] = [];
        const server = http.createServer(async (req, res) => {
            let body = '';
            for await (const part of req) body += part;
            calls[name].push({ route: req.method + ' ' + req.url, secret: req.headers['sud-auth-client-secret'], body: JSON.parse(body) });
            res.writeHead(name === 'FAT' && failFat && req.url === '/v1/cli-releases' ? 503 : 200).end();
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        env['MANAGEMENT_URL_' + name] = 'http://127.0.0.1:' + server.address().port;
        env['SUD_AUTH_CLIENT_SECRET_' + name] = 'test-' + name;
    }
    delete env.SUD_AUTH_CLIENT_SECRET_DEV;
    const upload = (...args) => run(process.execPath, [path.join(root, 'workflow/upload-release-info.js'),
        '--platform', 'darwin', '--release-dir', dir, ...args], { env });
    assert.equal(JSON.parse((await upload('--dry-run')).stdout).targets.length, 3);
    await save('cli-info-mac.json', { ...cli, releaseType: 'nodejs' });
    await assert.rejects(upload(), /requires releaseType "electron"/);
    await assert.rejects(upload('--only', 'cli', '--cli-url', 'https://cdn.example.test/override.zip'), /requires releaseType "electron"/);
    assert.equal(JSON.parse((await upload('--only', 'engine', '--dry-run')).stdout).requests.length, 1);
    await save('cli-info-mac.json', { ...cli, releaseType: undefined, download_url: 'https://cdn.example.test/legacy.zip' });
    await assert.rejects(upload('--only', 'cli', '--dry-run'), /requires releaseType "electron"/);
    await save('cli-info-mac.json', cli);
    for (const mismatch of [{ arch: 'x64' }, { recommended_engine_version: '4.0.1' }]) {
        await save('cli-info-mac.json', { ...cli, ...mismatch });
        await assert.rejects(upload('--dry-run'), /metadata disagree/);
    }
    await save('cli-info-mac.json', cli);
    const custom = JSON.parse((await upload('--only', 'cli', '--dry-run')).stdout).requests[0].body;
    assert.equal(Object.hasOwn(custom, 'releaseType'), false);
    const url = 'https://cdn.example.test/engine.zip';
    await save('engine-info-mac.json', { ...engine, url, sha256: 'b'.repeat(64) });
    await assert.rejects(upload('--only', 'engine'), /ZIP hash differs/);
    await assert.rejects(upload('--engine-url', url, '--dry-run'), /ZIP hash differs/);
    await save('engine-info-mac.json', { ...engine, url });
    await save('engine-sdk-selection.json', { zipSha256: engine.revision, commitId: 'b'.repeat(40) });
    await assert.rejects(upload('--only', 'engine', '--dry-run'), /commitId differs/);
    await save('engine-sdk-selection.json', { artifactName: 'original-engine.zip', zipSha256: engine.revision });
    await save('engine-info-mac.json', engine);
    const release = env.MANAGEMENT_URL_RELEASE;
    delete env.MANAGEMENT_URL_RELEASE;
    await assert.rejects(upload(), /Set MANAGEMENT_URL_RELEASE/);
    assert.deepEqual(calls, { DEV: [], FAT: [], RELEASE: [] });
    env.MANAGEMENT_URL_RELEASE = release;
    const dev = env.MANAGEMENT_URL_DEV;
    env.MANAGEMENT_URL_DEV = 'dev.example.test ';
    await assert.rejects(upload('--env', 'DEV', '--only', 'compatibility', '--dry-run'), /Invalid URL in MANAGEMENT_URL_DEV/);
    for (const origin of ['http://dev.example.test:8080', 'https://dev.example.test']) {
        env.MANAGEMENT_URL_DEV = origin + '/';
        const result = await upload('--env', 'DEV', '--only', 'compatibility', '--dry-run');
        assert.equal(JSON.parse(result.stdout).targets[0].origin, origin);
    }
    env.MANAGEMENT_URL_DEV = dev;

    failFat = true;
    await assert.rejects(upload(), /\[FAT\].*HTTP 503/);
    const routes = ['POST /v1/engine-sdk-artifacts', 'POST /v1/cli-releases', 'PUT /v1/cli-releases/0.2.0/engine-compatibility'];
    for (const [name, records] of Object.entries(calls)) {
        assert.deepEqual(records.map(r => r.route), name === 'FAT' ? routes.slice(0, 2) : routes);
        assert.ok(records.every(r => r.secret === (name === 'DEV' ? 'test-shared' : 'test-' + name)));
        assert.equal(records[0].body.url, env.DOWNLOAD_BASE_URL + 'pink/engine-sdk/original-engine.zip');
        assert.equal(records[1].body.download_url, env.DOWNLOAD_BASE_URL + 'pink/cli-sdk/' + path.basename(dir) + '.zip');
        assert.equal(records[1].body.icon, env.DOWNLOAD_BASE_URL + 'pink/icons/cocos-icon-for-pink.png');
    }
    failFat = false;
    const overrideIcon = 'https://assets.example.test/custom.png';
    await upload('--env', 'FAT', '--only', 'cli', '--icon', overrideIcon);
    assert.equal(calls.FAT.at(-1).body.icon, overrideIcon);
    assert.equal(calls.FAT.at(-1).route, routes[1]);
    assert.deepEqual(Object.values(calls).map(list => list.length), [3, 3, 3]);

    // Exercise the same finalizer used by Gulp and the Actions API with two macOS release targets.
    const electron = path.join(dir, 'electron');
    await fs.mkdir(electron);
    await fs.copyFile(path.join(dir, 'engine-compatibility.json'), path.join(electron, 'engine-compatibility.json'));
    await fs.writeFile(path.join(electron, 'cli-info-mac.json'), JSON.stringify({ ...cli, download_url: 'https://cdn.example.test/electron.zip' }));
    const publish = (results, receipt) => run(process.execPath, ['-e', `
        const { publishBuiltReleases } = require('./workflow/upload-release-info');
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        publishBuiltReleases(JSON.parse(process.argv[1]), JSON.parse(process.argv[2]))
            .catch(error => { console.error(error.message); process.exitCode = 1; });
    `, JSON.stringify(results), JSON.stringify(receipt)], { cwd: root, env });
    const targets = [{ type: 'nodejs', releaseDir: dir, zipFile: dir + '.zip' },
        { type: 'electron', releaseDir: electron, zipFile: electron + '.zip' }];
    const receipt = { artifactName: 'original-engine.zip', zipSha256: engine.revision };
    // ZIP-only builds must never contact management, even with a downloaded engine.
    await publish(targets, receipt);
    for (const records of Object.values(calls)) assert.equal(records.length, 3);
    targets[0].zipUrl = 'https://cdn.example.test/node.zip';
    targets[1].zipUrl = 'https://cdn.example.test/electron.zip';
    await assert.rejects(publish(targets, { ...receipt, zipSha256: 'sha256:' + 'e'.repeat(64) }), /Engine ZIP hash changed/);
    await assert.rejects(publish([targets[0], { ...targets[1], zipSha256: 'e'.repeat(64) }], receipt), /CLI ZIP hash changed/);
    await publish(targets, receipt);
    for (const records of Object.values(calls)) {
        assert.deepEqual(records.slice(3).map(r => r.route), routes);
        assert.equal(records[4].body.download_url, 'https://cdn.example.test/electron.zip');
    }
    await publish([{ releaseDir: dir, zipFile: null }], null);
    await publish([targets[0]], null);
    for (const records of Object.values(calls)) assert.equal(records.length, 6);
    await publish([targets[0]], receipt);
    for (const records of Object.values(calls)) assert.deepEqual(records.slice(6).map(r => r.route), routes.slice(0, 1));

    delete env.SUD_AUTH_CLIENT_SECRET;
    await assert.rejects(publish(targets, receipt), /SUD_AUTH_CLIENT_SECRET_DEV/);
    assert.deepEqual(Object.values(calls).map(list => list.length), [7, 7, 7]);
});
