'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { planHost } = require('./host-install.cjs');

const config = { codex: '.codex/hooks.json', claude: '.claude/settings.json' };
const tools = 'tools/cocos-game-development';
const read = file => fs.readFileSync(file, 'utf8');

function fixture(t) {
    const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cocos-host-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const game = join(home, 'game & docs');
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, LOCALAPPDATA: home, CLAUDE_PROJECT_DIR: game };
    for (const name of Object.keys(env)) if (/^COCOS_|^PATH$/i.test(name)) delete env[name];
    env.PATH = dirname(process.execPath);
    if (process.platform === 'win32') env.PATH += ';' + join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0');
    const file = name => join(game, name);
    const write = (name, data) => {
        fs.mkdirSync(dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), typeof data === 'string' ? data : JSON.stringify(data));
    };
    write('package.json', { pink: { from: 'pink' } });
    write('assets/player.ts', 'export const health = 1;');
    const run = (command, args, input, cwd = game, reject = false) => {
        const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', input, timeout: 30000,
            windowsVerbatimArguments: command.endsWith('cmd.exe') });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        assert.equal(result.status === 0, !reject, result.stderr + result.stdout);
        return reject ? result.stderr + result.stdout : result.stdout;
    };
    const install = (host, args = []) => run(process.execPath, [join(__dirname, '../setup.cjs'), game, '--host', host, ...args]);
    const hook = (host, name, extra = {}, cwd = game) => {
        const group = JSON.parse(read(file(config[host]))).hooks[name].at(-1);
        const handler = group.hooks[0];
        if (group.matcher) assert.match(extra.tool_name, new RegExp(group.matcher));
        const input = JSON.stringify({ session_id: 'session', hook_event_name: name, cwd, ...extra });
        if (host === 'claude') return JSON.parse(run(handler.command,
            handler.args.map(arg => arg.replace('$' + '{CLAUDE_PROJECT_DIR}', game)), input, cwd));
        if (process.platform === 'win32') {
            return JSON.parse(run(join(env.SystemRoot, 'System32/cmd.exe'), ['/D', '/C', '"' + handler.commandWindows + '"'], input, cwd));
        }
        return JSON.parse(run('/bin/sh', ['-c', handler.command], input, cwd));
    };
    return { file, write, home, game, run, install, hook };
}

test('explicit hosts preserve settings, consent and one registration per event without enabling PinK', t => {
    const { install, file, write, game } = fixture(t);
    const group = { hooks: [{ type: 'command', command: 'my-own-hook' }] };
    write(config.codex, { description: 'Project', hooks: { Stop: [group] } });
    write('.codex/config.toml', '[features]\n');
    write(config.claude, { permissions: { deny: ['Read(.env)'] }, hooks: { Stop: [group] } });
    write('CLAUDE.md', 'developer-owned');
    install('codex');
    install('claude');
    for (const host of ['codex', 'claude']) {
        const original = read(file(config[host]));
        const current = JSON.parse(original);
        assert.equal(current.hooks.Stop.length, 2);
        assert.deepEqual(current.hooks.Stop[0], group);
        assert.equal(current.hooks.UserPromptSubmit.length, 1);
        assert.equal(current.hooks.Stop[1].hooks[0].timeout, 570);
        assert.equal(original.includes(file('')), false);
        planHost(game, host)();
        assert.equal(read(file(config[host])), original);
    }
    assert.equal(JSON.parse(read(file(config.codex))).description, 'Project');
    assert.deepEqual(JSON.parse(read(file(config.claude))).permissions.deny, ['Read(.env)']);
    assert.equal(read(file('CLAUDE.md')), 'developer-owned');
    assert.equal(read(file('.codex/config.toml')), '[features]\n');
    for (const path of ['.github/hooks', '.vscode/settings.json', tools + '/hooks/host-install.cjs']) assert.ok(!fs.existsSync(file(path)));
});

test('refuse malformed, locally modified or competing hooks and preserve concurrent changes', t => {
    const { install, write, file, game } = fixture(t);
    write(config.claude, '{"hooks":null}');
    assert.throws(() => planHost(game, 'claude'), /保留/);
    assert.equal(read(file(config.claude)), '{"hooks":null}');
    write('.codex/config.toml', 'command = "node tools/cocos-game-development/hooks/host-bridge.cjs"');
    assert.throws(() => planHost(game, 'codex'), /保留/);
    assert.ok(!fs.existsSync(file('AGENTS.md')));
    write('.codex/config.toml', '');
    install('codex');
    const data = JSON.parse(read(file(config.codex)));
    data.hooks.Stop[0].hooks[0].timeout = 42;
    write(config.codex, data);
    assert.throws(() => planHost(game, 'codex'), /保留/);
    assert.deepEqual(JSON.parse(read(file(config.codex))), data);
    write(config.claude, {});
    const apply = planHost(game, 'claude');
    write(config.claude, { custom: true });
    assert.throws(() => apply(), /发生变化/);
    assert.deepEqual(JSON.parse(read(file(config.claude))), { custom: true });
    write(tools + '/hooks/host-bridge.cjs', 'local edit');
    assert.throws(() => planHost(game, 'claude')(), /依赖/);
});

