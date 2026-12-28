/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('simulator runtime command exits after writing artifacts even if a dependency keeps Node alive', t => {
    const temporary = fs.realpathSync(os.tmpdir());
    const engine = fs.realpathSync(fs.mkdtempSync(path.join(temporary, 'cocos simulator runtime ')));
    assert.equal(path.dirname(engine), temporary);
    t.after(() => fs.rmSync(engine, { recursive: true, force: true }));
    const write = (name, contents) => {
        const file = path.join(engine, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, contents);
    };

    write('package.json', JSON.stringify({ version: '4.0.0' }));
    write('node_modules/@cocos/ccbuild/index.js', `
        setInterval(() => {}, 60_000);
        const fs = require('node:fs');
        const path = require('node:path');
        exports.StatsQuery = { create: async () => ({
            getFeatures: () => ['spine-3.8'],
            getUnitsOfFeatures: () => ['core'],
        }) };
        exports.buildEngine = async ({ out }) => fs.writeFileSync(path.join(out, 'core.js'), 'engine');
    `);
    write('node_modules/@cocos/module-system/index.js', `
        exports.build = async ({ out }) => require('node:fs').writeFileSync(out, 'system');
    `);
    write('node_modules/@cocos/build-polyfills/index.js', `
        module.exports = async ({ file }) => require('node:fs').writeFileSync(file, 'polyfills');
    `);

    const script = path.join(__dirname, '../build-simulator-runtime.js');
    const run = (entry, skip = '0') => spawnSync(process.execPath, [entry, '--enginePath', engine, '--spineFeature=spine-3.8'], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, SKIP_SIMULATOR_BUILD: skip, SKIP_SIMULATOR_RUNTIME_BUILD: '0' },
    });
    const result = run(script);

    const manifest = JSON.parse(fs.readFileSync(path.join(engine, 'bin/simulator/simulator-artifact.json'), 'utf8'));
    assert.equal(manifest.kind, 'runtime');
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Simulator static assets prepared at:/);

    write('node_modules/@cocos/module-system/index.js', `
        exports.build = async ({ out }) => {
            require('node:fs').writeFileSync(out, 'partial');
            throw Error('runtime build failed');
        };
    `);
    write('native/gulpfile.js', '');
    write('native/simulator/Release/simulator-artifact.json', '{}');
    write('node_modules/gulp/index.js', `
        exports.series = () => callback => callback(Error('native build failed'));
    `);
    for (const [entry, directory, failure] of [
        [script, 'bin/simulator', /runtime build failed/],
        [path.join(__dirname, '../build-simulator.js'), 'native/simulator/Release', /native build failed/],
    ]) {
        const marker = path.join(engine, directory, 'simulator-artifact.json');
        assert.equal(run(entry, '1').status, 0);
        assert.ok(fs.existsSync(marker));
        // A matching runtime artifact is reused; drop one required file so the
        // failure injection still rebuilds and can clear the stale marker.
        if (entry === script) fs.rmSync(path.join(engine, 'bin/simulator/system.bundle.js'), { force: true });
        const failed = run(entry);
        assert.ifError(failed.error);
        assert.notEqual(failed.status, 0);
        assert.match(failed.stderr, failure);
        assert.equal(fs.existsSync(marker), false);
    }
    assert.equal(fs.readFileSync(path.join(engine, 'bin/simulator/system.bundle.js'), 'utf8'), 'partial');
});
