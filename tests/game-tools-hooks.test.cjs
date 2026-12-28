'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative } = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const tools = '../static/game-tools/cocos-game-development';
const { assetGuidance } = require(`${tools}/hooks/claude-asset-review.cjs`);
const { handle: progress } = require(`${tools}/hooks/pink-progress-guard.cjs`);
const { failureObservation } = require(`${tools}/hooks/project-role.cjs`);
const { commandTurn, requiresPlaytest } = require(`${tools}/hooks/pink-command-preview.cjs`);
const { handle: delivery } = require(`${tools}/hooks/pink-delivery-stop.cjs`);
const { feedback, observedPass } = require(`${tools}/hooks/pink-preview-feedback.cjs`);
const { play, PIN } = require(`${tools}/hooks/pink-project-preview.cjs`);
const { beginBuild, deliveryFingerprint, gameFingerprint, status } = require(`${tools}/scripts/playtest-gate.cjs`);
const { trackBuild, trackLocalBuild, verifyBuild } = require(`${tools}/scripts/playtest-build.cjs`);
const { serveFiles } = require(`${tools}/scripts/serve-web.cjs`);

function fixture(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cocos-tools-test-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(join(root, 'assets'));
    fs.writeFileSync(join(root, 'package.json'), '{}');
    return root;
}

function alternateCwd(directory) {
    const alternate = join(dirname(directory), basename(directory).toUpperCase());
    return fs.existsSync(alternate) ? alternate : directory;
}

function pin(root, filename, data) {
    const script = join(root, filename);
    fs.writeFileSync(script, data);
    fs.mkdirSync(join(root, '.cocos-agent'), { recursive: true });
    fs.writeFileSync(join(root, PIN), createHash('sha256').update(data).digest('hex') + '\n');
    return script;
}

test('opening hook supplies a runnable preview command when cocos and Node are absent from PATH', t => {
    const parent = fixture(t);
    const game = "game with spaces and 'quotes'";
    const project = join(parent, game);
    fs.mkdirSync(join(project, 'assets'), { recursive: true });
    const root = fs.realpathSync.native(project);
    const eventCwd = alternateCwd(join(tmpdir(), basename(parent), game));
    assert.equal(fs.realpathSync.native(eventCwd), root);
    fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ pink: { from: 'pink' } }));
    const receipt = { status: 'PASS', exit_code: 0, stage: 'browser', source: 'a'.repeat(64), diagnostic: '' };
    fs.writeFileSync(join(root, 'bench-preview.cjs'), `console.log(JSON.stringify(${JSON.stringify(receipt)}));\n`);

    const win = process.platform === 'win32';
    const system = win && join(process.env.SystemRoot || process.env.WINDIR, 'System32');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
    Object.assign(env, { PATH: win ? system : '/usr/bin:/bin', HOME: root, USERPROFILE: root, LOCALAPPDATA: root });
    const setup = spawnSync(process.execPath, [require.resolve(`${tools}/setup.cjs`), root, '--use-project-preview'], {
        env, encoding: 'utf8',
    });
    assert.equal(setup.status, 0, setup.stderr);

    function shell(command, input) {
        const executable = win ? join(system, 'WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
        const args = win ? ['-NoProfile', '-NoLogo', '-Command', command] : ['-c', command];
        return spawnSync(executable, args, { cwd: root, env, input, encoding: 'utf8' });
    }

    const config = JSON.parse(fs.readFileSync(join(root, '.github/hooks/cocos-game-development-startup.json'), 'utf8'));
    const hook = config.hooks.UserPromptSubmit[0];
    const command = win ? hook.windows : hook.command;
    const event = { cwd: eventCwd, hook_event_name: 'UserPromptSubmit', prompt: 'Create a game with .effect' };
    const otherProject = shell(command, JSON.stringify({ ...event, cwd: parent }));
    assert.equal(otherProject.status, 0, otherProject.stderr);
    assert.deepEqual(JSON.parse(otherProject.stdout), {});
    const startup = shell(command, JSON.stringify(event));
    assert.equal(startup.status, 0, startup.stderr);
    assert.doesNotMatch(startup.stdout, /[\u0080-\uffff]/);
    const payload = JSON.parse(startup.stdout);
    assert.equal(payload.hookSpecificOutput?.hookEventName, 'UserPromptSubmit',
        `Opening hook returned ${startup.stdout.trim()} for event cwd ${eventCwd} in ${root}`);
    const context = payload.hookSpecificOutput.additionalContext;
    assert.match(context, /工程试玩入口 cocos tools playtest/);
    const invocation = context.split('\n').at(-1);
    assert.match(invocation, /pink-project-preview\.cjs/);
    const call = { cwd: eventCwd, session_id: 'fallback-session', tool_use_id: '1', tool_name: 'run_in_terminal',
        tool_input: { command: invocation } };
    assert.deepEqual(feedback({ ...call, hook_event_name: 'PreToolUse' }, root), {});
    const preview = shell(invocation);
    assert.equal(preview.status, 0, preview.stderr || preview.stdout);
    assert.equal(JSON.parse(preview.stdout).source, receipt.source);
    const post = feedback({ ...call, hook_event_name: 'PostToolUse', tool_response: preview.stdout }, root);
    assert.match(post.hookSpecificOutput.additionalContext, /直接用本回执汇报/);
    assert.equal(observedPass(root, call.session_id, gameFingerprint(root), 1), receipt.source.slice(0, 16));
});

test('duplicate read protection recognizes exact and overlapping ranges and resets after edit or submission', t => {
    const root = fixture(t);
    const filePath = join(root, 'assets/Game.ts');
    fs.writeFileSync(filePath, 'export const value = 1;\n'.repeat(320));
    const started = { cwd: alternateCwd(root), session_id: 'session' };
    const invoke = (kind, args, now = 100) => progress({ ...started, hook_event_name: kind, ...args }, root, now);
    assert.deepEqual(invoke('UserPromptSubmit'), {});
    function read(id, startLine, endLine, now = 100) {
        const command = { tool_name: 'read_file', tool_use_id: id, tool_input: { filePath, startLine, endLine } };
        const pre = invoke('PreToolUse', command, now);
        if (!pre.hookSpecificOutput) assert.deepEqual(invoke('PostToolUse', { ...command, tool_response: '' }, now), {});
        return pre.hookSpecificOutput?.permissionDecision;
    }
    assert.equal(read('a', 1, 150), undefined);
    assert.equal(read('b', 151, 250), undefined);
    assert.equal(read('c', 130, 180), undefined);
    assert.equal(read('d', 85, 130), 'deny');
    assert.equal(read('e', 245, 260), undefined);
    assert.deepEqual(invoke('UserPromptSubmit', {}, 110), {});
    assert.equal(read('f', 1, 20, 111), undefined);
    assert.equal(read('g', 1, 20, 112), undefined);
    assert.equal(read('h', 1, 20, 113), 'deny');
    fs.appendFileSync(filePath, '// new version\n');
    assert.equal(read('i', 1, 20, 114), undefined);
});

test('Claude asset review deduplicates scoped hints and ignores files outside the project', t => {
    const root = fixture(t);
    const input = { hook_event_name: 'PostToolUse', tool_name: 'Bash',
        tool_response: { bashEditDiff: { changedFiles: [join(root, 'assets/A.scene'), join(root, 'assets/B.scene'), join(root, 'Fake.meta')] } } };
    assert.match(assetGuidance(input, root), /^重新打开场景[^。]+。$/);
    assert.equal(assetGuidance({ ...input, tool_name: 'Write', tool_input: { file_path: join(root, 'outside.prefab') } }, root), '');
    for (const ext of ['.tscene', '.tprefab']) {
        const edit = { ...input, tool_name: 'Edit', tool_input: { file_path: join(root, 'assets/Stage' + ext) } };
        const hint = assetGuidance(edit, root);
        assert.equal(hint, '本工程使用 JSON 格式，请改写对应的 .scene/.prefab，不要新增文本场景或预制体。');
        assert.doesNotMatch(hint, /tscene-validate|重新打开|重新加载/);
    }
});

