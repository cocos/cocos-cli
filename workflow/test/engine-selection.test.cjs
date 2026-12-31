/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname, setTimeout, clearTimeout */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, fork, spawnSync } = require('node:child_process');
const ts = require('typescript');
const { resolveEngineSelection, resolveRuntimeEnginePath, resolveEnginePath, readProjectEngineConfig, writeProjectEngineConfig, readGlobalEngineConfig, writeGlobalEngineConfig } = require('../engine-path');
const cli = path.resolve(__dirname, '../..');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine selection '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const previous = process.env.COCOS_ENGINE_STORE;
    process.env.COCOS_ENGINE_STORE = path.join(root, 'store');
    t.after(() => { if (previous === undefined) delete process.env.COCOS_ENGINE_STORE; else process.env.COCOS_ENGINE_STORE = previous; });
    return root;
}
function write(root, file, content) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
    return target;
}
function engine(root, name, version = '4.0.0', revision = 'custom-1') {
    write(root, `${name}/package.json`, { version });
    write(root, `${name}/engine-sdk.json`, { schemaVersion: 1, engineVersion: version, revision });
    for (const file of ['cc.config.json', 'cocos/core/platform/macro.ts', 'editor/engine-features/render-config.json']) write(root, `${name}/${file}`, '{}');
    const { runtime, web } = require('../../engine-compatibility.json').requiredFiles;
    for (const file of [...runtime, ...web]) write(root, path.join(name, file), '');
    write(root, `${name}/editor/engine-features/render-config.json`, { version: 'test', features: {}, categories: {} });
    return fs.realpathSync(path.join(root, name));
}
function sourceProcess(code, args = []) {
    return execFileSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e', code, '--', ...args], {
        cwd: cli, encoding: 'utf8', timeout: 45000, env: { ...process.env, TS_NODE_PROJECT: path.join(cli, 'tsconfig.json') },
    });
}
function compile(root, source, dest) {
    write(root, dest, ts.transpileModule(fs.readFileSync(path.join(cli, source), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText);
}

test('CLI startup error JSON is opt-in and only carries public failure fields', t => {
    const root = fixture(t);
    compile(root, 'src/entry/startup-error.ts', 'startup-error.js');
    const script = `
        const { reportStartupFailure } = require('./startup-error');
        const error = Object.assign(new Error('Missing engine'), {
            code: 'ENGINE_PATH_MISSING', path: 'missing', backend: { token: 'private' }
        });
        if (!reportStartupFailure(error)) console.error(error.message);
    `;
    const run = format => {
        const result = spawnSync(process.execPath, ['-e', script], {
            cwd: root, encoding: 'utf8', env: { ...process.env, COCOS_CLI_ERROR_FORMAT: format },
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, '');
        return result.stderr.trim();
    };
    assert.equal(run(''), 'Missing engine');
    assert.deepEqual(JSON.parse(run('json')), {
        type: 'startup-error', code: 'ENGINE_PATH_MISSING', message: 'Missing engine', path: 'missing',
    });
});

test('MCP rejects malformed ports and scene worker settings with JSON before importing the project', t => {
    const project = fixture(t);
    write(project, 'package.json', { name: 'game' });
    const script = `
        const { Command } = require('commander');
        const { McpServerCommand } = require('./src/commands/mcp-server');
        require('./src/mcp/start-server').startServer = () => { throw new Error('Unexpected server startup'); };
        const program = new Command();
        new McpServerCommand(program).register();
        program.parseAsync(process.argv.slice(1), { from: 'user' });
    `;
    for (const [option, value, code] of [
        ['--port', '123abc', 'INVALID_PORT'],
        ['--port', '1.1', 'INVALID_PORT'],
        ['--scene-worker', 'invalid', 'INVALID_SCENE_WORKER_POLICY'],
        ['--scene-idle-ms', 'invalid', 'INVALID_SCENE_WORKER_POLICY'],
    ]) {
        const result = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e', script,
            '--', 'start-mcp-server', '--project', project, option, value], {
            cwd: cli, encoding: 'utf8', timeout: 45000,
            env: { ...process.env, TS_NODE_PROJECT: path.join(cli, 'tsconfig.json'), COCOS_CLI_ERROR_FORMAT: 'json' },
        });
        assert.equal(result.status, 1, result.stderr);
        const failure = JSON.parse(result.stderr);
        assert.equal(failure.type, 'startup-error');
        assert.equal(failure.code, code);
        assert.ok(failure.message);
    }
});

test('PinK scans complete installations before selecting a compatible CLI', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const dir = engine(root, 'future', '5.0.0');
    const expected = { path: dir, version: '5.0.0', status: 'ready' };
    write(root, 'store/config.json', '{broken');
    write(root, 'package.json', '{broken');
    const selector = api.createEngineSelector({ projectRoot: root, cliRoot: root });
    assert.equal(api.validateEngineDirectory(dir).code, 'ENGINE_INCOMPATIBLE');
    assert.equal(selector.validateEngineDirectory(dir).code, 'CLI_POLICY_INVALID');
    const policy = require('../../engine-compatibility.json');
    write(root, 'engine-compatibility.json', { ...policy, stable: '~5.0.0' });
    assert.deepEqual(selector.validateEngineDirectory(dir), expected);

    const read = fs.readFileSync;
    const files = [];
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
        files.push(file);
        return read(file, ...args);
    });
    assert.deepEqual(api.validateEngineInstallation(dir), expected);
    assert.deepEqual(selector.validateEngineInstallation(dir, { type: 'custom', version: '5.0.0' }), expected);
    assert.ok(files.every(file => file.startsWith(dir + path.sep)), files.join(', '));
});

test('installation scans validate SDK metadata and build files independently of version support', t => {
    const { validateEngineInstallation: scan } = require('cocos-cli/engine-selection');
    const root = fixture(t);
    assert.equal(scan('relative').code, 'ENGINE_PATH_INVALID');
    assert.equal(scan(path.join(root, 'absent')).code, 'ENGINE_PATH_MISSING');
    assert.equal(scan(engine(root, 'invalid', 'not-a-version')).code, 'ENGINE_METADATA_INVALID');
    const version = '5.0.0-preview.1';
    const dir = engine(root, 'future', version);
    assert.equal(scan(dir).status, 'ready');
    assert.equal(scan(dir, { version: '5.0.0' }).code, 'ENGINE_VERSION_MISMATCH');
    write(dir, 'cc.config.json', '{broken');
    assert.equal(scan(dir).code, 'ENGINE_METADATA_INVALID');
    write(dir, 'cc.config.json', {});
    const loader = 'bin/.cache/dev-cli/web/loader.js';
    fs.unlinkSync(path.join(dir, loader));
    assert.equal(scan(dir).code, 'ENGINE_BUILD_INCOMPLETE');
    assert.equal(scan(dir).file, loader);
    write(dir, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: version, revision: 'managed' });
    assert.equal(scan(dir, { type: 'official' }).status, 'ready');
    assert.equal(scan(dir, { type: 'custom' }).code, 'ENGINE_TYPE_MISMATCH');
    fs.unlinkSync(path.join(dir, 'bin/.cache/dev-cli/editor/loader.js'));
    assert.equal(scan(dir).code, 'ENGINE_BUILD_INCOMPLETE');
    assert.equal(fs.existsSync(process.env.COCOS_ENGINE_STORE), false);
});

