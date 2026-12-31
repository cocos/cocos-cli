'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { deflateSync } = require('node:zlib');
const { queryApi } = require('./capabilities.cjs');
const { seedBaseline } = require('./engine-baseline.cjs');
const { revision } = require('./engine-format.cjs');
const { STATE_FILE, get, put: save } = require('./engine-state.cjs');
const { normalizeProbe } = require('./engine-probe.cjs');
const { selectedEngine } = require('./engine-selection.cjs');
const { capture } = require('./engine-sources.cjs');
const { sceneHint } = require('./scene-hint.cjs');
const { handle: startup, routes } = require('../hooks/pink-startup-check.cjs');

function fixture(t) {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cocos-engine-node-')));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const engine = path.join(root, '引擎目录');
    const project = path.join(root, 'game');
    const cli = path.join(root, 'cli');
    function put(directory, relative, data) {
        const filename = path.join(directory, relative);
        mkdirSync(path.dirname(filename), { recursive: true });
        writeFileSync(filename, data);
        return filename;
    }
    put(engine, 'package.json', '{"name":"fixture-engine","version":"4.0.0"}');
    put(engine, 'cc.config.json', '{"features":{}}');
    put(cli, 'package.json', '{"name":"fixture-cli","version":"0.1"}');
    put(project, 'package.json', '{"pink":{"from":"pink"}}');
    mkdirSync(path.join(project, 'assets'));
    function copyEngineResolver(target) {
        for (const file of ['workflow/engine-path.js', 'workflow/engine-parts.js']) {
            put(target, file, readFileSync(path.resolve(__dirname, '../../../..', file)));
        }
    }
    return { root, engine, project, cli, put, copyEngineResolver };
}

function runTool(project, tool, ...args) {
    return runToolWithEnv(project, {}, tool, ...args);
}

function runToolWithEnv(project, overrides, tool, ...args) {
    const home = path.dirname(project);
    const ignored = ['PATH', 'COCOS_AGENT_NODE', 'COCOS_AGENT_SDK', 'COCOS_CLI_ROOT', 'COCOS_ENGINE_ROOT'];
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !ignored.includes(name.toUpperCase())));
    return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, tool + '.cjs'),
        '--project', project, ...args], { encoding: 'utf8', env: { ...env, PATH: '', HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, COCOS_ENGINE_STORE: home, NODE_PATH: path.resolve(__dirname, '../../../../node_modules'), ...overrides } });
}

function runEngine({ engine, project, cli }, ...args) {
    return runTool(project, 'engine-update', '--engine', engine, '--cli', cli, ...args);
}

function git(directory, ...args) {
    const result = spawnSync('git', ['-C', directory, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

test('older SDKs cannot silently ignore the engine pinned in package.json', t => {
    const { cli, project, engine, put } = fixture(t);
    const bundled = path.join(cli, 'packages/engine');
    put(bundled, 'package.json', '{"version":"4.0.3"}');
    put(project, 'package.json', JSON.stringify({ engineSdk: { selection: { type: 'custom', version: '4.0.0', dirName: path.basename(engine) } } }));
    const select = explicit => selectedEngine(project, cli, process.execPath, explicit, { prepare: true });
    assert.throws(() => select(), /package.json.*engineSdk.selection/);
    assert.throws(() => select(bundled), /4.0.0.*4.0.3/);
    put(cli, 'workflow/engine-path.js', 'exports.resolveEngineSelection = (_, request) => ({ path: request.explicitPath || request.projectConfig.path });');
    put(cli, 'dist/core/engine/parts/index.js', 'exports.prepareEngine = request => { if (!request.explicitPath) throw Error("unexpected install"); };');
    assert.throws(() => select(), /package.json.*engineSdk.selection/);
    assert.throws(() => select(bundled), /4.0.0.*4.0.3/);
    assert.equal(select(engine).path, engine);
    for (const [pin, field] of [
        [{ version: '4.0.0' }, /engineSdk.selection.type/],
        [{ type: 'custom', version: '4.0.0' }, /engineSdk.selection.dirName/],
        [{ type: 'custom', version: '4.0.0', path: '../team' }, /engineSdk.selection.path/],
        [{ type: 'official', version: '4.0.0', path: engine }, /engineSdk.selection.path/],
    ]) {
        put(project, 'package.json', JSON.stringify({ engineSdk: { selection: pin } }));
        assert.throws(() => select(engine), field);
    }
    put(project, 'package.json', '{}');
    put(project, 'settings/cocos.config.json', JSON.stringify({ engineSdk: { path: engine } }));
    assert.equal(selectedEngine(project, cli, process.execPath).path, engine);
});

test('a legacy SDK cannot silently override a global default with its bundled engine', t => {
    const { cli, project, engine, put, root } = fixture(t);
    const previous = process.env.COCOS_ENGINE_STORE;
    process.env.COCOS_ENGINE_STORE = root;
    t.after(() => { if (previous === undefined) delete process.env.COCOS_ENGINE_STORE; else process.env.COCOS_ENGINE_STORE = previous; });
    const bundled = path.join(cli, 'packages/engine');
    put(bundled, 'package.json', '{"version":"4.0.3"}');
    const select = explicit => selectedEngine(project, cli, process.execPath, explicit);
    put(root, 'config.json', JSON.stringify({ engineSdk: { officialLocation: root } }));
    assert.equal(select().path, bundled);
    put(root, 'config.json', JSON.stringify({ engineSdk: { customEngines: [engine], selection: { type: 'custom', version: '4.0.0', dirName: path.basename(engine) } } }));
    assert.throws(() => select(), /全局.*engineSdk.selection/);
    assert.equal(select(bundled).path, bundled);
    put(cli, 'workflow/engine-path.js', 'exports.resolveEngineSelection = (_, r) => ({ path: r.explicitPath || r.projectConfig.path || "ignored" });');
    assert.throws(() => select(), /全局.*engineSdk.selection/);
    assert.equal(select(engine).path, engine);
    put(project, 'settings/cocos.config.json', JSON.stringify({ engineSdk: { path: engine } }));
    assert.equal(select().path, engine);
});

test('a stale declaration cannot replace a saved or temporary engine override', t => {
    const { project, root, cli, engine, copyEngineResolver, put } = fixture(t);
    copyEngineResolver(cli);
    put(cli, 'dist/cli.js', '');
    put(root, 'legacy/dist/cli.js', '');
    put(root, 'legacy/packages/engine/package.json', '{"version":"4.0.3"}');
    put(root, 'legacy/packages/engine/cc.d.ts', '');
    put(project, 'temp/declarations/cc.d.ts', '/// <reference path="../../../legacy/packages/engine/cc.d.ts"/>');
    const env = { ...process.env, COCOS_ENGINE_STORE: root, COCOS_AGENT_SDK: '', COCOS_CLI_ROOT: '', COCOS_ENGINE_ROOT: '' };
    const result = spawnSync(process.execPath, ['-e', `
        const { selectCliSdk } = require('./engine-selection.cjs');
        const [project, sdk, engine] = process.argv.slice(1);
        const select = options => selectCliSdk(project, options)[0];
        const profile = { sdk, sdkSource: 'cli', engine };
        console.log(JSON.stringify([
            select({ fallback: sdk, profile: {} }),
            select({ fallback: sdk, profile: {}, engineOverride: engine }),
            select({ profile }),
            select({ sdk: 'manual', profile }),
        ]));
    `, project, cli, engine], { cwd: __dirname, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [path.join(root, 'legacy'), cli, cli, 'manual']);
});

test('a stale declaration cannot mask the global default engine', t => {
    const { project, root, engine, cli, copyEngineResolver, put } = fixture(t);
    copyEngineResolver(cli);
    put(cli, 'dist/cli.js', '');
    put(root, 'legacy/dist/cli.js', '');
    put(root, 'legacy/package.json', '{}');
    put(root, 'legacy/packages/engine/package.json', '{"version":"4.0.3"}');
    put(root, 'legacy/packages/engine/cc.config.json', '{}');
    put(root, 'legacy/packages/engine/cc.d.ts', '');
    put(project, 'temp/declarations/cc.d.ts', '/// <reference path="../../../legacy/packages/engine/cc.d.ts"/>');
    const inspect = () => runTool(project, 'engine-update', '--default-sdk', cli, 'sources');
    put(project, 'settings/cocos.config.json', '{"engineSdk":{"path":"../old"}}');
    assert.match(inspect().stderr, /Migrate engineSdk/);
    put(project, 'settings/cocos.config.json', '{"engineSdk":null}');
    assert.match(inspect().stderr, /engineSdk.*must be an object/);
    put(project, 'settings/cocos.config.json', '{}');
    put(root, 'config.json', JSON.stringify({ engineSdk: { customEngines: [engine], selection: { type: 'custom', version: '4.0.0', dirName: path.basename(engine) } } }));
    const result = inspect();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).observed.sources.engine.root, engine);
});

test('a learning-only engine leaves CLI discovery alone, unlike a runtime override', t => {
    const { cli, engine, project, put, copyEngineResolver } = fixture(t);
    copyEngineResolver(cli);
    put(cli, 'dist/cli.js', '');
    const local = path.join(project, 'node_modules/cocos-cli');
    put(local, 'dist/cli.js', '');
    put(local, 'package.json', '{"name":"local-cli"}');
    put(local, 'packages/engine/package.json', '{"version":"4.0.3"}');
    function inspect(...args) {
        const result = runTool(project, 'engine-update', '--default-sdk', cli, ...args, 'sources');
        assert.equal(result.status, 0, result.stderr);
        const sources = JSON.parse(result.stdout).observed.sources;
        assert.equal(sources.engine.root, engine);
        return sources.cli.root;
    }
    assert.equal(inspect('--engine', engine), local);
    assert.equal(inspect('--engine-path', engine), cli);
    assert.equal(inspect(), local);
});

test('an environment-selected legacy SDK cannot mask a project or global selection during inspection', t => {
    const { cli, root, project, put } = fixture(t);
    put(cli, 'dist/cli.js', '');
    put(cli, 'packages/engine/package.json', '{"version":"3.8.0"}');
    put(cli, 'packages/engine/cc.config.json', '{}');
    const env = { COCOS_AGENT_SDK: cli };
    const inspect = (...args) => runToolWithEnv(project, env, ...args);
    const selection = { type: 'official', version: '4.0.0' };
    for (const [directory, file] of [[root, 'config.json'], [project, 'package.json']]) {
        put(directory, file, JSON.stringify({ engineSdk: { selection } }));
        for (const result of [inspect('engine-update', 'sources'), inspect('capabilities', '--kind', 'feature', '--json')]) {
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /不支持.*engineSdk.selection/);
        }
        put(directory, file, '{}');
    }
    assert.equal(inspect('engine-update', 'sources').status, 0);
});

test('a temporary engine path retains the selected CLI command index', t => {
    const { cli, engine, project, put, copyEngineResolver } = fixture(t);
    copyEngineResolver(cli);
    put(cli, 'dist/cli.js', '');
    put(cli, 'dist/commands/example.js', "program.command('example');\n");
    const result = runTool(project, 'capabilities', '--default-sdk', cli, '--engine-path', engine, '--kind', 'command', '--json');
    assert.equal(result.status, 0, result.stderr);
    const { roots, results } = JSON.parse(result.stdout);
    assert.equal(roots.engine, engine);
    assert.equal(roots.cli, cli);
    assert.deepEqual(results.map(row => row.name), ['example']);
});

test('an installed legacy SDK cannot mask a project or global selection during inspection', t => {
    const { cli, project, root, engine, put, copyEngineResolver } = fixture(t);
    const current = path.join(root, 'current');
    copyEngineResolver(current);
    put(current, 'dist/cli.js', '');
    put(current, 'package.json', '{}');
    put(cli, 'dist/cli.js', '');
    put(cli, 'packages/engine/package.json', '{"version":"4.0.3"}');
    put(cli, 'packages/engine/cc.config.json', '{}');
    const profile = spawnSync(process.execPath, ['-e', "console.log(require('./engine-selection.cjs').toolProfile(process.argv[1]))", project],
        { cwd: __dirname, encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root } });
    assert.equal(profile.status, 0, profile.stderr);
    const filename = profile.stdout.trim();
    assert(filename.startsWith(root + path.sep));
    put(root, path.relative(root, filename), JSON.stringify({ sdk: cli, sdkSource: 'explicit', node: process.execPath }));
    const engineSdk = { type: 'custom', dirName: path.basename(engine), version: '4.0.0' };
    for (const source of ['global', 'project']) {
        if (source === 'global') put(root, 'config.json', JSON.stringify({ engineSdk: { customEngines: [engine], selection: engineSdk } }));
        else put(project, 'package.json', JSON.stringify({ pink: { from: 'pink' }, engineSdk: { selection: engineSdk } }));
        for (const result of [runTool(project, 'engine-update', 'sources'), runTool(project, 'capabilities', '--kind', 'feature', '--json')]) {
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /不支持.*engineSdk.selection/);
        }
        const override = ['--default-sdk', current, '--engine-path', engine];
        for (const result of [runTool(project, 'engine-update', ...override, 'sources'),
            runTool(project, 'capabilities', ...override, '--kind', 'feature', '--json')]) {
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /旧版一体式 SDK 不支持独立引擎路径/);
        }
    }
    assert.equal(runTool(project, 'engine-update', '--cli', cli, 'sources').status, 0);
});

