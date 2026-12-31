/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { packSdk, REQUIRED } = require('../workflow/pack-sdk.js');

const bundle = 'static/game-tools/cocos-game-development';
const knowledge = 'static/game-agent/cocos-game-development';
const required = [`${bundle}/setup.cjs`, `${bundle}/scripts/engine-update.cjs`, `${bundle}/scripts/engine-state.cjs`,
    `${bundle}/scripts/project-files.cjs`, `${bundle}/scripts/playtest-build.cjs`, `${bundle}/scripts/playtest-control.cjs`,
    `${bundle}/scripts/playtest-budget.cjs`, `${bundle}/scripts/playtest-quality.cjs`, `${bundle}/web-playtest/pixels.cjs`,
    `${bundle}/scripts/playtest-inputs.cjs`, `${bundle}/scripts/playtest-modules.cjs`, `${bundle}/scripts/playtest-templates.cjs`,
    `${bundle}/scripts/agent-update.cjs`, `${bundle}/scripts/agent-release.cjs`,
    `${bundle}/web-playtest/client.cjs`, `${bundle}/web-playtest/build-inputs.cjs`, `${knowledge}/SKILL.md`];
const variants = knowledge + '/variants/text';
for (const entry of fs.readdirSync(path.join(__dirname, '..', variants), { recursive: true })) {
    if (entry.endsWith('.md')) required.push(variants + '/' + entry.split(path.sep).join('/'));
}
const releaseCollector = path.join(__dirname, '../workflow/release-files.js');
const foreignDownload = 'static/tools/fixture-foreign-tool/binary';
const repository = path.dirname(__dirname);

test('agent install prepares only core in the selected cold SDK, while inspection stays read-only', async t => {
    const { packEngineParts } = require('../workflow/pack-engine-parts');
    const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'agent-cold-sdk-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const sdk = path.join(tmp, 'split CLI'), engine = path.join(tmp, 'parts source');
    const game = path.join(tmp, 'game'), store = path.join(tmp, 'store'), registry = path.join(tmp, 'registry');
    const write = (base, name, data) => {
        const file = path.join(base, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, data);
    };
    for (const name of ['engine-parts.json', 'engine-compatibility.json', 'package.json']) {
        write(sdk, name, fs.readFileSync(path.join(repository, name)));
    }
    // Load the checkout's actual installer in the selected SDK without requiring a prebuilt dist tree.
    const source = file => JSON.stringify(path.join(repository, file));
    write(sdk, 'dist/cli.js', '');
    write(sdk, 'workflow/engine-path.js', `module.exports = require(${source('workflow/engine-path.js')});`);
    write(sdk, 'dist/core/engine/parts/index.js', `
        require(${JSON.stringify(require.resolve('tsx/cjs'))});
        require(${source('src/global.ts')}).GlobalPaths.workspace = ${JSON.stringify(sdk)};
        module.exports = require(${source('src/core/engine/parts/index.ts')});`);
    write(engine, 'package.json', '{"name":"engine","version":"4.0.0"}');
    for (const name of REQUIRED.engine) write(engine, name, name.endsWith('.json') ? '{}' : name);
    await packEngineParts({ root: sdk, source: engine, output: registry, parts: ['core'], publishAny: true, makeDefault: true });
    write(game, 'package.json', '{"name":"game","creator":{"version":"4.0.0"}}');
    fs.mkdirSync(path.join(game, 'assets'));
    fs.mkdirSync(path.join(game, 'settings'));
    fs.mkdirSync(store);
    const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, LOCALAPPDATA: tmp, XDG_CONFIG_HOME: tmp,
        COCOS_ENGINE_STORE: store, COCOS_ENGINE_REGISTRY: registry, COCOS_AGENT_SDK: repository,
        TSX_TSCONFIG_PATH: path.join(repository, 'tsconfig.json') };
    delete env.COCOS_ENGINE_ROOT;
    // The setup process and its resolver have to use --sdk rather than the calling CLI.
    const cli = (overrides, ...args) => spawnSync(process.execPath, ['--require', require.resolve('tsx/cjs'),
        path.join(repository, 'src/cli.ts'), ...args], {
        cwd: game, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 30000,
    });
    const install = (overrides, ...options) => cli(overrides, ...options, 'agent', 'install', '--sdk', sdk);
    const inspect = () => spawnSync(process.execPath, ['-e',
        `const { selectedEngine } = require(${source(bundle + '/scripts/engine-selection.cjs')});
        console.log(selectedEngine(process.cwd(), process.argv[1], process.execPath).version)`,
        sdk], { cwd: game, env, encoding: 'utf8' });
    assert.notEqual(inspect().status, 0);
    assert.deepEqual(fs.readdirSync(store), []);
    const broken = install({ COCOS_ENGINE_REGISTRY: path.join(tmp, 'missing') });
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /missing/);
    assert.deepEqual(fs.readdirSync(game).sort(), ['assets', 'package.json', 'settings']);
    const cold = install();
    assert.equal(cold.status, 0, cold.stderr);
    assert.deepEqual(fs.readdirSync(path.join(store, '4.0.0/.engine-parts/parts')), ['core.json']);
    assert.equal(inspect().stdout.trim(), '4.0.0');

    // The game can change its binding after installation. Stop and inspection
    // must not install a new engine. An active request should prepare core
    // before resolving its identity, even if the browser is not installed.
    const switched = path.join(tmp, 'switched', 'engines', '4.0.0');
    const temporary = path.join(tmp, 'one-off engine');
    write(store, 'config.json', JSON.stringify({ engineSdk: { officialLocation: path.join(tmp, 'switched') } }));
    write(game, 'package.json', JSON.stringify({ name: 'game', creator: { version: '4.0.0' }, engineSdk: { selection: { type: 'official', version: '4.0.0' } } }));
    write(game, 'settings/game-agent-playtest.json', '{"scene":"assets/Main.scene"}');
    assert.notEqual(inspect().status, 0);
    const stop = spawnSync(process.execPath, ['-e',
        `const { play } = require(${source(bundle + '/hooks/pink-project-preview.cjs')});
        console.log(JSON.stringify(play(process.cwd(), 30, { trigger: 'stop' })))`],
    { cwd: game, env, encoding: 'utf8' });
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(JSON.parse(stop.stdout).status, 'UNVERIFIED');
    assert(!fs.existsSync(switched));
    const play = (...options) => {
        const result = cli({ PLAYWRIGHT_MODULE: path.join(tmp, 'absent.cjs') }, ...options, 'tools', 'playtest');
        assert.equal(result.status, 2, result.stderr);
        const receipt = JSON.parse(result.stdout);
        assert.equal(receipt.stage, 'setup', result.stdout);
        assert.match(receipt.diagnostic, /Playwright/);
    };
    play('--engine-path', temporary);
    assert.deepEqual(fs.readdirSync(path.join(temporary, '.engine-parts/parts')), ['core.json']);
    assert(!fs.existsSync(switched));
    play();
    assert.deepEqual(fs.readdirSync(path.join(switched, '.engine-parts/parts')), ['core.json']);
    assert.equal(inspect().stdout.trim(), '4.0.0');

    const target = path.join(tmp, 'explicit engine');
    const explicit = install({}, '--engine-path', target);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.deepEqual(fs.readdirSync(path.join(target, '.engine-parts/parts')), ['core.json']);
    fs.rmSync(registry, { recursive: true });
    const warm = install();
    assert.equal(warm.status, 0, warm.stderr);
});

