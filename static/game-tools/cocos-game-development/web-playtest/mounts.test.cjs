'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gameFingerprint } = require('../scripts/playtest-gate.cjs');
const { copyProject } = require('./client.cjs');
const { sourceFingerprint } = require('./web-source.cjs');

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'cocos-project-mounts-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'game');
    const shadow = path.join(dir, 'copy');
    const write = (file, text) => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
    };
    const put = (file, value) => write(file, JSON.stringify(value));
    const mount = (name, target, options = {}) => put(`extensions/${name}/package.json`, {
        name, contributions: { 'asset-db': { mount: { path: target, ...options } } },
    });
    const hashes = () => [sourceFingerprint(root), gameFingerprint(root)];
    put('package.json', { name: 'game' });
    return { root, shadow, write, put, mount, hashes };
}

test('stages project mounts in place and invalidates both fingerprints when a mounted asset changes', t => {
    const { root, shadow, put, mount, hashes } = fixture(t);
    mount('extension', '../../shared-content/art', { name: 'art', enable: 'enabled' });
    put('settings/v2/packages/art.json', { enabled: true });
    const asset = 'shared-content/art/rules.json';
    put(asset, { lives: 3 });
    put(asset + '.meta', { uuid: 'rules' });
    put('shared-content/unmounted.json', {});
    const before = hashes();
    copyProject(root, shadow);
    assert.ok(fs.existsSync(path.join(shadow, asset)));
    assert.ok(fs.existsSync(path.join(shadow, asset + '.meta')));
    assert.ok(!fs.existsSync(path.join(shadow, 'shared-content/unmounted.json')));
    assert.deepEqual([sourceFingerprint(shadow), gameFingerprint(shadow)], before);
    put(asset, { lives: 1 });
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
});

test('respects disabled and legacy mounts and visits overlapping project directories only once', t => {
    const { root, shadow, put, mount, hashes } = fixture(t);
    mount('off', '../../unused', { enable: 'active' });
    put('settings/v2/packages/off.json', { active: 'true' });
    mount('localization-editor', '../../unused');
    mount('child', '../../content/images');
    mount('parent', '../../content');
    mount('alias', '../../content');
    mount('normal', '../../assets/art');
    put('unused/config.json', {});
    put('assets/art/skin.json', {});
    put('content/images/skin.json', {});
    const before = hashes();
    put('unused/config.json', { changed: true });
    assert.deepEqual(hashes(), before);
    const copy = fs.cpSync;
    const spy = t.mock.method(fs, 'cpSync', (...args) => copy(...args));
    copyProject(root, shadow);
    assert.ok(!fs.existsSync(path.join(shadow, 'unused')));
    assert.ok(fs.existsSync(path.join(shadow, 'content/images/skin.json')));
    assert.deepEqual(spy.mock.calls.map(call => path.relative(root, call.arguments[0])).sort(),
        ['assets', 'content', 'extensions', 'package.json', 'settings']);
});

test('only the first active mount registers a database, even when its directory is empty', t => {
    const { root, shadow, mount, hashes } = fixture(t);
    for (const dir of ['one', 'two']) {
        mount(dir, '../../' + dir, { name: 'shared' });
        fs.mkdirSync(path.join(root, dir));
    }
    const before = hashes();
    const [active, ignored] = fs.readdirSync(path.join(root, 'extensions'), { withFileTypes: true }).map(dir => dir.name);
    copyProject(root, shadow);
    assert.ok(fs.existsSync(path.join(shadow, active)));
    assert.ok(!fs.existsSync(path.join(shadow, ignored)));
    fs.rmdirSync(path.join(root, active));
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
});

test('refuses active mounts that escape the project or include the disposable copy', t => {
    const { root, shadow, mount, put, hashes } = fixture(t);
    put('../outside/file.json', {});
    put('temp/game-agent-web/file.json', {});
    for (const target of ['../../../outside', '../..', '../../temp']) {
        mount('demo', target);
        assert.throws(hashes, /挂载/);
        assert.throws(() => gameFingerprint(root), /挂载/);
    }
    assert.throws(() => copyProject(root, shadow), /挂载/);
});

