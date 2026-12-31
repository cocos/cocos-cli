'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { effectImportError, prepareWebBuild, pruneRuns, replayTimeout } = require('./client.cjs');
const { installClient } = require('./install.cjs');
const installer = require('../install.cjs');
const { openState, sha } = require('./web-source.cjs');

function fixture(t, prefix = 'cocos-web-test-') {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const put = (relative, text) => {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        return file;
    };
    fs.mkdirSync(path.join(root, 'assets'));
    put('package.json', '{"pink":{"from":"pink"}}');
    return { root, put };
}

const launch = (root, script, args = [], overrides) => spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', script, ...args], {
        cwd: root, env: { ...process.env, ...overrides }, stdio: ['ignore', 'pipe', 'pipe'],
    });

async function collect(child) {
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', value => { output += value; });
    child.stderr.setEncoding('utf8').on('data', value => { errors += value; });
    const [exitCode] = await once(child, 'close');
    return { exitCode, output, errors };
}

test('direct installers resolve the CLI compiler and template selector for inputs outside assets', t => {
    const { root: sdk, put: sdkFile } = fixture(t);
    sdkFile('dist/cli.js', '');
    sdkFile('packages/engine/package.json', '{}');
    const playwright = sdkFile('playwright.cjs', '');
    for (const [entry, args] of [
        ['../install.cjs', []], ['./install.cjs', ['--sdk', sdk, '--playwright', playwright]],
    ]) {
        const { root, put } = fixture(t);
        put('assets/game.ts', "export * from '../rules.mjs';");
        put('rules.mjs', 'export const start = true;');
        put('build-templates/web-mobile/index.ejs', '<%- include("../../controls") %>');
        put('build-templates/android/index.ejs', '<%- include(choice) %>');
        put('controls.ejs', 'ready');
        const home = fixture(t).root;
        const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home };
        const run = args => spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' });
        const installed = run([path.resolve(__dirname, entry), root, ...args]);
        assert.equal(installed.status, 0, installed.stderr);
        const release = JSON.parse(fs.readFileSync(path.join(root, '.cocos-agent/agent-release.json'), 'utf8'));
        assert.equal(release.sceneFormat, 'json');
        assert.equal(release.web, entry === './install.cjs');
        const files = run(['-e', 'const { projectFiles } = require("./tools/cocos-game-development/scripts/project-files.cjs");'
            + 'console.log(JSON.stringify(projectFiles(process.cwd())))']);
        assert.equal(files.status, 0, files.stderr);
        const inputs = JSON.parse(files.stdout);
        assert.ok(inputs.includes('rules.mjs'));
        assert.ok(inputs.includes('controls.ejs'));
        assert.ok(inputs.includes(path.join('build-templates', 'web-mobile', 'index.ejs')));
        assert.ok(!inputs.some(name => name.includes('android')));
    }
});

test('a direct Web install and a later SDK switch use the same portable client binding', t => {
    const { root, put } = fixture(t);
    const home = fixture(t).root;
    const [a, b] = [fixture(t), fixture(t)];
    for (const sdk of [a, b]) {
        sdk.put('packages/engine/package.json', '{"version":"4.0.0"}');
        sdk.put('dist/cli.js', 'console.error("Error: build from " + process.cwd()); process.exitCode = 1;');
    }
    const playwright = a.put('playwright.cjs', '');
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
        COCOS_AGENT_SDK: a.root, COCOS_ENGINE_ROOT: '' };
    const run = (file, ...args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', file, ...args],
        { cwd: root, env, encoding: 'utf8' });
    const direct = run(require.resolve('./install.cjs'), root, '--sdk', a.root, '--playwright', playwright);
    assert.equal(direct.status, 0, direct.stderr);
    const launcher = path.join(root, installer.TOOLS_PATH, 'web-playtest/bench-preview.cjs');
    const pinned = fs.readFileSync(launcher);
    assert(!pinned.includes(JSON.stringify(a.root)));
    assert(fs.existsSync(path.join(root, '.cocos-agent/web-install.json')));
    const changed = run(require.resolve('../setup.cjs'), root, '--upgrade', '--sdk', b.root);
    assert.equal(changed.status, 0, changed.stderr);
    assert.deepEqual(fs.readFileSync(launcher), pinned);
    const observed = run(require.resolve('../scripts/engine-update.cjs'), 'sources');
    assert.equal(observed.status, 0, observed.stderr);
    assert.equal(JSON.parse(observed.stdout).observed.sources.engine.root, path.join(b.root, 'packages/engine'));
    put('assets/Main.scene', '[]');
    put('assets/Main.scene.meta', '{"uuid":"main"}');
    put('settings/game-agent-playtest.json', JSON.stringify({ scene: 'assets/Main.scene', intent: 'open',
        steps: [{ requirement: 'open', inputs: [{ key: 'Space' }], observe: { node: 'Door', field: 'open' },
            before: false, after: true }] }));
    const play = run(require.resolve('../hooks/pink-project-preview.cjs'));
    const receipt = JSON.parse(play.stdout);
    assert.equal(receipt.stage, 'build', play.stdout);
    assert.equal(receipt.sdk, b.root);
    assert.equal(receipt.engine, path.join(b.root, 'packages/engine'));
    assert(receipt.diagnostic.includes('build from ' + b.root), receipt.diagnostic);
});

test('the pinned client rejects mixed scene formats before loading an SDK', async t => {
    const { root, put } = fixture(t);
    installClient(root);
    const launcher = path.join(root, installer.TOOLS_PATH, 'web-playtest/bench-preview.cjs');
    for (const [sceneFormat, good, bad] of [['json', 'scene', 'tscene'], ['text', 'tscene', 'scene']]) {
        put('settings/cocos.config.json', JSON.stringify({ sceneFormat }));
        for (const plan of [
            { scene: `assets/Main.${bad}` },
            { scene: `assets/Main.${good}`, extraScenes: [`assets/Other.${good}`, `assets/Last.${bad}`] },
        ]) {
            put('settings/game-agent-playtest.json', JSON.stringify(plan));
            const result = await collect(launch(root, launcher, ['--prepare-engine']));
            const receipt = JSON.parse(result.output);
            assert.equal(result.exitCode, 2);
            assert.equal(receipt.status, 'UNVERIFIED');
            assert.equal(receipt.stage, 'plan');
            assert.match(receipt.diagnostic, new RegExp('sceneFormat=' + sceneFormat));
            assert.equal(receipt.execution, 'NOT_STARTED');
        }
    }
});

test('an old embedded launcher without an ownership receipt blocks rebinding before any writes', t => {
    const { root, put } = fixture(t);
    const { root: sdk, put: sdkFile } = fixture(t);
    const home = fixture(t).root;
    const old = require('./install.cjs').clientSource({ sdk, node: process.execPath });
    const launcher = put('tools/cocos-game-development/web-playtest/bench-preview.cjs', old);
    put('tools/cocos-game-development/web-playtest/web-request.cjs', '');
    put(installer.PREVIEW_PIN, sha(old));
    sdkFile('dist/cli.js', '');
    const before = fs.readdirSync(root, { recursive: true }).sort();
    const newer = fixture(t);
    newer.put('dist/cli.js', '');
    newer.put('packages/engine/package.json', '{}');
    const changed = spawnSync(process.execPath, [require.resolve('../setup.cjs'), root, '--upgrade', '--sdk', newer.root],
        { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home }, encoding: 'utf8' });
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /缺少安装清单.*换绑/);
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before);
    assert.deepEqual(fs.readFileSync(launcher), old);
    assert.deepEqual(fs.readdirSync(home).sort(), ['assets', 'package.json']);
});

test('binds the current plan in a shell without cocos or Node on PATH', t => {
    const { root, put } = fixture(t, "cocos web's test-");
    installClient(root);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
    env.PATH = '';
    const options = { cwd: root, env, encoding: 'utf8' };
    const requirement = 'Create a game';
    const entry = path.join(root, 'tools/cocos-game-development/web-playtest/web-request.cjs');
    const submit = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
        ...options,
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'no-path', prompt: requirement }),
    });
    assert.equal(submit.status, 0, submit.stderr);
    const hint = JSON.parse(submit.stdout).hookSpecificOutput.additionalContext;
    const request = /cocos tools playtest bind ([a-f0-9]{32})/.exec(hint)?.[1];
    assert(request);
    const fallback = hint.split('\n').find(line => line.includes('web-request.cjs') && line.includes(request));
    assert(fallback?.includes('本轮原文中的步骤'));
    put('settings/game-agent-playtest.json', JSON.stringify({ steps: [{ requirement }] }));
    const command = fallback.replace('本轮原文中的步骤', requirement);
    const windows = process.platform === 'win32';
    const shell = windows ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
    const args = windows ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];
    const bind = spawnSync(shell, args, options);
    assert.equal(bind.status, 0, bind.stderr);
    assert.equal(JSON.parse(bind.stdout).request, request);
    assert.deepEqual(JSON.parse(bind.stdout).requirements, [requirement]);
});

test('migrates only unmodified legacy preview scripts and reuses the project state', t => {
    const { root, put } = fixture(t);
    const old = 'bench-preview.py';
    const pin = '.cocos-agent/preview-client.sha256';
    const saved = '.cocos-agent/web-install.json';
    const database = put('temp/game-agent-web/turns.sqlite3', 'project-owned ledger');
    const original = 'old client\n';
    put(old, original);
    const helper = '.cocos-agent/web_source.py';
    put(helper, 'legacy companion');
    put(pin, `${sha(original)}\n`);
    put(saved, JSON.stringify({ [old]: sha(original), [pin]: sha(`${sha(original)}\n`), [helper]: sha('legacy companion') }));
    assert.throws(() => installClient(root), /--upgrade/);
    const cleanup = { upgrade: true, cleanupLegacy: true };
    const before = fs.readFileSync(path.join(root, saved));
    assert.throws(() => installClient(root, null, { upgrade: true }), /--cleanup-legacy/);
    const options = { encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root,
        XDG_CONFIG_HOME: root, LOCALAPPDATA: root, COCOS_AGENT_SDK: '', COCOS_CLI_ROOT: '', PATH: '' } };
    const upgrade = spawnSync(process.execPath, [require.resolve('../setup.cjs'), root, '--upgrade'], options);
    assert.equal(upgrade.status, 1, upgrade.stderr);
    assert.match(upgrade.stderr, /--cleanup-legacy/);
    assert(!fs.existsSync(path.join(root, 'tools')));
    assert(!fs.existsSync(path.join(root, '.github')));
    assert(!fs.existsSync(path.join(root, '.vscode')));
    assert.deepEqual(fs.readFileSync(path.join(root, saved)), before);
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8').trim(), sha(original));
    put(old, 'maintainer edit\n');
    assert.throws(() => installClient(root, null, cleanup), /保留开发者修改过/);
    assert.equal(fs.readFileSync(path.join(root, old), 'utf8'), 'maintainer edit\n');
    put(old, original);
    put('package.json', JSON.stringify({ pink: { from: 'pink' }, scripts: { preview: 'py -3 bench-preview.py' } }));
    assert.throws(() => installClient(root, null, cleanup), /scripts\.preview.*bench-preview\.py.*cocos tools playtest/);
    assert.equal(fs.readFileSync(path.join(root, old), 'utf8'), original);
    assert.equal(fs.readFileSync(path.join(root, helper), 'utf8'), 'legacy companion');
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8').trim(), sha(original));
    put('package.json', JSON.stringify({ pink: { from: 'pink' }, scripts: { preview: 'cocos tools playtest' } }));
    const workflow = put('.github/workflows/test.yml', 'steps:\n  - uses: ./.github/actions/local-check\n');
    put('.github/actions/local-check/action.yml', 'runs:\n  using: composite\n  steps:\n    - uses: "./shared action"\n');
    put('shared action/action.yaml', 'runs:\n  using: composite\n  steps:\n    - run: python3 bench-preview.py\n');
    assert.throws(() => installClient(root, null, cleanup), /自动化仍引用/);
    assert.deepEqual(fs.readFileSync(path.join(root, saved)), before);
    fs.unlinkSync(workflow);
    put('.github/workflows/reusable.yml', 'on: workflow_call\n');
    put('.github/workflows/other.yml', 'jobs:\n  reusable:\n    uses: ./.github/workflows/reusable.yml\n');
    installClient(root, null, cleanup);
    installClient(root);
    assert(!fs.existsSync(path.join(root, old)));
    assert(!fs.existsSync(path.join(root, helper)));
    assert.equal(fs.readFileSync(database, 'utf8'), 'project-owned ledger');
    const launcher = path.join(root, 'tools/cocos-game-development/web-playtest/bench-preview.cjs');
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8').trim(), sha(fs.readFileSync(launcher)));
});