test('changing an implicitly selected CLI drops its learning-only engine in both inspection paths', t => {
    const { root, engine, project, cli, put, copyEngineResolver } = fixture(t);
    const override = path.join(root, 'override');
    const other = path.join(root, 'other');
    put(root, 'config.json', JSON.stringify({ engineSdk: { customEngines: [engine] } }));
    put(override, 'package.json', '{"version":"4.0.0"}');
    put(override, 'cc.config.json', '{"features":{"override":{}}}');
    put(project, 'package.json', JSON.stringify({ pink: { from: 'pink' }, engineSdk: { selection: { type: 'custom', version: '4.0.0', dirName: path.basename(engine) } } }));
    for (const sdk of [cli, other]) {
        put(sdk, 'dist/cli.js', '');
        put(sdk, 'package.json', '{"name":"fixture-cli","version":"0.1"}');
        copyEngineResolver(sdk);
    }
    const selected = (...args) => {
        const result = runTool(project, 'engine-update', '--default-sdk', cli, ...args, 'sources');
        assert.equal(result.status, 0, result.stderr);
        return realpathSync.native(JSON.parse(result.stdout).observed.sources.engine.root);
    };
    const queried = target => {
        const result = runTool(project, 'capabilities', '--cli', target, '--kind', 'feature', '--json');
        assert.equal(result.status, 0, result.stderr);
        return realpathSync.native(JSON.parse(result.stdout).roots.engine);
    };
    assert.equal(selected('--engine', override), override);
    assert.equal(selected('--engine-path', engine), engine);
    assert.equal(selected(), override);
    assert.equal(queried(cli), override);
    assert.equal(queried(other), engine);
    const database = new DatabaseSync(path.join(project, STATE_FILE));
    try { save(database, 'bindings', { engine: override }); } finally { database.close(); }
    assert.equal(queried(cli), override);
    assert.equal(selected('--cli', other), engine);
    assert.equal(selected('--cli', cli, '--engine', override), override);
});

test('a nested game and its siblings stay out of SDK snapshots and Git baselines', t => {
    const { engine, cli, put } = fixture(t);
    const project = path.join(cli, 'projects/game');
    const sibling = path.join(cli, 'projects/neighbor');
    const other = path.join(engine, 'examples/game');
    for (const game of [project, sibling, other]) {
        put(game, 'package.json', '{"pink":{"from":"pink"}}');
        put(game, 'assets/Player.ts', 'original');
    }
    put(project, 'settings/cocos.config.json', '{"engine":{"enable":true}}');
    put(project, 'temp/declarations/cc.d.ts', 'declare class Demo {}');
    put(cli, 'src/core.ts', 'SDK');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, value BLOB NOT NULL)');
    const snapshot = () => capture(project, engine, cli, {}, db);
    const before = snapshot();
    assert(before.files['cli/src/core.ts']);
    assert(before.files['project/settings/cocos.config.json#modules']);
    assert(before.files['declarations/cc.d.ts']);
    assert(!Object.keys(before.files).some(key => /projects\/|examples\/game\//.test(key)));
    const sdk = { project, engine, cli };
    const run = (...args) => runEngine(sdk, ...args);
    const initial = run('check').stdout.match(/^FIRST (\S+)/)?.[1];
    assert(initial);
    assert.equal(run('begin', initial).status, 0);
    assert.match(run('register', initial).stdout, /^CURRENT /);
    // Simulate an existing project whose previous tool version learned game scripts.
    const database = new DatabaseSync(path.join(project, STATE_FILE));
    try {
        const old = get(database, 'learned');
        old.files['cli/projects/game/assets/Player.ts'] = 'old-player';
        old.files['cli/projects/neighbor/assets/Player.ts'] = 'old-neighbor';
        old.id = revision(old.files);
        save(database, 'learned', old);
    } finally { database.close(); }
    put(project, 'assets/Player.ts', 'edited');
    assert.match(run('check').stdout, /^CURRENT /);
    put(cli, 'src/core.ts', 'new SDK');
    const changes = run('plan', '--area', 'cli').stdout;
    assert.match(changes, /M cli\/src\/core.ts/);
    assert.doesNotMatch(changes, /Player.ts/);
    put(cli, 'src/core.ts', 'SDK');
    git(cli, 'init', '-q');
    git(cli, 'add', '-f', '--', 'package.json', 'src', 'projects/game');
    // Make a local fixture tree without invoking any developer commit hooks.
    const seed = git(cli, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org',
        'commit-tree', git(cli, 'write-tree'), '-m', 'fixture');
    git(cli, 'update-ref', 'HEAD', seed);
    const tracked = snapshot();
    for (const game of [project, sibling, other]) {
        put(game, 'assets/Player.ts', 'changed');
        put(game, 'build/game.js', 'bundle');
    }
    const after = snapshot();
    assert.deepEqual(after.files, tracked.files);
    const seeded = seedBaseline(after.files, after.sources, { cli: seed });
    assert.deepEqual(seeded.comparable, ['cli']);
    assert.deepEqual(seeded.files, { ...after.files });
    put(cli, 'src/core.ts', 'updated SDK');
    assert.notEqual(snapshot().files['cli/src/core.ts'], tracked.files['cli/src/core.ts']);
    put(project, 'temp/declarations/cc.d.ts', 'declare class Changed {}');
    assert.notEqual(snapshot().files['declarations/cc.d.ts'], tracked.files['declarations/cc.d.ts']);
    assert(capture(cli, engine, cli, {}, db).files['cli/src/core.ts']);
});

test('setup preflights deleted active hooks and shares state exclusions with standalone learning', t => {
    const sdk = fixture(t);
    const { root, project, cli, put } = sdk;
    const existing = '# Project-specific rules\r\n/keep-me';
    const ignore = put(project, '.cocos-agent/.gitignore', existing);
    git(project, 'init', '-q');
    put(cli, 'dist/cli.js', '');
    put(cli, 'packages/engine/package.json', '{"version":"4.0.0"}');
    const setup = (...args) => spawnSync(process.execPath, [path.join(__dirname, '../setup.cjs'), '--sdk', cli, ...args], {
        cwd: project, encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root },
    });
    const installed = setup();
    assert.equal(installed.status, 0, installed.stderr);
    assert(existsSync(path.join(project, STATE_FILE)));
    const rules = existing + '\r\n/engine-state-v1.sqlite3*\r\n/hook-node-path\r\n';
    assert.equal(readFileSync(ignore, 'utf8'), rules);
    assert.equal(git(project, 'ls-files', '-o', '--exclude-standard', '--', '.cocos-agent/engine-state-v1.sqlite3*'), '');
    const tool = file => path.join(project, 'tools/cocos-game-development/hooks', file);
    rmSync(tool('claude-asset-review.cjs'));
    const upgraded = setup('--upgrade');
    assert.equal(upgraded.status, 0, upgraded.stderr);
    assert(!existsSync(tool('claude-asset-review.cjs')));
    assert.equal(readFileSync(ignore, 'utf8'), rules);
    const receipt = path.join(project, '.cocos-agent/tools-install.json');
    const previous = readFileSync(receipt, 'utf8');
    for (const name of ['pink-startup-check.cjs', 'pink-progress-guard.cjs']) {
        const contents = readFileSync(tool(name));
        rmSync(tool(name));
        const conflict = setup('--upgrade');
        assert.equal(conflict.status, 1, conflict.stdout);
        assert.match(conflict.stderr, /升级冲突/);
        assert(conflict.stderr.includes(name));
        assert(!existsSync(tool(name)));
        assert.equal(readFileSync(receipt, 'utf8'), previous);
        writeFileSync(tool(name), contents);
    }
    writeFileSync(ignore, '/custom\n');
    assert.equal(runEngine(sdk, 'check').status, 0);
    assert.equal(readFileSync(ignore, 'utf8'), '/custom\n/engine-state-v1.sqlite3*\n');
});