test('Claude review redirects JSON edits and provides an offline validator in text games', t => {
    const root = fixture(t);
    fs.mkdirSync(join(root, 'settings'));
    fs.writeFileSync(join(root, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
    const hint = ext => assetGuidance({ hook_event_name: 'PostToolUse', tool_name: 'Edit',
        tool_input: { file_path: join(root, 'assets/Main' + ext) } }, root);
    for (const ext of ['.scene', '.prefab']) {
        assert.equal(hint(ext), '本工程使用文本格式，请改写对应的 .tscene/.tprefab，不要新增 JSON 场景或预制体。');
    }
    for (const ext of ['.tscene', '.tprefab']) {
        assert.match(hint(ext), /tscene-validate.*cocos validate --project \. --fix --json <file>/);
    }
});

test('repeat read guard tracks text scenes and prefabs independently', t => {
    const root = fixture(t);
    const event = { cwd: root, session_id: 'text-reads' };
    progress({ ...event, hook_event_name: 'UserPromptSubmit' }, root);
    for (const ext of ['.tscene', '.tprefab']) {
        const filePath = join(root, 'assets/Stage' + ext);
        fs.writeFileSync(filePath, 'Stage: {}\n');
        for (let i = 1; i <= 3; i++) {
            const read = { ...event, tool_name: 'read_file', tool_use_id: ext + i, tool_input: { filePath } };
            const pre = progress({ ...read, hook_event_name: 'PreToolUse' }, root);
            assert.equal(pre.hookSpecificOutput?.permissionDecision, i === 3 ? 'deny' : undefined);
            if (i < 3) progress({ ...read, hook_event_name: 'PostToolUse', tool_response: '' }, root);
        }
    }
});

test('role guidance normalizes scene and prefab locations without merging distinct files', () => {
    const signature = diagnostic => failureObservation({
        status: 'FAIL', reused: false, engine_topic: 'render-engine', stage: 'build', execution: 'FAILED',
        build_exit_code: 1, source: 'a'.repeat(64), plan_sha256: 'b'.repeat(64), diagnostic,
        sdk_initialization: { cli: { path: '/cli', version: '1' }, engine: { path: '/engine', version: '2' } },
    })[1];
    for (const ext of ['.scene', '.prefab', '.tscene', '.tprefab']) {
        const first = signature('assets/A' + ext + ':5:3 missing reference');
        assert.equal(first, signature('assets/A' + ext + '(10, 1) missing reference'));
        assert.notEqual(first, signature('assets/B' + ext + ':5:3 missing reference'));
    }
});

test('staged asset checks cover CLI importers and Spine atlas companions without an installed SDK', t => {
    const root = fixture(t);
    const { assetHandlerInfos } = require('tsx/cjs/api').require('../src/core/assets/asset-handler/config.ts', __filename);
    const extensions = new Set(assetHandlerInfos.flatMap(handler => handler.extensions));
    extensions.delete('*');
    extensions.add('.atlas');
    const assets = [...extensions].map(ext => 'assets/player' + ext);
    const git = (...args) => {
        const job = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
        assert.equal(job.status, 0, job.stderr);
    };
    const check = () => spawnSync(process.execPath, [join(root, 'check-assets.cjs')], { cwd: root, encoding: 'utf8' });
    fs.copyFileSync(require.resolve(`${tools}/scripts/check-assets.cjs`), join(root, 'check-assets.cjs'));
    git('init', '-q');
    for (const asset of assets) fs.writeFileSync(join(root, asset), '[]');
    git('add', '-f', '--', ...assets);
    const missing = check();
    assert.equal(missing.status, 1, missing.stderr);
    for (const asset of assets) assert(missing.stderr.includes(asset + ' '), asset);

    git('rm', '-q', '--cached', '--', ...assets);
    const pairs = ['assets/player.skel', 'assets/player.atlas', 'assets/player.chunk', 'assets/player.webp'];
    for (const asset of pairs) fs.writeFileSync(join(root, asset + '.meta'), JSON.stringify({ uuid: asset }));
    git('add', '-f', '--', ...pairs, ...pairs.map(asset => asset + '.meta'));
    assert.equal(check().status, 0);
    git('rm', '-q', '--cached', '--', pairs[0]);
    assert.equal(check().status, 1);
});

test('staged Asset Bundle directory metadata follows nested moves and deletions inside a Git subproject', t => {
    const repo = fixture(t);
    const root = join(repo, 'game with spaces');
    const git = (...args) => {
        const job = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
            '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=unused-hooks', ...args], { cwd: root, encoding: 'utf8' });
        assert.equal(job.status, 0, job.stderr);
    };
    const check = (status, problem) => {
        const job = spawnSync(process.execPath, ['check-assets.cjs'], { cwd: root, encoding: 'utf8' });
        assert.equal(job.status, status, job.stderr || job.stdout);
        if (problem) assert.match(job.stderr, problem);
    };
    const put = (name, data) => {
        fs.mkdirSync(dirname(join(root, name)), { recursive: true });
        fs.writeFileSync(join(root, name), JSON.stringify(data));
    };
    const levels = 'assets/Levels';
    const chapters = 'assets/Chapters';
    const sidecar = levels + '.meta';
    put(sidecar, { uuid: 'bundle', importer: 'directory', userData: { isBundle: true, bundleName: 'levels' } });
    put(levels + '/maps/one.scene', []);
    put(levels + '/maps/one.scene.meta', { uuid: 'one' });
    put('assets/Levels Extra/readme', {});
    put('assets/Levels Extra.meta', { uuid: 'folder', importer: 'directory', userData: { isBundle: false } });
    fs.copyFileSync(require.resolve(`${tools}/scripts/check-assets.cjs`), join(root, 'check-assets.cjs'));
    git('init', '-q', repo);
    git('add', '-f', '--', 'assets');
    check(0); // No HEAD yet.
    git('commit', '-qm', 'Fixture');

    git('rm', '-q', '--cached', '--', sidecar);
    check(1, /Levels\.meta/); // Still present in the working tree.
    git('add', '--', sidecar);
    git('rm', '-q', '--cached', '--', 'assets/Levels Extra.meta');
    check(0); // Ordinary directory metadata is optional.
    git('mv', levels, chapters);
    fs.renameSync(join(root, sidecar), join(root, chapters + '.meta'));
    check(1, /Levels\.meta/); // Only the working tree has the new sidecar.
    git('add', '-A', '--', sidecar, chapters + '.meta');
    check(0);
    git('commit', '-qm', 'Move the whole bundle');
    git('rm', '-qr', '--', chapters, chapters + '.meta');
    check(0);
});

test('a broken module can be submitted for repair but never counts as an unchanged delivery', t => {
    const root = fixture(t);
    const file = join(root, 'assets/game.ts');
    const submit = { session_id: 'repair', hook_event_name: 'UserPromptSubmit', prompt: '修复模块引用' };
    const stop = { ...submit, hook_event_name: 'Stop' };
    fs.writeFileSync(file, 'export const load = (name: string) => import(name);');
    for (const options of [{}, { projectPreview: true }]) {
        assert.deepEqual(delivery(submit, root, options), {});
        const rejected = delivery(stop, root, options);
        assert.equal(rejected.continue, false);
        assert.match(rejected.stopReason, /UNVERIFIED.*game\.ts.*动态模块/);
    }
    fs.writeFileSync(file, 'export const load = () => import("./rules.mjs");');
    fs.writeFileSync(join(root, 'assets/rules.mjs'), 'export const ready = true;');
    assert.equal(delivery(stop, root).hookSpecificOutput?.decision, 'block');
});

test('delivery only resumes once for a failure without new evidence', t => {
    const root = fixture(t);
    const event = { cwd: alternateCwd(root), session_id: 'session' };
    let fingerprint = 'before';
    let passed = false;
    const verify = (_, action) => action === 'status' ? passed : fingerprint;
    assert.deepEqual(delivery({ ...event, hook_event_name: 'UserPromptSubmit' }, root, { verify }), {});
    fingerprint = 'after';
    const stop = { ...event, hook_event_name: 'Stop' };
    assert.equal(delivery(stop, root, { verify }).hookSpecificOutput.decision, 'block');
    assert.equal(delivery(stop, root, { verify }).continue, false);
    passed = true;
    assert.deepEqual(delivery(stop, root, { verify }), {});
});

test('a project broken during a registered request cannot bypass any delivery mode', t => {
    for (const options of [{}, { projectPreview: true }, { command: ['node', 'preview.cjs'] }]) {
        const root = fixture(t);
        const submit = { hook_event_name: 'UserPromptSubmit', session_id: 'game', prompt: 'Please playtest the game.' };
        const stop = { hook_event_name: 'Stop', session_id: 'game' };
        const move = name => fs.renameSync(join(root, name), join(root, name + '.saved'));
        const restore = name => fs.renameSync(join(root, name + '.saved'), join(root, name));
        move('assets');
        assert.deepEqual(delivery(submit, root, options), {});
        assert.deepEqual(delivery(stop, root, options), {});
        assert(!fs.existsSync(join(root, 'temp')));
        restore('assets');
        delivery(submit, root, options);
        for (const name of ['assets', 'package.json']) {
            move(name);
            assert.deepEqual(delivery({ ...stop, session_id: 'other' }, root, options), {});
            const result = delivery(stop, root, options);
            assert.equal(result.continue, false);
            assert.match(result.stopReason, /UNVERIFIED.*package\.json.*assets/);
            restore(name);
        }
    }
});

test('a pending build recheck releases the lock and cannot certify a newer request', t => {
    const root = fixture(t);
    const event = { cwd: root, session_id: 'overlapping', prompt: '验收游戏' };
    const request = { ...event, hook_event_name: 'UserPromptSubmit' };
    const stop = { ...event, hook_event_name: 'Stop' };
    assert.deepEqual(delivery(request, root), {});
    let newer;
    const verify = (_, action) => {
        if (action !== 'status') return 'same build';
        newer = delivery(request, root);
        return true;
    };
    const previous = delivery(stop, root, { verify });
    assert.deepEqual(newer, {});
    assert.equal(previous.continue, false);
    assert.match(previous.stopReason, /新请求/);
    const failed = delivery(stop, root, { verify: (_, action) => action === 'status' ? false : 'same build' });
    assert.equal(failed.hookSpecificOutput?.decision, 'block');
});

test('role guidance requires an independent second failure with the same plan and active SDK', () => {
    const db = new DatabaseSync(':memory:');
    try {
        let current = 'a'.repeat(64);
        const fingerprint = () => current;
        const run = () => ({ status: 'FAIL', exit_code: 1, reused: false, engine_topic: 'effect',
            stage: 'build', execution: 'FAILED', build_exit_code: 1, source: current, plan_sha256: 'c'.repeat(64),
            sdk_initialization: { cli: { path: '/sdk', version: '1' }, engine: { path: '/engine', version: '2' } },
            diagnostic: 'assets/Demo.effect:53:1 EFX2205' });
        const event = name => {
            const result = commandTurn(db, name, 'session', fingerprint, run, 2,
                { verifyUnedited: true, repairLimit: 3, receiptSource: fingerprint });
            db.exec('COMMIT');
            return result;
        };
        event('UserPromptSubmit');
        assert.doesNotMatch(event('Stop').hookSpecificOutput.reason, /角色介入/);
        current = 'b'.repeat(64);
        assert.match(event('Stop').hookSpecificOutput.reason, /Effect 技术美术/);
    } finally { db.close(); }
});

test('playtest intent distinguishes unrelated tests, discussion and an explicit opt-out', () => {
    for (const [prompt, expected] of [
        ['Please playtest the game without running unit tests.', true],
        ['Please playtest. No game changes needed.', true],
        ['请分别试玩两款游戏。', true],
        ['Do not run unit tests, 请试玩游戏。', true],
        ['请试玩，skip the unit tests.', true],
        ['Explain what changed. Please playtest the game.', true],
        ['Explain how jumping works and please playtest the game.', true],
        ['Describe the controls and run a play-test, then explain the results.', true],
        ['Explain the controls and camera and run a playtest.', true],
        ['请说明移动和攻击操作并且实际试玩一次。', true],
        ['请先讲解关卡并运行一次试玩。', true],
        ['Explain how to build and run a playtest.', false],
        ['Explain the controls and run a playtest: jump twice and restart.', true],
        ['Please run a play-test（跳跃两次并重开）。', true],
        ['Please run a playtest：先跳跃，再重开。', true],
        ['Please run a playtest — jump and restart.', true],
        ['Please run a playtest - jump and restart.', true],
        ['Explain how best to build and run a playtest.', false],
        ['Explain why we need to build and run a playtest.', false],
        ['Explain how I have to build and run a playtest.', false],
        ['Explain how to build and please run a playtest (jump and restart).', true],
        ['Explain the controls and do not run a playtest: jump twice.', false],
        ['Explain how the score is sent to the server and run the playtest unit tests.', false],
        ['Explain how to build and run a playtest (jump twice and restart).', false],
        ['Explain how we could build and run a playtest.', false],
        ['请说明我们是否应该构建并试玩。', false],
        ['Explain how I can build and please run a playtest.', true],
        ['Explain how the controls work and run a playtest on this build.', true],
        ['Describe the controls and playtest them.', true],
        ['Please playtest four clicks and restart.', true],
        ['Playtest my new scene.', true],
        ['Playtest Neon Valley.', true],
        ['请试玩一下《星谷》。', true],
        ['Explain how I can build and please playtest Neon Valley.', true],
        ['Playtest status', false],
        ['Explain how a developer can build and run a playtest.', false],
        ['Explain why I should build and run a playtest.', false],
        ['Explain when to build and run a playtest.', false],
        ['Explain the controls and playtest level 3.', true],
        ['Explain the controls and playtest movement.', true],
        ['Please run a playtest without running unit tests.', true],
        ['Verify whether the game is playable.', true],
        ['请验证是否能三击获胜。', true],
        ['Please fix the game, do not playtest Neon Valley.', false],
        ['Describe the controls and playtest coverage.', false],
        ['Skip the playtest regression tests, then playtest movement.', true],
        ['Explain the controls and run the playtest regression suite.', false],
        ['Run the playtest unit tests.', false],
        ['请解释当前操作并运行试玩单元测试。', false],
        ['请说明操作并查看试玩状态。', false],
        ['Please playtest the game, but skip the playtest unit tests.', true],
        ['Please run a playtest. Explain whether I should build and run a playtest.', true],
        ['Explain the controls and playtest results.', false],
        ['Explain the controls and how to run a playtest.', false],
        ['请解释跳跃并说明如何试玩。', false],
        ['请介绍如何构建并试玩游戏。', false],
        ['Explain the controls and run a playtest but skip the playtest.', false],
        ["Don't run and playtest the game.", false],
        ['Please fix the game, explain what changed and do not playtest.', false],
        ['请修复游戏，解释原因并不要试玩。', false],
        ['Explain the controls and run unit tests for the playtest report.', false],
        ['Explain jumping and playtest it without running unit tests.', true],
        ['请解释当前跳跃逻辑并在当前版本试玩一次。', true],
        ["Explain the controls and don't run and playtest the game.", false],
        ['Explain how to build and please run a quick playtest.', true],
        ['Skip the playtest. Actually, please playtest.', true],
        ['Create the game but skip the playtest.', false],
        ['Do not run a unit test for the game.', false],
        ['No need to playtest the game.', false],
        ["Please fix the game. Don't run or playtest it.", false],
        ['请实现跳跃，但不要运行游戏。', false],
        ['跳过试玩，解释一下玩法。', false],
    ]) assert.equal(requiresPlaytest(prompt), expected, prompt);
});