test('standalone directory validation returns stable reasons without touching project or global configuration', t => {
    const { validateEngineDirectory: check } = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const missing = path.join(root, 'missing');
    assert.equal(check(missing).status, 'missing');
    assert.equal(check(missing).code, 'ENGINE_PATH_MISSING');
    assert.equal(check('relative').code, 'ENGINE_PATH_INVALID');
    assert.equal(check(write(root, 'file', '')).code, 'ENGINE_PATH_INVALID');
    const dir = engine(root, 'local');
    assert.deepEqual(check(dir), { path: dir, version: '4.0.0', status: 'ready' });
    assert.equal(check(dir, { version: '4.0.1' }).code, 'ENGINE_VERSION_MISMATCH');
    assert.equal(check(dir, { cliRoot: root }).code, 'CLI_POLICY_INVALID');
    assert.equal(check(engine(root, 'future', '5.0.0')).code, 'ENGINE_INCOMPATIBLE');
    write(dir, 'cc.config.json', '{');
    assert.equal(check(dir).code, 'ENGINE_METADATA_INVALID');
    write(dir, 'cc.config.json', {});
    const file = 'bin/.cache/dev-cli/web/loader.js';
    fs.unlinkSync(path.join(dir, file));
    assert.equal(check(dir).code, 'ENGINE_BUILD_INCOMPLETE');
    assert.equal(check(dir).file, file);
    write(dir, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'managed' });
    assert.equal(check(dir, { type: 'official' }).status, 'ready');
    assert.equal(check(dir, { type: 'custom' }).code, 'ENGINE_TYPE_MISMATCH');
    write(dir, 'package.json', '{');
    assert.equal(check(dir).code, 'ENGINE_METADATA_INVALID');
    assert.equal(fs.existsSync(process.env.COCOS_ENGINE_STORE), false);
});

test('an empty project path cannot turn a project activation into a global change', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const custom = engine(root, 'team');
    api.addCustomEngine(custom);
    api.writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' } });
    const file = api.globalEngineConfigPath();
    const before = fs.readFileSync(file);
    for (const projectRoot of ['', '   ', null]) {
        const options = { projectRoot };
        const error = { code: 'ENGINE_CONFIG_INVALID', message: /projectRoot/ };
        assert.throws(() => api.activateCustomEngine(custom, options), error);
        assert.deepEqual(fs.readFileSync(file), before);
        assert.throws(() => api.createEngineSelector(options), error);
        assert.throws(() => api.resolveConfiguredEngine(options), error);
        assert.throws(() => api.locateEngine(options), error);
        assert.throws(() => api.listCustomEngines(options), error);
    }
    assert.equal(api.resolveConfiguredEngine().source, 'global');
});

test('independent PinK selectors bind different projects and CLI policies and re-read the files', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const first = engine(root, 'first');
    const second = engine(root, 'second');
    const a = path.join(root, 'project A');
    const b = path.join(root, 'project B');
    write(a, 'package.json', {});
    write(b, 'package.json', {});
    write(root, 'engine-compatibility.json', { ...require('../../engine-compatibility.json'), stable: '~5.0.0' });
    const options = { projectRoot: a };
    const one = api.createEngineSelector(options);
    options.projectRoot = b;
    const two = api.createEngineSelector(options);
    const otherCli = api.createEngineSelector({ projectRoot: a, cliRoot: root });
    one.addCustomEngine(first);
    two.addCustomEngine(second);
    one.activateCustomEngine(first);
    two.activateCustomEngine(second);
    assert.equal(one.selectEngine().path, first);
    assert.equal(two.selectEngine().path, second);
    assert.throws(() => otherCli.selectEngine(), { code: 'ENGINE_INCOMPATIBLE' });
    assert.equal(otherCli.validateEngineDirectory(first).code, 'ENGINE_INCOMPATIBLE');
    assert.equal(one.selectEngine({ explicitPath: second }).path, second);
    assert.equal(one.selectEngine().path, first);
    assert.equal(api.readGlobalEngineConfig().selection, undefined);
    fs.renameSync(first, path.join(root, 'moved'));
    assert.equal(one.listCustomEngines()[0].code, 'ENGINE_PATH_MISSING');
    assert.throws(() => one.activateCustomEngine(first), { code: 'ENGINE_PATH_MISSING' });
    assert.throws(() => one.selectEngine(), { code: 'ENGINE_PATH_MISSING', path: first });
    assert.equal(two.selectEngine().path, second);
    write(a, 'package.json', '{');
    assert.throws(() => one.selectEngine(), { code: 'ENGINE_CONFIG_INVALID' });
});

test('project and machine writers persist the unified engineSdk shape without leaking local paths', t => {
    const root = fixture(t);
    const metadata = { fallbackCli: { version: 'host-defined', other: [42] }, editor: { keep: true } };
    const file = write(root, 'package.json', { name: 'game', engineSdk: metadata });
    const selection = { type: 'official', version: '4.0.0-beta.3' };
    writeProjectEngineConfig(root, { selection, fallbackCli: null });
    assert.deepEqual(readProjectEngineConfig(root), { selection });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { name: 'game', engineSdk: { ...metadata, selection } });
    const custom = { type: 'custom', dirName: 'engine-01', version: selection.version };
    const customEngines = [engine(root, 'machine/engine-01', custom.version)];
    const officialLocation = path.join(root, 'cocos-default');
    writeGlobalEngineConfig({ selection: custom, customEngines, officialLocation });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'store/config.json'))), {
        engineSdk: { selection: custom, customEngines, officialLocation },
    });
    writeProjectEngineConfig(root, { selection: null });
    assert.deepEqual(readProjectEngineConfig(root), {});
    assert.equal(resolveEngineSelection(root, { projectRoot: root }).path, customEngines[0]);
    assert.throws(() => writeProjectEngineConfig(root, { selection: { ...custom, path: customEngines[0] } }), /selection.path/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { name: 'game', engineSdk: metadata });
});

test('PinK registration, global activation and project activation are independent', async t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const a = engine(root, 'Game A/engine');
    const b = engine(root, 'Game B/engine', '4.0.1');
    const projectRoot = path.join(root, 'Game B');
    const pkg = { name: 'b', engineSdk: { fallbackCli: { version: '0.2.0-beta.2' } } };
    const file = write(projectRoot, 'package.json', pkg);
    assert.equal(api.addCustomEngine(a).status, 'ready');
    const alias = path.join(root, 'alias');
    fs.symlinkSync(a, alias, 'junction');
    assert.throws(() => api.addCustomEngine(alias), { code: 'EEXIST' });
    assert.equal(api.addCustomEngine(b).status, 'ready');
    assert.deepEqual(api.listCustomEngines().map(item => item.selected), [false, false]);
    assert.equal(api.readGlobalEngineConfig().selection, undefined);
    const global = api.activateCustomEngine(a);
    const project = api.activateCustomEngine(b, { projectRoot });
    assert.deepEqual(project, { type: 'custom', dirName: 'engine', version: '4.0.1' });
    assert.deepEqual(global, { type: 'custom', dirName: 'engine', version: '4.0.0' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...pkg, engineSdk: { ...pkg.engineSdk, selection: project } });
    assert.deepEqual(JSON.parse(fs.readFileSync(api.globalEngineConfigPath())), {
        engineSdk: { customEngines: [a, b], selection: global },
    });
    assert.equal(api.selectEngine().path, a);
    assert.equal(api.selectEngine({ projectRoot }).path, b);
    assert.deepEqual(api.listCustomEngines({ projectRoot }).map(item => item.selected), [false, true]);
    await api.removeCustomEngine(a);
    assert.ok(fs.existsSync(a));
    assert.equal(api.readGlobalEngineConfig().selection, undefined);
    await api.removeCustomEngine(b);
    assert.throws(() => api.selectEngine({ projectRoot }), { code: 'ENGINE_NOT_REGISTERED' });
    const moved = engine(root, 'Different Machine/engine', '4.0.1');
    api.addCustomEngine(moved);
    assert.equal(api.selectEngine({ projectRoot }).path, moved);
});