test('a session below a Codex layer can still need the old Web launcher and its pin', t => {
    const { root, put } = fixture(t);
    const old = 'tools/cocos-game-development/web-playtest/bench-preview.py';
    const original = 'old client\n';
    const pinned = sha(original) + '\n';
    const launcher = put(old, original);
    const pin = put(installer.PREVIEW_PIN, pinned);
    const files = { [old]: sha(original), [installer.PREVIEW_PIN]: sha(pinned) };
    const receipt = put('.cocos-agent/web-install.json', JSON.stringify(files));
    const settings = put('tools/.codex/config.toml', 'command = "python3 web-playtest/bench-preview.py"\n');
    const cleanup = () => installClient(root, null, { upgrade: true, cleanupLegacy: true });
    assert.throws(cleanup, /自动化仍引用/);
    assert.equal(fs.readFileSync(launcher, 'utf8'), original);
    assert.equal(fs.readFileSync(pin, 'utf8'), pinned);
    assert.deepEqual(installer.readJSON(receipt), files);
    fs.unlinkSync(settings);
    cleanup();
    assert.equal(fs.existsSync(launcher), false);
    assert.notEqual(fs.readFileSync(pin, 'utf8'), pinned);
});

test('manual Web upgrades restore the launcher and pin on receipt failure and keep concurrent edits', t => {
    const { root, put } = fixture(t);
    installClient(root);
    const client = path.join(root, 'tools/cocos-game-development/web-playtest/bench-preview.cjs');
    const pin = path.join(root, installer.PREVIEW_PIN);
    const receipt = path.join(root, '.cocos-agent/web-install.json');
    const guide = '.cocos-agent/web-playtest.md';
    // The local guide still matches the previous distribution at preflight.
    put(guide, 'Previous guide');
    const files = installer.readJSON(receipt);
    files[guide] = sha('Previous guide');
    fs.writeFileSync(receipt, installer.jsonBytes(files));
    const read = file => fs.readFileSync(file, 'utf8');
    const before = [client, pin, receipt].map(read);
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (to !== receipt) return rename(from, to);
        assert.notEqual(read(pin), before[1]);
        assert.equal(read(pin).trim(), sha(read(client)));
        put(guide, 'Edited during upgrade');
        throw new Error('receipt locked');
    });
    assert.throws(() => installClient(root, { node: process.execPath }, { upgrade: true }), error =>
        /receipt locked/.test(error.message) && /web-playtest\.md/.test(error.message));
    assert.deepEqual([client, pin, receipt].map(read), before);
    assert.equal(read(path.join(root, guide)), 'Edited during upgrade');
});

test('retries a busy tool profile only while the original binding is unchanged', t => {
    const { put } = fixture(t);
    const profile = put('profile.json', 'old');
    const rename = fs.renameSync;
    let calls = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (to !== profile || ++calls === 2) return rename(from, to);
        if (calls === 3) fs.writeFileSync(profile, 'external edit');
        throw Object.assign(new Error('busy'), { code: process.platform === 'win32' ? 'EPERM' : 'EBUSY' });
    });
    const update = () => installer.writeFile(profile, 'new', 0o600, installer.fileHash(profile));
    update();
    assert.equal(fs.readFileSync(profile, 'utf8'), 'new');
    assert.throws(update, /文件在安装期间发生变化/);
    assert.equal(fs.readFileSync(profile, 'utf8'), 'external edit');
    assert.equal(calls, 3);
});

test('resumes upgrading a verified legacy installer with no previous Web receipt', t => {
    const { root, put } = fixture(t);
    const old = 'bench-preview.py';
    const pin = installer.PREVIEW_PIN;
    const manifest = path.join(root, '.cocos-agent/web-install.json');
    const contents = 'legacy bundled client';
    const pinned = `${sha(contents)}\n`;
    put(old, contents);
    put(pin, pinned);
    const legacyFiles = { [old]: sha(contents), [pin]: sha(pinned) };
    const rename = fs.renameSync;
    const interrupted = t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === path.join(root, pin)) throw new Error('test interruption');
        return rename(from, to);
    });
    assert.throws(() => installClient(root, null, { upgrade: true, legacyFiles }), /--cleanup-legacy/);
    assert(!fs.existsSync(manifest));
    // Setup also rolls back the machine profile. It must rediscover the legacy
    // SDK binding on retry rather than treating the old client as a managed one.
    const options = { upgrade: true, cleanupLegacy: true, legacyFiles };
    assert.throws(() => installer.withInstallRollback(root, transaction =>
        installClient(root, null, options, transaction)), /test interruption/);
    assert.equal(fs.existsSync(manifest), false);
    assert.equal(fs.existsSync(path.join(root, installer.DOCS_PATH)), false);
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8'), pinned);

    // Direct installs have no outer profile transaction and keep their recovery receipt.
    assert.throws(() => installClient(root, null, options), /test interruption/);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), legacyFiles);
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8'), pinned);
    assert.equal(fs.existsSync(path.join(root, 'tools/cocos-game-development/web-playtest/bench-preview.cjs')), false);
    interrupted.mock.restore();
    assert.throws(() => installClient(root, null, { upgrade: true }), /--cleanup-legacy/);
    installClient(root, null, { upgrade: true, cleanupLegacy: true });
    assert.equal(fs.existsSync(path.join(root, old)), false);
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8').length, 65);
});

test('a pinned pre-routing client cannot take a normal request or be overwritten without a manifest', t => {
    const { root, put } = fixture(t);
    const previous = '// --playtest-engine was already supported\nthrow Error("old launcher ran");';
    const entry = put('tools/cocos-game-development/web-playtest/bench-preview.cjs', previous);
    put('tools/cocos-game-development/web-playtest/web-request.cjs', '');
    put('.cocos-agent/preview-client.sha256', sha(previous));
    const invoke = (file, ...args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', file, ...args], {
        cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root,
            LOCALAPPDATA: root, XDG_CONFIG_HOME: root, COCOS_AGENT_SDK: '', COCOS_CLI_ROOT: '', PATH: '' },
    });
    const preview = require.resolve('../hooks/pink-project-preview.cjs');
    const request = invoke(preview);
    assert.equal(request.status, 2, request.stderr);
    assert.match(JSON.parse(request.stdout).diagnostic, /缺少安装清单/);
    const upgrade = invoke(require.resolve('../setup.cjs'), '--upgrade');
    assert.equal(upgrade.status, 1, upgrade.stderr);
    assert.match(upgrade.stderr, /缺少安装清单/);
    assert.equal(fs.readFileSync(entry, 'utf8'), previous);
    put('.cocos-agent/web-install.json', '{}');
    assert.match(JSON.parse(invoke(preview, '--serve').stdout).diagnostic, /--upgrade/);
});

test('serves a real project-host SQLite request and releases the lease on restart', { skip: process.platform === 'win32', timeout: 8000 }, async t => {
    const { root } = fixture(t);
    installClient(root);
    const client = path.join(root, 'tools/cocos-game-development/web-playtest/bench-preview.cjs');
    for (let attempt = 0; attempt < 2; attempt++) {
        const host = launch(root, client, ['--serve']);
        const exit = once(host, 'close');
        try {
            const banner = await Promise.race([once(host.stdout, 'data'), exit]);
            assert.match(String(banner[0]), /Web 试玩宿主已就绪/);
            const duplicate = await collect(launch(root, client, ['--serve']));
            assert.equal(duplicate.exitCode, 2, duplicate.errors);
            assert.match(duplicate.output, /本工程已有活动试玩宿主/);
            const response = await collect(launch(root, client));
            assert.equal(response.exitCode, 2, response.errors);
            const result = JSON.parse(response.output);
            assert.equal(result.stage, 'plan');
            assert.equal(result.transport, 'project-host');
        } finally {
            host.kill('SIGINT');
            await exit;
        }
    }
});

test('renews the project host lease during a blocking project read', { timeout: 15000 }, async t => {
    const { root, put } = fixture(t);
    installClient(root);
    const client = path.join(root, 'tools/cocos-game-development/web-playtest/bench-preview.cjs');
    const slowRead = put('slow-read.cjs', `
        const fs = require('node:fs');
        const { DatabaseSync } = require('node:sqlite');
        const stat = fs.statSync;
        fs.statSync = function (file, ...args) {
            if (String(file).endsWith('game-agent-playtest.json')) {
                fs.statSync = stat;
                const db = new DatabaseSync('temp/game-agent-web/host.sqlite3', { readOnly: true, timeout: 5000 });
                const lease = db.prepare('SELECT owner,heartbeat FROM host WHERE id=1');
                const before = lease.get();
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
                fs.writeFileSync('temp/pulses.json', JSON.stringify([before, lease.get()]));
                db.close();
            }
            return stat(file, ...args);
        };
    `);
    const host = launch(root, '--require', [slowRead, client, '--serve']);
    const exit = once(host, 'close');
    try {
        const banner = await Promise.race([once(host.stdout, 'data'), exit]);
        assert.match(String(banner[0]), /Web 试玩宿主已就绪/);
        const response = await collect(launch(root, client));
        assert.equal(JSON.parse(response.output).transport, 'project-host');
        const [before, after] = JSON.parse(fs.readFileSync(path.join(root, 'temp/pulses.json'), 'utf8'));
        assert.equal(after.owner, before.owner);
        assert(after.heartbeat > before.heartbeat);
    } finally {
        host.kill('SIGTERM');
        await exit;
    }
});

test('a managed SDK switch after the Web output invalidates the current attempt', t => {
    const { root, put } = fixture(t);
    const home = path.join(root, 'home');
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home };
    const selection = require.resolve('../scripts/engine-selection.cjs');
    const resolve = spawnSync(process.execPath, ['-p', 'require(process.argv[1]).toolProfile(process.cwd())', selection],
        { cwd: root, env, encoding: 'utf8' });
    assert.equal(resolve.status, 0, resolve.stderr);
    const profile = resolve.stdout.trim();
    const relative = path.relative(home, profile);
    assert(!relative.startsWith('..') && !path.isAbsolute(relative));
    const sdk = path.join(root, 'first');
    const next = path.join(root, 'second');
    const settings = { sdk, sdkSource: 'explicit', node: process.execPath, nodeSource: 'explicit',
        playwright: put('mock.cjs', ''), playwrightSource: 'explicit', chrome: process.execPath, chromeSource: 'explicit' };
    put(path.relative(root, profile), JSON.stringify(settings));
    put('assets/Main.scene', '[]');
    put('assets/Main.scene.meta', '{"uuid":"main"}');
    put('settings/game-agent-playtest.json', '{"scene":"assets/Main.scene","steps":[{}]}');
    for (const dir of ['first', 'second']) put(dir + '/packages/engine/package.json', '{}');
    put('first/dist/cli.js', `
        const fs = require('node:fs');
        const path = require('node:path');
        const config = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--build-config') + 1], 'utf8'));
        const output = path.join(config.buildPath, config.outputName);
        fs.mkdirSync(output, { recursive: true });
        fs.writeFileSync(path.join(output, 'index.html'), 'first');
        fs.writeFileSync(${JSON.stringify(profile)}, JSON.stringify(${JSON.stringify({ ...settings, sdk: next })}));
    `);
    put('second/dist/cli.js', 'process.exitCode = 1;');
    const browser = `
        if (!process.argv[3]) process.stdout.write('2560');
        else require('node:fs').writeFileSync(require('node:path').join(process.argv[4], 'browser.json'),
            JSON.stringify({ status: 'PASS', diagnostic: '', screenshots: [], scene: 'assets/Main.scene',
                launchScenes: Array(2).fill({ name: 'Main', uuid: process.argv[8] }) }));
    `;
    const driver = put('driver.cjs', `void require(${JSON.stringify(require.resolve('./client.cjs'))}).main([], {
        root: process.cwd(), clientFile: __filename, browser: ${JSON.stringify(browser)}
    });`);
    const play = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', driver], { cwd: root, env, encoding: 'utf8' });
    const switched = play();
    assert.equal(switched.status, 2, switched.stderr + switched.stdout);
    const result = JSON.parse(switched.stdout);
    assert.equal(result.sdk, sdk);
    assert.equal(result.browser_exit_code, 0);
    assert.match(result.diagnostic, /工具配置/);
    assert(!fs.existsSync(path.join(root, 'temp/game-agent-web/latest.json')));
    const current = play();
    assert.equal(current.status, 1, current.stderr + current.stdout);
    assert.equal(JSON.parse(current.stdout).sdk, next);
});

