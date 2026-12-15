'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { effectImportError } = require('./client.cjs');
const { installClient } = require('./install.cjs');
const installer = require('../install.cjs');
const { sha } = require('./web-source.cjs');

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

const launch = (root, script, args = []) => spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', script, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

async function collect(child) {
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', value => { output += value; });
    child.stderr.setEncoding('utf8').on('data', value => { errors += value; });
    const [exitCode] = await once(child, 'close');
    return { exitCode, output, errors };
}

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
    put(old, 'maintainer edit\n');
    assert.throws(() => installClient(root, null, { upgrade: true }), /保留开发者修改过/);
    assert.equal(fs.readFileSync(path.join(root, old), 'utf8'), 'maintainer edit\n');
    put(old, original);
    put('package.json', JSON.stringify({ pink: { from: 'pink' }, scripts: { preview: 'py -3 bench-preview.py' } }));
    assert.throws(() => installClient(root, null, { upgrade: true }), /scripts\.preview.*bench-preview\.py.*cocos tools playtest/);
    assert.equal(fs.readFileSync(path.join(root, old), 'utf8'), original);
    assert.equal(fs.readFileSync(path.join(root, helper), 'utf8'), 'legacy companion');
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8').trim(), sha(original));
    put('package.json', JSON.stringify({ pink: { from: 'pink' }, scripts: { preview: 'cocos tools playtest' } }));
    installClient(root, null, { upgrade: true });
    installClient(root);
    assert(!fs.existsSync(path.join(root, old)));
    assert(!fs.existsSync(path.join(root, helper)));
    assert.equal(fs.readFileSync(database, 'utf8'), 'project-owned ledger');
    const launcher = path.join(root, 'tools/cocos-game-development/web-playtest/bench-preview.cjs');
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8').trim(), sha(fs.readFileSync(launcher)));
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
    const write = installer.writeFile;
    const interrupted = t.mock.method(installer, 'writeFile', (filename, ...args) => {
        if (filename === path.join(root, pin)) throw new Error('test interruption');
        return write(filename, ...args);
    });
    assert.throws(() => installClient(root, null, { upgrade: true, legacyFiles }), /test interruption/);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), legacyFiles);
    interrupted.mock.restore();
    installClient(root, null, { upgrade: true });
    assert.equal(fs.existsSync(path.join(root, old)), false);
    assert.equal(fs.readFileSync(path.join(root, pin), 'utf8').length, 65);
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

test('builds in a disposable copy and invalidates a receipt when evidence or build inputs change', { timeout: 30000 }, async t => {
    const { root: sdk, put: sdkFile } = fixture(t, 'cocos local sdk-');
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
    put('settings/game-agent-playtest.json', JSON.stringify({ scene: 'assets/Main.scene' }));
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
        if (process.argv[3]) {
            (async () => {
                const response = await fetch(process.argv[3]);
                const valid = response.ok && await response.text() === 'isolated SDK output valid';
                const { writeFileSync } = require('node:fs');
                const { join } = require('node:path');
                const status = valid ? 'PASS' : 'FAIL';
                const diagnostic = valid ? 'stub replay' : 'Bad served output';
                writeFileSync(join(process.argv[4], 'browser.json'), JSON.stringify({ status, diagnostic, screenshots: [] }));
                process.exitCode = valid ? 0 : 1;
            })().catch(error => { console.error(error.message); process.exitCode = 2; });
        }
    `;
    const driver = path.join(root, 'driver.cjs');
    const options = { root, clientFile: driver, tools: { sdk, node: process.execPath, playwright: 'stub', chrome: '' }, browser, hud: '' };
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
    put(fresh.evidence, '{}');
    assert.equal(run().reused, false);
    const latest = path.join(root, 'temp/game-agent-web/latest.json');
    const variant = { COCOS_TEST_PLAYTEST_VARIANT: 'private-build-variant' };
    assert.equal(run(1, variant).reused, false);
    assert.equal(run(1, variant).reused, true);
    assert.doesNotMatch(fs.readFileSync(latest, 'utf8'), /COCOS_TEST_PLAYTEST_VARIANT|private-build-variant/);
    assert.equal(run().reused, false);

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
    workspaceFile('index.cjs', changedDependency);
    const afterWorkspaceEdit = run(1);
    assert.equal(afterWorkspaceEdit.diagnostic, 'Bad served output');
    assert.equal(afterWorkspaceEdit.reused, false);
    fs.rmSync(dependencyLink, { recursive: true });
    linkDependency(path.join(root, dependency));
    fs.writeFileSync(dependencyEntry, originalDependency);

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

test('Effect diagnostics require the named Effect or corresponding runtime failure', () => {
    const log = 'ERROR ../resources/Door.effect - EFX2205 implicit padding\n';
    assert.match(effectImportError(log, 'assets/Door.effect', ''), /EFX2205/);
    assert.match(effectImportError(log, 'other.effect', "Bundle doesn't contain fx/Door"), /EFX2205/);
    assert.equal(effectImportError(log, 'other.effect', 'runtime warning for Door'), '');
});