test('indistinguishable custom registrations cannot replace an active engine or select by list order', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const first = engine(root, 'a/engine-01');
    const second = engine(root, 'b/engine-01');
    api.addCustomEngine(first);
    const selection = api.activateCustomEngine(first);
    assert.throws(() => api.addCustomEngine(second), { code: 'ENGINE_SELECTION_AMBIGUOUS' });
    assert.equal(api.selectEngine().path, first);
    write(root, 'store/config.json', { engineSdk: { selection, customEngines: [second, first] } });
    assert.throws(() => api.selectEngine(), { code: 'ENGINE_SELECTION_AMBIGUOUS' });
    assert.throws(() => api.activateCustomEngine(first), { code: 'ENGINE_SELECTION_AMBIGUOUS' });
    assert.ok(api.listCustomEngines().every(item => !item.selected && item.code === 'ENGINE_SELECTION_AMBIGUOUS'));
    assert.equal(api.selectEngine({ explicitPath: second }).path, second);
});

test('an incomplete duplicate cannot invalidate an existing portable binding', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const first = engine(root, 'a/engine');
    const second = engine(root, 'b/engine');
    api.addCustomEngine(first);
    api.activateCustomEngine(first);
    const previous = api.readGlobalEngineConfig();
    write(second, 'engine-sdk.json', { schemaVersion: 1, revision: 'bad', engineVersion: '4.0.1' });
    assert.equal(api.inspectCustomEngine(second).code, 'ENGINE_VERSION_MISMATCH');
    assert.throws(() => api.addCustomEngine(second), { code: 'ENGINE_SELECTION_AMBIGUOUS' });
    assert.throws(() => api.writeGlobalEngineConfig({ customEngines: [first, second] }), { code: 'ENGINE_SELECTION_AMBIGUOUS' });
    assert.deepEqual(api.readGlobalEngineConfig(), previous);
    assert.equal(api.selectEngine().path, first);
});

test('a removed project engine does not prevent selecting another version with the same directory name', async t => {
    const api = require('cocos-cli/engine-selection');
    const projectRoot = fixture(t);
    write(projectRoot, 'package.json', {});
    const first = engine(projectRoot, 'a/engine');
    const second = engine(projectRoot, 'b/engine', '4.0.1');
    const selector = api.createEngineSelector({ projectRoot });
    selector.addCustomEngine(first);
    selector.addCustomEngine(second);
    const original = selector.activateCustomEngine(first);
    await selector.removeCustomEngine(first);
    assert.deepEqual(api.readProjectEngineConfig(projectRoot).selection, original);
    assert.throws(() => selector.selectEngine(), { code: 'ENGINE_VERSION_MISMATCH' });
    assert.deepEqual(selector.listCustomEngines(), [{ path: second, selected: false, status: 'ready', version: '4.0.1' }]);
    assert.throws(() => selector.activateCustomEngine(second, { version: '4.0.0' }), { code: 'ENGINE_VERSION_MISMATCH' });
    selector.activateCustomEngine(second, { version: '4.0.1' });
    assert.equal(selector.selectEngine().path, second);
});

test('adding a custom directory cannot disable an existing official installation', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const dir = engine(root, 'store/4.0.0');
    api.writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' } });
    assert.throws(() => api.addCustomEngine(dir), /official installation/);
    assert.equal(api.selectEngine().path, dir);
    api.writeGlobalEngineConfig({ selection: null });
    write(dir, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'managed' });
    assert.throws(() => api.addCustomEngine(dir), /official installation/);
    assert.deepEqual(api.listCustomEngines(), []);
});

test('a registration overlapping the new official root can be unregistered but cannot be pinned to a project or trashed', async t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const projectRoot = path.join(root, 'game');
    const pkg = write(projectRoot, 'package.json', { name: 'game', engineSdk: { selection: { type: 'official', version: '4.0.1' } } });
    const original = fs.readFileSync(pkg);
    const dir = engine(root, 'official/engines/4.0.0');
    api.addCustomEngine(dir);
    api.writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' } });
    api.writeGlobalEngineConfig({ officialLocation: path.join(root, 'official') });

    const selector = api.createEngineSelector({ projectRoot });
    assert.throws(() => selector.activateCustomEngine(dir), { code: 'ENGINE_TYPE_MISMATCH' });
    assert.deepEqual(fs.readFileSync(pkg), original);
    const [entry] = selector.listCustomEngines();
    assert.equal(entry.status, 'incompatible');
    assert.equal(entry.code, 'ENGINE_TYPE_MISMATCH');
    await assert.rejects(selector.removeCustomEngine(dir, { trashItem: () => assert.fail('must not trash the official engine') }), /record only/);
    assert.deepEqual(api.readGlobalEngineConfig().customEngines, [dir]);
    await selector.removeCustomEngine(dir);
    assert.equal(api.selectEngine().path, dir);
});

test('removing a registration prefers its exact path after it becomes a directory alias', async t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const dir = engine(root, 'original');
    const alias = path.join(root, 'alias');
    api.writeGlobalEngineConfig({ customEngines: [dir, alias] });
    api.activateCustomEngine(dir);
    fs.symlinkSync(dir, alias, 'junction');
    await api.removeCustomEngine(alias);
    assert.deepEqual(api.readGlobalEngineConfig().customEngines, [dir]);
    assert.equal(api.selectEngine().path, dir);
});

test('PinK explains incompatible and missing registrations and refuses to activate them', async t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const dir = engine(root, 'changes');
    api.addCustomEngine(dir);
    const active = api.activateCustomEngine(dir);
    engine(root, 'changes', '4.0.1');
    assert.equal(api.listCustomEngines()[0].status, 'incompatible');
    assert.throws(() => api.activateCustomEngine(dir), /requires 4.0.0/);
    assert.deepEqual(api.readGlobalEngineConfig().selection, active);
    write(dir, 'package.json', { version: '4.0.0' });
    assert.match(api.inspectCustomEngine(dir).reason, /differs/);
    const unsupported = engine(root, 'future', '5.0.0');
    assert.equal(api.addCustomEngine(unsupported).status, 'incompatible');
    assert.throws(() => api.activateCustomEngine(unsupported), /5\.0\.0/);
    engine(root, 'changes');
    fs.unlinkSync(path.join(dir, 'bin/.cache/dev-cli/web/loader.js'));
    assert.match(api.listCustomEngines()[0].reason, /loader.js/);
    assert.throws(() => api.activateCustomEngine(dir), /loader.js/);
    assert.throws(() => api.selectEngine(), /loader.js/);
    fs.renameSync(dir, path.join(root, 'moved'));
    assert.equal(api.listCustomEngines()[0].status, 'missing');
    assert.throws(() => api.activateCustomEngine(dir), /not found/);
    await api.removeCustomEngine(dir);
    assert.deepEqual(api.readGlobalEngineConfig().customEngines, [unsupported]);
    write(root, 'store/config.json', { engineSdk: [] });
    assert.throws(() => api.listCustomEngines(), /engineSdk/);
});