test('refuses a link on the way to a mount or inside its contents', t => {
    const { root, put, mount } = fixture(t);
    put('../outside/data/file.json', {});
    const link = path.join(root, 'shared');
    fs.symlinkSync(path.join(root, '../outside'), link, process.platform === 'win32' ? 'junction' : 'dir');
    mount('demo', '../../shared/data');
    assert.throws(() => sourceFingerprint(root), /链接/);
    assert.throws(() => gameFingerprint(root), /链接/);
    fs.mkdirSync(path.join(root, 'local'));
    fs.renameSync(link, path.join(root, 'local/link'));
    mount('demo', '../../local');
    assert.throws(() => sourceFingerprint(root), /链接/);
    assert.throws(() => gameFingerprint(root), /链接/);
});

test('stages the configured import map, imports, scoped targets, splash images and mangle settings', t => {
    const { root, shadow, put, hashes } = fixture(t);
    put('cocos.config.json', { script: { importMap: 'project://maps/imports.json' } });
    put('settings/cocos.config.json', { engine: { splashScreen: { logo: { type: 'custom', image: 'project://art/logo.png' } } } });
    put('profiles/cocos.config.json', { engine: { splashScreen: { background: { type: 'custom', image: 'project://art/bg.png' } } } });
    put('maps/imports.json', {
        imports: { logic: '../scripts/logic.js', 'lib/': '../modules/lib/', ui: 'db://assets/ui.js' },
        scopes: { '../assets/': { rules: '../scripts/rules.js' } },
    });
    const inputs = ['scripts/logic.js', 'scripts/rules.js', 'modules/lib/helper.js', 'art/logo.png', 'art/bg.png', 'engine-mangle-config.json'];
    for (const name of inputs) put(name, 'A');
    put('scripts/private.json', {});
    const before = hashes();
    copyProject(root, shadow);
    for (const name of ['maps/imports.json', ...inputs]) assert.ok(fs.existsSync(path.join(shadow, name)), name);
    assert.ok(!fs.existsSync(path.join(shadow, 'scripts/private.json')));
    assert.deepEqual([sourceFingerprint(shadow), gameFingerprint(shadow)], before);
    for (const name of inputs) {
        put(name, 'B');
        hashes().forEach((value, i) => assert.notEqual(value, before[i], name));
        put(name, 'A');
    }
    fs.unlinkSync(path.join(root, 'maps/imports.json'));
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
});

test('a prefix mapping follows re-exports, cycles and literal imports outside the mapped directory', t => {
    const { root, shadow, write, put, hashes } = fixture(t);
    put('settings/cocos.config.json', { script: { importMap: 'project://map.json' } });
    put('map.json', { imports: { 'rules/': './local-rules/' } });
    write('assets/play.mjs', "import { load } from 'rules/main.mjs'; load();");
    write('local-rules/main.mjs', "export * from '../shared/load.mjs';");
    write('shared/load.mjs', "import '../local-rules/main.mjs'; export const load = () => import('../actions/fire.mjs');");
    write('actions/fire.mjs', 'export const shots = 1;');
    write('actions/private.mjs', 'export const secret = 0;');
    const before = hashes();
    copyProject(root, shadow);
    for (const name of ['local-rules/main.mjs', 'shared/load.mjs', 'actions/fire.mjs']) {
        assert.equal(fs.readFileSync(path.join(shadow, name), 'utf8'), fs.readFileSync(path.join(root, name), 'utf8'));
    }
    assert.deepEqual([sourceFingerprint(shadow), gameFingerprint(shadow)], before);
    assert.ok(!fs.existsSync(path.join(shadow, 'actions/private.mjs')));
    write('actions/private.mjs', 'export const secret = 1;');
    assert.deepEqual(hashes(), before);
    write('actions/fire.mjs', 'export const shots = 0;');
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
});

