const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cliDepsReady } = require('./cli-deps-ready');
const { cliBuildReady } = require('./cli-build-ready');
const { simulatorRuntimeReady } = require('./simulator-artifact');
const { engineLibraryReady } = require('./engine-library-ready');

test('cached CLI dependencies and build outputs are reused only when required files exist', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-ready-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.equal(cliDepsReady(root), false);
    assert.equal(cliBuildReady(root), false);
    for (const file of [
        'node_modules/jest/package.json',
        'node_modules/ts-jest/package.json',
        'node_modules/typescript/package.json',
        'node_modules/tsx/package.json',
        'packages/asset-db/node_modules/fs-extra/package.json',
        'packages/asset-db/node_modules/universalify/package.json',
        'dist/cli.js',
        'dist/index.js',
        'dist/entry/cli.js',
        'dist/entry/commands.json',
        'dist/cocos.config.schema.json',
        'dist/scene-runtime/manifest.json',
        'packages/asset-db/dist/index.js',
        'src/core/builder/platforms/web-mobile/dist/view/build-config.js',
    ]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), '{}');
    }
    assert.equal(cliDepsReady(root), true);
    assert.equal(cliBuildReady(root), true);
    assert.equal(simulatorRuntimeReady(path.join(root, 'engine')), false);
    assert.equal(engineLibraryReady(root), false);
});