test('cleanup tolerates a concurrent removal of an old directory, marker or screenshot', t => {
    const { root, put } = fixture(t);
    for (let i = 0; i < 4; i++) put(`run-new-${i}/.web-playtest-run`, 'cocos-web-playtest-v1');
    for (const op of ['readdirSync', 'readFileSync', 'unlinkSync']) {
        const dir = path.join(root, 'run-old');
        const marker = put('run-old/.web-playtest-run', 'cocos-web-playtest-v1');
        const screenshot = put('run-old/start.png', '');
        fs.utimesSync(dir, 1, 1);
        const target = { readdirSync: dir, readFileSync: marker, unlinkSync: screenshot }[op];
        let removed = false;
        const original = fs[op];
        const mock = t.mock.method(fs, op, (file, ...args) => {
            if (file === target && !removed) {
                removed = true;
                fs.rmSync(file, { recursive: true });
            }
            return original(file, ...args);
        });
        try { pruneRuns(root); } finally { mock.mock.restore(); }
        assert(removed);
        assert(fs.existsSync(path.join(root, 'run-new-0/.web-playtest-run')));
    }
});

test('browser time covers long controls within the remaining request budget', () => {
    assert.equal(replayTimeout(2500, 450000), 110000);
    assert(replayTimeout(120000, 450000) > 120000);
    assert.equal(replayTimeout(70000, 115000), 85000);
    assert.equal(replayTimeout(120000, 115000), 0);
    assert.equal(replayTimeout(420000, 450000), 0);
    assert.equal(replayTimeout(419999, 450000), 420000);
    // A plan can fit the full request but exceed what remains after a build.
    assert.equal(replayTimeout(396800, 426800), 0);
    assert.equal(replayTimeout(396800, 426801), 396801);
});

test('a verification deadline cannot produce a partial reusable SDK identity', t => {
    const { buildInputFingerprint } = require('./build-inputs.cjs');
    const { root, put } = fixture(t);
    const sdk = path.join(root, 'sdk');
    const engine = path.join(sdk, 'packages/engine');
    put('sdk/packages/engine/package.json', '{}');
    const artifacts = path.join(root, 'temp');
    fs.mkdirSync(artifacts);
    const expired = buildInputFingerprint({ sdk, engine }, root, artifacts, performance.now() - 1);
    assert.match(expired.diagnostic, /超时/);
    assert.equal(expired.digest, undefined);
    assert(!expired.reusable);
});

function splitFixture(t, { nested = false, official = false } = {}) {
    const { root: workspace, put } = fixture(t);
    const { root: sdk, put: sdkFile } = fixture(t);
    const root = path.join(workspace, 'games/demo');
    const folder = official ? '4.0.0' : 'engine A';
    const firstEngine = nested ? path.join('node_modules', folder) : folder;
    const engineA = path.join(workspace, firstEngine);
    const engineB = path.join(workspace, 'engine B');
    put(nested ? 'node_modules/config.json' : 'config.json', JSON.stringify({ engineSdk: { customEngines: official ? [engineB] : [engineA, engineB] } }));
    for (const dir of [firstEngine, 'engine B']) put(dir + '/package.json', '{"version":"4.0.0"}');
    for (const file of ['workflow/engine-path.js', 'workflow/engine-parts.js']) {
        sdkFile(file, fs.readFileSync(path.resolve(__dirname, '../../../..', file)));
    }
    fs.cpSync(path.dirname(require.resolve('semver/package.json')), path.join(sdk, 'node_modules/semver'), { recursive: true });
    const config = put('games/demo/package.json', JSON.stringify({ name: 'demo', dependencies: { 'game-rules': '1.0.0' },
        engineSdk: { selection: official ? { type: 'official', version: '4.0.0' } : { type: 'custom', version: '4.0.0', dirName: folder } } }));
    put('games/demo/assets/Main.scene', '[]');
    put('games/demo/assets/Main.scene.meta', '{"uuid":"main"}');
    put('games/demo/assets/Rules.js', "module.exports = require('game-rules');");
    put('games/demo/settings/game-agent-playtest.json', '{"scene":"assets/Main.scene","steps":[{}]}');
    const rules = put('node_modules/game-rules/index.js', 'module.exports = true;');
    assert(!fs.existsSync(path.join(root, 'node_modules')));
    sdkFile('package.json', '{"name":"cocos-cli","version":"1"}');
    const cli = sdkFile('dist/cli.js', `
        const fs = require('node:fs'), path = require('node:path');
        const flag = name => process.argv[process.argv.indexOf(name) + 1];
        const config = JSON.parse(fs.readFileSync(flag('--build-config'), 'utf8'));
        const output = path.join(config.buildPath, config.outputName);
        const engine = flag('--engine-path');
        console.log(engine);
        const enabled = require(path.join(flag('--project'), 'assets/Rules.js'));
        const temp = path.join(flag('--project'), 'temp');
        fs.mkdirSync(temp, { recursive: true });
        const record = {
            schemaVersion: 1, status: 'initialized', cli: { path: process.cwd(), version: '1' },
            engine: { path: engine, version: '4.0.0' },
        };
        const mode = process.env.FIXTURE_MODE;
        const state = path.join(engine, '.engine-parts/engine.json');
        if (fs.existsSync(state)) {
            record.engine.revision = JSON.parse(fs.readFileSync(state, 'utf8')).revision;
            // Model a builder that installs missing Web parts on first use.
            for (const part of ['source', 'build-tools']) {
                const file = path.join(engine, part);
                if (!fs.existsSync(file)) fs.writeFileSync(file, 'late');
            }
        }
        if (mode === 'wrong-engine') record.engine.path = ${JSON.stringify(engineB)};
        if (mode === 'wrong-cli') record.cli.version = '0';
        if (mode === 'wrong-version') record.engine.version = '3.0';
        if (mode === 'wrong-revision') record.engine.revision = 'unexpected';
        if (mode === 'switch') fs.writeFileSync(${JSON.stringify(config)}, JSON.stringify({ engineSdk: { selection: { type: 'custom', version: '4.0.0', dirName: 'engine B' } } }));
        if (mode !== 'missing') fs.writeFileSync(path.join(temp, 'engine-sdk.json'), mode === 'malformed' ? '{' : JSON.stringify(record));
        fs.mkdirSync(output, { recursive: true });
        fs.writeFileSync(path.join(output, 'index.html'), enabled ? path.basename(engine) : 'disabled');
    `);
    const browser = `
        if (!process.argv[3]) process.stdout.write(process.env.FIXTURE_BUDGET ?? '2560');
        else (async () => {
            const body = await (await fetch(process.argv[3])).text();
            if (process.env.FIXTURE_EDIT_DURING_REPLAY) {
                require('node:fs').appendFileSync(process.env.FIXTURE_EDIT_DURING_REPLAY, 'changed');
            }
            const status = body === ${JSON.stringify(folder)} ? 'PASS' : 'FAIL';
            const { scene, quality } = JSON.parse(require('node:fs').readFileSync(process.argv[2]));
            const data = { status, diagnostic: body, localResourcesOnly: true, screenshots: [], scene,
                launchScenes: Array(2).fill({ name: 'Main', uuid: process.env.FIXTURE_SCENE || process.argv[8] }) };
            if (process.env.FIXTURE_QUALITY) {
                data.quality = { status: 'PASS', screenshot: 'game-only.png',
                    visual: quality.visual.map(target => ({ ...target, tolerance: 12, status, matched: 1, pixels: 2, ratio: 0.5 })) };
                if (quality.performance) data.quality.performance = { ...quality.performance, status, p95Ms: 16,
                    intervalsMs: Array(quality.performance.samples).fill(16) };
                data.screenshots.push('game-only.png');
                require('node:fs').writeFileSync(require('node:path').join(process.argv[4], 'game-only.png'), 'fixture');
            }
            require('node:fs').writeFileSync(require('node:path').join(process.argv[4], 'browser.json'), JSON.stringify(data));
            process.exitCode = status === 'PASS' ? 0 : 1;
        })();
    `;
    const tools = { sdk, node: process.execPath, playwright: put('playwright.cjs', ''), chrome: process.execPath };
    const driver = put('games/demo/driver.cjs', `process.env.COCOS_ENGINE_STORE = ${JSON.stringify(path.dirname(engineA))};
        void require(${JSON.stringify(require.resolve('./client.cjs'))})
        .main(process.argv.slice(2), { root: process.cwd(), clientFile: __filename,
            tools: { ...${JSON.stringify(tools)}, engine_override: process.env.FIXTURE_BINDING }, browser: ${JSON.stringify(browser)} });`);
    put('games/demo/.cocos-agent/preview-client.sha256', sha(fs.readFileSync(driver)));
    const explicit = ['--playtest-engine', engineB];
    const client = (args = [], env = {}) => launch(root, driver, args, { COCOS_ENGINE_ROOT: '', ...env });
    async function run(expected, { args, disabled = false, env } = {}) {
        const { exitCode, output, errors } = await collect(client(args, env));
        const receipt = JSON.parse(output);
        assert.equal(exitCode, expected === engineA && !disabled ? 0 : 1, errors + output);
        assert.equal(fs.realpathSync.native(receipt.engine), expected);
        assert.equal(fs.realpathSync.native(receipt.sdk_initialization.engine.path), expected);
        assert.equal(fs.realpathSync.native(fs.readFileSync(path.join(root, receipt.build_evidence), 'utf8').trim()), expected);
        assert.equal(receipt.diagnostic, disabled ? 'disabled' : path.basename(expected));
        return receipt;
    }
    async function withHost({ args = [], env }, check) {
        const host = client([...args, '--serve'], env);
        const exit = once(host, 'close');
        try {
            const banner = await Promise.race([once(host.stdout, 'data'), exit]);
            assert.match(String(banner[0]), /Web 试玩宿主已就绪/);
            await check();
        } finally {
            host.kill('SIGTERM');
            await exit;
        }
        // Windows terminates the child without releasing its short-lived lease.
        if (process.platform === 'win32') fs.rmSync(path.join(root, 'temp/game-agent-web/host.sqlite3'));
    }
    return { root, workspace, sdkFile, cli, driver, rules, engineA, engineB, explicit, client, run, withHost };
}

test('invalid replay estimates cannot bypass preflight or start a build', async t => {
    const { client } = splitFixture(t);
    for (const value of [' ', 'NaN', '-1', '0', '420000']) {
        const { exitCode, output, errors } = await collect(client([], { FIXTURE_BUDGET: value }));
        assert.equal(exitCode, 2, errors + output);
        const receipt = JSON.parse(output);
        assert.equal(receipt.stage, 'plan');
        assert.equal(receipt.execution, 'NOT_STARTED');
        assert.equal(receipt.build_exit_code, null);
        assert.match(receipt.diagnostic, value === '420000' ? /时间不足/ : /有效的试玩时间预算/);
    }
});

