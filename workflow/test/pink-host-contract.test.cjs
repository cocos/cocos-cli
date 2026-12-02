/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, __dirname */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    PINK_HOST_MODULES,
    checkPinkHostContract,
    moduleEntryPath,
} = require('../pink-host-contract.js');

const repoRoot = path.resolve(__dirname, '../..');

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string | object>} files
 */
function fixture(t, files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pink-host-contract-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [relative, content] of Object.entries(files)) {
        const filename = path.join(root, relative);
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        fs.writeFileSync(filename, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
    }
    return root;
}

function stubModule(body = 'module.exports = { init() {} };') {
    return body;
}

test('rejects roots that are not named cocos-cli or lack host modules', (t) => {
    const root = fixture(t, {
        'package.json': { name: 'not-cli', version: '1.0.0', main: 'dist/index.js' },
        'dist/index.js': 'module.exports = {};',
    });
    const result = checkPinkHostContract(root, { load: false, requireEngine: true });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /name must be "cocos-cli"/);
    assert.match(result.errors.join('\n'), /missing packages\/engine\/package\.json/);
    assert.match(result.errors.join('\n'), /missing PinK host module/);
});

test('accepts a minimal PinK-shaped tree without loading modules', (t) => {
    /** @type {Record<string, string | object>} */
    const files = {
        'package.json': {
            name: 'cocos-cli',
            version: '0.2.0-test',
            main: 'dist/index.js',
            engines: { pink: '>=0.0.2.3' },
            dependencies: { cc: 'file:./packages/cc-module' },
            exports: {
                './scene-editor/host': {
                    default: './dist/core/scene/runtime/plugin-host.js',
                },
            },
        },
        'dist/index.js': 'module.exports = {};',
        'dist/core/scene/runtime/plugin-host.js': stubModule('module.exports = { createRuntime() {} };'),
        'dist/core/scene/runtime/context.js': stubModule(),
        'packages/engine/package.json': { name: 'cocos-engine', version: '4.0.0-test' },
        'packages/cc-module/package.json': { name: 'cc', version: '1.0.0' },
    };
    for (const name of PINK_HOST_MODULES) {
        files[`dist/lib/${name}/${name}.js`] = stubModule(`module.exports = { ${name === 'builder' ? 'createBuildTask() {}, createBuildStageTask() {},' : ''} init() {} };`);
    }
    // Give required exports real shapes for a load pass later.
    files['dist/lib/builder/builder.js'] = stubModule('module.exports = { createBuildTask() {}, createBuildStageTask() {}, init() {} };');
    files['dist/lib/mcp/mcp.js'] = stubModule('module.exports = { getCurrentToolCallContext() {}, registerToolCallFinalizer() {}, init() {} };');
    files['dist/lib/scene/scene.js'] = stubModule('module.exports = { setCommandProvider() {}, BUILTIN_NODE_CREATE_TARGETS: { cube: true }, init() {} };');
    files['dist/lib/project/project.js'] = stubModule('module.exports = { ensureProjectBackend() {}, discoverProjectBackend() {}, init() {} };');

    const root = fixture(t, files);
    const structural = checkPinkHostContract(root, { load: false });
    assert.equal(structural.ok, true, structural.errors.join('\n'));
    assert.equal(structural.details.fileDependencies.length, 1);

    const loaded = checkPinkHostContract(root, { load: true });
    assert.equal(loaded.ok, true, loaded.errors.join('\n'));
});

test('flags file: dependencies that escape the CLI root', (t) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pink-host-outside-'));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, 'package.json'), JSON.stringify({ name: 'escaped', version: '1.0.0' }));

    /** @type {Record<string, string | object>} */
    const files = {
        'package.json': {
            name: 'cocos-cli',
            version: '1.0.0',
            main: 'dist/index.js',
            dependencies: { escaped: `file:${outside}` },
        },
        'dist/index.js': 'module.exports = {};',
        'packages/engine/package.json': { name: 'cocos-engine', version: '1.0.0' },
    };
    for (const name of PINK_HOST_MODULES) {
        files[`dist/lib/${name}/${name}.js`] = stubModule();
    }
    const root = fixture(t, files);
    const result = checkPinkHostContract(root, { load: false });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /resolves outside the CLI root/);
});

test('repo root built tree satisfies the PinK host contract', { skip: !fs.existsSync(moduleEntryPath(repoRoot, 'base')) }, () => {
    const result = checkPinkHostContract(repoRoot, { load: true, requireEngine: true });
    assert.equal(result.ok, true, result.errors.join('\n'));
    assert.equal(result.details.name, 'cocos-cli');
    assert.equal(Object.keys(result.details.modules).length, PINK_HOST_MODULES.length);
    for (const name of PINK_HOST_MODULES) {
        assert.equal(result.details.modules[name].exists, true, name);
        assert.equal(result.details.modules[name].load, 'ok', name);
    }
});