test('capabilities with an explicit split CLI uses the project engine unless comparing another engine', t => {
    const { engine, project, cli, put, copyEngineResolver } = fixture(t);
    const bundled = path.join(cli, 'packages/engine');
    put(cli, 'dist/cli.js', '');
    copyEngineResolver(cli);
    put(bundled, 'package.json', '{"version":"4.0.0"}');
    put(bundled, 'cc.config.json', '{"features":{"bundled-only":{}}}');
    put(engine, 'cc.config.json', '{"features":{"project-only":{}}}');
    put(path.dirname(project), 'config.json', JSON.stringify({ engineSdk: { customEngines: [engine, path.join(project, 'missing')] } }));
    const settings = put(project, 'package.json', JSON.stringify({ pink: { from: 'pink' }, engineSdk: { selection: { type: 'custom', version: '4.0.0', dirName: path.basename(engine) } } }));
    const query = (...args) => runTool(project, 'capabilities', '--kind', 'feature', '--json', ...args);
    function expectEngine(result, root, feature) {
        assert.equal(result.status, 0, result.stderr);
        const { roots, results } = JSON.parse(result.stdout);
        assert.equal(realpathSync.native(roots.engine), root);
        assert.deepEqual(results.map(item => item.name), [feature]);
    }
    const sources = runTool(project, 'engine-update', '--cli', cli, 'sources');
    assert.equal(sources.status, 0, sources.stderr);
    assert.equal(realpathSync.native(JSON.parse(sources.stdout).observed.sources.engine.root), engine);
    expectEngine(query(), engine, 'project-only');
    expectEngine(query('--cli', cli), engine, 'project-only');
    writeFileSync(settings, JSON.stringify({ pink: { from: 'pink' }, engineSdk: { selection: { type: 'custom', version: '4.0.0', dirName: 'missing' } } }));
    const missing = query('--cli', cli);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Cannot use Engine SDK.*missing/);
    expectEngine(query('--cli', cli, '--engine', bundled), bundled, 'bundled-only');

    // A project without an installation can already have an explicit learning binding.
    const pinned = runTool(project, 'engine-update', '--cli', cli, '--engine', engine, 'sources');
    assert.equal(pinned.status, 0, pinned.stderr);
    expectEngine(query('--cli', cli), engine, 'project-only');
    const declaration = put(engine, 'bin/.declarations/cc.d.ts', 'declare module "cc" {\n    export class Camera {}\n}');
    const task = runTool(project, 'engine-update', '--cli', cli, 'task', 'first-playable-3d');
    assert.equal(task.status, 0, task.stderr);
    assert(task.stdout.includes('API cc.Camera ' + declaration + ':2'), task.stdout);

    const other = path.resolve(cli, '../other-cli');
    put(other, 'dist/cli.js', '');
    copyEngineResolver(other);
    put(other, 'package.json', '{"name":"other-cli"}');
    writeFileSync(settings, JSON.stringify({ pink: { from: 'pink' } }));
    put(other, 'config.local.json', JSON.stringify({ enginePath: bundled }));
    expectEngine(query('--cli', other), bundled, 'bundled-only');
    const changed = runTool(project, 'engine-update', '--cli', other, 'sources');
    assert.equal(changed.status, 0, changed.stderr);
    assert.equal(realpathSync.native(JSON.parse(changed.stdout).observed.sources.engine.root), bundled);
});

test('tracks effective engine modules across legacy config migration and nested settings overrides', t => {
    const sdk = fixture(t);
    const run = (...args) => runEngine(sdk, ...args);
    const config = options => ({ engine: { configs: { defaultConfig: options } } });
    const modules = ['base', 'spine-3.8'];
    const initial = config({ includeModules: modules, excludeModules: ['audio'] });
    sdk.put(sdk.project, 'package.json', '{"name":"legacy-game"}');
    const legacy = sdk.put(sdk.project, 'cocos.config.json', JSON.stringify(initial));
    const revision = run('check').stdout.match(/^FIRST (\S+)/)?.[1];
    assert(revision);
    assert.equal(run('begin', revision).status, 0);
    assert.match(run('register', revision).stdout, /^CURRENT /);
    const settings = sdk.put(sdk.project, 'settings/cocos.config.json', JSON.stringify(config({ excludeModules: ['audio'] })));
    assert.match(run('check').stdout, /^CURRENT /);
    writeFileSync(legacy, JSON.stringify(config({ includeModules: ['base'], excludeModules: ['physics'] })));
    assert.match(run('check').stdout, /^UPDATE \S+ api \(1 paths\)/);
    const diff = run('diff', '--file', 'project/settings/cocos.config.json#modules');
    assert.match(diff.stdout, /^-.*spine-3\.8/m);
    assert.doesNotMatch(diff.stdout, /physics/);
    initial.engine.designResolution = { width: 720 };
    writeFileSync(settings, JSON.stringify(initial));
    assert.match(run('check').stdout, /^CURRENT /);
    rmSync(legacy);
    assert.match(run('check').stdout, /^CURRENT /);
});

test('preserves the prior engine fingerprint and opens the same learning database', t => {
    const { engine, project, cli, put } = fixture(t);
    const effect = put(engine, 'editor/着色器.effect', 'first version\n');
    const state = path.join(project, '.cocos-agent/engine-state-v1.sqlite3');
    mkdirSync(path.dirname(state));

    const db = new DatabaseSync(state);
    try {
        db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB NOT NULL); CREATE TABLE blobs (id TEXT PRIMARY KEY, value BLOB NOT NULL);');
        const captured = capture(project, engine, cli, {}, db);
        // The previous installer hashed compact sorted JSON with every non-ASCII byte escaped.
        const bytes = JSON.stringify(Object.fromEntries(Object.entries(captured.files).sort(([a], [b]) => Number(a > b) - Number(a < b))))
            .replace(/[\u007f-\uffff]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
        const id = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
        const insert = db.prepare('INSERT INTO state VALUES (?,?)');
        insert.run('learned', deflateSync(Buffer.from(JSON.stringify({ id, files: captured.files, sources: captured.sources }))));
        insert.run('note/effect', deflateSync(Buffer.from(JSON.stringify({ usage: '已有材质用法', paths: [] }))));
    } finally {
        db.close();
    }
    const run = (...args) => runEngine({ engine, project, cli }, ...args);
    const initial = run('check');
    assert.equal(initial.status, 0, initial.stderr);
    assert.match(initial.stdout, /^CURRENT /);
    assert.match(run('notes', '--area', 'effect').stdout, /已有材质用法/);
    writeFileSync(effect, 'second version\n');
    const update = run('check');
    assert.equal(update.status, 0, update.stderr);
    const revision = update.stdout.match(/^UPDATE (\S+) effect \(1 paths\)/)?.[1];
    assert(revision, update.stdout);
    const changed = 'engine/editor/着色器.effect';
    assert.match(run('diff', '--file', changed).stdout, /\+second version/);
    const report = put(project, 'learning.json', JSON.stringify({
        effect: { usage: '更新后的用法', evidence: changed, verification: 'Read the observed fixture change' },
    }));
    assert.equal(run('apply', revision, '--report', report).status, 1);
    assert.equal(run('begin', revision).status, 0);
    assert.match(run('apply', revision, '--report', report).stdout, /^CURRENT /);
    assert.match(run('notes', '--area', 'effect').stdout, /更新后的用法/);
});