test('a fresh or cached PASS needs launch UUID evidence even without quality checks', async t => {
    const { root, engineA, client, run } = splitFixture(t);
    const wrong = await collect(client([], { FIXTURE_SCENE: 'same-name-other-uuid' }));
    assert.equal(wrong.exitCode, 2, wrong.errors + wrong.output);
    assert.match(JSON.parse(wrong.output).diagnostic, /UUID/);
    const first = await run(engineA);
    assert.equal((await run(engineA)).reused, true);
    const latest = path.join(root, 'temp/game-agent-web/latest.json');
    const entry = JSON.parse(fs.readFileSync(latest));
    const evidence = path.join(root, first.evidence);
    const report = JSON.parse(fs.readFileSync(evidence));
    assert.equal(report.launchScenes[0].uuid, 'main');
    delete report.launchScenes;
    fs.writeFileSync(evidence, JSON.stringify(report));
    entry.artifacts['browser.json'] = sha(fs.readFileSync(evidence));
    fs.writeFileSync(latest, JSON.stringify(entry));
    const fresh = await run(engineA);
    assert.equal(fresh.reused, false);
    assert.notEqual(fresh.evidence, first.evidence);
    fs.writeFileSync(path.join(root, 'assets/Main.scene.meta'), '{}');
    const missing = JSON.parse((await collect(client())).output);
    assert.equal(missing.stage, 'plan');
    assert.equal(missing.status, 'UNVERIFIED');
    assert.equal(missing.build_exit_code, null);
});

test('quality binds visuals to the exact SDK and plan and never reuses a frame sample', async t => {
    const { root, engineA, engineB, client, run, explicit } = splitFixture(t);
    const plan = path.join(root, 'settings/game-agent-playtest.json');
    const save = quality => fs.writeFileSync(plan, JSON.stringify({ scene: 'assets/Main.scene', steps: [{}], quality }));
    const visual = [{ region: [0, 0, 1, 1], color: [0, 200, 80], minRatio: 0.1 }];
    save({ visual });
    const missing = await collect(client());
    assert.equal(missing.exitCode, 2);
    assert.equal(JSON.parse(missing.output).status, 'UNVERIFIED');
    const env = { FIXTURE_QUALITY: '1' };
    const first = await run(engineA, { env });
    assert.equal(first.reused, false);
    assert.equal(first.build_identity, undefined);
    const latestPath = path.join(root, 'temp/game-agent-web/latest.json');
    const stale = JSON.parse(fs.readFileSync(latestPath));
    fs.writeFileSync(path.join(root, '.cocos-agent/game-goal.sqlite3'), '');
    const reused = await run(engineA, { env });
    assert.equal(reused.reused, true);
    assert.equal(reused.build_identity, stale.key);
    assert.match(reused.build_inputs, /^[a-f0-9]{64}$/);
    const evidence = path.join(root, first.evidence);
    const invalid = JSON.parse(fs.readFileSync(evidence));
    invalid.quality.visual[0].matched = 0;
    fs.writeFileSync(evidence, JSON.stringify(invalid));
    stale.artifacts['browser.json'] = sha(fs.readFileSync(evidence));
    fs.writeFileSync(latestPath, JSON.stringify(stale));
    assert.equal((await run(engineA, { env })).reused, false);
    visual[0].minRatio = 0.2;
    save({ visual });
    assert.equal((await run(engineA, { env })).reused, false);
    assert.equal((await run(engineB, { env, args: explicit })).reused, false);
    save({ visual, performance: { samples: 20, maxP95Ms: 40 } });
    const timed = await run(engineA, { env });
    const next = await run(engineA, { env });
    assert.equal(next.reused, false);
    assert.notEqual(timed.evidence, next.evidence);
    assert.match(next.build_inputs, /^[a-f0-9]{64}$/);
    const latest = JSON.parse(fs.readFileSync(latestPath));
    assert.match(next.build_identity, /^[a-f0-9]{64}$/);
    assert.equal(next.build_identity, latest.key);
    assert.equal(latest.result.evidence, next.evidence);
    assert.equal(latest.artifacts['browser.json'], sha(fs.readFileSync(path.join(root, next.evidence))));
});

test('a text plan looks up its original file and checks extra scene metadata before building', async t => {
    const { root, client } = splitFixture(t);
    fs.writeFileSync(path.join(root, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }));
    fs.writeFileSync(path.join(root, 'settings/game-agent-playtest.json'),
        JSON.stringify({ scene: 'assets/Main.tscene', extraScenes: ['assets/Next.tscene'] }));
    fs.writeFileSync(path.join(root, 'assets/Main.tscene'), 'format: tscene\n.: {}\n');
    fs.writeFileSync(path.join(root, 'assets/Main.tscene.meta'), '{"uuid":"main-text"}');
    const receipt = JSON.parse((await collect(client())).output);
    assert.equal(receipt.stage, 'plan');
    assert.match(receipt.diagnostic, /\.meta.*Next\.tscene/);
});

test('direct and hosted Web builds accept text scenes and reject a mismatched extra scene', async t => {
    const { root, engineA, run, client, withHost } = splitFixture(t);
    fs.writeFileSync(path.join(root, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }));
    const plan = { scene: 'assets/Main.tscene', extraScenes: ['assets/Next.tscene'], steps: [{}] };
    const file = path.join(root, 'settings/game-agent-playtest.json');
    for (const name of [plan.scene, ...plan.extraScenes]) {
        fs.writeFileSync(path.join(root, name), 'format: tscene\n.: {}\n');
        fs.writeFileSync(path.join(root, name + '.meta'), JSON.stringify({ uuid: path.basename(name) }));
    }
    fs.writeFileSync(file, JSON.stringify(plan));
    const direct = await run(engineA);
    const report = JSON.parse(fs.readFileSync(path.join(root, direct.evidence)));
    assert.equal(report.scene, plan.scene);
    assert.deepEqual(report.launchScenes, Array(2).fill({ name: 'Main', uuid: 'Main.tscene' }));
    await withHost({}, async () => {
        assert.equal((await run(engineA)).transport, 'project-host');
        fs.writeFileSync(file, JSON.stringify({ ...plan, extraScenes: ['assets/Main.scene'] }));
        const receipt = JSON.parse((await collect(client())).output);
        assert.equal(receipt.stage, 'plan');
        assert.equal(receipt.status, 'UNVERIFIED');
    });
});

test('managed replay checks the inherited compiler, its inputs and splash files separately from the importer', async t => {
    const { cli, engineA, engineB, root, client, run } = splitFixture(t);
    const config = path.join(root, 'settings/cocos.config.json');
    const script = path.join(engineB, 'compiler.js');
    const image = path.join(root, 'custom/splash.png');
    fs.mkdirSync(path.dirname(image));
    fs.writeFileSync(image, 'custom');
    fs.writeFileSync(script, 'original');
    fs.writeFileSync(config, JSON.stringify({
        builder: {
            common: { engineInfo: { typescript: { path: engineA } } },
            platforms: { 'web-mobile': {
                engineInfo: { typescript: { path: engineB } },
                splashScreen: { logo: { type: 'custom', image: 'project://custom/splash.png' } },
            } },
        },
    }));
    fs.appendFileSync(cli, `
        const copy = flag('--project');
        const web = JSON.parse(fs.readFileSync(path.join(copy, 'settings/cocos.config.json'))).builder.platforms['web-mobile'];
        const compiler = path.join(web.engineInfo.typescript.path, 'compiler.js');
        fs.readFileSync(path.join(copy, 'custom/splash.png'));
        if (mode === 'edit-compiler') fs.appendFileSync(compiler, '!');
        if (fs.readFileSync(compiler, 'utf8') === 'broken') fs.writeFileSync(path.join(output, 'index.html'), 'disabled');
    `);
    const first = await run(engineA);
    assert.equal(first.compile_engine, engineB);
    assert.equal((await run(engineA)).reused, true);
    fs.writeFileSync(image, 'modified');
    assert.equal((await run(engineA)).reused, false);
    const latest = path.join(root, 'temp/game-agent-web/latest.json');
    const saved = fs.readFileSync(latest, 'utf8');
    const attempt = await collect(client([], { FIXTURE_MODE: 'edit-compiler' }));
    assert.equal(JSON.parse(attempt.output).status, 'UNVERIFIED');
    assert.equal(fs.readFileSync(latest, 'utf8'), saved);
    fs.writeFileSync(script, 'broken');
    assert.equal((await run(engineA, { disabled: true })).reused, false);
});

test('a cold Web build passes immediately and reuses only the post-build compiler cache', async t => {
    const { cli, engineA, run, withHost } = splitFixture(t);
    const cache = path.join(engineA, 'bin/temp');
    const key = 'a'.repeat(32);
    // Rewrite the outputs on every real build, including a rebuild after eviction.
    fs.appendFileSync(cli, `
        const cache = path.join(engine, 'bin/temp'), key = '${key}';
        fs.mkdirSync(path.join(cache, key), { recursive: true });
        fs.mkdirSync(path.join(cache, key + '.meta'), { recursive: true });
        for (const name of ['engine-cache.json', key + '.watch-files.json', key + '.meta/meta.json', key + '/cc.js']) {
            fs.writeFileSync(path.join(cache, name), '{}');
        }
    `);
    fs.mkdirSync(path.dirname(cache));
    assert(!fs.existsSync(cache));
    const first = await run(engineA);
    assert.equal(first.status, 'PASS');
    assert.equal(first.execution, 'COMPLETED');
    assert.equal(first.reused, false);
    assert.equal((await run(engineA)).reused, true);
    fs.appendFileSync(path.join(cache, key, 'cc.js'), 'changed()');
    assert.equal((await run(engineA)).reused, false);
    assert.equal((await run(engineA)).reused, true);

    fs.rmSync(path.dirname(cache), { recursive: true });
    await withHost({}, async () => {
        const cold = await run(engineA);
        assert.equal(cold.transport, 'project-host');
        assert.equal(cold.reused, false);
        assert.equal((await run(engineA)).reused, true);
    });
});

test('Stop detects a global engine change even when the store path stays the same', t => {
    const { root } = fixture(t);
    const { root: sdk, put } = fixture(t);
    put('dist/cli.js', '');
    put('workflow/engine-path.js', '');
    const env = { ...process.env, COCOS_AGENT_SDK: sdk, COCOS_ENGINE_ROOT: '', COCOS_ENGINE_STORE: path.join(sdk, 'store') };
    const hook = hook_event_name => {
        const job = spawnSync(process.execPath, [require.resolve('./request-hook.cjs')], { cwd: root, env,
            encoding: 'utf8', input: JSON.stringify({ session_id: 'global', cwd: root, hook_event_name, prompt: 'Explain this project' }) });
        assert.equal(job.status, 0, job.stderr);
        return JSON.parse(job.stdout || '{}');
    };
    put('store/config.json', '{"engineSdk":{"selection":{"type":"official","version":"4.0.0"}}}');
    hook('UserPromptSubmit');
    assert.deepEqual(hook('Stop'), {});
    put('store/config.json', '{"engineSdk":{"selection":{"type":"official","version":"4.0.1"}}}');
    assert.equal(hook('Stop').hookSpecificOutput?.decision, 'block');
});