test('asset scripts reach local CommonJS dependencies without an import map and skip type-only imports', t => {
    const { root, shadow, write, hashes } = fixture(t);
    write('assets/main.ts', [
        "import type { Score } from '../private/types';",
        "import { run } from './entry';",
        'export const score: Score = run();',
    ].join('\n'));
    write('assets/entry.ts', "import rules from '../rules/main.cjs'; export const run = () => rules();");
    write('rules/main.cjs', "module.exports = require('./score');");
    write('rules/score.js', 'module.exports = () => 1;');
    write('rules/unused.js', 'module.exports = 0;');
    const before = hashes();
    copyProject(root, shadow);
    assert.ok(fs.existsSync(path.join(shadow, 'rules/main.cjs')));
    assert.ok(fs.existsSync(path.join(shadow, 'rules/score.js')));
    assert.ok(!fs.existsSync(path.join(shadow, 'rules/unused.js')));
    assert.deepEqual([sourceFingerprint(shadow), gameFingerprint(shadow)], before);
    write('rules/score.js', 'module.exports = () => 2;');
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
});

test('ModLo resolves local package self-exports from a mounted script', t => {
    const { root, shadow, write, put, mount, hashes } = fixture(t);
    mount('extension', '../../levels');
    put('package.json', { name: '@demo/game', exports: { './fire': { cc: './rules/fire.mjs' } } });
    write('levels/play.ts', "import { fire } from '@demo/game/fire'; fire();");
    write('rules/fire.mjs', 'export function fire() {}');
    const before = hashes();
    copyProject(root, shadow);
    assert.ok(fs.existsSync(path.join(shadow, 'rules/fire.mjs')));
    assert.deepEqual([sourceFingerprint(shadow), gameFingerprint(shadow)], before);
    write('rules/fire.mjs', 'export function fire() { return 1; }');
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
});

for (const [kind, code] of [
    ['missing re-export', "export * from './missing.mjs';"],
    ['non-literal import', 'export const load = name => import(name);'],
]) {
    test(`staging and both fingerprints reject a transitive ${kind}`, t => {
        const { root, shadow, write, hashes } = fixture(t);
        write('assets/play.mjs', "import '../rules/main.mjs';");
        write('rules/main.mjs', 'export const ready = true;');
        assert.doesNotThrow(hashes);
        write('rules/main.mjs', code);
        for (const read of [sourceFingerprint, gameFingerprint]) assert.throws(() => read(root));
        assert.throws(() => copyProject(root, shadow));
    });
}

test('absolute configuration files are tracked in place and profile overrides win', t => {
    const { root, shadow, put, hashes } = fixture(t);
    const logo = path.join(root, '../art/logo.png');
    const map = path.join(root, '../maps/map.json');
    put('../maps/map.json', { imports: { rules: 'db://assets/rules.js' } });
    put('../art/logo.png', 'A');
    put('settings/cocos.config.json', { script: { importMap: 'project://old.json' } });
    put('old.json', {});
    put('profiles/cocos.config.json', { script: { importMap: map }, engine: { splashScreen: { logo: { type: 'custom', image: logo } } } });
    const before = hashes();
    copyProject(root, shadow);
    for (const name of ['art', 'maps', 'old.json']) assert.ok(!fs.existsSync(path.join(shadow, name)));
    assert.deepEqual([sourceFingerprint(shadow), gameFingerprint(shadow)], before);
    put('old.json', { changed: true });
    assert.deepEqual(hashes(), before);
    put('../art/logo.png', 'B');
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
    put('../art/logo.png', 'A');
    put('../maps/map.json', {});
    hashes().forEach((value, i) => assert.notEqual(value, before[i]));
});

test('refuses unbounded or external mapped modules and linked source trees with unknown dependencies', t => {
    const { root, put } = fixture(t);
    put('settings/cocos.config.json', { script: { importMap: 'project://map.json' } });
    put('../outside/logic.js', 'A');
    for (const address of ['./', './temp/', '../outside/', 'https://example.invalid/scripts/']) {
        put('map.json', { imports: { 'lib/': address } });
        for (const read of [sourceFingerprint, gameFingerprint]) assert.throws(() => read(root), /隔离|映射/);
    }
    put('map.json', {});
    fs.symlinkSync(path.join(root, '../outside'), path.join(root, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const read of [sourceFingerprint, gameFingerprint]) assert.throws(() => read(root), /外部链接/);
});