test('tracks packaged simulator and preview outputs without scanning unrelated bin files', t => {
    const sdk = fixture(t);
    const files = ['bin/simulator/system.bundle.js', 'bin/native-preview/base.js', 'bin/dev/cc-min/game.js'];
    for (const file of files) sdk.put(sdk.engine, file, 'original');
    const run = (...args) => runEngine(sdk, ...args);
    const revision = run('check').stdout.match(/^FIRST (\S+)/)?.[1];
    assert(revision);
    assert.equal(run('begin', revision).status, 0);
    assert.match(run('register', revision).stdout, /^CURRENT /);
    sdk.put(sdk.engine, 'bin/local/transient.js', 'temporary');
    assert.match(run('check').stdout, /^CURRENT /);
    for (const file of files) sdk.put(sdk.engine, file, 'changed');
    assert.match(run('check').stdout, /^UPDATE /);
    const plan = run('plan', '--area', 'engine').stdout;
    for (const file of files) assert(plan.includes('M engine/' + file), plan);
});

test('discloses Worker knowledge only for a matching request and uses project declarations', t => {
    const sdk = fixture(t);
    const { project, put } = sdk;
    const reference = 'docs/game-agent/cocos-game-development/references/worker-multithreading.md';
    put(project, reference, '# Worker');
    put(project, 'temp/declarations/cc.d.ts', `declare module "cc" {
    export class WorkerPool {
        run(args?: unknown[]): Promise<unknown>;
        get backend(): string;
    }
    export function getWorkerCapabilities(): object;
    export function checkWorkerScript(path: string): object;
}
`);

    assert.deepEqual(routes('给工人角色起名 Worker NPC'), []);
    assert.deepEqual(routes('在微信小游戏用WorkerPool并行计算'), ['worker-multithreading', 'mini-game-platform']);
    // Keep the startup hook on the fixture SDK even if a developer's cocos is on PATH.
    const check = runEngine(sdk, 'check');
    assert.equal(check.status, 0, check.stderr);
    const context = startup({ hook_event_name: 'UserPromptSubmit', cwd: project,
        prompt: '在微信小游戏用WorkerPool并行计算' }, project).hookSpecificOutput.additionalContext;
    assert.match(context, /^TASK worker-multithreading$/m);
    assert.match(context, /^API cc\.WorkerPool\.run /m);
    assert.match(context, /^API cc\.checkWorkerScript /m);
    assert(context.includes('按需示例 ' + reference));
    assert.match(context, /engine-update task 查询 mini-game-platform/);
    assert.doesNotMatch(context, /^TASK mini-game-platform$/m);
});

test('routes explicit RHI and graphics device work while preserving isolated Effect routing', () => {
    assert.deepEqual(routes('核对RHI层的资源绑定'), ['gfx-backend']);
    assert.deepEqual(routes('排查WebGPU后端的纹理能力'), ['gfx-backend']);
    assert.deepEqual(routes('做自定义渲染管线并核对gfx.Device能力'), ['custom-pipeline', 'gfx-backend']);
    assert.deepEqual(routes('编译 assets/shader/game.effect'), ['effect-material']);
    assert.deepEqual(routes('对比 Metal 和 Vulkan'), []);
});

test('Chinese prompts prefer specific routes and keep text-only tasks out of JSON projects', t => {
    const { project, put } = fixture(t);
    const prompts = [
        ['新增节点', []], ['场景中放一个球', []], ['修改预制体', []], ['删除子节点', []],
        ['在场景添加按钮', ['ui-buttons']], ['修改场景中的自定义材质', ['effect-material']],
        ['为首个可玩 3D 游戏添加节点', ['first-playable-3d']],
    ];
    for (const format of ['json', 'text']) {
        put(project, 'settings/cocos.config.json', JSON.stringify({ sceneFormat: format }));
        for (const [prompt, specific] of prompts) {
            assert.deepEqual(routes(prompt, project), format === 'text' ? [...specific, 'text-scene'] : specific, prompt);
        }
        for (const suffix of ['链', ' Pass', '管线']) assert.deepEqual(routes('后处理' + suffix, project), ['custom-pipeline']);
        assert.deepEqual(routes('给场景添加泛光', project), format === 'text' ? ['post-process', 'text-scene'] : []);
    }
});

test('task discovery, startup routing and bundled guides follow the project scene format', t => {
    const sdk = fixture(t);
    const { project, put } = sdk;
    const tasks = ['post-process', 'text-scene'];
    assert.deepEqual(routes('Bloom in Main.tscene', project), []);
    for (const task of tasks) {
        assert.deepEqual(routes('--task ' + task, project), []);
        assert.match(runEngine(sdk, 'task', task).stderr, /未知任务/);
    }
    const baseline = runEngine(sdk, 'task', 'first-playable-3d');
    assert.doesNotMatch(baseline.stdout, /variants|tscene-validate/);

    put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
    for (const effect of ['Bloom', 'ToneMapping', 'fxaa', 'BuiltinPipelineSettings', 'FSR', 'MSAA', 'DOF', 'Color Grading',
        '后处理', '泛光', '辉光', '色调映射', '景深', '调色']) {
        assert.deepEqual(routes('调整' + effect, project), ['post-process']);
    }
    for (const ext of ['.tscene', '.tprefab']) assert.deepEqual(routes('修改 Hero' + ext, project), ['text-scene']);
    assert.deepEqual(routes('Bloom in Main.tscene', project), tasks);
    assert.deepEqual(routes('写一个自定义渲染管线实现 Bloom', project), ['custom-pipeline', 'post-process']);
    assert.deepEqual(routes('给调色板加一个按钮', project), ['ui-buttons']);
    assert.deepEqual(routes('Bloomberg and .tscenery', project), []);
    for (const task of tasks) {
        assert.deepEqual(routes('--task=' + task, project), [task]);
        const result = runEngine(sdk, 'task', task);
        assert.equal(result.status, 0, result.stderr);
        assert(result.stdout.includes(path.join('variants/text/references/tscene.md')), result.stdout);
        assert.match(result.stdout, /^PREFLIGHT .*tscene-validate.*复用既有入口脚本.*生命周期/m);
    }
    assert(runEngine(sdk, 'task', 'first-playable-3d').stdout.includes(path.join('variants/text/references/first-playable-3d.md')));
    const reference = '.agents/skills/cocos-game-development/references/tscene.md';
    put(project, '.cocos-agent/skill-install.json', JSON.stringify({
        format: 1, skill: 'cocos-game-development', layout: '.agents/skills/cocos-game-development', sceneFormat: 'text', files: {},
    }));
    put(project, reference, '# Text scenes');
    assert.equal(runEngine(sdk, 'check').status, 0);
    const context = startup({ hook_event_name: 'UserPromptSubmit', cwd: project,
        prompt: '为 Main.tscene 开启 Bloom' }, project).hookSpecificOutput.additionalContext;
    assert.match(context, /^TASK post-process$/m);
    assert.match(context, /BuiltinPipelineSettings.*ENABLE_FLOAT_OUTPUT/);
    assert(context.includes('按需示例 ' + reference));
    assert.match(context, /engine-update task 查询 text-scene/);
});