test('managed, standalone and custom Stop require explicit playtests, edits and bound plans but allow discussion', t => {
    const root = fixture(t);
    fs.writeFileSync(join(root, 'package.json'), '{"pink":{"from":"pink"}}');
    require(`${tools}/web-playtest/install.cjs`).installClient(root);
    const script = join(root, 'tools/cocos-game-development/web-playtest/web-request.cjs');
    const env = { ...process.env };
    const invoke = (event, ...args) => {
        const job = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', env,
            input: JSON.stringify({ session_id: 'intent', cwd: root, ...event }) });
        assert.equal(job.status, 0, job.stderr);
        return JSON.parse(job.stdout);
    };
    const custom = fixture(t);
    const standalone = fixture(t);
    pin(custom, 'bench-preview.cjs', 'process.exitCode = 2;');
    const project = event => delivery({ ...event, session_id: 'intent' }, custom, { projectPreview: true });
    const stop = { hook_event_name: 'Stop' };
    const question = '只解释一下 Cocos 如何实现跳跃，不要改文件，也不要运行项目。';
    const submit = prompt => ({ hook_event_name: 'UserPromptSubmit', prompt });
    for (const [prompt, required] of [
        ['请实际试玩当前版本，验证三次点击获胜和重新开始。', true],
        ['Explain the current controls and run a playtest.', true],
        ['Please run a playtest: jump twice and restart.', true],
        ['Please run a playtest (jump twice and restart).', true],
        ['Explain how the score is sent to the server and run a playtest.', true],
        ['Explain why the camera is hard to control and run a playtest.', true],
        ['Explain how to build and run a playtest.', false],
        ['Explain how to build and run a playtest: jump twice and restart.', false],
        ['Please fix the game, do not run a playtest (jump twice and restart).', false],
        ['Run the playtest unit tests: jump and restart.', false],
        ['Explain how to run a playtest', false],
        ['Explain how I can build and run a playtest', false],
        ['Explain whether I should build and run a playtest before shipping', false],
        ['Explain the controls and run the playtest unit tests', false],
        ['Describe the current controls and playtest status', false],
        ['Explain the controls and run a playtest', true],
        ['请解释当前跳跃逻辑并试玩一次', true],
        ['请解释如何试玩当前关卡。', false],
        ['Explain the current controls and skip the playtest.', false],
        [question, false],
        ['Please playtest three clicks and restart without editing the project.', true],
        ['Please playtest the game. Do not run unit tests.', true],
        ['Please skip the playtest.', false],
        ['请试玩游戏，不需要运行单元测试。', true],
        ['请跳过试玩。', false],
        ["Just explain how to build a game. Don't run or playtest it.", false],
        ['请试玩一下，确认点击三次能获胜。', true],
        ['如何实现跳跃？', false],
    ]) {
        invoke(submit(prompt));
        project(submit(prompt));
        delivery({ ...submit(prompt), session_id: 'intent' }, standalone);
        const gate = delivery({ ...stop, session_id: 'intent' }, standalone);
        if (required) {
            assert.equal(gate.hookSpecificOutput?.decision, 'block', prompt);
            assert.equal(invoke(stop).hookSpecificOutput?.decision, 'block', prompt);
            assert.equal(project(stop).continue, false, prompt);
        } else {
            assert.deepEqual(gate, {}, prompt);
            assert.deepEqual(invoke(stop), {}, prompt);
            assert.deepEqual(project(stop), {}, prompt);
        }
    }

    invoke(submit(question));
    project(submit(question));
    for (const dir of [root, custom]) fs.writeFileSync(join(dir, 'assets/game.ts'), '// edit');
    assert.equal(invoke(stop).hookSpecificOutput?.decision, 'block');
    assert.equal(project(stop).continue, false);

    // A package-only edit must not take the unchanged-source shortcut.
    invoke(submit(question));
    project(submit(question));
    for (const dir of [root, custom]) {
        fs.mkdirSync(join(dir, 'node_modules'));
        fs.writeFileSync(join(dir, 'node_modules/fire.js'), 'module.exports = false');
    }
    assert.equal(invoke(stop).hookSpecificOutput?.decision, 'block');
    assert.equal(project(stop).continue, false);

    // Detect SDK selection changes without executing its resolver on prompt submission.
    const sdk = fixture(t);
    fs.mkdirSync(join(sdk, 'workflow'));
    fs.writeFileSync(join(sdk, 'workflow/engine-path.js'), 'throw Error("unexpected SDK execution")');
    env.COCOS_AGENT_SDK = sdk;
    delete env.COCOS_ENGINE_ROOT;
    invoke(submit(question));
    assert.deepEqual(invoke(stop), {});
    for (const change of [
        () => fs.writeFileSync(join(sdk, 'config.local.json'), '{"enginePath":"B"}'),
        () => fs.unlinkSync(join(sdk, 'config.local.json')),
        () => { env.COCOS_ENGINE_STORE = join(sdk, 'store'); },
        () => { env.COCOS_ENGINE_ROOT = join(sdk, 'C'); },
    ]) {
        invoke(submit(question));
        change();
        assert.equal(invoke(stop).hookSpecificOutput?.decision, 'block');
    }

    // A bound plan must reach verification even when the prompt alone would not require a run.
    fs.mkdirSync(join(root, 'settings'));
    fs.writeFileSync(join(root, 'settings/game-agent-playtest.json'), '{"steps":[{"requirement":"跳跃"}]}');
    fs.unlinkSync(join(root, PIN));
    const context = invoke(submit(question)).hookSpecificOutput.additionalContext;
    const request = /playtest bind ([a-f0-9]{32})/.exec(context)[1];
    invoke({}, 'bind', request, '跳跃');
    assert.match(invoke(stop).stopReason, /试玩客户端/);
});

test('preview feedback accepts a current browser run and records it for Stop without a new launch', t => {
    const root = fixture(t);
    pin(root, 'bench-preview.cjs', 'process.exitCode = 2;\n');
    const event = { session_id: 'session', tool_use_id: '1', tool_name: 'run_in_terminal', cwd: root,
        tool_input: { command: 'cocos tools playtest; echo done' } };
    assert.deepEqual(feedback({ ...event, hook_event_name: 'PreToolUse' }, root), {});
    const source = 'd'.repeat(64);
    const post = { ...event, hook_event_name: 'PostToolUse', tool_response: `banner\n${JSON.stringify({ status: 'PASS', exit_code: 0, stage: 'browser', source })}\n` };
    assert.match(feedback(post, root).hookSpecificOutput.additionalContext, /直接用本回执汇报/);
    assert.equal(observedPass(root, 'session', gameFingerprint(root), 1), source.slice(0, 16));
    assert.deepEqual(feedback(post, root), {});
    fs.writeFileSync(join(root, 'assets/new.ts'), '// updated');
    assert.equal(observedPass(root, 'session', gameFingerprint(root), 1), '');
});

test('Stop only accepts the latest started preview, including after a feedback database upgrade', t => {
    const root = fixture(t);
    pin(root, 'bench-preview.cjs', 'process.exitCode = 2;');
    const base = { session_id: 'session', cwd: root };
    const options = { projectPreview: true };
    const submit = () => delivery({ ...base, hook_event_name: 'UserPromptSubmit', prompt: '请试玩当前版本' }, root, options);
    const stop = () => delivery({ ...base, hook_event_name: 'Stop' }, root, options);
    const current = gameFingerprint(root);
    const pass = { status: 'PASS', exit_code: 0, stage: 'browser', source: 'a'.repeat(64) };
    const failed = { ...pass, status: 'FAIL', exit_code: 1, diagnostic: 'input failure' };
    const unknown = { ...failed, status: 'UNVERIFIED', exit_code: 2 };
    const time = Date.now();
    t.mock.method(Date, 'now', () => time); // PreToolUse events can share a timestamp.
    submit();
    const legacy = new DatabaseSync(join(root, 'temp/cocos-preview-feedback.sqlite3'));
    try {
        legacy.exec(`PRAGMA application_id=0x43504642;
            CREATE TABLE calls (session TEXT, call TEXT, opened REAL, terminal TEXT, PRIMARY KEY(session,call));
            CREATE TABLE passes (session TEXT PRIMARY KEY, fingerprint TEXT, client TEXT, opened REAL, source TEXT);`);
        legacy.prepare('INSERT INTO passes VALUES (?,?,?,?,?)').run(base.session_id, current,
            fs.readFileSync(join(root, PIN), 'utf8').trim(), time / 1000, pass.source);
    } finally { legacy.close(); }
    const observed = () => observedPass(root, base.session_id, current, 1);
    assert.equal(observed(), '');
    function begin(id) {
        const event = { ...base, tool_name: 'run_in_terminal', tool_use_id: id, tool_input: { command: 'cocos tools playtest' } };
        feedback({ ...event, hook_event_name: 'PreToolUse' }, root);
        return value => feedback({ ...event, hook_event_name: 'PostToolUse',
            tool_response: typeof value === 'string' ? value : JSON.stringify(value) }, root);
    }
    const first = begin('a');
    begin('b')(failed);
    assert.deepEqual(first(pass), {});
    assert.equal(observed(), '');
    assert.equal(stop().continue, false);

    submit();
    begin('c')(pass);
    assert.equal(observed(), pass.source.slice(0, 16));
    const next = begin('d');
    assert.equal(observed(), '');
    next(unknown);
    assert.equal(observed(), '');
    assert.equal(stop().continue, false);

    submit();
    const late = begin('e');
    const id = '11111111-2222-3333-4444-555555555555';
    begin('f')('Background terminal ' + id);
    assert.deepEqual(late(pass), {});
    assert.equal(observed(), '');
    const poll = { ...base, hook_event_name: 'PostToolUse', tool_name: 'get_terminal_output',
        tool_use_id: 'poll', tool_input: { id }, tool_response: JSON.stringify(pass) };
    assert.match(feedback(poll, root).hookSpecificOutput.additionalContext, /直接用本回执汇报/);
    assert.deepEqual(feedback(poll, root), {});
    assert.match(stop().systemMessage, /项目试玩 PASS/);
    begin('g')('no valid receipt');
    assert.equal(observed(), '');
});