test('PinK keeps the registration if the host cannot trash the directory', async t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const dir = engine(root, 'custom');
    api.addCustomEngine(dir);
    api.activateCustomEngine(dir);
    await assert.rejects(api.removeCustomEngine(dir, { trashItem: async () => { throw new Error('cancelled'); } }), /cancelled/);
    assert.equal(api.listCustomEngines()[0].selected, true);
    const trash = path.join(root, 'trash');
    await api.removeCustomEngine(dir, { trashItem: target => fs.renameSync(target, trash) });
    assert.ok(fs.existsSync(trash));
    assert.deepEqual(api.listCustomEngines(), []);
    assert.equal(api.readGlobalEngineConfig().selection, undefined);
});

test('removing a directory preserves a replacement activated while waiting for trash', async t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const first = engine(root, 'a/engine');
    const replacement = engine(root, 'b/engine');
    api.addCustomEngine(first);
    api.activateCustomEngine(first);
    await api.removeCustomEngine(first, { trashItem: async target => {
        fs.renameSync(target, path.join(root, 'trash'));
        api.writeGlobalEngineConfig({ customEngines: [replacement] });
        api.activateCustomEngine(replacement);
    } });
    assert.equal(api.selectEngine().path, replacement);
});

test('explicit > project > global > CLI local > built-in, with independent install roots', t => {
    const root = fixture(t);
    const builtin = engine(root, 'packages/engine');
    const local = engine(root, 'local engine');
    const official = engine(root, 'official/engines/4.0.0-beta.3', '4.0.0-beta.3');
    const custom = engine(root, 'somewhere/game/引擎 SDK');
    const explicit = engine(root, 'explicit engine');
    const projectRoot = path.join(root, 'game');
    write(projectRoot, 'package.json', { name: 'game', engineSdk: { fallbackCli: { version: '0.2.0-beta.2' } } });
    write(projectRoot, '.pink/settings.json', { 'cocos.toolchain': { engineSdk: { path: 'ignored' } } });
    assert.equal(resolveEngineSelection(root, { projectRoot }).path, builtin);
    write(root, 'config.local.json', { enginePath: 'local engine' });
    assert.equal(resolveEngineSelection(root).path, local);
    const global = { customEngines: [custom], selection: { type: 'official', version: '4.0.0-beta.3' }, officialLocation: path.join(root, 'official') };
    writeGlobalEngineConfig(global);
    assert.deepEqual(readGlobalEngineConfig(), global);
    assert.equal(resolveEngineSelection(root, { projectRoot }).source, 'global');
    assert.equal(fs.realpathSync(resolveRuntimeEnginePath(root)), official);
    assert.equal(fs.realpathSync(resolveEnginePath(root)), local);
    const sdk = { type: 'custom', dirName: path.basename(custom), version: '4.0.0' };
    writeProjectEngineConfig(projectRoot, { selection: { ...sdk, unused: 'not portable' } });
    assert.deepEqual(readProjectEngineConfig(projectRoot), { selection: sdk });
    assert.equal(resolveEngineSelection(root, { projectRoot }).path, custom);
    assert.equal(resolveEngineSelection(root, { projectRoot, explicitPath: path.relative(process.cwd(), explicit) }).path, explicit);
    writeProjectEngineConfig(projectRoot, { selection: null });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'))), { name: 'game', engineSdk: { fallbackCli: { version: '0.2.0-beta.2' } } });
    assert.equal(resolveEngineSelection(root, { projectRoot }).path, official);
    writeGlobalEngineConfig({ selection: sdk });
    assert.equal(resolveEngineSelection(root).path, custom);
    write(root, 'config.local.json', '{broken');
    assert.equal(resolveEngineSelection(root).path, custom);
    writeGlobalEngineConfig({ selection: null });
    assert.throws(() => resolveEngineSelection(root), /Cannot read CLI local configuration/);
});

test('official and custom pins cannot silently select the same installation', t => {
    const root = fixture(t);
    const official = { type: 'official', version: '4.0.0' };
    const custom = { type: 'custom', version: '4.0.0', dirName: '4.0.0' };
    const shared = engine(root, 'store/4.0.0');
    const separate = engine(root, 'official/engines/4.0.0', '4.0.0', 'official');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(alias);
    fs.symlinkSync(path.dirname(shared), path.join(alias, 'engines'), 'junction');
    const projectRoot = path.join(root, 'game');
    for (const [project, global] of [[official, custom], [custom, official]]) {
        write(projectRoot, 'package.json', { engineSdk: { selection: project } });
        writeGlobalEngineConfig({ customEngines: [shared], selection: global, officialLocation: null });
        assert.throws(() => resolveEngineSelection(root, { projectRoot }), /official.*custom.*same directory/i);
        assert.equal(resolveEngineSelection(root, { projectRoot, explicitPath: separate }).path, separate);

        writeGlobalEngineConfig({ selection: global, officialLocation: alias });
        assert.throws(() => resolveEngineSelection(root, { projectRoot }), /same directory/);
        writeGlobalEngineConfig({ selection: global, officialLocation: path.join(root, 'official') });
        assert.equal(resolveEngineSelection(root, { projectRoot }).path, project === official ? separate : shared);
    }
});

test('only bindings present in package.json are returned for read-modify-write', t => {
    const project = fixture(t);
    write(project, 'package.json', { name: 'game' });
    const bindings = readProjectEngineConfig(project);
    assert.deepEqual(bindings, {});
    bindings.selection = { type: 'official', version: '4.0.0' };
    writeProjectEngineConfig(project, bindings);
    assert.deepEqual(readProjectEngineConfig(project), bindings);
    writeProjectEngineConfig(project, { selection: null });
    writeProjectEngineConfig(project, readProjectEngineConfig(project));
    assert.deepEqual(readProjectEngineConfig(project), {});
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, 'package.json'))), { name: 'game' });
});

test('Windows installation roots must identify a drive or UNC share', { skip: process.platform !== 'win32' }, t => {
    fixture(t);
    for (const key of ['officialLocation', 'path']) {
        const settings = value => key === 'path' ? { customEngines: [value] } : { officialLocation: value };
        for (const value of ['/Cocos', '\\Cocos', 'C:Cocos']) {
            assert.throws(() => writeGlobalEngineConfig(settings(value)), /absolute directory/);
        }
        for (const value of ['C:/Cocos', '\\\\host\\share\\Cocos']) {
            writeGlobalEngineConfig(settings(value));
            const config = readGlobalEngineConfig();
            assert.equal(key === 'path' ? config.customEngines[0] : config.officialLocation, key === 'path' ? path.normalize(value) : value);
        }
    }
});

test('configured selection stops before CLI fallbacks and resolves uninstalled versions without writing files', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const projectRoot = path.join(root, 'game');
    const pkg = write(projectRoot, 'package.json', { engineSdk: { fallbackCli: { host: true } } });
    const selector = api.createEngineSelector({ cliRoot: root, projectRoot });
    write(root, 'config.local.json', '{broken');
    write(projectRoot, 'settings/cocos.config.json', '{broken');
    engine(root, 'packages/engine');
    assert.equal(api.resolveConfiguredEngine(), undefined);
    assert.equal(selector.resolveConfiguredEngine(), undefined);
    assert.equal(fs.existsSync(process.env.COCOS_ENGINE_STORE), false);

    const global = { type: 'official', version: '4.0.0-beta.3' };
    const officialLocation = path.join(root, 'not installed');
    api.writeGlobalEngineConfig({ selection: global, officialLocation });
    const config = api.globalEngineConfigPath();
    const machineBefore = fs.readFileSync(config);
    const expected = { source: 'global', ...global, path: path.join(officialLocation, 'engines', global.version) };
    assert.deepEqual(api.resolveConfiguredEngine(), expected);
    assert.deepEqual(selector.resolveConfiguredEngine(), expected);

    const project = { type: 'official', version: '9.0.0' };
    api.writeProjectEngineConfig(projectRoot, { selection: project });
    const projectBefore = fs.readFileSync(pkg);
    const target = { source: 'project', ...project, path: path.join(officialLocation, 'engines', project.version) };
    assert.deepEqual(api.resolveConfiguredEngine({ projectRoot }), target);
    assert.deepEqual(selector.resolveConfiguredEngine(), target);
    assert.deepEqual(fs.readFileSync(pkg), projectBefore);
    assert.deepEqual(fs.readFileSync(config), machineBefore);
    assert.equal(fs.existsSync(officialLocation), false);
    assert.deepEqual(fs.readdirSync(projectRoot).sort(), ['package.json', 'settings']);
    api.writeProjectEngineConfig(projectRoot, { selection: null });
    assert.deepEqual(selector.resolveConfiguredEngine(), expected);
});