test('capabilities index the active MCP surface and text topics from the selected SDK', t => {
    const { project, put, engine, cli } = fixture(t);
    const live = ['scene-open', 'scene-save', 'scene-query-current', 'scene-create-node-by-type',
        'scene-add-component', 'scene-set-component-property', 'create-prefab-from-node', 'unpack-prefab'];
    const common = ['scene-bake-lightmap', 'assets-query-asset-info'];
    put(cli, 'src/api/scene.ts', [...live, ...common, 'tscene-convert'].map(name => `@tool('${name}')`).join('\n'));
    put(cli, 'src/mcp/tscene-tools.ts', "    name: 'tscene-validate',\n    name: 'tscene-convert',\n");
    put(project, 'temp/declarations/cc.d.ts', 'declare module "cc" {\n    export class BuiltinPipelineSettings {}\n}');
    function names(kind, ...terms) {
        const result = runTool(project, 'capabilities', '--engine', engine, '--cli', cli, '--kind', kind, '--json', ...terms);
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout).results.map(row => row.name);
    }
    assert.deepEqual(names('mcp'), [...live, ...common]);
    assert.deepEqual(names('mcp', '场景').slice(0, 2), ['scene-open', 'scene-query-current']);
    put(project, 'settings/v2/packages/project.json', '{"project":{"sceneFormat":"text"}}');
    assert.deepEqual(names('mcp').sort(), [...common, 'tscene-validate'].sort());
    for (const word of ['场景', '节点', '组件', '预制体', '后处理', 'prefab', 'postprocess']) {
        assert.equal(names('mcp', word)[0], 'tscene-validate');
    }
    assert.deepEqual(names('api', '后处理'), ['cc.BuiltinPipelineSettings']);
    const missing = runTool(project, 'capabilities', '--engine', engine, '--cli', cli, '--kind', 'mcp', '--exact', 'scene-open');
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stdout, /文本模式.*隐藏.*\.tscene\/\.tprefab.*tscene-validate/);
    const cwdQuery = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'capabilities.cjs'), '--json', ...args],
        { cwd: project, encoding: 'utf8' });
    for (const args of [['--cli', cli], ['--engine', engine], ['--engine', engine, '--cli', cli]]) {
        const hidden = cwdQuery(...args, '--kind', 'source', 'scene-open');
        assert.equal(hidden.status, 1, hidden.stderr);
        assert.deepEqual(JSON.parse(hidden.stdout).results, []);
        assert.match(hidden.stdout, /tscene-validate/);
    }
    put(cli, 'src/api/live.ts', "export class SceneApi {\n    @tool('scene-open')\n    async openScene() {}\n}");
    for (const kind of ['source', 'editor']) {
        const result = cwdQuery('--cli', cli, '--kind', kind, 'openScene');
        assert.equal(result.status, 0, result.stderr);
        assert.match(JSON.parse(result.stdout).results[0].detail, /tscene-validate/);
    }

    rmSync(path.join(cli, 'src'), { recursive: true });
    put(cli, 'dist/api/scene.js', "(0, api.tool)('scene-open')\n(0, api.tool)('scene-bake-lightmap')\n");
    put(cli, 'dist/mcp/tscene-tools.js', "    name: 'tscene-validate',\n");
    assert.deepEqual(names('mcp'), ['scene-bake-lightmap', 'tscene-validate']);
});

test('marks remembered Worker use stale when the public implementation changes', t => {
    const sdk = fixture(t);
    const worker = sdk.put(sdk.engine, 'cocos/misc/worker-pool.ts', 'export const backend = "worker";\n');
    const key = 'engine/cocos/misc/worker-pool.ts';
    const run = (...args) => runEngine(sdk, ...args);
    const first = run('check');
    const revision = first.stdout.match(/^FIRST (\S+)/)?.[1];
    assert(revision, first.stderr);
    assert.equal(run('begin', revision).status, 0);
    assert.match(run('register', revision).stdout, /^CURRENT /);
    const remembered = run('remember', '--area', 'engine', '--key', 'worker-fallback',
        '--finding', 'record Worker backend', '--evidence', 'observed fixture declaration', '--path', key);
    assert.equal(remembered.status, 0, remembered.stderr);
    assert.match(run('notes', '--area', 'engine').stdout, /worker-fallback/);

    writeFileSync(worker, 'export const backend = "sync";\n');
    const plan = run('plan', '--area', 'engine');
    assert.match(plan.stdout, /M engine\/cocos\/misc\/worker-pool\.ts/);
    const notes = run('notes', '--area', 'engine').stdout;
    assert.match(notes, /^STALE /);
    assert.doesNotMatch(notes, /worker-fallback/);
    assert.match(run('notes', '--area', 'engine', '--previous').stdout, /worker-fallback/);
});

test('normalizes complete probe results while preserving positional schema values', () => {
    const schema = { type: 'object', required: ['items', 'id'], prefixItems: [{ type: 'string' }, { type: 'number' }] };
    const tool = { name: 'scene-query', inputSchema: schema, icons: [{ src: 'local' }] };
    const first = normalizeProbe('mcp', { tools: [tool] });
    const second = normalizeProbe('mcp', { jsonrpc: '2.0', id: 2, result: { tools: [tool], nextCursor: null } });
    assert.deepEqual(first, second);
    assert.deepEqual(first['scene-query'].inputSchema.required, ['id', 'items']);
    assert.deepEqual(first['scene-query'].inputSchema.prefixItems, schema.prefixItems);
    assert.deepEqual(schema.required, ['items', 'id']);
    assert.throws(() => normalizeProbe('mcp', { tools: [tool], nextCursor: 'next-page' }), /nextCursor/);
    assert.throws(() => normalizeProbe('mcp', { tools: [tool, tool] }), /重复/);
});