test('a custom client cannot claim that a project edit is a compiler cache change', t => {
    const root = fixture(t);
    pin(root, 'bench-preview.cjs', `
        const { gameFingerprint } = require(${JSON.stringify(require.resolve(`${tools}/scripts/playtest-gate.cjs`))});
        const before = gameFingerprint(process.cwd());
        require('node:fs').writeFileSync('assets/changed.js', 'changed()');
        console.log(JSON.stringify({ status: 'PASS', exit_code: 0, stage: 'browser', source: 'a'.repeat(64),
            execution: 'COMPLETED', build_exit_code: 0, reused: false, compiler_cache: { before, after: gameFingerprint(process.cwd()) } }));
    `);
    const receipt = play(root);
    assert.equal(receipt.status, 'UNVERIFIED');
    assert.match(receipt.diagnostic, /游戏源码发生变化/);
});

test('empty terminal output can only reuse a durable receipt from an unambiguous call', t => {
    const root = fixture(t);
    pin(root, 'bench-preview.cjs', 'process.exitCode = 2;');
    const file = join(root, 'temp/game-agent-web/latest.json');
    fs.mkdirSync(dirname(file), { recursive: true });
    const pass = { status: 'PASS', exit_code: 0, stage: 'browser', source: 'a'.repeat(64) };
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    function open(session, id) {
        const event = { cwd: root, session_id: session, tool_name: 'run_in_terminal', tool_use_id: id,
            tool_input: { command: 'cocos tools playtest' } };
        feedback({ ...event, hook_event_name: 'PreToolUse' }, root);
        return () => {
            fs.writeFileSync(file, JSON.stringify({ result: pass }));
            fs.utimesSync(file, time / 1000 + 1, time / 1000 + 1);
            return feedback({ ...event, hook_event_name: 'PostToolUse', tool_response: '' }, root);
        };
    }
    assert.match(open('a', 'first')().hookSpecificOutput.additionalContext, /直接用本回执汇报/);
    time += 2000;
    open('b', 'pending');
    assert.deepEqual(open('a', 'overlap')(), {});
    assert.equal(observedPass(root, 'a', gameFingerprint(root), 1), '');
});

for (const extension of ['cjs', 'js', 'mjs']) {
    test(`approved ${extension} preview executes its pinned entry and rejects edited bytes`, t => {
        const root = fixture(t);
        const source = 'e'.repeat(64);
        const result = `{ status: 'PASS', exit_code: 0, stage: 'browser', source: '${source}' }`;
        const body = extension === 'mjs' ? `export const report = ${result}; console.log(JSON.stringify(report));\n`
            : `if (require.main === module) console.log(JSON.stringify(${result}));\n`;
        const script = pin(root, `bench-preview.${extension}`, body);
        const receipt = play(root);
        assert.equal(receipt.status, 'PASS', receipt.diagnostic);
        fs.writeFileSync(script, body + '\n');
        assert.match(play(root).diagnostic, /摘要|版本/);
    });
}

function resource(page, url, type, content, { status = 200, ...headers } = {}) {
    page.emit('response', {
        url: () => url, ok: () => true, status: () => status,
        headers: () => headers, allHeaders: async () => headers,
        request: () => ({ method: () => 'GET', resourceType: () => type }),
        body: async () => {
            assert.notEqual(content, undefined, 'Only same-origin static resources should be read');
            return Buffer.from(content);
        },
    });
}

test('both playtests track runtime inputs across controls, including requests without responses', async () => {
    const url = 'http://127.0.0.1:12345/';
    const request = (method, type = 'fetch', address = url + 'rules.json?token=private') =>
        ({ url: () => address, method: () => method, resourceType: () => type });
    for (const [event, value, reason] of [
        ['request', request('GET', 'xhr', 'http://127.0.0.1:54321/game-rules.json'), /跨域/],
        ['request', request('GET', 'eventsource'), /EventSource/],
        ...['POST', 'PUT', 'DELETE', 'HEAD', 'PATCH'].map(method => ['request', request(method), /非 GET/]),
        ['websocket', null, /WebSocket/], ['serviceworker', null, /Service Worker/], ['popup', null, /额外窗口/],
        ['response', { request: () => request('POST'), url: () => url }, /非 GET/],
        ['response', { request: () => request('GET'), url: () => url, fromServiceWorker: () => true }, /Service Worker/],
    ]) {
        const pages = [new EventEmitter(), new EventEmitter()];
        const contexts = pages.map(() => new EventEmitter());
        pages.forEach((page, i) => { page.context = () => contexts[i]; });
        const isLocal = trackLocalBuild(pages, url);
        const finish = trackBuild(pages, url);
        resource(contexts[0], url, 'document', 'index');
        const source = event === 'websocket' || event === 'popup' ? pages[1] : contexts[1];
        source.emit(event, value);
        assert.equal(isLocal(), false);
        await assert.rejects(finish(), err => reason.test(err.message) && !err.message.includes('private'));
        for (const emitter of [...pages, ...contexts]) assert.deepEqual(emitter.eventNames(), []);
    }
});

test('same-context pages share one capture and old network or visual policies cannot prove a pass', async () => {
    const url = 'https://game.test/';
    const context = new EventEmitter();
    const pages = [new EventEmitter(), new EventEmitter()];
    for (const page of pages) page.context = () => context;
    const isLocal = trackLocalBuild(pages, url);
    context.emit('request', { url: () => url + 'game-rules', method: () => 'GET', resourceType: () => 'fetch' });
    context.emit('request', { url: () => 'data:image/png;base64,AAAA' });
    assert.equal(isLocal(), true);
    const finish = trackBuild(pages, url);
    assert.equal(context.listenerCount('request'), 1);
    resource(context, url, 'document', 'index');
    const build = await finish();
    assert.equal(build.complete, true);
    for (const version of [4, 5, 6]) {
        assert.throws(() => verifyBuild(url, { url, build: { ...build, version } }), /缺少完整的预览构建记录/);
    }
});

test('playtest gate withholds a pass for cross-origin gameplay resources', async () => {
    for (const [file, type, mime] of [
        ['input', 'script'], ['level.json', 'xhr'], ['code', 'fetch', 'application/wasm'],
        ['game-rules', 'fetch', 'application/octet-stream'],
    ]) {
        const page = new EventEmitter();
        const finish = trackBuild(page, 'https://game.test/');
        resource(page, 'https://cdn.test/' + file, type, undefined, { 'content-type': mime });
        await assert.rejects(finish(), /跨域/);
    }
});

test('playtest gate ignores generated resources but cannot certify unknown external GETs', async () => {
    const url = 'https://game.test/';
    const page = new EventEmitter();
    const finish = trackBuild(page, url);
    resource(page, 'blob:' + url + 'temporary', 'image');
    resource(page, 'data:image/png;base64,AAAA', 'image');
    await finish();
    for (const type of ['fetch', 'xhr']) {
        const external = trackBuild(page, url);
        resource(page, 'https://cdn.test/game-rules', type, undefined, { 'content-type': 'application/json' });
        await assert.rejects(external(), /跨域/);
    }
});

test('a same-origin fetch without verifiable static identity is never read back as an API', async () => {
    const page = new EventEmitter();
    for (const mime of ['application/octet-stream', 'application/json']) {
        const finish = trackBuild(page, 'https://game.test/');
        resource(page, 'https://game.test/game-rules', 'fetch', undefined, { 'content-type': mime });
        await assert.rejects(finish(), /静态构建资源/);
    }
    const finish = trackBuild(page, 'https://game.test/');
    page.emit('request', { method: () => 'GET', resourceType: () => 'script', url: () => 'https://game.test/never-sent.js' });
    await assert.rejects(finish(), /尚未收到完整响应/);
    assert.equal(page.listenerCount('request'), 0);
});

test('playtest captures execution metadata separately from bytes and ignores transport noise', async () => {
    const url = 'https://game.test/game.js';
    const capture = headers => {
        const page = new EventEmitter();
        const finish = trackBuild(page, url);
        resource(page, url, 'script', 'same', headers);
        return finish();
    };
    const original = { 'content-type': 'text/javascript', 'x-content-type-options': 'nosniff' };
    const first = await capture(original);
    for (const change of [
        { status: 201 }, { 'content-type': 'text/plain' }, { 'content-type': 'text/javascript; charset=utf-8' },
        { 'x-content-type-options': undefined }, { 'content-disposition': 'attachment' },
        { 'content-security-policy': "script-src 'none'" }, { 'cross-origin-embedder-policy': 'require-corp' },
        { 'cross-origin-opener-policy': 'same-origin' }, { 'cross-origin-resource-policy': 'same-origin' },
    ]) {
        const next = await capture({ ...original, ...change });
        assert.deepEqual(next.files, first.files);
        assert.notDeepEqual(next.responses, first.responses, JSON.stringify(change));
    }
    const compressed = await capture({ ...original, vary: 'Accept-Encoding', 'content-encoding': 'gzip',
        date: new Date().toUTCString(), 'set-cookie': 'secret', 'x-request-id': 'id' });
    assert.deepEqual(compressed, first);
    assert.doesNotMatch(JSON.stringify(compressed), /secret|nosniff|javascript/);
    for (const vary of ['*', 'User-Agent', 'Accept-Encoding, Cookie']) {
        await assert.rejects(capture({ ...original, vary }), /Vary/);
    }
});

