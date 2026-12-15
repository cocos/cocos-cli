'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { deflateSync } = require('node:zlib');
const { queryApi } = require('./capabilities.cjs');
const { normalizeProbe } = require('./engine-probe.cjs');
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
    put(engine, 'package.json', '{"name":"fixture-engine","version":"4.0"}');
    put(engine, 'cc.config.json', '{"features":{}}');
    put(cli, 'package.json', '{"name":"fixture-cli","version":"0.1"}');
    put(project, 'package.json', '{"pink":{"from":"pink"}}');
    mkdirSync(path.join(project, 'assets'));
    return { engine, project, cli, put };
}

function runEngine({ engine, project, cli }, ...args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
    return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, 'engine-update.cjs'),
        '--engine', engine, '--cli', cli, '--project', project, ...args], { encoding: 'utf8', env: { ...env, PATH: '' } });
}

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
    const { project, put } = fixture(t);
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