test('locates real declarations and the existing scene script without invoking Python', t => {
    const { project, put } = fixture(t);
    put(project, 'temp/declarations/cc.d.ts', '/// <reference path="../../types/cc.d.ts"/>');
    const declaration = put(project, 'types/cc.d.ts', `declare module "cc" {
    export class Component {
        protected update(dt: number): void;
        protected _internal(): void;
    }
}
`);
    const results = queryApi(project, ['Component.update', 'Component._internal']).results;
    assert.deepEqual(results['Component.update'].map(row => [row.path, row.line]), [[declaration, 3]]);
    assert.deepEqual(results['Component._internal'], []);
    const uuid = '3795cd20-812f-464d-b969-554fcc45143c';
    put(project, 'assets/Example.ts', 'export class Example {}');
    put(project, 'assets/Example.ts.meta', JSON.stringify({ importer: 'typescript', uuid }));
    put(project, 'assets/Main.scene', JSON.stringify([
        { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
        { __type__: 'cc.Scene', _name: 'Main', _children: [{ __id__: 2 }] },
        { __type__: 'cc.Node', _name: 'Canvas', _components: [{ __id__: 3 }] },
        { __type__: uuid, node: { __id__: 2 } },
    ]));
    assert.equal(sceneHint(project), '场景 assets/Main.scene 已挂载 assets/Example.ts，节点 Main/Canvas。');
});

test('text scene hints only report a unique enabled script on an active branch', t => {
    const sdk = fixture(t);
    const { project, put } = sdk;
    const playerUuid = '3795cd20-812f-464d-b969-554fcc45143c';
    const playerCid = '3795c0ggS9GTblpVU/MRRQ8';
    put(project, 'assets/Main.scene', '[]');
    put(project, 'assets/Player.ts', "@ccclass('PlayGame')\nexport class Player extends Component {}");
    put(project, 'assets/Player.ts.meta', JSON.stringify({ importer: 'typescript', uuid: playerUuid }));
    put(project, 'assets/Widgets.ts', '@ccclass("HUD")\nexport class Widgets extends Component {}');
    const scene = put(project, 'assets/Main.tscene', `\uFEFFformat: tscene
.: {name: Stage}
$types:
  PlayGame: ${playerCid}
Disabled:
  PlayGame:
    enabled: false # dormant
Hidden: {active: false, PlayGame: {}}
Hidden/Child: {HUD: {}}
Canvas:
  HUD: {enabled: false}
  Label:
    PlayGame: {}
Canvas/Button:
  PlayGame: {}
`);
    assert.equal(sceneHint(project), undefined);
    put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
    assert.equal(sceneHint(project), '场景 assets/Main.tscene（Stage）已挂载 assets/Player.ts，YAML 键 Canvas/Button。');
    assert.match(runEngine(sdk, 'task', 'text-scene').stdout, /^SCENE .*Player\.ts.*Canvas\/Button/m);
    writeFileSync(scene, 'format: tscene\n.: {HUD: {}, active: false}\n');
    assert.equal(sceneHint(project), undefined);
    writeFileSync(scene, 'format: tscene\n.: {HUD: {enabled: true}}\n');
    assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/Widgets.ts，YAML 键 .。');
    for (const address of ['Canvas/Player', '+Inst/NewChild', 'Canvas/Panel~2']) {
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\n' + address + ': {PlayGame: {}}\n');
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/Player.ts，YAML 键 ' + address + '。');
    }
    writeFileSync(scene, 'format: tscene\n.: {HUD: {}, PlayGame: {}}\n');
    assert.equal(sceneHint(project), undefined);
    writeFileSync(scene, 'format: tscene\n.: {HUD: {}}\n');
    put(project, 'assets/Other.tscene', 'format: tscene\n.: {}\n');
    assert.equal(sceneHint(project), undefined);
});

test('text scene hints follow $types CID precedence, YAML anchors, ~ addresses and multiline flow collections', t => {
    const { project, put } = fixture(t);
    const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const compressCid = uuid => {
        const code = uuid.replace(/-/g, '').toLowerCase();
        let packed = code.slice(0, 5);
        for (let offset = 5; offset < 32; offset += 3) {
            const bits = Number.parseInt(code.slice(offset, offset + 3), 16);
            packed += DIGITS[bits >> 6] + DIGITS[bits & 63];
        }
        return packed;
    };
    const fooUuid = '11111111-2222-3333-4444-555555555555';
    const barUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const barCid = compressCid(barUuid);
    put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
    put(project, 'assets/Foo.ts', "@ccclass('Foo')\nexport class Foo extends Component {}");
    put(project, 'assets/Foo.ts.meta', JSON.stringify({ importer: 'typescript', uuid: fooUuid }));
    put(project, 'assets/Bar.ts', "@ccclass('Bar')\nexport class Bar extends Component {}");
    put(project, 'assets/Bar.ts.meta', JSON.stringify({ importer: 'typescript', uuid: barUuid }));
    // $types pins Foo to Bar's compressed CID -> must resolve to assets/Bar.ts, not assets/Foo.ts.
    const scene = put(project, 'assets/Main.tscene', `format: tscene
.: {name: Main}
$types:
  Foo: ${barCid}
View:
  Camera: {
    projection: PERSPECTIVE
  }
MeshNode:
  MeshRenderer:
    materials: [
      asset://mat-a,
      asset://mat-b
    ]
Canvas/Panel~2:
  Foo: {}
`);
    assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/Bar.ts，YAML 键 Canvas/Panel~2。');
    // Full UUID in $types.Foo is not a registered compressed CID in decode.ts -> must not misbind to Bar.ts.
    writeFileSync(scene, `format: tscene\n.: {name: Main}\n$types:\n  Foo: ${barUuid}\nGame:\n  Foo: {}\n`);
    assert.equal(sceneHint(project), undefined);
    // Unprovable $types entry must omit the hint instead of falling back to @ccclass name.
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\n$types:\n  Foo: 99999999-9999-9999-9999-999999999999\nGame:\n  Foo: {}\n');
    assert.equal(sceneHint(project), undefined);
    // YAML anchors on active / enabled must still mark nodes/components inactive or disabled.
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\nHidden:\n  active: &off false\n  Foo: {}\n');
    assert.equal(sceneHint(project), undefined);
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\nGame:\n  Foo:\n    enabled: &off false\n');
    assert.equal(sceneHint(project), undefined);
    // Multiline flow map on a user script or unprovable $types component must omit the hint rather than misreporting a 2nd script.
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\nA:\n  Foo: {\n    speed: 10\n  }\nB:\n  Bar: {}\n');
    assert.equal(sceneHint(project), undefined);
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\n$types:\n  Custom: 99999999-9999-9999-9999-999999999999\nA:\n  Custom: {\n    speed: 10\n  }\nB:\n  Bar: {}\n');
    assert.equal(sceneHint(project), undefined);
    // YAML node alias (*shared) and active prefab instance: nodes must omit the hint.
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\n$objects:\n  tpl: &shared { Foo: {} }\nNodeA: *shared\nNodeB:\n  Bar: {}\n');
    assert.equal(sceneHint(project), undefined);
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\nEnemy:\n  instance: asset://enemy\nGame:\n  Bar: {}\n');
    assert.equal(sceneHint(project), undefined);
    // Retained .ts.meta for a .ts with no @ccclass (export const MAX_SPEED = 1) must not bind.
    const origUuid = '12345678-1234-4123-8123-123456789abc';
    const origCid = compressCid(origUuid);
    put(project, 'assets/Original.ts', '/* @ccclass("Fake") */\n// @ccclass("Fake2")\nexport const MAX_SPEED = 1;\n');
    put(project, 'assets/Original.ts.meta', JSON.stringify({ importer: 'typescript', uuid: origUuid }));
    writeFileSync(scene, `format: tscene\n.: {name: Main}\n$types:\n  Foo: ${origCid}\nGame:\n  Foo: {}\n`);
    assert.equal(sceneHint(project), undefined);
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\nGame:\n  Fake: {}\n');
    assert.equal(sceneHint(project), undefined);
    // Bare @ccclass and @ccclass() register the class name.
    put(project, 'assets/BareHero.ts', '@ccclass\nexport class BareHero extends Component {}\n');
    put(project, 'assets/ParenHero.ts', '@ccclass()\nexport default class ParenHero extends Component {}\n');
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\nHero:\n  BareHero: {}\n');
    assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/BareHero.ts，YAML 键 Hero。');
    writeFileSync(scene, 'format: tscene\n.: {name: Main}\nHero:\n  ParenHero: {}\n');
    assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/ParenHero.ts，YAML 键 Hero。');
});

test('projectSceneFormat throws immediately on invalid declarations in strict mode without falling through', t => {
    const { projectSceneFormat } = require('./engine-selection.cjs');
    const { project, put } = fixture(t);
    assert.equal(projectSceneFormat(project), 'json');
    assert.equal(projectSceneFormat(project, { strict: true }), 'json');
    put(project, 'settings/v2/packages/project.json', '{"sceneFormat":"text"}');
    assert.equal(projectSceneFormat(project, { strict: true }), 'text');
    const config = put(project, 'settings/cocos.config.json', '{"sceneFormat":"tex"}');
    assert.equal(projectSceneFormat(project), 'text');
    assert.throws(() => projectSceneFormat(project, { strict: true }),
        error => error.message.includes('cocos.config.json') && error.message.includes('"tex"'));
    for (const raw of ['{"sceneFormat":null}', '{"sceneFormat":""}', '[]', '{"project":{"sceneFormat":123}}',
        '{"sceneFormat":"text","project":{"sceneFormat":"tex"}}']) {
        writeFileSync(config, raw);
        assert.throws(() => projectSceneFormat(project, { strict: true }), /cocos\.config\.json/);
    }
    writeFileSync(config, '{"sceneFormat":"text"}');
    put(project, 'settings/v2/packages/project.json', '{"sceneFormat":"tex"}');
    assert.equal(projectSceneFormat(project), 'text');
    assert.throws(() => projectSceneFormat(project, { strict: true }), /project\.json.*"tex"/);
    put(project, 'settings/v2/packages/project.json', '{"sceneFormat":"text"}');
    writeFileSync(config, '{}');
    assert.equal(projectSceneFormat(project, { strict: true }), 'text');
});

test('capabilities gates format-hidden tools symmetrically across json/text and non-MCP kinds', t => {
    const { project, cli, put } = fixture(t);
    put(cli, 'src/api/dummy.ts', 'export class Dummy {}\n');
    put(cli, 'src/mcp/tscene-tools.ts', "export const tool = { name: 'tscene-validate' };\n");
    put(cli, 'src/commands/scene.ts', "program.command('scene-open');\n");
    // In JSON mode, --kind source tscene-validate must be hidden with a warning (exit 1), not leak source hits.
    put(project, 'settings/cocos.config.json', '{"sceneFormat":"json"}');
    const jsonSource = spawnSync(process.execPath, [
        '--disable-warning=ExperimentalWarning', path.join(__dirname, 'capabilities.cjs'),
        '--project', project, '--cli', cli, '--kind', 'source', '--json', 'tscene-validate',
    ], { encoding: 'utf8' });
    assert.equal(jsonSource.status, 1, jsonSource.stderr);
    const jsonPayload = JSON.parse(jsonSource.stdout);
    assert.equal(jsonPayload.match_count, 0);
    assert.ok(jsonPayload.warnings.some(w => w.includes('已隐藏')));
    // In text mode, --kind command scene-open must NOT be blocked by MCP format hiding.
    put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
    const textCmd = spawnSync(process.execPath, [
        '--disable-warning=ExperimentalWarning', path.join(__dirname, 'capabilities.cjs'),
        '--project', project, '--cli', cli, '--kind', 'command', '--json', 'scene-open',
    ], { encoding: 'utf8' });
    assert.equal(textCmd.status, 0, textCmd.stderr);
    const cmdPayload = JSON.parse(textCmd.stdout);
    assert.equal(cmdPayload.match_count, 1);
    assert.equal(cmdPayload.warnings.some(w => w.includes('已隐藏')), false);
});

test('startup routing matches common English/Chinese scene edit verbs and post-processing without matching Node.js', t => {
    const { routes } = require('../hooks/pink-startup-check.cjs');
    const { project, put } = fixture(t);
    // JSON mode must not route text-only tasks.
    assert.deepEqual(routes('Add a node to this scene', project), []);
    assert.deepEqual(routes('Create a prefab', project), []);
    assert.deepEqual(routes('enable post-processing', project), []);
    assert.deepEqual(routes('新建场景', project), []);
    put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
    const cases = [
        ['Add a node to this scene', 'text-scene'],
        ['Create a prefab for the enemy', 'text-scene'],
        ['新建场景', 'text-scene'],
        ['创建节点并挂载脚本', 'text-scene'],
        ['enable post-processing on the main camera', 'post-process'],
        ['update Node.js to 22.17', null],
        ['upgrade node.js version', null],
    ];
    for (const [prompt, expected] of cases) {
        const matched = routes(prompt, project);
        if (expected) assert.ok(matched.includes(expected), `${prompt} -> ${JSON.stringify(matched)}`);
        else assert.equal(matched.includes('text-scene'), false, `${prompt} should not route to text-scene`);
    }
});

test('engine-tasks treats legacy install receipt as json and tolerates malformed receipts', t => {
    const sdk = fixture(t);
    const { project, put } = sdk;
    put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
    put(project, 'docs/game-agent/cocos-game-development/.cocos-game-development-install.json', JSON.stringify({
        format: 1, skill: 'cocos-game-development', layout: 'docs/game-agent/cocos-game-development', files: {},
    }));
    const staleLocal = put(project, 'docs/game-agent/cocos-game-development/references/first-playable-3d.md', 'JSON stale guide\n');
    const out = runEngine(sdk, 'task', 'first-playable-3d').stdout;
    assert.doesNotMatch(out, new RegExp(staleLocal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(out, /EXAMPLE .*variants[\\/]text[\\/]references[\\/]first-playable-3d\.md/);
    // Malformed agent-release.json must not crash task guide resolution.
    put(project, '.cocos-agent/agent-release.json', '{not-json');
    const outMalformed = runEngine(sdk, 'task', 'first-playable-3d').stdout;
    assert.match(outMalformed, /TASK first-playable-3d/);
});

test('projectSceneFormat strict and projectConfigSection fail on ENOTDIR instead of swallowing it', t => {
    const { projectConfigSection, projectSceneFormat } = require('./engine-selection.cjs');
    const { project, put } = fixture(t);
    // Genuinely absent settings default to json in both strict and non-strict modes.
    assert.equal(projectSceneFormat(project), 'json');
    assert.equal(projectSceneFormat(project, { strict: true }), 'json');
    assert.deepEqual(projectConfigSection(project, 'engineSdk').value, {});

    // Replacing settings/v2 with a regular file causes ENOTDIR -> strict throws, non-strict defaults to json.
    put(project, 'settings/v2', 'not-a-dir');
    assert.equal(projectSceneFormat(project), 'json');
    assert.throws(() => projectSceneFormat(project, { strict: true }), /project\.json/);

    // Replacing settings with a regular file causes ENOTDIR in projectConfigSection.
    rmSync(path.join(project, 'settings'), { recursive: true, force: true });
    put(project, 'settings', 'not-a-dir');
    assert.throws(() => projectConfigSection(project, 'engineSdk'), error => error.code === 'ENOTDIR');
    assert.throws(() => projectSceneFormat(project, { strict: true }), /cocos\.config\.json/);
});

test('sceneHint aligns with roster.ts for data classes, bare @ccclass stem, duplicate components, plugins, unprovable scripts and block scalars', t => {
    const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const compressCid = uuid => {
        const code = uuid.replace(/-/g, '').toLowerCase();
        let packed = code.slice(0, 5);
        for (let offset = 5; offset < 32; offset += 3) {
            const bits = Number.parseInt(code.slice(offset, offset + 3), 16);
            packed += DIGITS[bits >> 6] + DIGITS[bits & 63];
        }
        return packed;
    };

    // 1. Plain @ccclass data class does not bind .ts.meta CID and poisons byName.
    {
        const { project, put } = fixture(t);
        const origUuid = '12345678-1234-4123-8123-123456789abc';
        const origCid = compressCid(origUuid);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, 'assets/Original.ts', "@ccclass('Stats')\nexport class Stats {}\n");
        put(project, 'assets/Original.ts.meta', JSON.stringify({ importer: 'typescript', uuid: origUuid }));
        put(project, 'assets/New.ts', "@ccclass('Foo')\nexport class Foo extends Component {}\n");
        const scene = put(project, 'assets/Main.tscene', `format: tscene\n.: {name: Main}\n$types:\n  Foo: ${origCid}\nGame:\n  Foo: {}\n`);
        assert.equal(sceneHint(project), undefined);
        // Same-name data class poisons byName so Component 'Foo' is ambiguous -> omitted.
        put(project, 'assets/Original.ts', "@ccclass('Foo')\nexport class Foo {}\n");
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nGame:\n  Foo: {}\n');
        assert.equal(sceneHint(project), undefined);
    }

    // 2. Bare @ccclass and @ccclass() on Component subclasses register under file stem, not class name.
    for (const decorator of ['@ccclass', '@ccclass()']) {
        const { project, put } = fixture(t);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, 'assets/Original.ts', `${decorator}\nexport class Foo extends Component {}\n`);
        put(project, 'assets/Foo.ts', `${decorator}\nexport class Health extends Component {}\n`);
        put(project, 'assets/Main.tscene', 'format: tscene\n.: {name: Main}\nPlayer:\n  Foo: {}\n');
        const hint = sceneHint(project);
        assert.equal(hint, '场景 assets/Main.tscene（Main）已挂载 assets/Foo.ts，YAML 键 Player。');
    }

    // 3. Only the 1st Component subclass per module gets the slot (2nd is ignored per Cocos 3615).
    {
        const { project, put } = fixture(t);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, 'assets/Pair.ts', "@ccclass('First')\nexport class First extends Component {}\n@ccclass('Second')\nexport class Second extends Component {}\n");
        put(project, 'assets/Main.tscene', 'format: tscene\n.: {name: Main}\nPlayer:\n  Second: {}\n');
        assert.equal(sceneHint(project), undefined);
    }

    // 4. instance: |- block scalar bails out cleanly.
    {
        const { project, put } = fixture(t);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, 'assets/Hero.ts', "@ccclass('Hero')\nexport class Hero extends Component {}\n");
        put(project, 'assets/Main.tscene', 'format: tscene\n.: {name: Main}\nEnemy:\n  instance: |-\n    asset://enemy\nPlayer:\n  Hero: {}\n');
        assert.equal(sceneHint(project), undefined);
    }

    // 5. Plugin script does not bind UUID in byCid; anonymous class extends does not capture "extends";
    //    stacked decorator with inner ")" & @cc._decorator.ccclass work; unprovable script in 2-script scene omits hint.
    {
        const { project, put } = fixture(t);
        const pluginUuid = '22222222-3333-4444-5555-666666666666';
        const pluginCid = compressCid(pluginUuid);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, 'assets/Plug.ts', "@ccclass('Plug')\nexport class Plug extends Component {}\n");
        put(project, 'assets/Plug.ts.meta', JSON.stringify({ importer: 'typescript', uuid: pluginUuid, userData: { isPlugin: true } }));
        put(project, 'assets/Anon.ts', '@ccclass\nexport default class extends Component {}\n');
        put(project, 'assets/Hero.ts', "@cc._decorator.ccclass('Hero')\n@menu('UI/Hero (Main)')\nexport class Hero extends Component {}\n");
        put(project, 'assets/Custom.ts', "@ccclass('Custom')\nexport class Custom extends BaseActor {}\n");
        const scene = put(project, 'assets/Main.tscene', `format: tscene\n.: {name: Main}\n$types:\n  Plug: ${pluginCid}\nGame:\n  Plug: {}\n`);
        assert.equal(sceneHint(project), undefined);
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nGame:\n  extends: {}\n');
        assert.equal(sceneHint(project), undefined);
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nPlayer:\n  Hero: {}\n');
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/Hero.ts，YAML 键 Player。');
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nNodeA:\n  Custom: {}\nNodeB:\n  Hero: {}\n');
        assert.equal(sceneHint(project), undefined);
    }

    // 6. Inline stacked decorator, 2nd Component & anonymous class poisoning, unprovable superclass stem/slot taint,
    //    nested generics in class header, and indent-first YAML block scalar (|2-).
    {
        // Inline decorator + 2nd Component poison + anonymous named Component poison.
        const { project, put } = fixture(t);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, 'assets/B.ts', "@ccclass('Dup')\nexport class Dup extends Component {}\n");
        const scene = put(project, 'assets/Main.tscene', 'format: tscene\n.: {name: Main}\nPlayer:\n  Dup: { speed: 1 }\n');
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/B.ts，YAML 键 Player。');

        const aFile = put(project, 'assets/A.ts', "@executeInEditMode @ccclass('Dup')\nexport class Other extends Component {}\n");
        assert.equal(sceneHint(project), undefined);

        writeFileSync(aFile, "@ccclass('First')\nexport class First extends Component {}\n@ccclass('Dup')\nexport class Dup extends Component {}\n");
        assert.equal(sceneHint(project), undefined);

        writeFileSync(aFile, "@ccclass('Dup')\nexport default class extends Component {}\n");
        assert.equal(sceneHint(project), undefined);

        // Anonymous default Component taints slot so 2nd Component in same file cannot claim it.
        writeFileSync(aFile, "@ccclass\nexport default class extends Component {}\n@ccclass('Solo')\nexport class Solo extends Component {}\n");
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nPlayer:\n  Solo: {}\n');
        assert.equal(sceneHint(project), undefined);

        // Unprovable superclass taints slot and poisons file stem when bare.
        writeFileSync(aFile, "@ccclass('BaseFirst')\nexport class BaseFirst extends BaseActor {}\n@ccclass('Solo')\nexport class Solo extends Component {}\n");
        assert.equal(sceneHint(project), undefined);

        rmSync(aFile);
        put(project, 'assets/a/Hero.ts', '@ccclass\nexport class CustomHero extends BaseActor {}\n');
        put(project, 'assets/b/Hero.ts', '@ccclass\nexport class OtherHero extends Component {}\n');
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nPlayer:\n  Hero: {}\n');
        assert.equal(sceneHint(project), undefined);

        // Nested generic type parameter parses extends Component cleanly.
        put(project, 'assets/Gen.ts', "@ccclass('Gen')\nexport class Gen<T = Array<number>> extends Component {}\n");
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nPlayer:\n  Gen: {}\n');
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/Gen.ts，YAML 键 Player。');

        // Indent-first YAML block scalar (|2-) does not leak its body as scene nodes.
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\n$doc: |2-\n  Player:\n    Gen: {}\n');
        assert.equal(sceneHint(project), undefined);
    }

    // Built-in components (Camera, SpriteRenderer, BoxCharacterController, Sorting2D, UISkew)
    // take precedence over same-named user scripts when $types is absent.
    for (const builtinName of ['Camera', 'SpriteRenderer', 'BoxCharacterController', 'Sorting2D', 'UISkew']) {
        const { project, put } = fixture(t);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, `assets/${builtinName}.ts`, "import { _decorator, Component } from 'cc'\nconst { ccclass } = _decorator\n@ccclass()\nexport class Health extends Component {}\n");
        put(project, `assets/${builtinName}.ts.meta`, JSON.stringify({ uuid: '33333333-3333-4333-8333-333333333333', importer: 'typescript' }));
        put(project, 'assets/Main.tscene', `format: tscene\n.: {name: Main}\nC: {Camera: {}}\nN: {${builtinName}: {}}\n`);
        assert.equal(sceneHint(project), undefined, `unexpected script hint for built-in ${builtinName}`);
    }

    // Template literal (simple & nested), aliased decorator, trailing comma, hidden .backup dir,
    // and stale-CID positive/negative Component base controls.
    {
        const { project, put } = fixture(t);
        const origUuid = '44444444-4444-4444-8444-444444444444';
        const origCid = compressCid(origUuid);
        put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(project, 'assets/Original.ts', "export const template = `@ccclass('Foo') export class Foo extends Component {}`\n");
        put(project, 'assets/Original.ts.meta', JSON.stringify({ uuid: origUuid, importer: 'typescript' }));
        put(project, 'assets/New.ts', "import { _decorator, Component } from 'cc'\nconst { ccclass: register } = _decorator\n@register('Foo')\nexport class Foo extends Component {}\n");
        put(project, 'assets/New.ts.meta', JSON.stringify({ uuid: '55555555-5555-4555-8555-555555555555', importer: 'typescript' }));
        const scene = put(project, 'assets/Main.tscene', 'format: tscene\n.: {name: Main}\nN: {Foo: {}}\n');
        const hintAlias = sceneHint(project);
        assert.ok(!hintAlias || !hintAlias.includes('Original.ts'), `unexpected Original.ts hint: ${hintAlias}`);

        // Nested template literal in Original.ts + `import { _decorator as d } from 'cc'` in New.ts.
        writeFileSync(path.join(project, 'assets/Original.ts'), "export const example = `prefix ${`@ccclass('Foo') export class Foo extends Component {}`}`\n");
        writeFileSync(path.join(project, 'assets/New.ts'), "import { _decorator as d, Component } from 'cc'\n@d.ccclass('Foo')\nexport class Foo extends Component {}\n");
        const hintNested = sceneHint(project);
        assert.ok(!hintNested || !hintNested.includes('Original.ts'), `unexpected Original.ts hint on nested template: ${hintNested}`);

        // Trailing comma in @ccclass('Foo',) resolves New.ts and never Original.ts.
        writeFileSync(path.join(project, 'assets/New.ts'), "import { _decorator, Component } from 'cc'\nconst { ccclass } = _decorator\n@ccclass('Foo',)\nexport class Foo extends Component {}\n");
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/New.ts，YAML 键 N。');

        // Stale-CID positive control: real cc.Component resolves Original.ts via derived CID.
        writeFileSync(path.join(project, 'assets/Original.ts'), "import { _decorator, Component } from 'cc'\nconst { ccclass } = _decorator\n@ccclass('Stats')\nexport class Stats extends Component {}\n");
        writeFileSync(scene, `format: tscene\n.: {name: Main}\nN: {Foo: {}}\n$types:\n  Foo: ${origCid}\n`);
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/Original.ts，YAML 键 N。');

        // Stale-CID negative controls: local class/const/destructured Component and wrong cc import must NOT select Original.ts.
        for (const nonCcSource of [
            "class Component {}\n@ccclass('Stats')\nexport class Stats extends Component {}\n",
            "const Component = class {};\n@ccclass('Stats')\nexport class Stats extends Component {}\n",
            "import * as shim from './shim';\nconst { Component } = shim;\n@ccclass('Stats')\nexport class Stats extends Component {}\n",
            "import * as shim from './shim';\nconst { Base: Component } = shim;\n@ccclass('Stats')\nexport class Stats extends Component {}\n",
            "import { _decorator, Node as Component } from 'cc'\nconst { ccclass } = _decorator\n@ccclass('Stats')\nexport class Stats extends Component {}\n",
        ]) {
            writeFileSync(path.join(project, 'assets/Original.ts'), nonCcSource);
            const hint = sceneHint(project);
            assert.ok(!hint || !hint.includes('Original.ts'), `unexpected Original.ts hint for ${nonCcSource}: ${hint}`);
        }

        // Regex literals containing quotes or comment tokens must not desynchronize lexTsSource.
        writeFileSync(scene, 'format: tscene\n.: {name: Main}\nN: {Foo: {}}\n');
        writeFileSync(path.join(project, 'assets/Original.ts'), "const Q = /'/;\nconst sample = '@ccclass(\"Foo\") export class Foo extends Component {}';\n");
        writeFileSync(path.join(project, 'assets/New.ts'), "import { _decorator, Component } from 'cc'\nconst { ccclass } = _decorator\nconst R = /[/*]/;\n@ccclass('Foo')\nexport class Foo extends Component {}\n");
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/New.ts，YAML 键 N。');

        // Unrecognized/indirect ccclass aliases in Original.ts must poison 'Foo' so New.ts is not falsely treated as unique.
        for (const aliasedSource of [
            "import * as cc from 'cc'\nconst { _decorator: d } = cc;\n@d.ccclass('Foo')\nexport class Foo extends cc.Component {}\n",
            "import * as engine from 'cc'\n@engine._decorator.ccclass('Foo')\nexport class Foo extends engine.Component {}\n",
            "import { _decorator as d, Component } from 'cc'\nconst reg = d.ccclass;\n@reg('Foo')\nexport class Foo extends Component {}\n",
            "import { ccclass as reg } from './decorators'\n@reg('Foo')\nexport class Foo extends Component {}\n",
        ]) {
            writeFileSync(path.join(project, 'assets/Original.ts'), aliasedSource);
            assert.equal(sceneHint(project), undefined, `expected ambiguity suppression for ${aliasedSource}`);
        }

        // Hidden directory assets/.backup/Original.ts must be skipped (matching roster.ts).
        rmSync(path.join(project, 'assets/Original.ts'));
        rmSync(path.join(project, 'assets/Original.ts.meta'));
        put(project, 'assets/.backup/Original.ts', "import { _decorator, Component } from 'cc'\nconst { ccclass } = _decorator\n@ccclass('Foo')\nexport class Foo extends Component {}\n");
        put(project, 'assets/.backup/Original.ts.meta', JSON.stringify({ uuid: origUuid, importer: 'typescript' }));
        assert.equal(sceneHint(project), '场景 assets/Main.tscene（Main）已挂载 assets/New.ts，YAML 键 N。');

        // Mixed-case second scene (Level.Tscene alongside Main.tscene) must trigger the multi-scene guard.
        put(project, 'assets/Level.Tscene', 'format: tscene\n.: {name: Level}\n');
        assert.equal(sceneHint(project), undefined);
    }
});