function fixture(t) {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'cocos-game-tools-pack-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    for (const [file, content] of [
        ['package.json', JSON.stringify({ name: 'game-tools-sdk-fixture', version: '4.0.0' })],
        ...REQUIRED.cli.map(file => [file, 'prepared']),
        [foreignDownload, 'excluded from filtered releases'],
    ]) {
        const target = path.join(source, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    for (const folder of [bundle, knowledge]) {
        fs.cpSync(path.join(repository, folder), path.join(source, folder), { recursive: true });
    }
    return { kind: 'cli', source, output: path.join(root, 'output') };
}

function verifyRuntime(output) {
    for (const entry of required) assert.ok(fs.existsSync(path.join(output, entry)), entry);
    for (const [script, usage] of [
        ['setup.cjs', /cocos agent install/],
        ['scripts/agent-update.cjs', /cocos agent update/],
        ['scripts/game-profile.cjs', /cocos tools profile/],
        ['scripts/game-goal.cjs', /cocos agent goal/],
        ['scripts/headless.cjs', /cocos tools headless/],
        ['scripts/engine-update.cjs', /cocos tools engine-update/],
        ['scripts/playtest-gate.cjs', /cocos tools playtest-gate/],
        ['scripts/playtest-web.cjs', /playtest-web\.cjs/],
    ]) {
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
            path.join(output, bundle, script), '--help'], { cwd: output, encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, usage);
    }
}

test('packed CLI SDK contains runnable game tool entry points and Markdown', async t => {
    const options = fixture(t);
    await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json'), 'utf8'));
    const files = new Set(manifest.files.map(file => file.path));
    for (const entry of required) assert.ok(files.has(entry), entry);
    verifyRuntime(options.output);
    if (fs.existsSync(releaseCollector)) assert.equal(files.has(foreignDownload), false);

    const home = path.dirname(options.output);
    const game = path.join(home, 'text-game');
    fs.mkdirSync(path.join(game, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(game, 'settings'));
    fs.writeFileSync(path.join(game, 'package.json'), '{"pink":{"from":"pink"}}');
    fs.writeFileSync(path.join(game, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home };
    const install = spawnSync(process.execPath, [path.join(options.output, bundle, 'setup.cjs'), game],
        { cwd: game, env, encoding: 'utf8' });
    assert.equal(install.status, 0, install.stderr);
    for (const name of ['pink-playtest.md', 'gameplay.md']) {
        const installed = fs.readFileSync(path.join(game, 'docs/game-agent/cocos-game-development/references', name), 'utf8');
        assert.match(installed, /tscene-validate/);
        assert.doesNotMatch(installed, /pink_scene_|\.(scene|prefab)\b/);
    }
});

test('release ZIP inputs retain bundled game tools on macOS and Windows',
    { skip: !fs.existsSync(releaseCollector) && 'The release collector is provided by the target branch' }, async t => {
        const { collectReleaseFiles, copyReleaseFile } = require(releaseCollector);
        const { source, output } = fixture(t);
        const ignoreFile = path.join(repository, '.vscodeignore');
        const ignore = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, 'utf8').split(/\r?\n/)
            .map(line => line.trim()).filter(line => line && !line.startsWith('#')) : [];
        for (const platform of ['darwin', 'win32']) {
            const { files, toolManifest } = await collectReleaseFiles(source, ignore, platform);
            assert.equal(files.includes(foreignDownload), false, platform);
            assert.equal(Object.hasOwn(toolManifest, 'cocos-game-development'), false, platform);
            const release = path.join(path.dirname(output), `release-${platform}`);
            for (const file of files) {
                const destination = path.join(release, file);
                fs.mkdirSync(path.dirname(destination), { recursive: true });
                await copyReleaseFile(path.join(source, file), destination, file);
            }
            verifyRuntime(release);
        }
    });