test('author, feedback and Stop accept a verified cold build under workspace node_modules', t => {
    const { MANAGED_CLIENT, matchesCompilerCache, play, PIN } = require('../hooks/pink-project-preview.cjs');
    const { feedback, observedPass } = require('../hooks/pink-preview-feedback.cjs');
    const { gameFingerprint } = require('../scripts/playtest-gate.cjs');
    const { root, cli, driver, engineA, rules } = splitFixture(t, { nested: true });
    const managed = path.join(root, MANAGED_CLIENT);
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, '// cocos-engine-host-v2\n' + fs.readFileSync(driver, 'utf8'));
    fs.writeFileSync(path.join(root, PIN), sha(fs.readFileSync(managed)));
    const index = path.join(engineA, 'editor/library/.internal-info.json');
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.writeFileSync(index, '{}');
    fs.appendFileSync(cli, `
        const cache = path.join(engine, 'bin/temp');
        fs.mkdirSync(cache, { recursive: true });
        const cacheRecord = path.join(cache, 'engine-cache.json');
        if (!fs.existsSync(cacheRecord)) fs.writeFileSync(cacheRecord, '{}');
        fs.writeFileSync(path.join(engine, 'editor/library/.internal-info.json'), '{}');
    `);
    const event = { session_id: 'cold', tool_use_id: '1', tool_name: 'run_in_terminal', cwd: root,
        tool_input: { command: 'cocos tools playtest' } };
    const before = gameFingerprint(root);
    feedback({ ...event, hook_event_name: 'PreToolUse' }, root);
    const first = play(root);
    assert.equal(first.status, 'PASS', first.diagnostic);
    assert.equal(first.reused, false);
    const after = gameFingerprint(root);
    assert.deepEqual(first.compiler_cache, { before, after });
    assert.equal(matchesCompilerCache(root, { ...first, reused: true }, before, after), false);
    assert.equal(matchesCompilerCache(root, first, after, before), false);
    const post = { ...event, hook_event_name: 'PostToolUse', tool_response: JSON.stringify(first) };
    assert.match(feedback(post, root).hookSpecificOutput.additionalContext, /直接用本回执汇报/);
    assert.equal(observedPass(root, 'cold', gameFingerprint(root), 1), first.source.slice(0, 16));
    const warm = play(root);
    assert.equal(warm.reused, true);
    assert.equal(warm.compiler_cache, undefined);
    fs.appendFileSync(rules, '\n// changed');
    assert.equal(observedPass(root, 'cold', gameFingerprint(root), 1), '');
    assert.equal(matchesCompilerCache(root, first, before, gameFingerprint(root)), false);
    // A real rebuild can rewrite an unchanged asset index on a compiler cache hit.
    fs.utimesSync(index, 1, 1);
    const quiet = { ...event, tool_use_id: '2' };
    feedback({ ...quiet, hook_event_name: 'PreToolUse' }, root);
    const rebuilt = play(root);
    assert.equal(rebuilt.status, 'PASS', rebuilt.diagnostic);
    assert.equal(rebuilt.reused, false);
    const completed = feedback({ ...quiet, hook_event_name: 'PostToolUse', tool_response: '' }, root);
    assert.match(completed.hookSpecificOutput.additionalContext, /直接用本回执汇报/);

    fs.rmSync(path.join(engineA, 'bin'), { recursive: true });
    const prompt = 'Please playtest the game';
    fs.writeFileSync(path.join(root, 'settings/game-agent-playtest.json'),
        JSON.stringify({ scene: 'assets/Main.scene', steps: [{ requirement: prompt }] }));
    const hook = (hook_event_name, ...args) => {
        const job = spawnSync(process.execPath, [require.resolve('./request-hook.cjs'), ...args], { cwd: root,
            encoding: 'utf8', input: JSON.stringify({ session_id: 'stop', cwd: root, hook_event_name, prompt }) });
        assert.equal(job.status, 0, job.stderr);
        return JSON.parse(job.stdout || '{}');
    };
    const hint = hook('UserPromptSubmit').hookSpecificOutput.additionalContext;
    const request = /cocos tools playtest bind ([a-f0-9]{32})/.exec(hint)[1];
    hook('', 'bind', request, prompt);
    const stopped = hook('Stop');
    assert.match(stopped.systemMessage ?? '', /PASS/, JSON.stringify(stopped));
    assert.deepEqual(hook('Stop'), {});

    fs.writeFileSync(rules, 'module.exports = false;');
    fs.rmSync(path.join(engineA, 'bin'), { recursive: true });
    assert.match(hook('Stop').hookSpecificOutput.reason, /FAIL.*disabled/s);
    assert.match(hook('Stop').stopReason, /当前版本仍未通过试玩/);
});

test('Web rejects non-cache writes during compilation and cache edits during replay', async t => {
    const { cli, engineA, root, client, run } = splitFixture(t);
    const cache = path.join(engineA, 'bin/temp');
    fs.mkdirSync(cache, { recursive: true });
    fs.appendFileSync(cli, `
        if (mode === 'write-source') fs.writeFileSync(path.join(engine, 'bin/temp/logic.js'), 'changed()');
    `);
    await run(engineA);
    const latest = path.join(root, 'temp/game-agent-web/latest.json');
    const saved = fs.readFileSync(latest, 'utf8');
    for (const env of [{ FIXTURE_MODE: 'write-source' }, { FIXTURE_EDIT_DURING_REPLAY: path.join(cache, 'engine-cache.json') }]) {
        const { exitCode, output, errors } = await collect(client([], env));
        assert.equal(exitCode, 2, errors + output);
        const receipt = JSON.parse(output);
        assert.equal(receipt.status, 'UNVERIFIED');
        assert.equal(receipt.stage, env.FIXTURE_MODE ? 'build' : 'browser');
        assert.equal(receipt.build_exit_code, 0);
        assert.equal(receipt.browser_exit_code, 0);
        assert.equal(receipt.reused, false);
        assert.match(receipt.diagnostic, /SDK.*依赖/);
        assert.equal(fs.readFileSync(latest, 'utf8'), saved);
    }
});

test('a managed SDK prepares Web before fingerprinting and never reuses a receipt on setup failure', async t => {
    const { sdkFile, engineA, run, client } = splitFixture(t);
    sdkFile('.cli-components/cli.json', '{}');
    const manager = sdkFile('dist/entry/components.js', `
        exports.ensurePlatformComponents = async platform => {
            if (platform !== 'web-mobile') throw new Error('unexpected platform');
            const fs = require('node:fs'), ready = require('node:path').join(__dirname, '../web-ready');
            if (!fs.existsSync(ready)) fs.writeFileSync(ready, platform);
        };
    `);
    const ready = path.resolve(path.dirname(manager), '../web-ready');
    const first = await run(engineA);
    assert.equal(fs.readFileSync(ready, 'utf8'), 'web-mobile');
    assert.equal(first.reused, false);
    assert.equal((await run(engineA)).reused, true);
    sdkFile('dist/entry/components.js', "exports.ensurePlatformComponents = async () => { throw new Error('Web unavailable'); };");
    const result = JSON.parse((await collect(client())).output);
    assert.equal(result.status, 'UNVERIFIED');
    assert.equal(result.stage, 'setup');
    assert.match(result.diagnostic, /Web unavailable/);
    assert.equal(result.reused, false);
});

test('only the author prepares a new engine before matching the host, never the host or receipt check', async t => {
    const { sdkFile, engineA, run, withHost } = splitFixture(t);
    fs.rmSync(engineA, { recursive: true });
    const marker = path.join(engineA, 'prepared');
    sdkFile('dist/core/engine/parts/index.js', `
        const fs = require('node:fs'), path = require('node:path');
        exports.prepareEngine = async request => {
            const target = require('../../../../workflow/engine-path').locateEngine(__dirname, request).path;
            if (process.env.FIXTURE_ROLE !== 'author') throw new Error('host must not prepare engine');
            fs.mkdirSync(target, { recursive: true });
            fs.appendFileSync(path.join(target, 'prepared'), 'once');
            fs.writeFileSync(path.join(target, 'package.json'), '{"version":"4.0.0"}');
        };`);
    await withHost({ env: { FIXTURE_ROLE: 'host' } }, async () => {
        assert(!fs.existsSync(engineA));
        const first = await run(engineA, { args: ['--prepare-engine'], env: { FIXTURE_ROLE: 'author' } });
        assert.equal(first.transport, 'project-host');
        assert.equal(fs.readFileSync(marker, 'utf8'), 'once');
    });
});

test('a custom engine with copied installer state is rejected before Web parts are written', async t => {
    const { sdkFile, engineA, client } = splitFixture(t);
    fs.mkdirSync(path.join(engineA, '.engine-parts'));
    fs.writeFileSync(path.join(engineA, '.engine-parts/engine.json'),
        JSON.stringify({ schemaVersion: 1, engineVersion: '4.0.0', revision: 'r1' }));
    sdkFile('dist/core/engine/parts/index.js', 'exports.ensureEnginePlatform = async () => { throw Error("unexpected install"); };');
    const { output } = await collect(client());
    const result = JSON.parse(output);
    assert.equal(result.status, 'UNVERIFIED');
    assert.match(result.diagnostic, /custom.*\.engine-parts/i);
    assert(!fs.existsSync(path.join(engineA, 'source')));
});

test('a full CLI prepares the selected managed engine before the first hosted Web snapshot', async t => {
    const { sdkFile, engineA, engineB, run, client, withHost } = splitFixture(t, { official: true });
    fs.mkdirSync(path.join(engineA, '.engine-parts'));
    fs.writeFileSync(path.join(engineA, '.engine-parts/engine.json'),
        JSON.stringify({ schemaVersion: 1, engineVersion: '4.0.0', revision: 'r1' }));
    const manager = 'dist/core/engine/parts/index.js';
    sdkFile(manager, `
        const fs = require('node:fs'), path = require('node:path');
        exports.ensureEnginePlatform = async (platform, { enginePath }) => {
            if (platform !== 'web-mobile' || enginePath !== ${JSON.stringify(engineA)}) throw new Error('wrong engine');
            console.log('Installing Web parts');
            for (const part of ['source', 'build-tools']) {
                const file = path.join(enginePath, part);
                if (!fs.existsSync(file)) fs.writeFileSync(file, 'ready');
            }
        };`);
    await withHost({}, async () => {
        const first = await run(engineA);
        assert.equal(first.transport, 'project-host');
        assert.equal(first.reused, false);
        for (const part of ['source', 'build-tools']) {
            assert.equal(fs.readFileSync(path.join(engineA, part), 'utf8'), 'ready');
            assert(!fs.existsSync(path.join(engineB, part)));
        }
        assert.equal((await run(engineA)).reused, true);
        sdkFile(manager, "exports.ensureEnginePlatform = async () => { throw new Error('Web parts unavailable'); };");
        const result = JSON.parse((await collect(client())).output);
        assert.equal(result.status, 'UNVERIFIED');
        assert.equal(result.stage, 'setup');
        assert.match(result.diagnostic, /Web parts unavailable/);
    });
});

function slowInstaller(put) {
    const marker = put('.cli-components/cli.json', '{}');
    const pid = path.join(path.dirname(marker), 'install.pid');
    put('dist/entry/components.js', `
        exports.ensurePlatformComponents = () => new Promise(resolve => {
            process.on('SIGTERM', () => {});
            require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(process.pid));
            setTimeout(resolve, 10000);
        });`);
    return pid;
}