test('Codex Stop continues the existing request once, binds the original requirement and isolates Claude', t => {
    const { run, install, file, write, hook, game } = fixture(t);
    install('codex');
    planHost(game, 'claude')();
    const subdir = file('assets');
    const prompt = { prompt: 'Create a game with three clicks', turn_id: 'first' };
    const submit = hook('codex', 'UserPromptSubmit', prompt, subdir);
    const text = submit.hookSpecificOutput.additionalContext;
    assert.match(text, /Cocos 开工检查/);
    const id = /playtest bind ([a-f0-9]{32})/.exec(text)[1];
    assert.deepEqual(hook('codex', 'UserPromptSubmit', prompt, subdir), {});
    const stop = hook('codex', 'Stop', { turn_id: 'first' }, subdir);
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /UNVERIFIED/);
    assert.ok(!stop.hookSpecificOutput);
    const continuation = { turn_id: 'repair', prompt: 'Other Stop feedback\n' + stop.reason };
    assert.deepEqual(hook('codex', 'UserPromptSubmit', continuation), {});
    const exhausted = hook('codex', 'Stop', { turn_id: 'repair', stop_hook_active: true });
    assert.match(exhausted.systemMessage, /UNVERIFIED/);
    assert.equal(exhausted.continue, undefined);
    assert.equal(exhausted.decision, undefined);
    const other = hook('claude', 'UserPromptSubmit', { prompt: 'Explain the scene' });
    assert.match(other.hookSpecificOutput.additionalContext, /AGENTS\.md/);
    assert.deepEqual(hook('claude', 'Stop'), {});
    write('settings/game-agent-playtest.json', { steps: [{ requirement: 'three clicks' }] });
    const args = [file(tools + '/web-playtest/web-request.cjs'), 'bind', id, 'three clicks'];
    assert.equal(JSON.parse(run(process.execPath, args)).request, id);
    const next = hook('codex', 'UserPromptSubmit', { ...prompt, turn_id: 'new' });
    assert.ok(!next.hookSpecificOutput.additionalContext.includes(id));
    assert.match(run(process.execPath, args, undefined, undefined, true), /请求已结束/);
    assert.match(hook('codex', 'Stop', { turn_id: 'first' }).systemMessage, /UNVERIFIED/);
    assert.match(hook('codex', 'Stop', { turn_id: 'repair', stop_hook_active: true }).systemMessage, /UNVERIFIED/);
});

test('Claude shell failures produce targeted hints without impersonating a passing receipt', t => {
    const { install, hook, file } = fixture(t);
    install('claude');
    const direct = { tool_name: 'Bash', tool_use_id: 'one', tool_input: { command: 'cocos tools playtest' } };
    const receipt = { source: 'a'.repeat(64), status: 'FAIL', exit_code: 1, diagnostic: 'EFX2205 implicit padding' };
    assert.deepEqual(hook('claude', 'PreToolUse', direct), {});
    const fail = hook('claude', 'PostToolUseFailure', { ...direct, error: 'Exit code 1\n' + JSON.stringify(receipt) });
    assert.equal(fail.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
    assert.match(fail.hookSpecificOutput.additionalContext, /UBO/);
    const retry = { ...direct, tool_use_id: 'two' };
    hook('claude', 'PreToolUse', retry);
    assert.deepEqual(hook('claude', 'PostToolUse', { ...retry, tool_response: { stdout: JSON.stringify(receipt) } }), {});
    assert.deepEqual(hook('claude', 'PostToolUseFailure', { ...retry, error: 'Exit code 1\n{"status":"PASS"}' }), {});
    const changed = hook('claude', 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: file('assets/ui.scene') } });
    assert.match(changed.hookSpecificOutput.additionalContext, /稳定 ID/);
    assert.deepEqual(hook('claude', 'UserPromptSubmit', { agent_id: 'other', prompt: 'Create a game' }), {});
    assert.deepEqual(hook('claude', 'UserPromptSubmit', { cwd: dirname(file('')), prompt: 'Create a game' }), {});
    assert.deepEqual(hook('claude', 'Stop', { permission_mode: 'plan' }), {});
});

test('custom client uses the existing retry budget and never replays an unchanged failure', t => {
    const { write, file, install, hook } = fixture(t);
    write('bench-preview.cjs', [
        "require('node:fs').appendFileSync('temp/attempts', '1');",
        "console.log(JSON.stringify({ status: 'FAIL', exit_code: 1, diagnostic: 'test failed' }));",
        'process.exitCode = 1;',
    ].join('\n'));
    install('codex', ['--use-project-preview']);
    const context = hook('codex', 'UserPromptSubmit', { prompt: 'Create a game' }).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(context, /playtest bind/);
    const first = hook('codex', 'Stop');
    assert.equal(first.decision, 'block');
    assert.match(first.reason, /test failed/);
    assert.deepEqual(hook('codex', 'UserPromptSubmit', { prompt: first.reason }), {});
    assert.match(hook('codex', 'Stop', { stop_hook_active: true }).systemMessage, /test failed/);
    assert.equal(read(file('temp/attempts')), '1');
});
