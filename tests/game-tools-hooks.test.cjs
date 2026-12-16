'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const tools = '../static/game-tools/cocos-game-development';
const { assetGuidance } = require(`${tools}/hooks/claude-asset-review.cjs`);
const { handle: progress } = require(`${tools}/hooks/pink-progress-guard.cjs`);
const { commandTurn } = require(`${tools}/hooks/pink-command-preview.cjs`);
const { handle: delivery } = require(`${tools}/hooks/pink-delivery-stop.cjs`);
const { feedback, observedPass } = require(`${tools}/hooks/pink-preview-feedback.cjs`);
const { play, PIN } = require(`${tools}/hooks/pink-project-preview.cjs`);
const { gameFingerprint, status } = require(`${tools}/scripts/playtest-gate.cjs`);
const { trackBuild, trackLocalBuild } = require(`${tools}/scripts/playtest-build.cjs`);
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
                { verifyUnedited: true, repairLimit: 3, receiptUsesFingerprint: true });
            db.exec('COMMIT');
            return result;
        };
        event('UserPromptSubmit');
        assert.doesNotMatch(event('Stop').hookSpecificOutput.reason, /角色介入/);
        current = 'b'.repeat(64);
        assert.match(event('Stop').hookSpecificOutput.reason, /Effect 技术美术/);
    } finally { db.close(); }
});

test('managed and custom Stop require explicit playtests, edits and bound plans but allow discussion', t => {
    const root = fixture(t);
    fs.writeFileSync(join(root, 'package.json'), '{"pink":{"from":"pink"}}');
    require(`${tools}/web-playtest/install.cjs`).installClient(root);
    const script = join(root, 'tools/cocos-game-development/web-playtest/web-request.cjs');
    const invoke = (event, ...args) => {
        const job = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8',
            input: JSON.stringify({ session_id: 'intent', cwd: root, ...event }) });
        assert.equal(job.status, 0, job.stderr);
        return JSON.parse(job.stdout);
    };
    const custom = fixture(t);
    pin(custom, 'bench-preview.cjs', 'process.exitCode = 2;');
    const project = event => delivery({ ...event, session_id: 'intent' }, custom, { projectPreview: true });
    const stop = { hook_event_name: 'Stop' };
    const question = '只解释一下 Cocos 如何实现跳跃，不要改文件，也不要运行项目。';
    const submit = prompt => ({ hook_event_name: 'UserPromptSubmit', prompt });
    for (const [prompt, required] of [
        ['请实际试玩当前版本，验证三次点击获胜和重新开始。', true],
        [question, false],
        ['Please playtest three clicks and restart without editing the project.', true],
        ["Just explain how to build a game. Don't run or playtest it.", false],
        ['请试玩一下，确认点击三次能获胜。', true],
        ['如何实现跳跃？', false],
    ]) {
        invoke(submit(prompt));
        project(submit(prompt));
        if (required) {
            assert.equal(invoke(stop).hookSpecificOutput?.decision, 'block', prompt);
            assert.equal(project(stop).continue, false, prompt);
        } else {
            assert.deepEqual(invoke(stop), {}, prompt);
            assert.deepEqual(project(stop), {}, prompt);
        }
    }

    invoke(submit(question));
    project(submit(question));
    for (const dir of [root, custom]) fs.writeFileSync(join(dir, 'assets/game.ts'), '// edit');
    assert.equal(invoke(stop).hookSpecificOutput?.decision, 'block');
    assert.equal(project(stop).continue, false);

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

function resource(page, url, type, content, mime = '') {
    page.emit('response', {
        url: () => url, ok: () => true, headers: () => ({ 'content-type': mime }),
        request: () => ({ method: () => 'GET', resourceType: () => type }),
        body: async () => {
            assert.notEqual(content, undefined, 'Only same-origin static resources should be read');
            return Buffer.from(content);
        },
    });
}

test('managed cache requires local network inputs on every page, including the control', () => {
    const url = 'http://127.0.0.1:12345/';
    for (const [event, value] of [
        ['request', { url: () => 'http://127.0.0.1:54321/game-rules.json' }],
        ['websocket'], ['serviceworker'],
    ]) {
        const pages = [new EventEmitter(), new EventEmitter()];
        for (const page of pages) page.context = () => page;
        const isLocal = trackLocalBuild(pages, url);
        pages[0].emit('request', {url: () => url + 'game-rules'});
        pages[1].emit('request', {url: () => 'data:image/png;base64,AAAA'});
        assert.equal(isLocal(), true);
        pages[1].emit(event, value);
        assert.equal(isLocal(), false);
    }
});

