const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectEngineSource } = require('./engine-source-ready');

function write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-source-ready-'));
    write(path.join(root, 'repo.json'), JSON.stringify({
        engine: { repo: 'https://github.com/cocos/cocos4.git', dist: 'packages/engine', tag: '4.0.0-beta.4' },
        external: { repo: 'https://github.com/cocos/cocos-engine-external.git', dist: 'packages/engine/native/external', tag: 'v4.0.0-10' },
    }));
    write(path.join(root, 'packages/engine/package.json'), '{}');
    write(path.join(root, 'packages/engine/.git'), '');
    fs.mkdirSync(path.join(root, 'packages/engine/node_modules'), { recursive: true });
    write(path.join(root, 'packages/engine/native/external/.git'), '');
    write(path.join(root, 'packages/engine/native/external/emscripten/external-wasm.d.ts'), '');
    return root;
}

test('cached engine source is reused only when tags and dependencies still match', t => {
    const root = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const heads = {
        [path.join(root, 'packages/engine')]: 'aaa',
        [path.join(root, 'packages/engine/native/external')]: 'bbb',
    };
    const exec = (command, args, options) => {
        if (args[0] === 'rev-parse') return heads[options.cwd];
        if (args[0] === 'ls-remote' && args[1].includes('cocos4')) return 'aaa\trefs/tags/4.0.0-beta.4\n';
        if (args[0] === 'ls-remote') return 'ccc\trefs/tags/v4.0.0-10\nbbb\trefs/tags/v4.0.0-10^{}\n';
        throw new Error(`unexpected ${command} ${args.join(' ')}`);
    };
    assert.deepEqual(inspectEngineSource({ root, exec }), {
        ready: true,
        reason: 'Cached engine source matches repo.json tags.',
    });
    heads[path.join(root, 'packages/engine')] = 'moved';
    assert.equal(inspectEngineSource({ root, exec }).ready, false);
});

test('missing cached engine dependencies force a fresh install', t => {
    const root = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.rmSync(path.join(root, 'packages/engine/node_modules'), { recursive: true, force: true });
    assert.equal(inspectEngineSource({ root, exec: () => '' }).ready, false);
});
