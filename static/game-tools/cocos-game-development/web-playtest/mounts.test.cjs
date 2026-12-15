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
    const put = (file, value) => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, JSON.stringify(value));
    };
    const mount = (name, target, options = {}) => put(`extensions/${name}/package.json`, {
        name, contributions: { 'asset-db': { mount: { path: target, ...options } } },
    });
    const hashes = () => [sourceFingerprint(root), gameFingerprint(root)];
    put('package.json', { name: 'game' });
    return { root, shadow, put, mount, hashes };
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