async function waitForInstaller(pid) {
    const until = performance.now() + 5000;
    while (performance.now() < until) {
        const child = fs.existsSync(pid) && Number(fs.readFileSync(pid, 'utf8'));
        if (child > 0) return child;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('installer never started');
}

test('a forcibly terminated host does not orphan a Web download', { timeout: 15000 }, async t => {
    const { sdkFile, client } = splitFixture(t);
    const pid = slowInstaller(sdkFile);
    const host = client(['--serve']);
    const exit = once(host, 'close');
    let request, closed;
    try {
        const banner = await Promise.race([once(host.stdout, 'data'), exit]);
        assert.match(String(banner[0]), /Web 试玩宿主已就绪/);
        request = client();
        closed = collect(request);
        const installer = await waitForInstaller(pid);
        host.kill('SIGKILL');
        await exit;
        const until = performance.now() + 4000;
        while (performance.now() < until) {
            try { process.kill(installer, 0); }
            catch (error) { assert.equal(error.code, 'ESRCH'); return; }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.fail('installer outlived its host');
    } finally {
        request?.kill();
        host.kill();
        await Promise.all([exit, closed]);
    }
});

for (const reason of ['deadline', 'abort']) {
    test(`Web component setup stops the installer on ${reason}`, { timeout: 15000 }, async t => {
        const { root: sdk, put } = fixture(t);
        const engine = path.join(sdk, 'engine');
        const pid = slowInstaller(put);
        const controller = new AbortController();
        const tools = { sdk, engine, node: process.execPath };
        const deadline = performance.now() + (reason === 'abort' ? 8000 : 2000);
        const stopped = assert.rejects(prepareWebBuild(tools, { deadline, signal: controller.signal }),
            reason === 'abort' ? { name: 'AbortError' } : /超时|超过/);
        if (reason === 'abort') {
            await waitForInstaller(pid);
            controller.abort();
        }
        await stopped;
        const child = Number(fs.readFileSync(pid, 'utf8'));
        assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
        await assert.rejects(prepareWebBuild(tools, { deadline: performance.now() - 1 }), /超时|超过/);
        assert.equal(Number(fs.readFileSync(pid, 'utf8')), child);
    });
}

test('effect compilation asks the selected managed SDK for the asset pipeline', async t => {
    const { root, put } = fixture(t);
    const { compileEffect } = require('../scripts/check-effect.cjs');
    const file = put('assets/test.effect', '');
    put('.cli-components/cli.json', '{}');
    put('dist/entry/components.js', 'exports.ensurePack = async pack => { throw new Error("Missing " + pack); };');
    await assert.rejects(compileEffect(root, root, file), /Missing asset-pipeline/);
});

test('hoisted imports invalidate the actual build without a local dependency link', { timeout: 30000 }, async t => {
    const { root, workspace, rules, engineA, run } = splitFixture(t);
    assert.equal((await run(engineA)).reused, false);
    assert.equal((await run(engineA)).reused, true);
    fs.writeFileSync(rules, 'module.exports = false;');
    assert.equal((await run(engineA, { disabled: true })).reused, false);
    fs.writeFileSync(rules, 'module.exports = true;');
    assert.equal((await run(engineA)).reused, false);
    fs.symlinkSync(root, path.join(workspace, 'node_modules/demo'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await run(engineA)).reused, false);
    assert.equal((await run(engineA)).reused, false);
});

test('Goal requests negotiate the full build environment without changing ordinary preview routing', async t => {
    const { root, run, engineA, withHost } = splitFixture(t);
    const host = { TERM_PROGRAM: 'Apple_Terminal', GAME_VARIANT: 'blue' };
    const caller = { ...host, TERM_PROGRAM: 'vscode' };
    const goal = ['--goal'];
    await withHost({ env: host }, async () => {
        assert.equal((await run(engineA, { env: caller })).transport, 'project-host');
        const foreground = await run(engineA, { env: caller, args: ['--prepare-engine', ...goal] });
        assert.equal(foreground.transport, undefined);
        assert.equal(foreground.reused, false);
        const repeated = await run(engineA, { env: caller, args: goal });
        assert.equal(repeated.reused, true);
        assert.equal(repeated.evidence, foreground.evidence);
        assert.equal((await run(engineA, { env: host, args: goal })).transport, 'project-host');
        const changed = await run(engineA, { env: { ...host, GAME_VARIANT: 'green' }, args: goal });
        assert.equal(changed.transport, undefined);
        assert.equal(changed.reused, false);
        const db = openState(path.join(root, 'temp/game-agent-web/host.sqlite3'), 0x43574831);
        try { assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 0); }
        finally { db.close(); }
    });
});

test('clients bypass active leases issued before engine identity negotiation', async t => {
    const { root, run, engineA, engineB, explicit } = splitFixture(t);
    const folder = path.join(root, 'temp/game-agent-web');
    fs.mkdirSync(folder, { recursive: true });
    const db = openState(path.join(folder, 'host.sqlite3'), 0x43574831, `
        CREATE TABLE host (id INTEGER PRIMARY KEY, owner TEXT, heartbeat REAL);
        CREATE TABLE requests (id TEXT PRIMARY KEY, owner TEXT, created REAL, result TEXT);
        CREATE TRIGGER reject_legacy_request BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT, 'unexpected request'); END;`);
    try {
        const lease = db.prepare('INSERT OR REPLACE INTO host VALUES(1,?,?)');
        lease.run('a'.repeat(32), Date.now() / 1000);
        assert.equal((await run(engineA)).transport, undefined);
        lease.run(sha(engineB) + ':' + 'b'.repeat(32), Date.now() / 1000);
        assert.equal((await run(engineB, { args: explicit })).transport, undefined);
    } finally { db.close(); }
});

test('a queued pass without the requested engine identity stays unverified', async t => {
    const { root, withHost, client } = splitFixture(t);
    await withHost({}, async () => {
        const db = openState(path.join(root, 'temp/game-agent-web/host.sqlite3'), 0x43574831);
        try {
            db.exec(`CREATE TRIGGER incomplete_reply AFTER INSERT ON requests BEGIN
                UPDATE requests SET result='{"status":"PASS","stage":"browser","exit_code":0}' WHERE id=NEW.id;
            END;`);
        } finally { db.close(); }
        const response = await collect(client());
        assert.equal(response.exitCode, 2, response.errors + response.output);
        assert.match(JSON.parse(response.output).diagnostic, /宿主回执/);
    });
});

test('direct and hosted playtests agree on CLI overrides, saved bindings, environment and project settings', { timeout: 45000 }, async t => {
    const { engineA, engineB, explicit, run, withHost } = splitFixture(t);
    const override = { args: explicit };
    const environment = { env: { COCOS_ENGINE_ROOT: engineB } };
    const bound = { env: { FIXTURE_BINDING: engineA, COCOS_ENGINE_ROOT: engineB } };
    const forceA = { args: ['--playtest-engine', engineA] };
    assert.equal((await run(engineA)).reused, false);
    assert.equal((await run(engineB, override)).reused, false);
    assert.equal((await run(engineA)).reused, false);
    await run(engineB, environment);
    await run(engineA, bound);
    await run(engineB, { ...bound, ...override });
    await withHost({}, async () => {
        assert.equal((await run(engineA)).transport, 'project-host');
        assert.equal((await run(engineB, override)).transport, undefined);
        assert.equal((await run(engineA, forceA)).transport, undefined);
        assert.equal((await run(engineB, environment)).transport, undefined);
        assert.equal((await run(engineA)).transport, 'project-host');
    });
    await withHost(override, async () => {
        assert.equal((await run(engineB, override)).transport, 'project-host');
        assert.equal((await run(engineA)).transport, undefined);
        assert.equal((await run(engineA, forceA)).transport, undefined);
        assert.equal((await run(engineB, environment)).transport, undefined);
    });
    await withHost(environment, async () => {
        assert.equal((await run(engineA)).transport, undefined);
        assert.equal((await run(engineB, environment)).transport, 'project-host');
    });
    await withHost(bound, async () => {
        assert.equal((await run(engineA, { env: { FIXTURE_BINDING: engineA } })).transport, 'project-host');
    });
});

test('a split SDK resolver cannot silently discard an engine override', async t => {
    const { client, sdkFile, engineA, engineB } = splitFixture(t);
    sdkFile('workflow/engine-path.js', `exports.resolveEngineSelection = () => ({ path: ${JSON.stringify(engineA)} });`);
    const result = await collect(client([], { COCOS_ENGINE_ROOT: engineB }));
    assert.equal(result.exitCode, 2, result.errors + result.output);
    assert.match(JSON.parse(result.output).diagnostic, /指定的引擎不一致/);
});

test('invalid initialization records and cached engine mismatches cannot authorize a pass', { timeout: 30000 }, async t => {
    const { root, sdkFile, engineA, engineB, client, run, withHost } = splitFixture(t);
    const file = path.join(root, 'temp/game-agent-web/latest.json');
    assert.equal((await run(engineA)).reused, false);
    for (const change of [
        r => r.engine = engineB,
        r => delete r.engine_key,
        r => r.sdk_initialization.engine.version = 'stale',
        r => r.sdk_initialization.engine.path = engineB,
    ]) {
        const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
        change(cache.result);
        fs.writeFileSync(file, JSON.stringify(cache));
        assert.equal((await run(engineA)).reused, false);
    }
    sdkFile('workflow/engine-diagnostics.js', '');
    for (const mode of ['wrong-engine', 'wrong-cli', 'wrong-version', 'wrong-revision', 'malformed', 'missing']) {
        const rejected = await collect(client([], { FIXTURE_MODE: mode }));
        assert.equal(rejected.exitCode, 2, rejected.errors + rejected.output);
        assert.match(JSON.parse(rejected.output).diagnostic, /实际初始化/);
    }
    await withHost({ env: { FIXTURE_MODE: 'switch' } }, async () => {
        const changed = await collect(client());
        assert.equal(changed.exitCode, 2, changed.errors + changed.output);
        assert.match(JSON.parse(changed.output).diagnostic, /绑定发生变化/);
        assert.equal((await run(engineB)).transport, 'project-host');
    });
});

test('builds in a disposable copy and invalidates a receipt when evidence or build inputs change', { timeout: 30000 }, async t => {
    const { root: sdk, put: sdkFile } = fixture(t, 'cocos local sdk-');
    const { put: toolFile } = fixture(t, 'cocos replay tools-');
    const playwright = toolFile('playwright.cjs', 'module.exports = true; ');
    fs.utimesSync(playwright, 1700000000, 1700000000);
    const chrome = toolFile('browser', 'version one');
    const game = 'game with spaces';
    const root = path.join(sdk, game);
    const put = (file, content) => sdkFile(path.join(game, file), content);
    put('package.json', '{"pink":{"from":"pink"}}');
    const lockfile = put('node_modules/.package-lock.json', '{}');
    const dependency = 'node_modules/.store/fixture-dependency';
    const dependencyLink = path.join(root, 'node_modules/fixture-dependency');
    const originalDependency = 'module.exports = text => text + " valid";';
    const changedDependency = 'module.exports = text => text + " wrong";';
    put(`${dependency}/package.json`, '{"name":"fixture-dependency","main":"index.cjs"}');
    const dependencyEntry = put(`${dependency}/index.cjs`, originalDependency);
    const dependencyMtime = 1_700_000_000;
    fs.utimesSync(dependencyEntry, dependencyMtime, dependencyMtime);
    const linkDependency = target => fs.symlinkSync(target, dependencyLink, process.platform === 'win32' ? 'junction' : 'dir');
    linkDependency(path.join(root, dependency));
    put('assets/Main.scene', '[]');
    put('assets/Main.scene.meta', '{"uuid":"fixture-scene"}');
    put('settings/game-agent-playtest.json', JSON.stringify({ scene: 'assets/Main.scene', steps: [{}] }));
    sdkFile('packages/engine/package.json', '{"version":"4.0"}');
    const index = sdkFile('packages/engine/editor/library/.internal-info.json', '{"assetCount":1}');
    const original = 'module.exports = "isolated SDK output";';
    const changedEngine = 'module.exports = "modified SDK output";';
    const entry = sdkFile('packages/engine/entry.cjs', original);
    const builder = sdkFile('dist/builder.cjs', 'module.exports = text => text;');
    sdkFile('dist/cli.js', `
        const fs = require('node:fs');
        const { createRequire } = require('node:module');
        const path = require('node:path');
        const flag = name => process.argv[process.argv.indexOf(name) + 1];
        const config = JSON.parse(fs.readFileSync(flag('--build-config'), 'utf8'));
        const shadow = flag('--project');
        if (shadow === ${JSON.stringify(root)}) process.exit(1);
        if (!fs.statSync(path.join(shadow, 'node_modules')).isDirectory()) process.exit(1);
        fs.writeFileSync(path.join(shadow, 'assets', 'build-marker'), 'isolated');
        const output = path.join(config.buildPath, config.outputName);
        fs.mkdirSync(output, { recursive: true });
        const fromProject = createRequire(path.join(shadow, 'package.json'));
        const dependency = fromProject('fixture-dependency');
        const variant = process.env.COCOS_TEST_PLAYTEST_VARIANT;
        fs.writeFileSync(path.join(output, 'index.html'), variant || dependency(require('./builder.cjs')(require('../packages/engine/entry.cjs'))));
        const changeDependency = path.join(${JSON.stringify(root)}, 'temp', 'change-dependency');
        if (fs.existsSync(changeDependency)) {
            fs.writeFileSync(fromProject.resolve('fixture-dependency'), ${JSON.stringify(changedDependency)});
            fs.unlinkSync(changeDependency);
        }
        const assetIndex = ${JSON.stringify(index)};
        fs.writeFileSync(assetIndex, fs.readFileSync(assetIndex));
        const changeDuringBuild = path.join(__dirname, 'change-engine');
        if (fs.existsSync(changeDuringBuild)) {
            fs.writeFileSync(require.resolve('../packages/engine/entry.cjs'), ${JSON.stringify(changedEngine)});
            fs.unlinkSync(changeDuringBuild);
        }
    `);
    const browser = `
        if (!process.argv[3]) process.stdout.write('2560');
        else {
            (async () => {
                const response = await fetch(process.argv[3]);
                const valid = require(process.argv[5]) && response.ok && await response.text() === 'isolated SDK output valid';
                const { writeFileSync } = require('node:fs');
                const { join } = require('node:path');
                const status = valid ? 'PASS' : 'FAIL';
                const diagnostic = valid ? 'stub replay' : 'Bad served output';
                const localResourcesOnly = !process.env.COCOS_TEST_REMOTE_RULES;
                writeFileSync(join(process.argv[4], 'browser.json'), JSON.stringify({ status, diagnostic, screenshots: [], localResourcesOnly,
                    scene: 'assets/Main.scene', launchScenes: Array(2).fill({ name: 'Main', uuid: process.argv[8] }) }));
                process.exitCode = valid ? 0 : 1;
            })().catch(error => { console.error(error.message); process.exitCode = 2; });
        }
    `;
    const driver = path.join(root, 'driver.cjs');
    const options = { root, clientFile: driver, tools: { sdk, node: process.execPath, playwright, chrome }, browser };
    put('driver.cjs', `void require(${JSON.stringify(path.join(__dirname, 'client.cjs'))}).main(process.argv.slice(2), ${JSON.stringify(options)});`);
    function run(exitCode = 0, overrides = {}) {
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', driver], {
            cwd: root, encoding: 'utf8', env: { ...process.env, ...overrides },
        });
        assert.equal(result.status, exitCode, result.stderr + result.stdout);
        return JSON.parse(result.stdout);
    }
    const fresh = run();
    assert.equal(fresh.execution, 'COMPLETED');
    assert.equal(fresh.reused, false);
    assert(!fs.existsSync(path.join(root, 'assets/build-marker')));
    put('.cocos-agent/run-note', 'Recorded after the last run');
    put('temp/preview.log', 'Other diagnostic output');
    assert.equal(run().reused, true);
    // The CLI prepends Node to PATH. A direct Stop hook sees the original
    // search path and a different shell command, but launches the same builder.
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    const cliEnv = { [pathKey]: [path.dirname(process.execPath), process.env[pathKey]].filter(Boolean).join(path.delimiter) };
    if (process.platform !== 'win32') Object.assign(cliEnv, { _: '/usr/local/bin/cocos', SHLVL: '7' });
    assert.equal(run(0, cliEnv).reused, true);
    assert.equal(run(0, { [pathKey]: [sdk, process.env[pathKey]].join(path.delimiter) }).reused, false);
    assert.equal(run().reused, false);
    const remote = { COCOS_TEST_REMOTE_RULES: 'external' };
    assert.equal(run(0, remote).local_resources_only, false);
    assert.equal(run(0, remote).reused, false);
    assert.equal(run().reused, false);
    assert.equal(run().reused, true);
    put(run().evidence, '{}');
    assert.equal(run().reused, false);
    const latest = path.join(root, 'temp/game-agent-web/latest.json');
    const variant = { COCOS_TEST_PLAYTEST_VARIANT: 'private-build-variant' };
    assert.equal(run(1, variant).reused, false);
    assert.equal(run(1, variant).reused, true);
    assert.doesNotMatch(fs.readFileSync(latest, 'utf8'), /COCOS_TEST_PLAYTEST_VARIANT|private-build-variant/);
    assert.equal(run().reused, false);

    fs.writeFileSync(playwright, 'module.exports = false;');
    fs.utimesSync(playwright, 1700000000, 1700000000);
    assert.equal(run(1).reused, false);
    fs.writeFileSync(playwright, 'module.exports = true;');
    assert.equal(run().reused, false);
    fs.writeFileSync(chrome, 'version two');
    assert.equal(run().reused, false);
    assert.equal(run().reused, true);

    const { mtimeNs, size } = fs.statSync(dependencyEntry, { bigint: true });
    fs.writeFileSync(dependencyEntry, changedDependency);
    fs.utimesSync(dependencyEntry, dependencyMtime, dependencyMtime);
    const editedDependency = fs.statSync(dependencyEntry, { bigint: true });
    assert.equal(editedDependency.mtimeNs, mtimeNs);
    assert.equal(editedDependency.size, size);
    assert.equal(fs.readFileSync(lockfile, 'utf8'), '{}');
    const afterDependencyEdit = run(1);
    assert.equal(afterDependencyEdit.diagnostic, 'Bad served output');
    assert.equal(afterDependencyEdit.reused, false);
    assert.equal(run(1).reused, true);
    fs.writeFileSync(dependencyEntry, originalDependency);

    const passing = run();
    assert.equal(passing.reused, false);
    const beforeDependencyBuild = fs.readFileSync(latest, 'utf8');
    put(passing.evidence, '{}');
    put('temp/change-dependency', '');
    const unstable = run(2);
    assert.equal(unstable.status, 'UNVERIFIED');
    assert.equal(unstable.execution, 'COMPLETED');
    assert.equal(unstable.browser_exit_code, 0);
    assert.equal(unstable.reused, false);
    assert.match(unstable.diagnostic, /SDK.*依赖/);
    assert.equal(fs.readFileSync(latest, 'utf8'), beforeDependencyBuild);
    assert.equal(run(1).reused, false);

    const { root: workspace, put: workspaceFile } = fixture(t, 'cocos dependency workspace-');
    workspaceFile('package.json', '{"name":"fixture-dependency","main":"index.cjs"}');
    workspaceFile('index.cjs', originalDependency);
    fs.rmSync(dependencyLink, { recursive: true });
    linkDependency(workspace);
    assert.equal(run().reused, false);
    assert.equal(run().reused, false);
    put('temp/change-dependency', '');
    const linked = run(2);
    assert.equal(linked.status, 'UNVERIFIED');
    assert.equal(linked.browser_exit_code, 0);
    assert.match(linked.diagnostic, /依赖/);
    const afterWorkspaceEdit = run(1);
    assert.equal(afterWorkspaceEdit.diagnostic, 'Bad served output');
    assert.equal(afterWorkspaceEdit.reused, false);
    fs.rmSync(dependencyLink, { recursive: true });
    linkDependency(path.join(root, dependency));
    fs.writeFileSync(dependencyEntry, originalDependency);

    const unsafe = path.join(root, 'node_modules/unbounded');
    fs.symlinkSync(root, unsafe, process.platform === 'win32' ? 'junction' : 'dir');
    assert.match(run(2).diagnostic, /无法核对/);
    fs.rmSync(unsafe, { recursive: true });

    fs.writeFileSync(index, '{"assetCount":2}');
    assert.equal(run().reused, false);
    assert.equal(run().reused, true);

    const { atime, mtime } = fs.statSync(entry);
    fs.writeFileSync(entry, changedEngine);
    fs.utimesSync(entry, atime, mtime);
    const updated = run(1);
    assert.equal(updated.status, 'FAIL');
    assert.equal(updated.diagnostic, 'Bad served output');
    assert.equal(updated.reused, false);
    assert.equal(run(1).reused, true);

    fs.writeFileSync(entry, original);
    sdkFile('dist/change-engine', '');
    const previous = fs.readFileSync(latest, 'utf8');
    assert.equal(run(2).status, 'UNVERIFIED');
    assert.equal(fs.readFileSync(latest, 'utf8'), previous);
    assert.equal(run(1).reused, false);

    if (process.platform !== 'win32') {
        put('.cocos-agent/preview-client.sha256', sha(fs.readFileSync(driver)));
        const host = launch(root, driver, ['--serve']);
        const exit = once(host, 'close');
        try {
            const banner = await Promise.race([once(host.stdout, 'data'), exit]);
            assert.match(String(banner[0]), /Web 试玩宿主已就绪/);
            fs.writeFileSync(entry, original);
            assert.equal(run().reused, false);
            const cached = run();
            assert.equal(cached.transport, 'project-host');
            assert.equal(cached.reused, true);
            fs.writeFileSync(builder, 'module.exports = () => "changed CLI module";');
            const changed = run(1);
            assert.equal(changed.transport, 'project-host');
            assert.equal(changed.diagnostic, 'Bad served output');
            assert.equal(changed.reused, false);

            // A runtime link into excluded project state makes this SDK unsafe to reuse.
            fs.symlinkSync(path.join(root, '.cocos-agent/run-note'), path.join(sdk, 'dist/game-note'));
            assert.equal(run(1).reused, false);
            assert.equal(run(1).reused, false);
        } finally {
            host.kill('SIGINT');
            await exit;
        }
    }
    assert(!fs.readdirSync(path.join(root, 'temp/game-agent-web')).some(name => name.startsWith('work-')));
});