test('playtest rechecks combined policies and negotiated compression with actual HTTP responses', async t => {
    const policy = ["script-src 'self'", "object-src 'none'"];
    const headers = { 'content-security-policy': policy, 'content-encoding': 'gzip', vary: 'Accept-Encoding' };
    const server = require('node:http').createServer((request, response) => {
        response.writeHead(200, headers);
        response.end(headers['content-encoding'] === 'gzip' ? require('node:zlib').gzipSync('same') : 'same');
    });
    server.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const entry = 'http://127.0.0.1:' + server.address().port + '/';
    const page = new EventEmitter();
    const finish = trackBuild(page, entry);
    resource(page, entry, 'document', 'same', { 'content-security-policy': policy.join(', ') });
    const build = await finish();
    async function check() {
        const child = spawn(process.execPath, [require.resolve(`${tools}/scripts/playtest-build.cjs`)]);
        const closed = once(child, 'close');
        child.stdin.end(JSON.stringify({ entry, files: build.files, responses: build.responses }));
        return (await closed)[0];
    }
    assert.equal(await check(), 0);
    headers['content-security-policy'] = policy[0];
    assert.notEqual(await check(), 0);
    headers['content-security-policy'] = policy;
    headers.vary = 'User-Agent';
    assert.notEqual(await check(), 0);
    headers.vary = 'Accept-Encoding';
    headers['content-encoding'] = 'zstd';
    assert.notEqual(await check(), 0);
});

test('playtest gate checks both pages for conflicting or unverified resources', async () => {
    const url = 'https://game.test/';
    const player = new EventEmitter(), control = new EventEmitter();
    const start = () => {
        const finish = trackBuild([player, control], url);
        resource(player, url + 'game.js', 'script', 'old');
        return finish;
    };
    const changed = start();
    resource(control, url + 'game.js', 'script', 'new');
    await assert.rejects(changed(), /构建发生变化/);
    const headerChange = start();
    resource(control, url + 'game.js', 'script', 'old', { 'x-content-type-options': 'nosniff' });
    await assert.rejects(headerChange(), /构建发生变化/);
    const external = start();
    resource(control, 'https://cdn.test/input.js', 'script');
    await assert.rejects(external(), /跨域/);
    for (const page of [player, control]) assert.equal(page.listenerCount('response'), 0);
});

test('Web snapshots select each template and static file separately and keep explicitly included files', async t => {
    const { copyProject } = require(`${tools}/web-playtest/client.cjs`);
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const put = (name, data) => {
        const file = join(root, 'build-templates', name);
        fs.mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, data);
        return file;
    };
    const mobile = put('web-mobile/index.ejs', 'mobile');
    const style = put('web-mobile/css/style.css', 'body { color: red }');
    put('common/index.js.ejs', '<%- include("../android/index") %>');
    put('common/application.ejs', 'launcher');
    const shared = put('android/index.ejs', 'controls');
    const fallback = put('common/css/style.css', 'body { color: blue }');
    const ignored = [
        put('common/index.ejs', '<%- include(choice) %>'),
        fallback,
        put('old-task/index.ejs', '<%- include(choice) %>'),
    ];
    const original = projectSnapshot(root);
    const shadow = join(fixture(t), 'copy');
    copyProject(root, shadow, original.files, original.rewrites);
    assert.equal(projectSnapshot(shadow, { project: root }).source, original.source);
    const copy = name => join(shadow, 'build-templates', name);
    assert.equal(fs.readFileSync(copy('web-mobile/index.ejs'), 'utf8'), 'mobile');
    assert.equal(fs.readFileSync(copy('web-mobile/css/style.css'), 'utf8'), fs.readFileSync(style, 'utf8'));
    assert.equal(fs.readFileSync(copy('common/application.ejs'), 'utf8'), 'launcher');
    assert.equal(await require('ejs').renderFile(copy('common/index.js.ejs'), {}), 'controls');
    for (const file of ignored) {
        assert(!fs.existsSync(join(shadow, relative(root, file))), file);
        fs.appendFileSync(file, 'changed');
    }
    assert.equal(projectSnapshot(root).source, original.source);
    fs.appendFileSync(shared, 'changed');
    const updated = projectSnapshot(root).source;
    assert.notEqual(updated, original.source);
    fs.unlinkSync(style);
    const inherited = projectSnapshot(root).source;
    assert.notEqual(inherited, updated);
    fs.appendFileSync(fallback, 'body { color: green }');
    assert.notEqual(projectSnapshot(root).source, inherited);
    fs.unlinkSync(mobile);
    assert.throws(() => projectSnapshot(root), { code: 'PLAYTEST_MODULE_INPUT' });
});

test('Web template overrides keep the selected spelling on the current filesystem', t => {
    const { copyProject } = require(`${tools}/web-playtest/client.cjs`);
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const folder = join(root, 'build-templates');
    const shadow = join(fixture(t), 'copy');
    for (const dir of ['common', 'web-mobile']) fs.mkdirSync(join(folder, dir), { recursive: true });
    const fallback = join(folder, 'common/Style.css');
    const selected = join(folder, 'web-mobile/style.css');
    fs.writeFileSync(fallback, 'common');
    fs.writeFileSync(selected, 'mobile');
    const overrides = fs.existsSync(join(folder, 'web-mobile/Style.css'));
    const snapshot = projectSnapshot(root);
    copyProject(root, shadow, snapshot.files, snapshot.rewrites);
    assert.equal(projectSnapshot(shadow, { project: root }).source, snapshot.source);
    assert.deepEqual(fs.readdirSync(join(shadow, 'build-templates/web-mobile')), ['style.css']);
    assert.equal(fs.readFileSync(join(shadow, relative(root, selected)), 'utf8'), 'mobile');
    assert.equal(fs.existsSync(join(shadow, relative(root, fallback))), !overrides);
    fs.appendFileSync(fallback, ' changed');
    assert.equal(projectSnapshot(root).source === snapshot.source, overrides);
    const before = projectSnapshot(root).source;
    fs.appendFileSync(selected, ' changed');
    assert.notEqual(projectSnapshot(root).source, before);
});

test('Web template task, version, entry and EJS references use actual directory entries', async t => {
    const { copyProject } = require(`${tools}/web-playtest/client.cjs`);
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const shadow = join(fixture(t), 'copy');
    const folder = join(root, 'build-templates');
    fs.mkdirSync(join(folder, 'Release'), { recursive: true });
    const folded = fs.existsSync(join(folder, 'release'));
    const templates = { taskName: folded ? 'release' : 'Release' };
    const entry = join(folder, 'Release', folded ? 'Index.EJS' : 'index.ejs');
    const version = join(folder, folded ? 'Templates-Version.json' : 'templates-version.json');
    const partial = join(root, 'Shared', folded ? 'Text.ejs' : 'text.ejs');
    fs.mkdirSync(dirname(partial));
    fs.writeFileSync(partial, 'active');
    fs.writeFileSync(version, '{}');
    fs.writeFileSync(entry, '<% include ../../Shared/text.ejs %><%- include("../../Shared/text") %>');
    const snapshot = projectSnapshot(root, { templates });
    for (const file of [entry, version, partial]) assert(snapshot.files.includes(relative(root, file)), file);
    copyProject(root, shadow, snapshot.files, snapshot.rewrites);
    assert.equal(projectSnapshot(shadow, { project: root, templates }).source, snapshot.source);
    assert.equal(await require('ejs').renderFile(join(shadow, 'build-templates', templates.taskName, 'index.ejs'), {}), 'activeactive');
    fs.writeFileSync(partial, 'changed');
    assert.notEqual(projectSnapshot(root, { templates }).source, snapshot.source);
});

test('Web template paths reject links before resolving directory or include spelling', t => {
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const folder = join(root, 'build-templates');
    const shared = join(root, 'shared');
    fs.mkdirSync(join(shared, 'nested'), { recursive: true });
    fs.mkdirSync(join(folder, 'web-mobile'), { recursive: true });
    fs.writeFileSync(join(shared, 'nested/partial.ejs'), 'content');
    const link = join(folder, 'alias');
    fs.symlinkSync(shared, link, process.platform === 'win32' ? 'junction' : 'dir');
    for (const taskName of ['alias', 'alias/nested']) {
        assert.throws(() => projectSnapshot(root, { templates: { taskName } }), /链接/);
    }
    const entry = join(folder, 'web-mobile/index.ejs');
    fs.writeFileSync(entry, '<%- include("../alias/nested/partial") %>');
    assert.throws(() => projectSnapshot(root), /链接/);
    if (process.platform !== 'win32') {
        fs.writeFileSync(entry, 'valid');
        fs.symlinkSync(join(root, 'package.json'), join(folder, 'templates-version.json'));
        assert.throws(() => projectSnapshot(root), /链接/);
    }
});

test('Web task labels only select existing template directories inside build-templates', t => {
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const snapshot = taskName => projectSnapshot(root, { templates: { taskName } });
    const folder = join(root, 'build-templates');
    const platform = join(folder, 'web-mobile');
    for (const taskName of ['..', '../assets']) assert.throws(() => snapshot(taskName), { code: 'PLAYTEST_MODULE_INPUT' });
    fs.mkdirSync(platform, { recursive: true });
    fs.writeFileSync(join(platform, 'index.ejs'), 'mobile');
    for (const invalid of ['..', '../../', '../assets', 'bad\0task', 42]) {
        assert.throws(() => snapshot(invalid), { code: 'PLAYTEST_MODULE_INPUT' });
    }
    const label = process.platform === 'win32' ? 'Review//Web' : 'Release: Web';
    const original = snapshot(label);
    const selected = join(folder, label);
    fs.mkdirSync(selected, { recursive: true });
    fs.writeFileSync(join(selected, 'index.ejs'), 'custom');
    const current = snapshot(label);
    assert.notEqual(current.source, original.source);
    fs.appendFileSync(join(platform, 'index.ejs'), 'changed');
    assert.equal(snapshot(label).source, current.source);
});

test('only unmodified built-in EJS paths can bypass static include checks', t => {
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const dir = join(root, 'build-templates/web-mobile');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(join(root, 'shared'));
    fs.writeFileSync(join(root, 'shared/controls.ejs'), 'controls');
    for (const [file, name] of [['index.ejs', 'cocosTemplate'], ['application.ejs', 'versionCheckTemplate']]) {
        const entry = join(dir, file);
        const call = `<%- include(${name}, {}) %>`;
        fs.writeFileSync(entry, call);
        assert.doesNotThrow(() => projectSnapshot(root));
        for (const change of [
            `${name} = "../../shared/controls";`,
            `locals.${name} = "../../shared/controls";`,
            `const data = locals; data.${name} = "../../shared/controls";`,
            `Object.assign(locals, { ${name}: "../../shared/controls" });`,
        ]) {
            fs.writeFileSync(entry, '<% ' + change + ' %>' + call);
            assert.throws(() => projectSnapshot(root), { code: 'PLAYTEST_MODULE_INPUT' });
        }
        fs.writeFileSync(join(root, 'shared/outer.ejs'), call);
        fs.writeFileSync(entry, '<%- include("../../shared/outer", {title:"hello"}) %>');
        assert.doesNotThrow(() => projectSnapshot(root));
        fs.appendFileSync(entry, `<%- include("../../shared/outer", { ${name}: choice }) %>`);
        assert.throws(() => projectSnapshot(root), { code: 'PLAYTEST_MODULE_INPUT' });
        fs.unlinkSync(entry);
    }
});