test('engine-tasks and pink-project-preview reject unreceipted local JSON guides and invalid skill-install.json in text mode', t => {
    const { guidance } = require('../hooks/pink-project-preview.cjs');
    const sdk = fixture(t);
    const { project, put } = sdk;
    put(project, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
    const staleLocal = put(project, 'docs/game-agent/cocos-game-development/references/first-playable-3d.md', 'stale json guide\n');
    const staleCli = put(project, 'docs/game-agent/cocos-game-development/references/cli.md', '# 把游戏脚本绑定到真实场景对象\nstale json\n');

    // No receipts at all in text mode -> must NOT trust unowned local JSON guides; fall back to distribution variants/text.
    const outNoReceipt = runEngine(sdk, 'task', 'first-playable-3d').stdout;
    assert.doesNotMatch(outNoReceipt, new RegExp(staleLocal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(outNoReceipt, /EXAMPLE .*variants[\\/]text[\\/]references[\\/]first-playable-3d\.md/);
    const hookNoReceipt = guidance(project, 'missing script on node');
    assert.ok(hookNoReceipt.knowledge && !hookNoReceipt.knowledge.includes(staleCli), hookNoReceipt.knowledge);
    assert.match(hookNoReceipt.knowledge, /variants[\\/]text[\\/]references[\\/]cli\.md/);

    // Invalid skill-install.json (missing format/skill/layout) must NOT unlock local guides.
    put(project, '.cocos-agent/skill-install.json', JSON.stringify({ sceneFormat: 'text' }));
    const outBadSkill = runEngine(sdk, 'task', 'first-playable-3d').stdout;
    assert.doesNotMatch(outBadSkill, new RegExp(staleLocal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(outBadSkill, /EXAMPLE .*variants[\\/]text[\\/]references[\\/]first-playable-3d\.md/);
    const hookBadSkill = guidance(project, 'missing script on node');
    assert.match(hookBadSkill.knowledge, /variants[\\/]text[\\/]references[\\/]cli\.md/);
});