test('Effect diagnostics distinguish project paths and Cocos importer names with the same basename', () => {
    const log = 'ERROR ../resources/Door.effect - EFX2205 implicit padding\n';
    const requested = 'assets/used/Glow.effect';
    const other = 'ERROR assets/unused/Glow.effect - EFX2205 implicit padding\n';
    assert.equal(effectImportError(other, requested, ''), '');
    assert.equal(effectImportError(other, requested, "Bundle doesn't contain used/Glow"), '');
    for (const filename of ['../used/Glow.effect', 'db://assets/used/Glow.effect', 'C:\\build\\assets\\used\\Glow.effect']) {
        assert.match(effectImportError(other + 'ERROR ' + filename + ' - EFX2400 invalid shader', requested, ''), /EFX2400/);
    }
    assert.match(effectImportError(log, 'assets/resources/Door.effect', ''), /EFX2205/);
    assert.equal(effectImportError(log, 'assets/Door.effect', ''), '');
    assert.match(effectImportError(log, 'other.effect', "Bundle doesn't contain fx/Door"), /EFX2205/);
    assert.equal(effectImportError(log, 'other.effect', 'runtime warning for Door'), '');
});

test('readPlan detects unmigrated root cocos.config.json sceneFormat mismatch without altering global projectSceneFormat', t => {
    const { projectSceneFormat } = require('../scripts/engine-selection.cjs');
    const { root, put } = fixture(t);
    put('package.json', '{"pink":{"from":"pink"}}');
    put('cocos.config.json', '{"sceneFormat":"text"}');
    // Global projectSceneFormat still ignores root cocos.config.json.
    assert.equal(projectSceneFormat(root), 'json');
    for (const scene of ['assets/Main.scene', 'assets/Main.tscene']) {
        put('settings/game-agent-playtest.json', JSON.stringify({ scene }));
        const driver = put('driver.cjs', `void require(${JSON.stringify(path.join(__dirname, 'client.cjs'))}).main([], ${JSON.stringify({
            root, clientFile: path.join(root, 'driver.cjs'), tools: { sdk: root, node: process.execPath, playwright: 'pw', chrome: 'ch' }, browser: '',
        })});`);
        const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', driver], { cwd: root, encoding: 'utf8' });
        assert.equal(res.status, 2, res.stderr + res.stdout);
        const receipt = JSON.parse(res.stdout);
        assert.equal(receipt.status, 'UNVERIFIED');
        assert.equal(receipt.stage, 'plan');
        assert.match(receipt.diagnostic, /cocos\.config\.json.*settings\/cocos\.config\.json/);
    }
});