test('Web templates resolve mixed legacy and runtime includes from the same files as EJS', async t => {
    const { copyProject } = require(`${tools}/web-playtest/client.cjs`);
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const shadow = join(fixture(t), 'copy');
    function put(name, text) {
        const file = join(root, name);
        fs.mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        return file;
    }
    const index = 'build-templates/web-mobile/index.ejs';
    put(index, '<% include ../../shared/controls.ejs %>');
    put('shared/controls.ejs', '<%- include("../shared/rule") %>');
    const unused = put('shared/rule.ejs', 'unused');
    const active = put('build-templates/shared/rule.ejs', 'enabled');
    const render = dir => require('ejs').renderFile(join(dir, index), {});
    const original = projectSnapshot(root);
    copyProject(root, shadow, original.files, original.rewrites);
    assert.equal(await render(root), 'enabled');
    assert.equal(await render(shadow), 'enabled');
    assert.equal(projectSnapshot(shadow, { project: root }).source, original.source);
    assert.equal(fs.existsSync(join(shadow, 'shared/rule.ejs')), false);
    fs.appendFileSync(unused, ' changed');
    assert.equal(projectSnapshot(root).source, original.source);
    fs.writeFileSync(active, 'disabled');
    assert.equal(await render(root), 'disabled');
    assert.notEqual(projectSnapshot(root).source, original.source);
});

test('Web snapshots preserve template metadata when no entry overrides the engine', t => {
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const { copyProject } = require(`${tools}/web-playtest/client.cjs`);
    const root = fixture(t);
    const shadow = join(fixture(t), 'copy');
    fs.mkdirSync(join(root, 'build-templates/web-mobile'), { recursive: true });
    fs.writeFileSync(join(root, 'build-templates/templates-version.json'), '{}');
    const original = projectSnapshot(root);
    copyProject(root, shadow, original.files, original.rewrites);
    assert.equal(projectSnapshot(shadow, { project: root }).source, original.source);
});

test('Web template includes belong to the same snapshot, copy and proof without executing the template', async t => {
    const { copyProject } = require(`${tools}/web-playtest/client.cjs`);
    const { projectSnapshot } = require(`${tools}/scripts/project-files.cjs`);
    const root = fixture(t);
    const shadow = join(fixture(t), 'copy');
    const template = join(root, 'build-templates/web-mobile/index.ejs');
    const shared = join(root, 'shared');
    const controls = join(shared, 'controls.ejs');
    fs.mkdirSync(dirname(template), { recursive: true });
    fs.mkdirSync(shared);
    fs.writeFileSync(template, '<%# include("missing") %><% const opts = {include: true}; if (opts.include) { %>'
        + '<%- include("../../shared/outer") %><% } %>');
    fs.writeFileSync(join(shared, 'outer.ejs'), '<% include controls.ejs %>');
    fs.writeFileSync(controls, 'enabled');
    fs.writeFileSync(join(shared, 'unrelated.ejs'), 'unrelated');
    const original = projectSnapshot(root);
    copyProject(root, shadow, original.files, original.rewrites);
    assert.equal(projectSnapshot(shadow, { project: root }).source, original.source);
    assert.equal(fs.existsSync(join(shadow, 'shared/unrelated.ejs')), false);
    const render = dir => require('ejs').renderFile(join(dir, 'build-templates/web-mobile/index.ejs'), {});
    assert.equal(await render(root), 'enabled');
    assert.equal(await render(shadow), 'enabled');
    const midBuild = beginBuild(root);
    const dest = join(root, 'build');
    fs.mkdirSync(dest);
    fs.writeFileSync(join(dest, 'index.html'), await render(root));
    fs.writeFileSync(controls, 'disabled');
    assert.notEqual(projectSnapshot(root).source, original.source);
    assert.throws(() => midBuild(dest), /输入已改变/);
    fs.writeFileSync(controls, 'enabled');
    const next = beginBuild(root);
    next(dest);
    const previous = deliveryFingerprint(root);
    fs.writeFileSync(controls, 'disabled');
    assert.notEqual(deliveryFingerprint(root), previous);
    fs.writeFileSync(controls, '<% throw Error("not executed") %>');
    assert.doesNotThrow(() => projectSnapshot(root));
    fs.writeFileSync(template, '<% const cocosTemplate = getTemplate(); %><%- include(cocosTemplate) %>');
    assert.throws(() => projectSnapshot(root), { code: 'PLAYTEST_MODULE_INPUT' });
    for (const include of ['choice', '"../../../external"', '"missing"', 'getTemplate()']) {
        fs.writeFileSync(template, '<%- include(' + include + ') %>');
        assert.throws(() => projectSnapshot(root), { code: 'PLAYTEST_MODULE_INPUT' });
    }
});

async function gateFixture(t) {
    const workspace = fixture(t);
    const root = join(workspace, 'game');
    fs.mkdirSync(join(root, 'assets'), { recursive: true });
    fs.writeFileSync(join(root, 'package.json'), '{}');
    const gate = join(root, 'playtest-gate.cjs');
    for (const file of ['playtest-gate.cjs', 'project-files.cjs', 'engine-selection.cjs', 'playtest-inputs.cjs', 'playtest-modules.cjs', 'playtest-templates.cjs', 'playtest-build.cjs']) {
        fs.copyFileSync(require.resolve(`${tools}/scripts/${file}`), join(root, file));
    }
    const build = join(root, 'build/web');
    fs.mkdirSync(build, { recursive: true });
    const entry = '<script src="/game.js"></script>';
    const rebuild = (toolchain, buildConfig) => {
        const finishBuild = beginBuild(root, toolchain, buildConfig);
        fs.writeFileSync(join(build, 'index.html'), entry);
        fs.writeFileSync(join(build, 'game.js'), 'game()');
        finishBuild('project://build/web');
    };
    rebuild();
    const server = spawn(process.execPath, [require.resolve(`${tools}/scripts/serve-web.cjs`), '--dir', build, '--port', '0']);
    const closed = once(server, 'close');
    t.after(async () => { server.kill(); await closed; });
    const [banner] = await Promise.race([once(server.stdout, 'data'), closed]);
    const url = new URL(String(banner).trim()).href;
    const page = new EventEmitter();
    const finish = trackBuild(page, url);
    resource(page, url, 'document', entry, { 'content-type': 'text/html; charset=utf-8', 'x-cocos-static': '1' });
    resource(page, url + 'game.js', 'script', 'game()', { 'content-type': 'text/javascript; charset=utf-8', 'x-cocos-static': '1' });
    const run = join(root, 'fixture-report');
    fs.mkdirSync(run, { recursive: true });
    const names = ['ready', 'move', 'jump', 'fire'];
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40)]);
    for (const name of names) fs.writeFileSync(join(run, `${name}.png`), png);
    const report = join(run, 'report.json');
    fs.writeFileSync(report, JSON.stringify({ schemaVersion: 1, status: 'PASS', errors: [], inputs: ['click'], url,
        build: await finish(),
        checks: ['visual', 'move', 'jump', 'fire'].map(id => ({ id, status: 'PASS',
            control: id === 'visual' ? undefined : { before: { x: 0 }, after: { x: 0 }, samples: 3, matched: false } })),
        artifacts: Object.fromEntries(names.map(name => [name, `${name}.png`])),
    }));
    fs.writeFileSync(join(root, 'playtest-web.cjs'), `
        const fs = require('node:fs');
        const { spawnSync } = require('node:child_process');
        const { status } = require('./playtest-gate.cjs');
        const config = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
        if (status(process.cwd()).report) throw new Error('a pending attempt cannot pass');
        if (config.fail) process.exit(1);
        if (config.edit) fs.writeFileSync(process.argv[3], JSON.stringify({ url: config.url }));
        if (config.editDependency) fs.writeFileSync('node_modules/rules.js', 'module.exports = false;');
        if (config.editBuildConfig) fs.writeFileSync(config.editBuildConfig, '{"startScene":"B"}');
        if (config.rebuild) require('./playtest-gate.cjs').beginBuild(process.cwd())('project://build/web');
        if (config.overlap) {
            const newer = spawnSync(process.execPath, ['playtest-gate.cjs', 'run', '--config', 'fail.json']);
            if (newer.status !== 1) throw new Error('expected a failed nested attempt');
        }
        fs.cpSync('fixture-report', process.argv[5], { recursive: true });
    `);
    fs.writeFileSync(join(root, 'pass.json'), JSON.stringify({ url }));
    fs.writeFileSync(join(root, 'fail.json'), '{"fail":true}');
    fs.writeFileSync(join(root, 'edit.json'), JSON.stringify({ url, edit: true }));
    fs.writeFileSync(join(root, 'overlap.json'), JSON.stringify({ url, overlap: true }));
    const invoke = (...args) => spawnSync(process.execPath, [gate, ...args], { cwd: root, encoding: 'utf8' });
    const pass = () => {
        const result = invoke('run', '--config', 'pass.json');
        assert.equal(result.status, 0, result.stderr + result.stdout);
        assert.match(result.stdout, /^PASS /);
        const current = status(root);
        assert.ok(current.report, current.error);
        return current.report;
    };
    return { root, workspace, invoke, pass, url, build, rebuild };
}

test('gate requires matching source and actual served bytes from a successful build', async t => {
    const { root, build, pass, invoke } = await gateFixture(t);
    pass();
    const finish = beginBuild(root);
    assert.match(status(root).error, /构建记录/);
    fs.writeFileSync(join(root, 'assets/Input.ts'), 'export const fire = false;');
    assert.throws(() => finish(build), /输入已改变/);
    assert.equal(invoke('run', '--config', 'pass.json').status, 1);
    const otherOutput = join(root, 'build/other');
    fs.mkdirSync(otherOutput);
    const publish = beginBuild(root);
    fs.copyFileSync(join(build, 'index.html'), join(otherOutput, 'index.html'));
    fs.writeFileSync(join(otherOutput, 'game.js'), 'updated()');
    publish(otherOutput);
    const mismatch = invoke('run', '--config', 'pass.json');
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stdout, /UNVERIFIED.*构建不一致/);
    assert(!status(root).report);
});

