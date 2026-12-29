/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, __dirname, process */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { diagnose, recordInitialization } = require('../engine-diagnostics');
const cli = path.resolve(__dirname, '../..');
const policy = JSON.parse(fs.readFileSync(path.join(cli, 'engine-compatibility.json')));
function write(root, file, value) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value));
}
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine doctor '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    write(root, 'package.json', { version: '1.2.3' });
    write(root, 'engine-compatibility.json', policy);
    const engine = path.join(root, 'custom engine');
    write(engine, 'package.json', { version: '4.0.0' });
    write(engine, 'engine-sdk.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'custom-42' });
    for (const file of Object.values(policy.requiredFiles).flat()) write(engine, file, {});
    write(root, 'config.local.json', { enginePath: './custom engine' });
    const project = path.join(root, 'game');
    write(project, 'settings/cocos.config.json', { version: '1.0.0', untouched: 123 });
    return { root, engine: fs.realpathSync(engine), project };
}
function isolateCli(t) {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'cli pending '));
    t.after(() => fs.rmSync(isolated, { recursive: true, force: true }));
    fs.cpSync(path.join(cli, 'src'), path.join(isolated, 'src'), { recursive: true });
    fs.cpSync(path.join(cli, 'workflow'), path.join(isolated, 'workflow'), { recursive: true });
    for (const name of ['package.json', 'tsconfig.json', 'engine-compatibility.json', 'engine-parts.json', 'repo.json']) {
        fs.copyFileSync(path.join(cli, name), path.join(isolated, name));
    }
    fs.symlinkSync(path.join(cli, 'node_modules'), path.join(isolated, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    return isolated;
}
test('diagnostics report exact identity and are read-only', t => {
    const { root, engine, project } = fixture(t);
    const file = path.join(project, 'settings/cocos.config.json');
    const before = fs.readFileSync(file);
    const report = diagnose(root, { projectRoot: project });
    assert.equal(report.ok, true);
    assert.equal(report.cli.version, '1.2.3');
    assert.equal(report.engine.path, engine);
    assert.equal(report.engine.revision, 'custom-42');
    assert.equal(report.runtimeInterfaces, 'not-tested');
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.existsSync(path.join(project, 'temp')), false);
});
test('diagnostics use the project path and check the version on explicit overrides', t => {
    const { root, engine, project } = fixture(t);
    assert.equal(diagnose(root).engine.path, engine);
    write(project, 'settings/cocos.config.json', { engineSdk: { path: '../custom engine', version: '4.0.0', revision: 'stale' } });
    const explicit = diagnose(root, { projectRoot: project, explicitPath: engine });
    assert.equal(explicit.ok, true);
    assert.equal(explicit.engine.source, 'explicit');
    const selected = diagnose(root, { projectRoot: project });
    assert.equal(selected.ok, true);
    assert.equal(selected.engine.source, 'project');
    assert.equal(selected.engine.path, engine);
    assert.equal(selected.engine.revision, 'custom-42');
    write(project, 'settings/cocos.config.json', { engineSdk: { path: '../custom engine', version: '4.0.1' } });
    for (const explicitPath of [undefined, engine]) {
        const result = diagnose(root, { projectRoot: project, explicitPath });
        assert.equal(result.ok, false);
        assert.match(result.errors[0], /engineSdk.version requires 4.0.1; actual 4.0.0/);
    }
});
test('doctor reads modern and legacy project engine settings without migrating them', t => {
    const { root, project } = fixture(t);
    const legacy = path.join(project, 'cocos.config.json');
    write(project, 'cocos.config.json', { engineSdk: { path: './missing' } });
    const before = fs.readFileSync(legacy);
    assert.equal(diagnose(root, { projectRoot: project }).ok, true);
    fs.unlinkSync(path.join(project, 'settings/cocos.config.json'));
    assert.equal(diagnose(root, { projectRoot: project }).ok, false);
    assert.deepEqual(fs.readFileSync(legacy), before);
    assert.match(diagnose(root, { projectRoot: legacy }).errors[0], /Not a project directory/);
});
test('missing required files and unsupported versions produce failed reports', t => {
    const { root, engine } = fixture(t);
    fs.unlinkSync(path.join(engine, policy.requiredFiles.web[0]));
    assert.match(diagnose(root).errors[0], /Missing required web file/);
    write(engine, 'package.json', { version: '5.0.0' });
    fs.unlinkSync(path.join(engine, 'engine-sdk.json'));
    const report = diagnose(root);
    assert.equal(report.engine.version, '5.0.0');
    assert.match(report.errors[0], /Outside stable range/);
});
test('experimental and unrecorded source revisions are explicit warnings', t => {
    const { root, engine } = fixture(t);
    fs.unlinkSync(path.join(engine, 'engine-sdk.json'));
    write(engine, 'package.json', { version: '4.1.0-alpha.1' });
    const report = diagnose(root);
    assert.equal(report.ok, true);
    assert.equal(report.engine.revision, null);
    assert.equal(report.warnings.length, 2);
});
test('initialization records retain exact identity without rewriting project settings', t => {
    const { root, project } = fixture(t);
    const file = path.join(project, 'settings/cocos.config.json');
    const before = fs.readFileSync(file);
    const selected = diagnose(root, { projectRoot: project }).engine;
    recordInitialization(root, project, { ...selected, distribution: 'legacy' });
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(project, 'temp/engine-sdk.json'))).engine, 'distribution'), false);
    recordInitialization(root, project, selected);
    const report = diagnose(root, { projectRoot: project });
    assert.equal(report.lastInitialization.engine.revision, 'custom-42');
    assert.equal(report.lastInitialization.cli.version, '1.2.3');
    write(project, 'temp/engine-sdk.json', { ...report.lastInitialization, engine: { ...selected, distribution: 'legacy' } });
    assert.equal(Object.hasOwn(diagnose(root, { projectRoot: project }).lastInitialization.engine, 'distribution'), false);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(path.join(project, 'temp')), ['engine-sdk.json']);
    recordInitialization(root, project, { ...selected, revision: 'previous' });
    assert.match(diagnose(root, { projectRoot: project }).warnings[0], /differs/);
    write(project, 'temp/engine-sdk.json', {});
    assert.match(diagnose(root, { projectRoot: project }).warnings[0], /Cannot read/);
});
test('doctor --json emits one parseable report and meaningful exit codes', t => {
    const { engine, project } = fixture(t);
    const invoke = args => spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e',
        "require('./src/core/base/sentry').initSentry = () => {}; process.argv = [process.execPath, 'cocos', ...process.argv.slice(1)]; require('./src/cli');", '--', ...args],
    { cwd: cli, encoding: 'utf8', timeout: 45000 });
    const good = invoke(['doctor', '--json', '--project', project, '--engine-path', engine]);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(JSON.parse(good.stdout).engine.revision, 'custom-42');
    const bad = invoke(['doctor', '--json', '--engine-path', path.join(engine, 'missing')]);
    assert.equal(bad.status, 1, bad.stderr);
    assert.equal(JSON.parse(bad.stdout).ok, false);
});
test('an engine assembled from parts lists them, and is complete without the browser build until preview needs it', t => {
    const { root, engine } = fixture(t);
    const previous = process.env.COCOS_ENGINE_REGISTRY;
    t.after(() => { if (previous === undefined) delete process.env.COCOS_ENGINE_REGISTRY; else process.env.COCOS_ENGINE_REGISTRY = previous; });
    delete process.env.COCOS_ENGINE_REGISTRY;
    assert.equal(diagnose(root).parts, null);

    fs.writeFileSync(path.join(root, 'engine-parts.json'), fs.readFileSync(path.join(cli, 'engine-parts.json')));
    fs.rmSync(path.join(engine, 'engine-sdk.json'));
    for (const file of policy.requiredFiles.web) fs.rmSync(path.join(engine, file));
    assert.match(diagnose(root).errors[0], /Missing required web file/);
    write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'sha256:parts', registry: 'https://example.invalid/engines' });
    write(engine, '.engine-parts/parts/core.json', { name: 'core' });
    let report = diagnose(root);
    assert.equal(report.ok, true);
    assert.equal(report.engine.revision, 'sha256:parts');
    assert.equal(report.compatibility.profile, 'runtime');
    assert.equal(report.parts.registry, 'https://example.invalid/engines');
    assert.deepEqual(report.parts.installed, ['core']);
    assert.ok(report.parts.notInstalled.includes('browser-engine') && report.parts.notInstalled.includes('native-android'));

    // Once the browser build is recorded as installed, its files are required again.
    write(engine, '.engine-parts/parts/browser-engine.json', { name: 'browser-engine' });
    process.env.COCOS_ENGINE_REGISTRY = '/mirror/engines';
    report = diagnose(root);
    assert.match(report.errors[0], /Missing required web file/);
    assert.equal(report.compatibility.profile, 'web');
    assert.equal(report.parts.registry, path.resolve('/mirror/engines'));
});
test('a CLI with a registry and no engine yet says the engine is downloaded on first use', t => {
    const { root, engine } = fixture(t);
    const previous = process.env.COCOS_ENGINE_REGISTRY;
    t.after(() => { if (previous === undefined) delete process.env.COCOS_ENGINE_REGISTRY; else process.env.COCOS_ENGINE_REGISTRY = previous; });
    delete process.env.COCOS_ENGINE_REGISTRY;
    fs.rmSync(engine, { recursive: true });
    let report = diagnose(root);
    assert.equal(report.ok, false);
    assert.equal(report.enginePending, false);
    assert.deepEqual(report.warnings, []);
    write(root, 'config.local.json', { enginePath: './custom engine', engineRegistry: 'https://example.invalid/engines' });
    report = diagnose(root);
    assert.equal(report.ok, false);
    assert.equal(report.enginePending, false);
    assert.deepEqual(report.warnings, ['No engine is installed yet. It is downloaded from https://example.invalid/engines when a project is first opened.']);
});
test('doctor treats a missing default engine as pending, and still fails a named missing path', t => {
    const { root, engine, project } = fixture(t);
    const previousStore = process.env.COCOS_ENGINE_STORE;
    const previousRegistry = process.env.COCOS_ENGINE_REGISTRY;
    t.after(() => {
        if (previousStore === undefined) delete process.env.COCOS_ENGINE_STORE; else process.env.COCOS_ENGINE_STORE = previousStore;
        if (previousRegistry === undefined) delete process.env.COCOS_ENGINE_REGISTRY; else process.env.COCOS_ENGINE_REGISTRY = previousRegistry;
    });
    delete process.env.COCOS_ENGINE_REGISTRY;
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'engine store '));
    process.env.COCOS_ENGINE_STORE = store;
    t.after(() => fs.rmSync(store, { recursive: true, force: true }));
    fs.rmSync(engine, { recursive: true });
    fs.unlinkSync(path.join(root, 'config.local.json'));
    fs.writeFileSync(path.join(root, 'engine-parts.json'), fs.readFileSync(path.join(cli, 'engine-parts.json')));
    write(root, 'config.local.json', { engineRegistry: 'https://example.invalid/engines' });

    const pending = diagnose(root, { projectRoot: project });
    assert.equal(pending.ok, true);
    assert.equal(pending.engine, null);
    assert.equal(pending.enginePending, true);
    assert.deepEqual(pending.errors, []);
    assert.deepEqual(pending.warnings, ['No engine is installed yet. It is downloaded from https://example.invalid/engines when a project is first opened.']);
    assert.equal(fs.readdirSync(store).length, 0);

    const missing = diagnose(root, { explicitPath: path.join(root, 'missing-engine') });
    assert.equal(missing.ok, false);
    assert.equal(missing.enginePending, false);
    assert.match(missing.errors[0], /Cannot use Engine SDK/);

    write(project, 'settings/cocos.config.json', { engineSdk: { version: '4.0.0-beta.5' } });
    const pinned = diagnose(root, { projectRoot: project });
    assert.equal(pinned.ok, false);
    assert.equal(pinned.enginePending, false);
    for (const version of ['', null, false, 0]) {
        write(project, 'settings/cocos.config.json', { engineSdk: { version } });
        const invalid = diagnose(root, { projectRoot: project });
        assert.equal(invalid.enginePending, false, String(version));
        assert.equal(invalid.ok, false, String(version));
    }

    // The checkout keeps a bundled engine, so the pending commands run on a copy with no engine directory.
    const isolated = isolateCli(t);
    const invoke = (args, env = process.env) => spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e',
        "require('./src/core/base/sentry').initSentry = () => {}; process.argv = [process.execPath, 'cocos', ...process.argv.slice(1)]; require('./src/cli');", '--', ...args],
    { cwd: isolated, encoding: 'utf8', timeout: 45000, env });
    const env = { ...process.env, COCOS_ENGINE_STORE: store, COCOS_ENGINE_REGISTRY: 'https://example.invalid/engines' };
    const pendingDoctor = invoke(['doctor', '--json'], env);
    assert.equal(pendingDoctor.status, 0, pendingDoctor.stderr);
    const pendingReport = JSON.parse(pendingDoctor.stdout);
    assert.equal(pendingReport.ok, true);
    assert.equal(pendingReport.engine, null);
    assert.equal(pendingReport.enginePending, true);
    assert.deepEqual(pendingReport.errors, []);
    const pendingList = invoke(['engine', 'list', '--json'], env);
    assert.equal(pendingList.status, 0, pendingList.stderr);
    const pendingListReport = JSON.parse(pendingList.stdout);
    assert.equal(pendingListReport.engine, null);
    assert.equal(pendingListReport.enginePending, true);
    assert.deepEqual(pendingListReport.errors, []);
    const named = invoke(['doctor', '--json', '--engine-path', path.join(isolated, 'missing-engine')], env);
    assert.equal(named.status, 1, named.stderr);
    assert.equal(JSON.parse(named.stdout).ok, false);
    assert.equal(JSON.parse(named.stdout).enginePending, false);
    const noRegistryEnv = { ...env };
    delete noRegistryEnv.COCOS_ENGINE_REGISTRY;
    const noRegistryList = invoke(['engine', 'list', '--json'], noRegistryEnv);
    assert.equal(noRegistryList.status, 1, noRegistryList.stderr);
    const noRegistryReport = JSON.parse(noRegistryList.stdout);
    assert.equal(noRegistryReport.engine, null);
    assert.equal(noRegistryReport.enginePending, true);
    assert.match(noRegistryReport.errors[0], /Cannot use Engine SDK/);
    const namedList = invoke(['engine', 'list', '--json', '--engine-path', path.join(isolated, 'missing-engine')], env);
    assert.equal(namedList.status, 1, namedList.stderr);
    const namedListReport = JSON.parse(namedList.stdout);
    assert.equal(namedListReport.engine, null);
    assert.equal(namedListReport.enginePending, false);
    assert.match(namedListReport.errors[0], /Cannot use Engine SDK/);
    const invalidProject = path.join(isolated, 'invalid-game');
    write(invalidProject, 'settings/cocos.config.json', { engineSdk: { version: '' } });
    const invalidList = invoke(['engine', 'list', '--json', '--project', invalidProject], env);
    assert.equal(invalidList.status, 1, invalidList.stderr);
    assert.equal(JSON.parse(invalidList.stdout).enginePending, false);
    assert.equal(fs.readdirSync(store).length, 0);
});
test('a downloaded engine older than the registry default is kept, and the newer default is reported', async t => {
    const { newerDefaultEngine, engineUpdateMessage } = require('../engine-update');
    const { root, engine } = fixture(t);
    const previousStore = process.env.COCOS_ENGINE_STORE;
    const previousRegistry = process.env.COCOS_ENGINE_REGISTRY;
    t.after(() => {
        if (previousStore === undefined) delete process.env.COCOS_ENGINE_STORE; else process.env.COCOS_ENGINE_STORE = previousStore;
        if (previousRegistry === undefined) delete process.env.COCOS_ENGINE_REGISTRY; else process.env.COCOS_ENGINE_REGISTRY = previousRegistry;
    });
    fs.rmSync(engine, { recursive: true });
    fs.unlinkSync(path.join(root, 'config.local.json'));
    fs.writeFileSync(path.join(root, 'engine-parts.json'), fs.readFileSync(path.join(cli, 'engine-parts.json')));
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'engine store '));
    const registry = fs.mkdtempSync(path.join(os.tmpdir(), 'engine registry '));
    t.after(() => { fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(registry, { recursive: true, force: true }); });
    process.env.COCOS_ENGINE_STORE = store;
    process.env.COCOS_ENGINE_REGISTRY = registry;
    const installed = path.join(store, '4.0.0-beta.4');
    write(installed, 'package.json', { version: '4.0.0-beta.4' });
    for (const file of [...policy.requiredFiles.source, ...policy.requiredFiles.runtime]) write(installed, file, file.endsWith('.json') ? {} : '');
    write(installed, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0-beta.4', revision: 'sha256:parts', registry });
    write(installed, '.engine-parts/parts/core.json', { name: 'core' });
    write(registry, 'index.json', { schemaVersion: 1, default: '4.0.0-beta.5', engines: { '4.0.0-beta.4': { index: '4.0.0-beta.4/index.json' }, '4.0.0-beta.5': { index: '4.0.0-beta.5/index.json' } } });

    const report = diagnose(root);
    assert.equal(report.ok, true, report.errors.join('\n'));
    assert.equal(report.engine.version, '4.0.0-beta.4');
    const update = await newerDefaultEngine(root, { engine: report.engine, defaultRegistry: registry });
    assert.deepEqual(update, { current: '4.0.0-beta.4', available: '4.0.0-beta.5', registry });
    assert.equal(engineUpdateMessage(update.current, update.available), 'Engine 4.0.0-beta.4 is in use. The engine registry default is 4.0.0-beta.5.');
    assert.equal(await newerDefaultEngine(root, { engine: { ...report.engine, source: 'explicit' }, explicitPath: installed }), null);
    write(root, 'game/settings/cocos.config.json', { engineSdk: { version: '4.0.0-beta.4' } });
    assert.equal(await newerDefaultEngine(root, {
        engine: report.engine, projectRoot: path.join(root, 'game'), projectConfig: { version: '4.0.0-beta.4' },
    }), null);
    for (const engines of [undefined, null, {}, { '4.0.0-beta.4': { index: '4.0.0-beta.4/index.json' } }, { '4.0.0-beta.5': null }]) {
        write(registry, 'index.json', { schemaVersion: 1, default: '4.0.0-beta.5', engines });
        assert.equal(await newerDefaultEngine(root, { engine: report.engine }), null, JSON.stringify(engines));
    }
    fs.rmSync(path.join(registry, 'index.json'));
    assert.equal(await newerDefaultEngine(root, { engine: report.engine }), null);
    assert.equal(fs.existsSync(path.join(store, '4.0.0-beta.5')), false);

    write(registry, 'index.json', { schemaVersion: 1, default: '4.0.0-beta.5', engines: { '4.0.0-beta.5': { index: '4.0.0-beta.5/index.json' } } });
    const isolated = isolateCli(t);
    const invoke = args => spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e',
        "require('./src/core/base/sentry').initSentry = () => {}; process.argv = [process.execPath, 'cocos', ...process.argv.slice(1)]; require('./src/cli');", '--', ...args],
    { cwd: isolated, encoding: 'utf8', timeout: 45000, env: { ...process.env, COCOS_ENGINE_STORE: store, COCOS_ENGINE_REGISTRY: registry } });
    const doctor = invoke(['doctor', '--json']);
    assert.equal(doctor.status, 0, doctor.stderr);
    const doctorReport = JSON.parse(doctor.stdout);
    assert.equal(doctorReport.engine.version, '4.0.0-beta.4');
    assert.deepEqual(doctorReport.engineUpdate, { current: '4.0.0-beta.4', available: '4.0.0-beta.5' });
    assert.match(doctorReport.warnings.join('\n'), /Engine 4\.0\.0-beta\.4 is in use\. The engine registry default is 4\.0\.0-beta\.5\./);
    const listed = invoke(['engine', 'list', '--json']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).engineUpdate, { current: '4.0.0-beta.4', available: '4.0.0-beta.5' });
    assert.equal(fs.readdirSync(store).join(','), '4.0.0-beta.4');
});
test('a registry that never answers does not hold up commands that check for an engine update', async t => {
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'engine store '));
    t.after(() => fs.rmSync(store, { recursive: true, force: true }));
    // The server accepts connections and never answers, so a request ends only at its own timeout.
    const server = http.createServer(() => {});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const registry = `http://127.0.0.1:${server.address().port}`;
    const installed = path.join(store, '4.0.0-beta.4');
    write(installed, 'package.json', { version: '4.0.0-beta.4' });
    for (const file of [...policy.requiredFiles.source, ...policy.requiredFiles.runtime]) write(installed, file, file.endsWith('.json') ? {} : '');
    write(installed, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0-beta.4', revision: 'sha256:parts', registry });
    write(installed, '.engine-parts/parts/core.json', { name: 'core' });

    const isolated = isolateCli(t);
    // Every update check gives up on the registry after 3 seconds.
    const run = (script, ...args) => spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e', script, '--', ...args], {
        cwd: isolated, encoding: 'utf8', timeout: 25000,
        env: { ...process.env, COCOS_ENGINE_STORE: store, COCOS_ENGINE_REGISTRY: registry },
    });

    const install = run("require('./src/core/base/sentry').initSentry = () => {}; require('./workflow/engine-update').newerDefaultEngine = async () => { console.log('asked for the update notice'); return null; }; process.argv = [process.execPath, 'cocos', ...process.argv.slice(1)]; require('./src/cli');",
        'engine', 'install', 'core');
    assert.equal(install.status, 0, install.stderr || install.stdout);
    assert.match(install.stdout, /Nothing to install/);
    assert.doesNotMatch(install.stdout, /asked for the update notice/);

    // Record the timeout each process asks for, so a long one fails here without waiting for it.
    const record = "const timeout = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = ms => { console.error('registry timeout ' + ms); return timeout(ms); }; ";
    const cliScript = record + "require('./src/core/base/sentry').initSentry = () => {}; process.argv = [process.execPath, 'cocos', ...process.argv.slice(1)]; require('./src/cli');";
    for (const args of [['doctor', '--json'], ['engine', 'list', '--json']]) {
        const checked = run(cliScript, ...args);
        assert.equal(checked.status, 0, checked.stderr || checked.stdout);
        assert.match(checked.stderr, /registry timeout 3000\b/);
        const checkedReport = JSON.parse(checked.stdout);
        assert.equal(checkedReport.engine.version, '4.0.0-beta.4');
        assert.equal(checkedReport.engineUpdate, null);
    }

    const background = run(record + "const { selectProjectEngine } = require('./src/core/engine/selection'); selectProjectEngine().then(result => { console.log('selected ' + result.version); }).catch(error => { console.error(error); process.exitCode = 1; });");
    assert.equal(background.status, 0, background.stderr || background.stdout);
    assert.match(background.stdout, /selected 4\.0\.0-beta\.4/);
    assert.match(background.stderr, /registry timeout 3000\b/);
});
test('opening a project does not wait for the registry update notice', t => {
    const { root, engine, project } = fixture(t);
    write(project, 'settings/cocos.config.json', { version: '1.0.0', engineSdk: { path: '../custom engine', version: '4.0.0' } });
    const started = Date.now();
    const child = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e',
        "const update = require('./workflow/engine-update'); update.newerDefaultEngine = () => new Promise(() => {}); const { selectProjectEngine } = require('./src/core/engine/selection'); selectProjectEngine(process.argv[1]).then(result => { console.log('opened ' + result.path); }).catch(error => { console.error(error); process.exitCode = 1; });",
        '--', project], {
        cwd: cli, encoding: 'utf8', timeout: 15000,
        env: { ...process.env, TS_NODE_PROJECT: path.join(cli, 'tsconfig.json') },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const opened = child.stdout.split('\n').find(line => line.startsWith('opened '));
    assert.equal(fs.realpathSync(opened.slice('opened '.length)), engine);
    assert.ok(Date.now() - started < 10000, `selectProjectEngine waited ${Date.now() - started}ms for the registry`);
    assert.equal(fs.existsSync(path.join(root, 'custom engine', 'package.json')), true);
});
test('a failed inspection of the engine parts is reported, not taken for a complete engine', t => {
    const { root, engine } = fixture(t);
    const previous = process.env.COCOS_ENGINE_REGISTRY;
    t.after(() => { if (previous === undefined) delete process.env.COCOS_ENGINE_REGISTRY; else process.env.COCOS_ENGINE_REGISTRY = previous; });
    delete process.env.COCOS_ENGINE_REGISTRY;
    fs.writeFileSync(path.join(root, 'engine-parts.json'), fs.readFileSync(path.join(cli, 'engine-parts.json')));
    fs.rmSync(path.join(engine, 'engine-sdk.json'));
    write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'sha256:parts' });
    write(engine, '.engine-parts/parts/core.json', { name: 'core' });
    assert.equal(diagnose(root).partsError, null);

    write(root, 'config.local.json', { enginePath: './custom engine', engineRegistry: '' });
    const report = diagnose(root);
    assert.equal(report.ok, false);
    assert.equal(report.engine.version, '4.0.0');
    assert.equal(report.parts, null);
    assert.match(report.partsError, /engineRegistry .* must be a URL or a directory/);
    assert.match(report.errors[0], /Cannot inspect the engine parts of .*engineRegistry/);
});