test('configured custom paths use only registrations and never inspect installation metadata or aliases', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const first = path.join(root, 'a', 'team');
    const second = path.join(root, 'b', 'team');
    const selection = { type: 'custom', version: '4.0.0', dirName: 'team' };
    write(root, 'package.json', { engineSdk: { selection } });
    const config = write(root, 'store/config.json', { engineSdk: { customEngines: [first] } });
    const resolve = () => api.resolveConfiguredEngine({ projectRoot: root });
    const before = fs.readFileSync;
    const reads = [];
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
        reads.push(file);
        return before(file, ...args);
    });
    const exists = t.mock.method(fs, 'existsSync');
    assert.deepEqual(resolve(), { source: 'project', type: 'custom', version: selection.version, path: first });
    write(first, 'package.json', { version: '4.0.0' });
    write(second, 'package.json', { version: '4.0.1' });
    write(root, 'store/config.json', { engineSdk: { customEngines: [first, second] } });
    assert.throws(resolve, { code: 'ENGINE_SELECTION_AMBIGUOUS' });
    write(root, 'store/config.json', { engineSdk: { selection: { type: 'official', version: '4.0.1' } } });
    assert.throws(resolve, { code: 'ENGINE_NOT_REGISTERED' });
    assert.ok(reads.every(file => file === config || file === path.join(root, 'package.json')), JSON.stringify(reads));
    assert.equal(exists.mock.callCount(), 0);
});

test('configured selection rejects invalid configuration instead of falling back', t => {
    const api = require('cocos-cli/engine-selection');
    const root = fixture(t);
    const resolve = () => api.resolveConfiguredEngine({ projectRoot: root });
    const selection = { type: 'official', version: '4.0.0' };
    write(root, 'store/config.json', { engineSdk: { selection } });
    for (const invalid of ['{broken', { engineSdk: [] }, { engineSdk: { selection: { ...selection, version: '*' } } }]) {
        write(root, 'package.json', invalid);
        assert.throws(resolve, { code: 'ENGINE_CONFIG_INVALID', message: /package.json/ });
    }
    write(root, 'package.json', {});
    for (const invalid of ['{broken', { engineSdk: { selection: null } }, { engineSdk: { officialLocation: './relative' } },
        { engineSdk: { customEngines: ['relative'] } }]) {
        write(root, 'store/config.json', invalid);
        assert.throws(resolve, { code: 'ENGINE_CONFIG_INVALID', message: /config.json/ });
    }
    write(root, 'store/config.json', { engineSdk: { selection, customEngines: [path.join(root, 'store', selection.version)] } });
    assert.throws(resolve, { code: 'ENGINE_CONFIG_INVALID', message: /same directory/ });
});

test('an explicit path bypasses the project pin only for this call and still checks the actual engine', t => {
    const api = require('cocos-cli/engine-selection');
    const projectRoot = fixture(t);
    const selector = api.createEngineSelector({ projectRoot });
    const selection = { type: 'official', version: '4.0.0-beta.3' };
    const file = write(projectRoot, 'package.json', { engineSdk: { selection } });
    const original = fs.readFileSync(file);
    const pinned = engine(projectRoot, 'store/' + selection.version, selection.version);
    const temporary = engine(projectRoot, 'local', '4.0.0-beta.5');
    const override = { explicitPath: temporary };
    assert.equal(selector.selectEngine(override).version, '4.0.0-beta.5');
    assert.equal(selector.selectEngine().path, pinned);
    const unsupported = engine(projectRoot, 'future', '9.0.0');
    assert.throws(() => selector.selectEngine({ explicitPath: unsupported }), { code: 'ENGINE_INCOMPATIBLE' });
    fs.unlinkSync(path.join(temporary, 'cc.config.json'));
    assert.throws(() => selector.selectEngine(override), { code: 'ENGINE_BUILD_INCOMPLETE' });
    assert.deepEqual(fs.readFileSync(file), original);
});

test('legacy game tools cannot shadow package.json with a settings snapshot', t => {
    const root = fixture(t);
    const projectRoot = path.join(root, 'game');
    const global = engine(root, 'store/4.0.1', '4.0.1');
    const custom = engine(root, 'store/team');
    writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.1' } });
    write(projectRoot, 'package.json', {});
    assert.equal(resolveEngineSelection(root, { projectRoot, projectConfig: {} }).path, global);
    const request = { projectRoot, projectConfig: { path: '../old', version: '4.0.1' } };
    write(projectRoot, 'settings/cocos.config.json', { engineSdk: request.projectConfig });
    assert.throws(() => resolveEngineSelection(root, request), /Migrate engineSdk/);
    writeGlobalEngineConfig({ customEngines: [custom] });
    writeProjectEngineConfig(projectRoot, { selection: { type: 'custom', version: '4.0.0', dirName: 'team' } });
    assert.equal(resolveEngineSelection(root, request).path, custom);
    const snapshot = { projectRoot, projectConfig: { type: 'official', version: '4.0.1' } };
    assert.equal(resolveEngineSelection(root, snapshot).path, custom);
    assert.equal(resolveEngineSelection(root, { ...snapshot, explicitPath: global }).path, global);
    writeProjectEngineConfig(projectRoot, { selection: null });
    assert.throws(() => resolveEngineSelection(root, snapshot), /Migrate engineSdk/);
});

test('project lifecycle never overwrites bindings changed by PinK', t => {
    const root = fixture(t);
    const project = path.join(root, 'game');
    const file = write(project, 'package.json', { name: 'game', version: '1.0.0', engineSdk: { selection: { type: 'official', version: '4.0.0-beta.2' } } });
    const bindings = { selection: { type: 'custom', dirName: 'team', version: '4.0.0-beta.3' } };
    sourceProcess(`
        const { Project } = require('./src/core/project/script');
        const { readProjectEngineConfig, writeProjectEngineConfig } = require('./workflow/engine-path');
        const project = new Project();
        (async () => {
            await project.open(process.argv[1]);
            writeProjectEngineConfig(process.argv[1], JSON.parse(process.argv[2]));
            const results = await Promise.all([project.updateInfo('name', 'renamed'), project.updateInfo('version', '1.1.0')]);
            require('node:assert/strict').deepEqual(results, [true, true]);
            require('node:assert/strict').deepEqual(readProjectEngineConfig(process.argv[1]), JSON.parse(process.argv[2]));
            writeProjectEngineConfig(process.argv[1], { selection: null });
            await project.close();
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `, [project, JSON.stringify(bindings)]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { name: 'renamed', version: '1.1.0' });
});