test('playtest gate withholds a pass for cross-origin gameplay resources', async () => {
    for (const [file, type, mime] of [
        ['input', 'script'], ['level.json', 'xhr'], ['code', 'fetch', 'application/wasm'],
        ['game-rules', 'fetch', 'application/octet-stream'],
    ]) {
        const page = new EventEmitter();
        const finish = trackBuild(page, 'https://game.test/');
        resource(page, 'https://cdn.test/' + file, type, undefined, mime);
        await assert.rejects(finish(), /跨域/);
    }
});

test('playtest gate ignores generated resources and ordinary game API requests', async () => {
    const url = 'https://game.test/';
    const page = new EventEmitter();
    const finish = trackBuild(page, url);
    resource(page, 'blob:' + url + 'temporary', 'image');
    resource(page, 'data:image/png;base64,AAAA', 'image');
    resource(page, 'https://api.test/score', 'fetch', undefined, 'application/json');
    await finish();
});

test('a same-origin fetch without verifiable static identity is never read back as an API', async () => {
    const page = new EventEmitter();
    for (const mime of ['application/octet-stream', 'application/json']) {
        const finish = trackBuild(page, 'https://game.test/');
        resource(page, 'https://game.test/game-rules', 'fetch', undefined, mime);
        await assert.rejects(finish(), /静态构建资源/);
    }
    const finish = trackBuild(page, 'https://game.test/');
    page.emit('request', { method: () => 'GET', url: () => 'https://game.test/never-sent.js' });
    await assert.rejects(finish(), /尚未收到完整响应/);
    assert.equal(page.listenerCount('request'), 0);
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
    const external = start();
    resource(control, 'https://cdn.test/input.js', 'script');
    await assert.rejects(external(), /跨域/);
    for (const page of [player, control]) assert.equal(page.listenerCount('response'), 0);
});

async function gateFixture(t) {
    const root = fixture(t);
    const gate = join(root, 'playtest-gate.cjs');
    for (const file of ['playtest-gate.cjs', 'project-files.cjs', 'playtest-build.cjs']) {
        fs.copyFileSync(require.resolve(`${tools}/scripts/${file}`), join(root, file));
    }
    const build = join(root, 'build/web');
    fs.mkdirSync(build, { recursive: true });
    const entry = '<script src="/game.js"></script>';
    fs.writeFileSync(join(build, 'index.html'), entry);
    fs.writeFileSync(join(build, 'game.js'), 'game()');
    const server = spawn(process.execPath, [require.resolve(`${tools}/scripts/serve-web.cjs`), '--dir', build, '--port', '0']);
    const closed = once(server, 'close');
    t.after(async () => { server.kill(); await closed; });
    const [banner] = await Promise.race([once(server.stdout, 'data'), closed]);
    const url = new URL(String(banner).trim()).href;
    const page = new EventEmitter();
    const finish = trackBuild(page, url);
    resource(page, url, 'document', entry);
    resource(page, url + 'game.js', 'script', 'game()');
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
    return { root, invoke, pass, url, build };
}

test('playtest gate rejects older receipts with only same-origin URL digests', async t => {
    const { root, pass } = await gateFixture(t);
    const report = pass();
    const data = JSON.parse(fs.readFileSync(report));
    const receipt = join(dirname(report), 'receipt.json');
    const stored = JSON.parse(fs.readFileSync(receipt));
    // Reproduce a consistent legacy pair so the integrity check itself still passes.
    delete data.build.version;
    fs.writeFileSync(report, JSON.stringify(data));
    stored.evidence['report.json'] = createHash('sha256').update(fs.readFileSync(report)).digest('hex');
    fs.writeFileSync(receipt, JSON.stringify(stored));
    assert.match(status(root).error, /构建.*重新试玩/);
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
    const { root, invoke, pass, url } = await gateFixture(t);
    const sdk = join(root, 'cocos.config.json');
    fs.writeFileSync(sdk, '{"engineSdk":{"path":"engine-a"}}');
    const source = gameFingerprint(root);
    pass();
    fs.writeFileSync(sdk, '{"engineSdk":{"path":"engine-b"}}');
    assert.notEqual(gameFingerprint(root), source);
    assert.equal(invoke('status').status, 1);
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