test('unmigratedRootSceneFormat detects top-level root override of nested settings and corrupt root config', t => {
    const { unmigratedRootSceneFormat } = require('./client.cjs');
    const { root, put } = fixture(t);
    // Root top-level sceneFormat: "json" overrides nested settings.project.sceneFormat: "text" after merge.
    put('cocos.config.json', JSON.stringify({ sceneFormat: 'json' }));
    put('settings/cocos.config.json', JSON.stringify({ project: { sceneFormat: 'text' } }));
    assert.equal(unmigratedRootSceneFormat(root, 'text'), 'json');
    // Top-level settings.sceneFormat: "text" overrides root top-level "json" -> safe.
    put('settings/cocos.config.json', JSON.stringify({ sceneFormat: 'text' }));
    assert.equal(unmigratedRootSceneFormat(root, 'text'), null);
    // Corrupt root cocos.config.json is flagged.
    put('cocos.config.json', '{not-json');
    assert.equal(unmigratedRootSceneFormat(root, 'text'), 'corrupt');
    put('cocos.config.json', '[]');
    assert.equal(unmigratedRootSceneFormat(root, 'text'), 'corrupt');
    // mergedCandidates[1] invalid value is flagged as corrupt.
    put('cocos.config.json', JSON.stringify({ sceneFormat: 'json', project: { sceneFormat: 'tex' } }));
    fs.rmSync(path.join(root, 'settings/cocos.config.json'), { force: true });
    assert.equal(unmigratedRootSceneFormat(root, 'json'), 'corrupt');
    put('cocos.config.json', JSON.stringify({ project: { sceneFormat: 'tex' } }));
    put('settings/cocos.config.json', JSON.stringify({ sceneFormat: 'text' }));
    assert.equal(unmigratedRootSceneFormat(root, 'text'), 'corrupt');
    // Symlinked settings/cocos.config.json is followed instead of dropped.
    put('cocos.config.json', JSON.stringify({ sceneFormat: 'json' }));
    const targetConfig = put('real-settings.json', JSON.stringify({ sceneFormat: 'text' }));
    fs.unlinkSync(path.join(root, 'settings/cocos.config.json'));
    fs.symlinkSync(targetConfig, path.join(root, 'settings/cocos.config.json'));
    assert.equal(unmigratedRootSceneFormat(root, 'text'), null);
    // Directory at cocos.config.json is flagged as corrupt (EISDIR, not skipped).
    fs.unlinkSync(path.join(root, 'cocos.config.json'));
    fs.mkdirSync(path.join(root, 'cocos.config.json'));
    assert.equal(unmigratedRootSceneFormat(root, 'text'), 'corrupt');
});

test('readPlan surfaces corrupt settings/cocos.config.json as UNVERIFIED instead of falling back to json', t => {
    const { root, put } = fixture(t);
    put('settings/cocos.config.json', '{bad-json');
    put('settings/game-agent-playtest.json', JSON.stringify({ scene: 'assets/Main.tscene' }));
    const driver = put('driver.cjs', `void require(${JSON.stringify(path.join(__dirname, 'client.cjs'))}).main([], ${JSON.stringify({
        root, clientFile: path.join(root, 'driver.cjs'), tools: { sdk: root, node: process.execPath, playwright: 'pw', chrome: 'ch' }, browser: '',
    })});`);
    const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', driver], { cwd: root, encoding: 'utf8' });
    assert.equal(res.status, 2, res.stderr + res.stdout);
    const receipt = JSON.parse(res.stdout);
    assert.equal(receipt.status, 'UNVERIFIED');
    assert.equal(receipt.stage, 'plan');
    assert.match(receipt.diagnostic, /无法读取场景格式配置.*cocos\.config\.json/);
    assert.doesNotMatch(receipt.diagnostic, /sceneFormat=json/);
});

test('playtestGuide trusts only validated matching receipts and proven install layouts', t => {
    const { playtestGuide } = require('./web-source.cjs');
    // Case 1: .agents/skills/... install with leftover unmanaged docs/game-agent/.../web-playtest.md.
    {
        const { root, put } = fixture(t);
        put('settings/cocos.config.json', '{"sceneFormat":"text"}');
        put('.cocos-agent/agent-release.json', JSON.stringify({
            format: 1, version: '4.0.0', digest: 'a'.repeat(64), pinkDocs: false, web: true, sceneFormat: 'text',
            formatConflicts: ['.cocos-agent/web-playtest.md'],
        }));
        put('.cocos-agent/web-playtest.md', '# stale json\n');
        put('docs/game-agent/cocos-game-development/references/web-playtest.md', '# leftover unmanaged docs\n');
        const info = playtestGuide(root);
        assert.equal(info.guide, null);
        assert.equal(info.conflicting, true);
    }
    // Case 2: standaloneWeb (web: false) in text mode with leftover .cocos-agent/web-playtest.md.
    {
        const { root, put } = fixture(t);
        put('settings/cocos.config.json', '{"sceneFormat":"text"}');
        put('.cocos-agent/agent-release.json', JSON.stringify({
            format: 1, version: '4.0.0', digest: 'a'.repeat(64), pinkDocs: true, web: false, sceneFormat: 'text',
        }));
        put('.cocos-agent/web-playtest.md', '# leftover json guide\n');
        put('docs/game-agent/cocos-game-development/references/web-playtest.md', '# text guide\n');
        const info = playtestGuide(root);
        assert.equal(info.guide, 'docs/game-agent/cocos-game-development/references/web-playtest.md');
        assert.equal(info.conflicting, true);
    }
    // Case 3: corrupt agent-release.json while skill-install.json says text.
    {
        const { root, put } = fixture(t);
        put('settings/cocos.config.json', '{"sceneFormat":"text"}');
        put('.cocos-agent/agent-release.json', '{corrupt');
        put('.cocos-agent/skill-install.json', JSON.stringify({
            format: 1, skill: 'cocos-game-development', layout: 'docs/game-agent/cocos-game-development',
            sceneFormat: 'text', files: {},
        }));
        put('.cocos-agent/web-playtest.md', '# leftover json guide\n');
        put('docs/game-agent/cocos-game-development/references/web-playtest.md', '# text guide\n');
        const info = playtestGuide(root);
        assert.equal(info.guide, null);
        assert.equal(info.conflicting, true);
    }
});

test('replay and HUD shared node resolver resolves lone literal Enemy~2 and returns UNVERIFIED for sticky ~N keys and ambiguous siblings', () => {
    const vm = require('node:vm');
    const { renderer, withNodeResolver } = require('./hud.cjs');
    const { sceneField, meshBindings } = require('./replay.cjs');
    function makeNode(name, { children = [], components = {}, activeInHierarchy = true } = {}) {
        return {
            name, children, activeInHierarchy,
            getChildByName: n => children.find(c => c.name === n) ?? null,
            getComponent: type => components[type] ?? null,
        };
    }
    const matLiteral = { effectAsset: { uuid: 'eff-1' }, effectName: 'e', passes: [{}] };
    const meshLiteral = { enabled: true, enabledInHierarchy: true, getRenderMaterial: () => matLiteral };
    const labelLiteral = { enabled: true, enabledInHierarchy: true, string: 'literal-enemy' };
    const loneLiteral = makeNode('Enemy~2', { components: { 'cc.Label': labelLiteral, 'cc.MeshRenderer': meshLiteral } });
    // After deleting Box (1st sibling), runtime children only hold [Box (was Box~2), Box (was Box~3)].
    const box2 = makeNode('Box', { components: { 'cc.Label': { enabled: true, enabledInHierarchy: true, string: 'was-box-2' } } });
    const box3 = makeNode('Box', { components: { 'cc.Label': { enabled: true, enabledInHierarchy: true, string: 'was-box-3' } } });
    const wave = makeNode('Wave', { children: [loneLiteral, box2, box3] });
    const scene = makeNode('Main', { children: [wave] });
    const cc = { director: { getScene: () => scene } };

    // Evaluate each wrapped function in an isolated vm context (matching Playwright page.evaluate serialization).
    const evalIsolated = (fn, arg) => vm.runInNewContext(`(${withNodeResolver(fn).toString()})(arg)`, { cc, arg });

    // 1. Lone literal node named 'Enemy~2' resolves cleanly across field, mesh, and HUD.
    assert.equal(evalIsolated(sceneField, { node: 'Wave/Enemy~2', component: 'cc.Label', field: 'string' }), 'literal-enemy');
    const literalBindings = evalIsolated(meshBindings, { spec: { nodes: ['Wave/Enemy~2'] }, expected: 'eff-1' });
    assert.equal(literalBindings.bound, true);
    assert.equal(literalBindings.targets[0].unverified, undefined);
    evalIsolated(renderer, { nodePath: 'Wave/Enemy~2', enabled: false, mesh: false });
    assert.equal(labelLiteral.enabled, false);

    // 2. Sticky .tscene keys (numeric ~N and semantic ~tag) produce UNVERIFIED, never guessing by index or returning missing.
    for (const sticky of ['Wave/Box~1', 'Wave/Box~2', 'Wave/Box~3', 'Wave/Panel~left', 'Wave/Panel~hud_1']) {
        const fieldRes = evalIsolated(sceneField, { node: sticky, component: 'cc.Label', field: 'string' });
        assert.equal(typeof fieldRes, 'object');
        assert.match(fieldRes.__unverified, /粘性后缀键/);
        const meshRes = evalIsolated(meshBindings, { spec: { nodes: [sticky] }, expected: 'eff-1' });
        assert.equal(meshRes.bound, false);
        assert.match(meshRes.targets[0].unverified, /粘性后缀键/);
        assert.throws(() => evalIsolated(renderer, { nodePath: sticky, enabled: false, mesh: false }), /粘性后缀键/);
    }

    // 3. Duplicate literal sibling names ('Wave/Box') also produce UNVERIFIED instead of silently picking the first child.
    const dupField = evalIsolated(sceneField, { node: 'Wave/Box', component: 'cc.Label', field: 'string' });
    assert.equal(typeof dupField, 'object');
    assert.match(dupField.__unverified, /同名子节点/);
    const dupMesh = evalIsolated(meshBindings, { spec: { nodes: ['Wave/Box'] }, expected: 'eff-1' });
    assert.equal(dupMesh.bound, false);
    assert.match(dupMesh.targets[0].unverified, /同名子节点/);
    assert.throws(() => evalIsolated(renderer, { nodePath: 'Wave/Box', enabled: false, mesh: false }), /同名子节点/);
});

test('playtest client and replay accept mixed-case .Tscene/.Scene suffixes in both scene and extraScenes', t => {
    const { readPlan } = require('./client.cjs');
    const { planOf } = require('./replay.cjs');
    const { root } = fixture(t, 'cocos-mixed-ext-');
    fs.mkdirSync(path.join(root, 'settings'), { recursive: true });
    fs.writeFileSync(path.join(root, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }));

    const basePlan = {
        intent: 'Press Space to jump',
        steps: [{
            requirement: 'Press Space to jump',
            inputs: [{ key: 'Space' }],
            observe: { node: 'Player', field: 'position.y' },
            before: 0,
            after: 1,
        }],
    };
    const planPath = path.join(root, 'settings/game-agent-playtest.json');
    for (const variant of [
        { ...basePlan, scene: 'assets/Main.Tscene' },
        { ...basePlan, scene: 'assets/main.tscene', extraScenes: ['assets/Sub.Tscene'] },
    ]) {
        fs.writeFileSync(planPath, JSON.stringify(variant));
        const res = readPlan({ root, planPath });
        assert.equal(res.error, undefined, JSON.stringify(res.error));
        assert.equal(res.plan.scene, variant.scene);
        const parsed = planOf(variant);
        assert.equal(parsed.scene, variant.scene);
    }

    // Wrong format extension (mixed-case .Scene in text mode) must still be rejected by readPlan,
    // while replay's planOf accepts both .Scene and .Tscene and rejects invalid extensions / traversal.
    const jsonVariant = { ...basePlan, scene: 'assets/Main.Scene' };
    fs.writeFileSync(planPath, JSON.stringify(jsonVariant));
    const rejected = readPlan({ root, planPath });
    assert.equal(rejected.error?.status, 'UNVERIFIED');
    assert.equal(planOf(jsonVariant).scene, 'assets/Main.Scene');
    assert.throws(() => planOf({ ...basePlan, scene: 'Assets/Main.tscene' }), /scene must be/);
    assert.throws(() => planOf({ ...basePlan, scene: 'assets/Main.txt' }), /scene must be/);
    assert.throws(() => planOf({ ...basePlan, scene: 'assets/../Main.Tscene' }), /scene must be/);
});