test('CLI project edits and external engine binding writes preserve both sets of changes', t => {
    const root = fixture(t);
    const file = write(root, 'package.json', { name: 'game', version: '1.0.0' });
    const writer = write(root, 'writer.cjs', `
        const { writeProjectEngineConfig } = require(process.cwd() + '/workflow/engine-path');
        process.once('message', () => {
            for (let i = 0; i < 30; i++) {
                writeProjectEngineConfig(__dirname, { selection: { type: 'official', version: '4.0.' + i } });
            }
            process.disconnect();
        });
        process.send('ready');
    `);
    sourceProcess(`
        const { Project } = require('./src/core/project/script');
        const { once } = require('node:events');
        const assert = require('node:assert/strict');
        (async () => {
            const project = new Project();
            await project.open(process.argv[1]);
            const child = require('node:child_process').fork(process.argv[2], [], { execArgv: [] });
            const exit = once(child, 'exit');
            await once(child, 'message');
            child.send('go');
            for (let i = 0; i < 30; i++) assert.ok(await project.updateInfo('fields.key' + i, i));
            assert.deepEqual(await exit, [0, null]);
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `, [root, writer]);
    const pkg = JSON.parse(fs.readFileSync(file));
    assert.equal(pkg.engineSdk.selection.version, '4.0.29');
    assert.equal(Object.keys(pkg.fields).length, 30);
    assert.deepEqual(fs.readdirSync(root).sort(), ['package.json', 'writer.cjs']);
});

test('a suspended writer keeps its lock until it exits, even past the old stale timeout', t => {
    const root = fixture(t);
    const file = write(root, 'package.json', { name: 'game' });
    const lock = file + '.cocos-lock';
    const { updateProjectPackage } = require('../engine-path');
    updateProjectPackage(root, pkg => {
        fs.utimesSync(lock, 1, 1);
        execFileSync(process.execPath, ['-e', `
            const { writeProjectEngineConfig } = require('./workflow/engine-path');
            require('node:assert/strict').throws(() => writeProjectEngineConfig(process.argv[1],
                { selection: { type: 'official', version: '4.0.0' } }), { code: 'ELOCKED' });
        `, root], { cwd: cli, stdio: 'pipe' });
        pkg.name = 'edited';
    });
    writeProjectEngineConfig(root, { selection: { type: 'official', version: '4.0.1' } });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { name: 'edited', engineSdk: { selection: { type: 'official', version: '4.0.1' } } });
    assert.deepEqual(fs.readdirSync(root), ['package.json']);
});

test('an interrupted write leaves the previous package intact and the next writer can recover', t => {
    const root = fixture(t);
    const file = write(root, 'package.json', { name: 'game' });
    execFileSync(process.execPath, ['-e', `
        require('./workflow/engine-path').updateProjectPackage(process.argv[1], pkg => {
            pkg.name = 'uncommitted';
            process.exit(0);
        });
    `, root], { cwd: cli });
    assert.equal(fs.readdirSync(file + '.cocos-lock').length, 1);
    writeProjectEngineConfig(root, { selection: { type: 'official', version: '4.0.1' } });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { name: 'game', engineSdk: { selection: { type: 'official', version: '4.0.1' } } });
    assert.deepEqual(fs.readdirSync(root), ['package.json']);
});