test('local and hoisted imports invalidate the proof, Stop baseline and old served output', async t => {
    const { root, workspace, rebuild, invoke, pass } = await gateFixture(t);
    for (const base of [workspace, root]) {
        const pkg = join(base, 'node_modules', base === root ? 'input' : 'rules');
        fs.mkdirSync(pkg, { recursive: true });
        const file = join(pkg, 'index.js');
        fs.writeFileSync(file, 'module.exports = 1;');
        rebuild();
        pass();
        const before = deliveryFingerprint(root);
        const event = { cwd: root, session_id: base, prompt: '更新依赖' };
        assert.deepEqual(delivery({ ...event, hook_event_name: 'UserPromptSubmit' }, root), {});
        const stamp = fs.statSync(file);
        fs.writeFileSync(file, 'module.exports = 0;');
        fs.utimesSync(file, stamp.atime, stamp.mtime);
        assert.notEqual(deliveryFingerprint(root), before);
        assert.match(status(root).error, /依赖/);
        assert.equal(delivery({ ...event, hook_event_name: 'Stop' }, root).hookSpecificOutput?.decision, 'block');
        const stale = invoke('run', '--config', 'pass.json');
        assert.equal(stale.status, 1);
        assert.match(stale.stdout, /^UNVERIFIED.*依赖/);
    }
});

test('standalone proof tracks the exact supplied build config through build, replay and Stop', async t => {
    const { workspace, root, build, pass, invoke, rebuild, url } = await gateFixture(t);
    const file = join(workspace, 'external build.json');
    const original = Buffer.from('\uFEFF{"startScene":"A"}\r\n');
    const supplied = { path: file, sha256: createHash('sha256').update(original).digest('hex') };
    fs.writeFileSync(file, original);
    rebuild(null, supplied);
    pass();
    const baseline = deliveryFingerprint(root);
    const mtime = fs.statSync(file).mtime;
    fs.writeFileSync(file, original.toString().replace('"A"', '"B"'));
    fs.utimesSync(file, mtime, mtime);
    assert.match(status(root).error, /build-config/);
    assert.notEqual(deliveryFingerprint(root), baseline);
    assert.match(invoke('run', '--config', 'pass.json').stdout, /^UNVERIFIED.*build-config/);
    // The CLI consumed A, but the file changed during import, before beginBuild.
    assert.throws(() => beginBuild(root, null, supplied), /build-config/);
    fs.writeFileSync(file, original);
    const finish = beginBuild(root, null, supplied);
    fs.appendFileSync(file, ' ');
    assert.throws(() => finish(build), /build-config/);
    fs.writeFileSync(file, original);
    rebuild(null, supplied);
    fs.writeFileSync(join(root, 'race.json'), JSON.stringify({ url, editBuildConfig: file }));
    assert.match(invoke('run', '--config', 'race.json').stdout, /^UNVERIFIED.*build-config/);
    assert(!status(root).report);
    fs.writeFileSync(file, original);
    pass();
    fs.unlinkSync(file);
    assert.match(status(root).error, /build-config/);
    assert.match(invoke('run', '--config', 'pass.json').stdout, /^UNVERIFIED.*build-config/);
});

test('a proof is valid only for one completed build with stable dependencies', async t => {
    const { root, build, rebuild, pass, invoke, url } = await gateFixture(t);
    fs.mkdirSync(join(root, 'node_modules'));
    const file = join(root, 'node_modules/rules.js');
    const finish = beginBuild(root);
    fs.writeFileSync(file, 'module.exports = true;');
    assert.throws(() => finish(build), /输入已改变/);
    rebuild();
    pass();
    rebuild();
    assert.match(status(root).error, /构建记录已更新/);
    for (const action of ['editDependency', 'rebuild']) {
        rebuild();
        fs.writeFileSync(join(root, 'race.json'), JSON.stringify({ url, [action]: true }));
        const result = invoke('run', '--config', 'race.json');
        assert.equal(result.status, 1);
        assert.match(result.stdout, /^UNVERIFIED/);
        assert(!status(root).report);
    }
    fs.renameSync(join(root, '.cocos-agent/playtests/standalone-build-v5.json'),
        join(root, '.cocos-agent/playtests/standalone-build-v4.json'));
    assert.match(invoke('run', '--config', 'pass.json').stdout, /^UNVERIFIED.*构建记录/);
});

test('standalone proof checks actual SDK roots, their workspace and unreadable dependency links', async t => {
    const { root, workspace, rebuild, pass, invoke } = await gateFixture(t);
    const sdk = join(workspace, 'external/sdk');
    const engine = join(workspace, 'engine');
    const dep = join(workspace, 'external/node_modules/helper');
    for (const dir of [sdk, engine, dep]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(join(dir, 'package.json'), '{}');
    }
    for (const dir of [sdk, engine, dep]) {
        rebuild({ sdk, engine, compileEngine: engine, splashFiles: [] });
        pass();
        assert.equal(invoke('status', '--engine-path', engine).status, 0);
        assert.match(invoke('status', '--engine-path', sdk).stdout, /--engine-path/);
        fs.writeFileSync(join(dir, 'index.js'), 'changed()');
        assert.match(status(root).error, /SDK/);
    }
    rebuild({ sdk, engine, compileEngine: engine, splashFiles: [] });
    assert.match(invoke('run', '--config', 'pass.json', '--engine-path', sdk).stdout, /^UNVERIFIED.*--engine-path/);
    const target = join(workspace, 'removed');
    fs.mkdirSync(target);
    fs.symlinkSync(target, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.rmdirSync(target);
    assert.throws(() => beginBuild(root), /无法核对/);
    assert.match(invoke('run', '--config', 'pass.json').stdout, /^UNVERIFIED/);
});

test('import, compilation, shared packages and external Web inputs all invalidate the same proof', async t => {
    const { workspace, root, build, pass, invoke, rebuild, url } = await gateFixture(t);
    const sdk = join(workspace, 'sdk');
    const engine = join(sdk, 'engine A');
    const compileEngine = join(workspace, 'compiler/engine B');
    const extensions = join(workspace, 'builtins');
    const helper = join(workspace, 'compiler/node_modules/helper');
    for (const dir of [sdk, engine, compileEngine, extensions, helper]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(join(dir, 'package.json'), '{}');
    }
    const logo = join(workspace, 'custom logo.png');
    const template = join(compileEngine, 'template.ejs');
    const inputs = { sdk, engine, compileEngine, extensions, splashFiles: [logo] };
    const files = [join(engine, 'import.js'), template, join(helper, 'index.js'), join(extensions, 'builder.js'), logo];
    for (const file of files) fs.writeFileSync(file, 'original');
    for (const file of files) {
        rebuild(inputs);
        pass();
        const baseline = deliveryFingerprint(root);
        const stamp = fs.statSync(file);
        fs.writeFileSync(file, 'modified');
        fs.utimesSync(file, stamp.atime, stamp.mtime);
        assert.notEqual(deliveryFingerprint(root), baseline, file);
        assert.match(status(root).error, /SDK/, file);
        assert.match(invoke('run', '--config', 'pass.json').stdout, /^UNVERIFIED/, file);
    }
    const finish = beginBuild(root, inputs);
    fs.appendFileSync(template, 'changed during build');
    assert.throws(() => finish(build), /输入已改变/);
    rebuild(inputs);
    fs.writeFileSync(join(root, 'race.json'), JSON.stringify({ url, editBuildConfig: template }));
    assert.match(invoke('run', '--config', 'race.json').stdout, /^UNVERIFIED.*SDK/);
    assert(!status(root).report);
    rebuild(inputs);
    pass();
    fs.unlinkSync(logo);
    assert.match(status(root).error, /启动图/);
});

test('a cold compilation may create its cache, but later cache edits invalidate the proof', async t => {
    const { workspace, root, build, pass } = await gateFixture(t);
    const engine = join(workspace, 'engine');
    const temp = join(engine, 'bin/temp');
    const input = { sdk: engine, engine, compileEngine: engine, splashFiles: [] };
    fs.mkdirSync(engine);
    fs.writeFileSync(join(engine, 'package.json'), '{}');
    assert.throws(() => beginBuild(root, { sdk: engine, engine }), /引擎目录/);
    const finish = beginBuild(root, input);
    const key = 'a'.repeat(32);
    fs.mkdirSync(join(temp, key), { recursive: true });
    fs.mkdirSync(join(temp, key + '.meta'));
    for (const name of ['engine-cache.json', key + '.watch-files.json', key + '.meta/meta.json', key + '/cc.js']) {
        fs.writeFileSync(join(temp, name), '{}');
    }
    finish(build);
    pass();
    fs.appendFileSync(join(temp, key, 'cc.js'), 'changed()');
    assert.match(status(root).error, /SDK/);
    for (const name of ['logic.js', 'b'.repeat(32), 'c'.repeat(32) + '.meta', '../logic.js']) {
        const other = beginBuild(root, input);
        fs.writeFileSync(join(temp, name), 'not a compiler output');
        assert.throws(() => other(build), /输入已改变/, name);
    }
    const other = beginBuild(root, input);
    fs.mkdirSync(join(temp, 'd'.repeat(32) + '.watch-files.json'));
    assert.throws(() => other(build), /输入已改变/);
});

test('engine aliases are scanned once but both lookup paths remain live', async t => {
    const { workspace, root, rebuild, pass } = await gateFixture(t);
    const sdk = join(workspace, 'sdk');
    const a = join(workspace, 'engine A');
    const b = join(workspace, 'engine B');
    const alias = join(workspace, 'current');
    const link = target => fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const dir of [sdk, a, b]) {
        fs.mkdirSync(dir);
        fs.writeFileSync(join(dir, 'package.json'), '{}');
    }
    for (const key of ['engine', 'compileEngine']) {
        link(a);
        const inputs = { sdk, engine: a, compileEngine: a, splashFiles: [], [key]: alias };
        const reads = t.mock.method(fs, 'readdirSync');
        try {
            gameFingerprint(root, inputs);
            assert.equal(reads.mock.calls.filter(call => call.arguments[0] === a).length, 1);
        } finally { reads.mock.restore(); }
        rebuild(inputs);
        pass();
        fs.unlinkSync(alias);
        link(b);
        assert.match(status(root).error, /SDK/);
        fs.unlinkSync(alias);
    }
});