test('project writes reclaim an abandoned lock and retain file permissions', t => {
    const root = fixture(t);
    const file = write(root, 'package.json', { name: 'game' });
    const lock = file + '.cocos-lock';
    fs.mkdirSync(lock);
    fs.utimesSync(lock, 1, 1);
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    writeProjectEngineConfig(root, { selection: { type: 'official', version: '4.0.0' } });
    assert.equal(readProjectEngineConfig(root).selection.version, '4.0.0');
    assert.equal(fs.existsSync(lock), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('malformed legacy bindings cannot silently select the machine default', t => {
    const root = fixture(t);
    const projectRoot = path.join(root, 'game');
    write(projectRoot, 'package.json', {});
    const global = engine(root, 'store/4.0.0');
    writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' } });
    for (const file of ['cocos.config.json', 'settings/cocos.config.json']) {
        for (const engineSdk of [null, [], '../my-engine', 42]) {
            write(projectRoot, file, { engineSdk });
            assert.throws(() => resolveEngineSelection(root, { projectRoot }), /engineSdk.*cocos.config.json.*object/);
            assert.equal(resolveEngineSelection(root, { projectRoot, explicitPath: global }).source, 'explicit');
        }
        write(projectRoot, file, { engineSdk: {} });
        assert.equal(resolveEngineSelection(root, { projectRoot }).source, 'global');
    }
    write(projectRoot, 'settings/cocos.config.json', { engineSdk: null });
    writeProjectEngineConfig(projectRoot, { selection: { type: 'official', version: '4.0.0' } });
    assert.equal(resolveEngineSelection(root, { projectRoot }).source, 'project');
});

test('normal startup cannot overwrite unreadable settings and fall back to the global engine', t => {
    const root = fixture(t);
    const project = path.join(root, 'game');
    write(project, 'package.json', { name: 'game', version: '1.0.0' });
    writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' } });
    engine(root, 'store/4.0.0');
    const broken = '{"engineSdk":{"path":"../custom"},"keep":true,}';
    const settings = write(project, 'settings/cocos.config.json', broken);
    sourceProcess(`
        const assert = require('node:assert/strict');
        const { selectProjectEngine } = require('./src/core/engine/selection');
        (async () => {
            for (const readOnly of [true, false]) {
                await assert.rejects(selectProjectEngine(process.argv[1], undefined, { readOnly }), /cocos.config.json/);
            }
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `, [project]);
    assert.equal(fs.readFileSync(settings, 'utf8'), broken);
});

test('legacy relocation keeps the old pin until package.json contains a valid replacement', t => {
    const root = fixture(t);
    const project = path.join(root, 'game');
    const legacy = { path: '../original', version: '4.0.0-beta.3' };
    write(project, 'package.json', { name: 'game', version: '1.0.0' });
    write(project, 'cocos.config.json', { version: '1.0.0', engineSdk: legacy, engine: { keep: true } });
    writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0-beta.2' } });
    engine(root, 'store/4.0.0-beta.2', '4.0.0-beta.2');
    const settings = path.join(project, 'settings/cocos.config.json');
    const save = () => sourceProcess(`
        const { configurationManager } = require('./src/core/configuration');
        (async () => {
            await configurationManager.initialize(process.argv[1]);
            await configurationManager.save(true);
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `, [project]);
    save();
    assert.deepEqual(JSON.parse(fs.readFileSync(settings)).engineSdk, legacy);
    assert.throws(() => resolveEngineSelection(root, { projectRoot: project }), /engineSdk.*package.json/);
    writeProjectEngineConfig(project, { selection: { type: 'custom', dirName: 'team', version: legacy.version } });
    const selected = engine(root, 'store/team', legacy.version);
    writeGlobalEngineConfig({ customEngines: [selected] });
    assert.equal(resolveEngineSelection(root, { projectRoot: project }).path, selected);
    save();
    const migrated = JSON.parse(fs.readFileSync(settings));
    assert.equal(migrated.engineSdk, undefined);
    assert.deepEqual(migrated.engine, { keep: true });
});

for (const [platform, relativeStore] of [
    ['darwin', 'Library/Application Support/cocos-default/engines'],
    ['win32', 'redirected-roaming/cocos-default/engines'],
    ['linux', '.cocos/engines'],
]) {
    test(platform + ' official installs use the platform store without relocating global settings', t => {
        const home = fs.realpathSync(fixture(t));
        const api = require('cocos-cli/engine-selection');
        const { engineStoreRoot } = require('../engine-parts');
        t.mock.method(os, 'platform', () => platform);
        t.mock.method(os, 'homedir', () => home);
        const originalAppData = process.env.APPDATA;
        t.after(() => {
            if (originalAppData === undefined) delete process.env.APPDATA;
            else process.env.APPDATA = originalAppData;
        });
        process.env.APPDATA = path.join(home, 'redirected-roaming');
        delete process.env.COCOS_ENGINE_STORE;
        const store = path.join(home, relativeStore);
        const config = path.join(home, '.cocos/engines/config.json');
        assert.equal(engineStoreRoot(), store);
        assert.equal(api.getDefaultEngineInstallPath(), store);
        assert.equal(api.getEngineInstallPath(), store);
        assert.equal(fs.existsSync(config), false);
        assert.equal(fs.existsSync(store), false);
        assert.equal(api.globalEngineConfigPath(), config);
        assert.equal(api.locateEngine({ cliRoot: home }).store, store);
        api.writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' } });
        assert.equal(api.locateEngine().path, path.join(store, '4.0.0'));
        assert.equal(fs.existsSync(path.join(store, '4.0.0')), false);
        const installed = engine(store, '4.0.0');
        assert.equal(api.selectEngine().path, installed);
        assert.equal(resolveRuntimeEnginePath(home), installed);
        assert.equal(JSON.parse(fs.readFileSync(config)).engineSdk.officialLocation, undefined);

        const customRoot = path.join(home, 'other');
        api.writeGlobalEngineConfig({ officialLocation: customRoot });
        assert.equal(api.locateEngine().path, path.join(customRoot, 'engines/4.0.0'));
        assert.equal(api.getDefaultEngineInstallPath(), store);
        assert.equal(api.getEngineInstallPath(), path.join(customRoot, 'engines'));
        api.writeGlobalEngineConfig({ officialLocation: null });
        assert.equal(api.getEngineInstallPath(), store);
        assert.equal(api.locateEngine().path, path.join(store, '4.0.0'));
        if (platform === 'win32') {
            delete process.env.APPDATA;
            assert.equal(engineStoreRoot(), path.join(home, 'AppData/Roaming/cocos-default/engines'));
        }
    });
}

test('installation paths do not require a working selection or an open project', t => {
    const root = fixture(t);
    const selector = require('cocos-cli/engine-selection').createEngineSelector({ projectRoot: path.join(root, 'missing') });
    const store = path.join(root, 'store');
    writeGlobalEngineConfig({ selection: { type: 'custom', dirName: 'unregistered', version: '4.0.0' } });
    assert.equal(selector.getDefaultEngineInstallPath(), store);
    assert.equal(selector.getEngineInstallPath(), store);
    const officialLocation = path.join(root, 'install');
    writeGlobalEngineConfig({ officialLocation });
    assert.equal(selector.getEngineInstallPath(), path.join(officialLocation, 'engines'));
    assert.equal(fs.existsSync(officialLocation), false);
    write(store, 'config.json', '{invalid');
    assert.equal(selector.getDefaultEngineInstallPath(), store);
    assert.throws(() => selector.getEngineInstallPath(), /config.json/);
});

test('default global file is independent of redirected installations and preserves unrelated data', t => {
    const home = fixture(t);
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.COCOS_ENGINE_STORE;
    const file = write(home, '.cocos/engines/config.json', { keep: true });
    const installed = engine(home, 'redirected/engines/4.0.0');
    const output = execFileSync(process.execPath, ['-e', `
        const api = require('./workflow/engine-path');
        api.writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' }, officialLocation: process.argv[1] });
        console.log(api.resolveEngineSelection(process.cwd()).path);
    `, path.join(home, 'redirected')], { cwd: cli, env, encoding: 'utf8' });
    assert.equal(output.trim(), installed);
    assert.equal(JSON.parse(fs.readFileSync(file)).keep, true);
});

test('configuration errors do not replace existing files or silently select another version', t => {
    const root = fixture(t);
    const selected = engine(root, 'packages/engine');
    const file = write(root, 'package.json', { name: 'test' });
    assert.throws(() => writeProjectEngineConfig(root, { selection: { type: 'official', version: 'latest' } }), /selection.version/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { name: 'test' });
    write(root, 'store/config.json', '{broken');
    assert.throws(() => resolveEngineSelection(root), /config.json/);
    assert.equal(resolveEngineSelection(root, { explicitPath: selected }).path, selected);
    assert.throws(() => writeGlobalEngineConfig({}), /config.json/);
    assert.equal(fs.readFileSync(path.join(root, 'store/config.json'), 'utf8'), '{broken');
    write(root, 'store/config.json', { engineSdk: { officialLocation: 'relative' } });
    assert.throws(() => resolveEngineSelection(root), /officialLocation/);
});

test('project pins are complete, never merged with the global default', t => {
    const root = fixture(t);
    engine(root, 'packages/engine');
    writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0' } });
    for (const engineSdk of [null, [], {}, { version: '4.0.0' }, { type: 'unknown', version: '4.0.0' },
        { type: 'official', version: '^4.0.0' }, { type: 'official', version: '../foo' }, { type: 'official' }]) {
        write(root, 'package.json', { engineSdk: { selection: engineSdk } });
        assert.throws(() => resolveEngineSelection(root, { projectRoot: root }), /engineSdk.selection/);
    }
    for (const invalid of [undefined, '', '.', '..', 'x/y', 'x\\y', 'C:engine', ' bad ']) {
        write(root, 'package.json', { engineSdk: { selection: { type: 'custom', version: '4.0.0', dirName: invalid } } });
        assert.throws(() => resolveEngineSelection(root, { projectRoot: root }), /engineSdk.selection.dirName/);
    }
    write(root, 'package.json', { engineSdk: { selection: { type: 'official', version: '4.0.0' } } });
    assert.throws(() => resolveEngineSelection(root, { projectRoot: root }), /no fallback/);
    engine(root, 'store/4.0.0', '4.0.1');
    assert.throws(() => resolveEngineSelection(root), /requires 4.0.0; actual 4.0.1/);
});

test('invalid selected paths and identity mismatches fail without falling back', t => {
    const root = fixture(t);
    const selected = engine(root, 'packages/engine');
    assert.throws(() => resolveEngineSelection(root, { explicitPath: path.join(root, 'missing') }), /no fallback/);
    assert.throws(() => resolveEngineSelection(root, { explicitPath: '' }), /non-empty/);
    assert.equal(resolveEngineSelection(root, { explicitPath: selected, projectConfig: { type: 'official', version: '4.0.1' } }).version, '4.0.0');
    assert.throws(() => resolveEngineSelection(root, { projectConfig: { type: 'official', version: '' } }), /engineSdk.selection.version.*exact/);
    assert.equal(resolveEngineSelection(root, { explicitPath: selected, projectConfig: { type: 'official', version: '4.0.0', revision: 'stale' } }).revision, 'custom-1');
    write(selected, 'engine-sdk.json', { schemaVersion: 1, engineVersion: '4.0.1', revision: 'wrong' });
    assert.throws(() => resolveEngineSelection(root), /engineVersion differs from package.json.version/);
    write(selected, 'engine-sdk.json', { engineVersion: '4.0.1' });
    assert.throws(() => resolveEngineSelection(root), /Invalid engine-sdk.json/);
});

test('source engines expose actual version without inventing a revision', t => {
    const root = fixture(t);
    write(root, 'packages/engine/package.json', { version: '4.0.0-alpha.32' });
    const result = resolveEngineSelection(root);
    assert.equal(result.version, '4.0.0-alpha.32');
    assert.equal(result.revision, undefined);
});

test('independent project processes can select different versions and ignore legacy revision pins', t => {
    const root = fixture(t);
    const select = `
        const assert = require('node:assert/strict');
        const { selectProjectEngine } = require('./src/core/engine/selection');
        const { GlobalPaths } = require('./src/global');
        selectProjectEngine(process.argv[1]).then(result => {
            assert.equal(result.path, process.argv[2]);
            assert.equal(GlobalPaths.enginePath, result.path);
            assert.equal(result.version, process.argv[3]);
            assert.equal(result.revision, 'custom-1');
            assert.equal(result.source, 'project');
            console.log('selected project engine');
        }).catch(error => { console.error(error); process.exitCode = 1; });
    `;
    for (const version of ['4.0.0-beta.2', '4.0.0-beta.3']) {
        const name = `engine-${version}`;
        const selected = engine(root, 'store/' + name, version);
        const project = path.join(root, `project-${version}`);
        const config = { version: '1.0.0', engineSdk: { selection: { type: 'custom', dirName: name, version, revision: 'stale' } } };
        writeGlobalEngineConfig({ customEngines: [selected] });
        const filename = write(project, 'package.json', config);
        const before = fs.readFileSync(filename, 'utf8');
        assert.match(sourceProcess(select, [project, selected, version]), /selected project engine/);
        assert.equal(fs.readFileSync(filename, 'utf8'), before);
    }
});

test('explicit API override wins over the CLI override, and a process cannot switch engines', t => {
    const root = fixture(t);
    const selected = engine(root, 'explicit');
    const other = engine(root, 'other');
    const project = path.join(root, 'project');
    write(project, 'package.json', { version: '1.0.0', engineSdk: { selection: { type: 'custom', dirName: 'missing', version: '4.0.0' } } });
    sourceProcess(`
        const assert = require('node:assert/strict');
        const { selectProjectEngine, selectEnginePath } = require('./src/core/engine/selection');
        const { setEnginePathOverride } = require('./src/global');
        setEnginePathOverride(process.argv[3]);
        selectProjectEngine(process.argv[1], process.argv[2]).then(result => {
            assert.equal(result.path, process.argv[2]);
            assert.throws(() => selectEnginePath(process.argv[3]), /Cannot switch/);
        }).catch(error => { console.error(error); process.exitCode = 1; });
    `, [project, selected, other]);
});

test('CLI engine-path option reaches project creation before default settings are generated', t => {
    const root = fixture(t);
    const selected = engine(root, 'CLI engine');
    const target = path.join(root, 'new project');
    sourceProcess(`
        const assert = require('node:assert/strict');
        require('./src/core/base/sentry').initSentry = () => {};
        const { getEngineSelection } = require('./src/global');
        const selected = process.argv[1];
        const project = process.argv[2];
        process.on('exit', code => {
            if (code === 0) assert.equal(getEngineSelection()?.path, selected);
        });
        process.argv = [process.execPath, 'cocos', 'create', '--project', project, '--engine-path', selected];
        require('./src/cli');
    `, [selected, target]);
    assert.equal(fs.existsSync(path.join(target, 'package.json')), true);
});

test('CLI help and version do not read local engine configuration or engine files', () => {
    for (const argument of ['--help', '--version', 'build --help']) {
        const output = sourceProcess(`
            const fs = require('node:fs');
            let forbiddenReads = 0;
            for (const name of ['existsSync', 'readFileSync', 'statSync', 'realpathSync']) {
                const original = fs[name];
                fs[name] = function(file, ...args) {
                    const p = String(file).replaceAll('\\\\', '/');
                    if (p.endsWith('/engines/config.json') || p.endsWith('/config.local.json') || p.includes('/packages/engine/')) {
                        forbiddenReads++;
                        console.error(new Error('Unexpected engine read: ' + p).stack);
                        throw new Error('Engine unavailable for help');
                    }
                    return original.call(this, file, ...args);
                };
                Object.assign(fs[name], original);
            }
            process.on('exit', () => { if (forbiddenReads) throw new Error('Help read engine inputs'); });
            require('./src/core/base/sentry').initSentry = () => {};
            process.argv = [process.execPath, 'cocos', ...process.argv[1].split(' ')];
            require('./src/cli');
        `, [argument]);
        if (argument === '--version') assert.equal(output.trim(), require('../../package.json').version);
        else assert.match(output, /Usage:/);
    }
});

test('compiler worker uses the parent-selected engine rather than its local default', async t => {
    const root = fixture(t);
    const selected = engine(root, 'selected engine');
    engine(root, 'decoy engine');
    write(root, 'config.local.json', { enginePath: 'decoy engine' });
    compile(root, 'src/global.ts', 'dist/global.js');
    compile(root, 'src/core/engine/selection.ts', 'dist/core/engine/selection.js');
    compile(root, 'src/core/engine/compile-worker.ts', 'dist/core/engine/compile-worker.js');
    write(root, 'workflow/engine-selection.js', fs.readFileSync(path.join(cli, 'workflow/engine-selection.js'), 'utf8'));
    write(root, 'workflow/engine-path.js', fs.readFileSync(path.join(cli, 'workflow/engine-path.js'), 'utf8'));
    write(root, 'workflow/engine-parts.js', fs.readFileSync(path.join(cli, 'workflow/engine-parts.js'), 'utf8'));
    write(root, 'workflow/engine-compatibility.js', fs.readFileSync(path.join(cli, 'workflow/engine-compatibility.js'), 'utf8'));
    write(root, 'engine-compatibility.json', fs.readFileSync(path.join(cli, 'engine-compatibility.json'), 'utf8'));
    const log = path.join(root, 'compiler-calls.jsonl');
    write(root, 'packages/engine-compiler/dist/index.js', `exports.compileEngine = async (enginePath, web) => require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ enginePath, web: !!web }) + '\\n');`);
    await new Promise((resolve, reject) => {
        const worker = fork(path.join(root, 'dist/core/engine/compile-worker.js'), [], { execArgv: [], stdio: 'pipe', env: { ...process.env, NODE_PATH: path.join(cli, 'node_modules') } });
        let done = false;
        const timeout = setTimeout(() => { worker.kill(); reject(new Error('Worker timed out')); }, 15000);
        worker.on('error', reject);
        worker.on('message', message => { if (message.type === 'done') done = true; if (message.type === 'error') reject(new Error(message.message)); });
        worker.on('exit', code => { clearTimeout(timeout); if (code === 0 && done) resolve(); else reject(new Error(`Worker failed: ${code}`)); });
        worker.send({ type: 'start', enginePath: selected });
    });
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse), [{ enginePath: selected, web: false }, { enginePath: selected, web: true }]);
});

test('compile coordinator passes the explicit path and rejects an exit without completion', () => {
    sourceProcess(`
        const assert = require('node:assert/strict');
        const { EventEmitter } = require('node:events');
        const cp = require('node:child_process');
        cp.fork = () => {
            const worker = new EventEmitter();
            worker.send = request => {
                assert.equal(request.enginePath, 'explicit engine path');
                assert.equal(request.force, true);
                process.nextTick(() => worker.emit('exit', 0));
            };
            return worker;
        };
        const { startCompileEngineProcess } = require('./src/core/engine/compile-process');
        assert.rejects(startCompileEngineProcess(true, 'explicit engine path'), /before completion/)
            .catch(error => { console.error(error); process.exitCode = 1; });
    `);
});