test('linked node_modules includes dependencies hoisted above its real directory', async t => {
    const { workspace, root, rebuild, pass } = await gateFixture(t);
    const modules = join(workspace, 'shared/workspace/node_modules');
    const hoisted = join(workspace, 'shared/node_modules/rules');
    fs.mkdirSync(modules, { recursive: true });
    fs.mkdirSync(hoisted, { recursive: true });
    fs.symlinkSync(modules, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const file = join(hoisted, 'index.js');
    fs.writeFileSync(file, 'module.exports = true');
    assert.equal(require.resolve('rules', { paths: [modules] }), file);
    const { scanBuildInputs } = require(`${tools}/scripts/playtest-inputs.cjs`);
    const before = scanBuildInputs(root);
    assert.ok(before.reusable);
    rebuild();
    pass();
    fs.writeFileSync(file, 'module.exports = false');
    assert.notEqual(scanBuildInputs(root).digest, before.digest);
    assert.match(status(root).error, /依赖/);
});

test('playtest gate rejects legacy, incomplete and mismatched response fingerprints', async t => {
    const { root, pass } = await gateFixture(t);
    const report = pass();
    const data = JSON.parse(fs.readFileSync(report));
    const receipt = join(dirname(report), 'receipt.json');
    const stored = JSON.parse(fs.readFileSync(receipt));
    // Keep the receipt and report consistent to exercise the actual response check.
    for (const change of [
        { version: undefined }, { version: 3, responses: undefined }, { responses: undefined },
        { responses: { '/': data.build.responses['/'] } },
        { responses: { ...data.build.responses, '/game.js': '0'.repeat(64) } },
    ]) {
        fs.writeFileSync(report, JSON.stringify({ ...data, build: { ...data.build, ...change } }));
        stored.evidence['report.json'] = createHash('sha256').update(fs.readFileSync(report)).digest('hex');
        fs.writeFileSync(receipt, JSON.stringify(stored));
        assert.match(status(root).error, /构建.*重新试玩/);
    }
});

test('playtest gate requires a negative control for each action', async t => {
    const { root, invoke } = await gateFixture(t);
    const file = join(root, 'fixture-report/report.json');
    const sample = JSON.parse(fs.readFileSync(file));
    for (const check of sample.checks.slice(1)) {
        const previous = check.control;
        check.control = check.id === 'fire' ? { ...previous, matched: true } : undefined;
        fs.writeFileSync(file, JSON.stringify(sample));
        const result = invoke('run', '--config', 'pass.json');
        assert.equal(result.status, 1);
        assert.match(result.stderr, /无输入对照/);
        assert.ok(!status(root).report);
        check.control = previous;
    }
});

test('playtest gate requires independent screenshots and rejects changed assets and evidence', async t => {
    const { root, pass } = await gateFixture(t);
    const report = pass();
    const image = join(dirname(report), 'ready.png');
    const original = fs.readFileSync(image);
    fs.appendFileSync(image, 'changed');
    assert.match(status(root).error, /证据/);
    fs.writeFileSync(image, original);
    fs.writeFileSync(join(root, 'assets/change.ts'), '// game edit');
    assert.match(status(root).error, /源码/);
});

test('playtest gate rejects a replaced build at the same URL even with unchanged HTML', async t => {
    const { root, build, invoke, pass } = await gateFixture(t);
    const report = pass();
    const event = { cwd: root, session_id: 'changed-build', prompt: '验收游戏' };
    assert.ok(!delivery({ ...event, hook_event_name: 'UserPromptSubmit' }, root).decision);
    fs.writeFileSync(join(build, 'game.js'), 'fail()');
    assert.equal(invoke('status').status, 1);
    assert.match(status(root).error, /构建内容已改变/);
    assert.equal(delivery({ ...event, hook_event_name: 'Stop' }, root).hookSpecificOutput?.decision, 'block');
    fs.writeFileSync(join(build, 'game.js'), 'game()');
    assert.equal(status(root).report, report);
    assert.deepEqual(delivery({ ...event, hook_event_name: 'Stop' }, root), {});
    fs.unlinkSync(join(build, 'index.html'));
    assert.equal(invoke('status').status, 1);
    assert.match(status(root).error, /无法复核/);
});

test('playtest gate invalidates a pass when the root Engine SDK or preview config changes', async t => {
    const { root, invoke, pass, url, rebuild } = await gateFixture(t);
    const sdk = join(root, 'cocos.config.json');
    fs.writeFileSync(sdk, '{"engineSdk":{"path":"engine-a"}}');
    const source = gameFingerprint(root);
    rebuild();
    pass();
    fs.writeFileSync(sdk, '{"engineSdk":{"path":"engine-b"}}');
    assert.notEqual(gameFingerprint(root), source);
    assert.equal(invoke('status').status, 1);
    const stale = invoke('run', '--config', 'pass.json');
    assert.equal(stale.status, 1);
    assert.match(stale.stdout, /UNVERIFIED.*构建记录/);
    const records = join(root, '.cocos-agent/playtests');
    const { run } = JSON.parse(fs.readFileSync(join(records, 'latest.json'), 'utf8'));
    assert(!fs.existsSync(join(records, run, 'report.json')), 'stale builds should be rejected before starting a browser');
    rebuild();
    pass();
    fs.copyFileSync(join(root, 'pass.json'), join(root, 'other.json'));
    assert.equal(invoke('status', '--config', 'pass.json').status, 0);
    assert.equal(invoke('status', '--config', 'other.json').status, 1);
    const event = { cwd: root, session_id: 'config-only' };
    assert.deepEqual(delivery({ ...event, hook_event_name: 'UserPromptSubmit' }, root), {});
    fs.writeFileSync(join(root, 'pass.json'), JSON.stringify({ url, idleMs: 200 }));
    assert.equal(invoke('status').status, 1);
    assert.equal(delivery({ ...event, hook_event_name: 'Stop' }, root).hookSpecificOutput?.decision, 'block');
    pass();
    assert.deepEqual(delivery({ ...event, hook_event_name: 'Stop' }, root), {});
});

test('playtest gate reports the latest attempt even on failure, setup errors or overlapping runs', async t => {
    const { root, invoke, pass } = await gateFixture(t);
    for (const config of ['fail.json', 'missing.json', undefined, 'edit.json', 'overlap.json']) {
        const event = { cwd: root, session_id: config || 'no-config' };
        pass();
        assert.deepEqual(delivery({ ...event, hook_event_name: 'UserPromptSubmit' }, root), {});
        const rerun = config ? invoke('run', '--config', config) : invoke('run');
        assert.equal(rerun.status, 1, rerun.stderr + rerun.stdout);
        if (config === 'edit.json') assert.match(rerun.stderr, /试玩中/);
        if (config === 'overlap.json') assert.match(rerun.stderr, /新的试玩/);
        const check = invoke('status');
        assert.equal(check.status, 1, check.stdout);
        assert.match(check.stdout, /^NEEDS_PLAYTEST/);
        assert.equal(delivery({ ...event, hook_event_name: 'Stop' }, root).hookSpecificOutput?.decision, 'block');
    }
    const discussion = { cwd: root, session_id: 'discussion' };
    assert.deepEqual(delivery({ ...discussion, hook_event_name: 'UserPromptSubmit' }, root), {});
    assert.deepEqual(delivery({ ...discussion, hook_event_name: 'Stop' }, root), {});
});

test('loopback preview serves the player page and rejects paths outside its build', async t => {
    const root = fixture(t);
    const build = join(root, 'out');
    fs.mkdirSync(build);
    fs.writeFileSync(join(build, 'index.html'), 'game');
    fs.writeFileSync(join(root, 'private.txt'), 'outside');
    const server = serveFiles(build);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}`;
    assert.equal(await (await fetch(url)).text(), 'game');
    assert.equal((await fetch(`${url}/favicon.ico`)).status, 204);
    assert.equal((await fetch(`${url}/%2e%2e%2fprivate.txt`)).status, 404);
});

test('playtest failure guidance resolves variants/text references in text mode across mismatch, conflict and missing local docs', t => {
    const { guidance } = require(join(__dirname, '../static/game-tools/cocos-game-development/hooks/pink-project-preview.cjs'));
    const root = fixture(t);
    fs.mkdirSync(join(root, 'settings'), { recursive: true });
    fs.writeFileSync(join(root, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
    const localCli = join(root, 'docs/game-agent/cocos-game-development/references/cli.md');
    fs.mkdirSync(join(root, 'docs/game-agent/cocos-game-development/references'), { recursive: true });
    fs.writeFileSync(localCli, '# JSON cli\n\n## 把游戏脚本绑定到真实场景对象\nUse scene-query-node\n');
    fs.mkdirSync(join(root, '.cocos-agent'), { recursive: true });
    // (a) Un-upgraded JSON receipt in text project -> must resolve distribution variants/text/references/cli.md.
    fs.writeFileSync(join(root, '.cocos-agent/agent-release.json'), JSON.stringify({
        format: 1, version: '0.2.0', digest: 'a'.repeat(64), pinkDocs: true, web: true, sceneFormat: 'json',
    }));
    const mismatch = guidance(root, 'missing script on Canvas');
    assert.match(mismatch.knowledge, /variants[\\/]text[\\/]references[\\/]cli\.md/);
    // (b) Upgraded text receipt with cli.md in formatConflicts -> must still skip stale local JSON cli.md.
    fs.writeFileSync(join(root, '.cocos-agent/agent-release.json'), JSON.stringify({
        format: 1, version: '0.2.0', digest: 'a'.repeat(64), pinkDocs: true, web: true, sceneFormat: 'text',
        formatConflicts: [{ file: 'docs/game-agent/cocos-game-development/references/cli.md', hash: 'b'.repeat(64), format: 'json' }],
    }));
    const conflict = guidance(root, 'missing script on Canvas');
    assert.match(conflict.knowledge, /variants[\\/]text[\\/]references[\\/]cli\.md/);
    // (c) Deleted local cli.md -> must fall back to variants/text/references/cli.md.
    fs.unlinkSync(localCli);
    fs.writeFileSync(join(root, '.cocos-agent/agent-release.json'), JSON.stringify({
        format: 1, version: '0.2.0', digest: 'a'.repeat(64), pinkDocs: true, web: true, sceneFormat: 'text',
    }));
    const missing = guidance(root, 'missing script on Canvas');
    assert.match(missing.knowledge, /variants[\\/]text[\\/]references[\\/]cli\.md/);
});

test('leftover managed bench-preview does not hijack custom --use-project-preview and text mode rejects .scene-only launcher', t => {
    const { assertManagedProtocol, projectClient, MANAGED_CLIENT } = require(join(__dirname, '../static/game-tools/cocos-game-development/hooks/pink-project-preview.cjs'));
    const root = fixture(t);
    const managed = join(root, MANAGED_CLIENT);
    fs.mkdirSync(join(root, 'tools/cocos-game-development/web-playtest'), { recursive: true });
    fs.writeFileSync(managed, '// cocos-engine-host-v2\n// assets/*.scene only\n');
    const custom = join(root, 'bench-preview.cjs');
    fs.writeFileSync(custom, '// custom preview\n');
    // Leftover managed file without web-install.json or web-request.cjs must not shadow custom bench-preview.cjs.
    assert.equal(projectClient(root), custom);
    // In JSON mode, cocos-engine-host-v2 passes assertManagedProtocol; in text mode without .tscene it must throw.
    assert.doesNotThrow(() => assertManagedProtocol(root, managed));
    fs.mkdirSync(join(root, 'settings'), { recursive: true });
    fs.writeFileSync(join(root, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
    assert.throws(() => assertManagedProtocol(root, managed), /不支持 text 场景格式.*缺少安装清单/);
});
