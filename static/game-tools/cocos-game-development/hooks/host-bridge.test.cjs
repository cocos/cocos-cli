'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { planHost, planCodexUpgrade } = require('./host-install.cjs');
const { hookAction } = require('../install.cjs');
const { sourceFingerprint } = require('../scripts/project-files.cjs');

const config = { codex: '.codex/hooks.json', claude: '.claude/settings.json' };
const tools = 'tools/cocos-game-development';
const read = file => fs.readFileSync(file, 'utf8');

function fixture(t) {
    const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cocos-host-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const game = join(home, 'game & docs');
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, LOCALAPPDATA: home, CLAUDE_PROJECT_DIR: game };
    for (const name of Object.keys(env)) if (/^COCOS_|^PATH$/i.test(name)) delete env[name];
    if (process.platform === 'win32') env.PATH = dirname(process.execPath) + ';' + join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0');
    else {
        // A global cocos shim next to Node would discover the developer's SDK.
        fs.symlinkSync(process.execPath, join(home, 'node'));
        env.PATH = home;
    }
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
        // A nonzero verify can still return a JSON receipt on stdout.
        return reject && !result.stdout ? result.stderr : result.stdout;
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

function legacyFixture(t) {
    const project = fixture(t);
    const { install, write } = project;
    const layout = 'docs/game-agent/cocos-game-development';
    const entry = 'scripts/engine_update.py';
    const script = 'console.log("legacy fixture");\n';
    const hash = createHash('sha256').update(script).digest('hex');
    write(layout + '/' + entry, script);
    write(layout + '/.cocos-game-development-install.json',
        { format: 1, skill: 'cocos-game-development', files: { [entry]: hash } });
    const cleanup = () => install('codex', ['--upgrade', '--cleanup-legacy']);
    return { ...project, layout, entry, script, cleanup };
}

test('Codex configuration keeps referenced legacy tools until the last command migrates', t => {
    const { file, write, layout, entry, script, cleanup } = legacyFixture(t);
    const group = { hooks: [{ type: 'command', command: 'python3 ' + layout + '/' + entry + ' check' }] };
    write(config.codex, { hooks: { UserPromptSubmit: [group] } });
    cleanup();
    const settings = JSON.parse(read(file(config.codex)));
    assert.deepEqual(settings.hooks.UserPromptSubmit.shift(), group);
    assert.equal(read(file(layout + '/' + entry)), script);
    write(config.codex, settings);
    write('.codex/config.toml', 'cwd = "' + layout + '"\ncommand = "python3 ' + entry + ' check"\n');
    cleanup();
    assert.equal(read(file(layout + '/' + entry)), script);
    write('.codex/config.toml', '[features]\n');
    cleanup();
    assert.equal(fs.existsSync(file(layout + '/' + entry)), false);
});

test('nested Codex commands retain only the legacy paths they resolve from their working directories', t => {
    const { file, write, layout, entry, script, cleanup, run } = legacyFixture(t);
    const target = layout + '/' + entry;
    const settings = 'assets/.codex/hooks.json';
    const hooks = command => ({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] } });
    write(settings, hooks('node ../' + target));
    const invoke = () => {
        const command = JSON.parse(read(file(settings))).hooks.UserPromptSubmit[0].hooks[0].command;
        assert.equal(run(process.execPath, [command.slice('node '.length)], undefined, file('assets')).trim(), 'legacy fixture');
    };
    invoke();
    cleanup();
    invoke();
    // The host can load assets/.codex from a still deeper session directory.
    write('assets/ui/player.ts', '');
    write(settings, hooks('node ../../' + target));
    cleanup();
    assert.equal(run(process.execPath, ['../../' + target], undefined, file('assets/ui')).trim(), 'legacy fixture');
    write(settings, hooks('cd ../.. && cd docs && cd game-agent/cocos-game-development && node ' + entry));
    cleanup();
    assert.equal(read(file(target)), script);
    write(settings, hooks('node "$GAME_ROOT/' + target + '"'));
    cleanup();
    assert.equal(read(file(target)), script);
    write(settings, hooks('node ./unrelated/' + entry));
    const nested = 'assets/ui/cards/';
    write(nested + '.codex/config.toml', 'cwd = "../"\ncommand = "cd .. && cd ../docs/ && cd game-agent/cocos-game-development && node ' + entry + '"\n');
    cleanup();
    assert.equal(read(file(target)), script);
    write(nested + '.codex/config.toml', '[features]\n');
    write(nested + 'package.json', {});
    write(nested + config.codex, hooks('cd /d ..\\..\\..\\' + layout.replaceAll('/', '\\') + ' && node ' + entry));
    cleanup();
    assert.equal(read(file(target)), script);
    write(nested + config.codex, hooks('Set-Location -LiteralPath "' + file(layout) + '"; node ' + entry));
    cleanup();
    assert.equal(read(file(target)), script);
    write(nested + target, '// local to nested package');
    write(nested + config.codex, hooks('node ' + target));
    cleanup();
    assert.equal(fs.existsSync(file(target)), false);
    assert.equal(read(file(nested + target)), '// local to nested package');
});

test('a Codex layer can invoke a legacy script from the session directory below it', t => {
    const { file, write, layout, entry, script, cleanup, run } = legacyFixture(t);
    const settings = 'docs/game-agent/.codex/hooks.json';
    const hook = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node ' + entry }] }] } };
    write(settings, hook);
    const invoke = () => {
        const [command, arg] = JSON.parse(read(file(settings))).hooks.UserPromptSubmit[0].hooks[0].command.split(' ');
        assert.equal(command, 'node');
        assert.equal(run(process.execPath, [arg], undefined, file(layout)).trim(), 'legacy fixture');
    };
    invoke();
    cleanup();
    invoke();
    assert.equal(read(file(layout + '/' + entry)), script);

    // Keep ownership until the last reference is removed, even after another cleanup.
    write(settings, { hooks: {} });
    write('docs/.codex/config.toml', 'command = "node ./engine_update.py"\n');
    cleanup();
    assert.equal(read(file(layout + '/' + entry)), script);
    write('docs/.codex/config.toml', '[features]\n');
    write('docs/game-agent-backup/.codex/hooks.json', hook);
    cleanup();
    assert.equal(fs.existsSync(file(layout + '/' + entry)), false);
});

test('relative ascents can start in a deeper session and reach a sibling of the Codex layer', t => {
    const { file, write, layout, entry, script, cleanup, run } = legacyFixture(t);
    const settings = 'docs/game-agent/editor/.codex/hooks.json';
    const cwd = 'docs/game-agent/editor/ui';
    write(cwd + '/notes.txt', '');
    const relative = '../../cocos-game-development/' + entry;
    const set = command => write(settings, { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } });
    set('node ' + relative);
    cleanup();
    assert.equal(run(process.execPath, [relative], undefined, file(cwd)).trim(), 'legacy fixture');
    set('cd ../.. && cd cocos-game-development && node ' + entry);
    cleanup();
    assert.equal(read(file(layout + '/' + entry)), script);
    set('node ../' + entry);
    cleanup();
    assert.equal(fs.existsSync(file(layout + '/' + entry)), false);
});

test('ordinary install and upgrade do not walk the project to discover nested Codex settings', t => {
    const { game, file, write, home, run } = fixture(t);
    write('assets/ui/.codex/hooks.json', { hooks: {} });
    const probe = join(home, 'no-scan.cjs');
    fs.writeFileSync(probe, `
        const fs = require('node:fs');
        const read = fs.readdirSync;
        fs.readdirSync = function (dir, ...args) {
            if (dir === ${JSON.stringify(file('assets/ui'))}) throw new Error('Unnecessary Codex discovery');
            return read(dir, ...args);
        };
    `);
    const args = ['--require', probe, join(__dirname, '../setup.cjs'), game, '--host', 'codex'];
    run(process.execPath, args);
    run(process.execPath, [...args, '--upgrade']);
    run(process.execPath, [...args, '--upgrade', '--cleanup-legacy']); // Nothing to retire.
});

test('cleanup leaves linked Codex settings alone and does not descend into dependency and output trees', t => {
    const { file, write, layout, entry, script, cleanup, home } = legacyFixture(t);
    const target = layout + '/' + entry;
    for (const dir of ['node_modules/dependency', 'library', 'build', 'temp', '.git']) {
        write(dir + '/.codex/config.toml', 'command = "node ' + file(target).replaceAll('\\', '/') + '"\n');
    }
    const link = file('assets/.codex');
    fs.symlinkSync(home, link, 'junction');
    cleanup();
    assert.equal(read(file(target)), script);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    fs.unlinkSync(link);
    cleanup();
    assert.equal(fs.existsSync(file(target)), false);
});

test('Codex skips unrelated child settings and stops at nested project boundaries', t => {
    const { install, file, write, hook } = fixture(t);
    install('codex');
    write('assets/.codex/hooks.json', { hooks: {} });
    const prompt = { prompt: 'Explain the scene' };
    assert.match(hook('codex', 'UserPromptSubmit', prompt, file('assets')).hookSpecificOutput.additionalContext, /Cocos 开工检查/);
    for (const boundary of ['.git', 'package.json', 'project.json', 'cocos.config.json', '.cocos-agent/partial']) {
        const nested = 'assets/nested-' + boundary.replaceAll('/', '-');
        write(nested + '/' + boundary, '{}');
        write(nested + '/deep/.codex/hooks.json', { hooks: {} });
        assert.deepEqual(hook('codex', 'UserPromptSubmit', prompt, file(nested + '/deep')), {});
        assert.equal(fs.existsSync(file(nested + '/temp')), false);
    }
});

// Recreate exactly the launcher shipped before host-aware root discovery.
function oldCodex(settings, mode = 'web') {
    const action = hookAction(tools + '/hooks/host-bridge.cjs', 0, ['codex', mode]);
    for (const groups of Object.values(settings.hooks)) {
        const handler = groups.at(-1).hooks[0];
        handler.command = 'while [ ! -f .codex/hooks.json ]; do [ ! -e .git ] && [ "$PWD" != / ] && cd .. || exit 1; done; ' + action.command;
        handler.commandWindows = 'powershell.exe -NoProfile -NonInteractive -Command "'
            + 'while (!(Test-Path -LiteralPath .codex/hooks.json -PathType Leaf)) { '
            + 'if ((Test-Path -LiteralPath .git) -or !(Split-Path -Parent (Get-Location).Path)) { exit 1 }; '
            + 'Set-Location .. -ErrorAction Stop }; ' + action.windows + '"';
    }
    return settings;
}

test('upgrading an existing Codex project migrates shipped commands without restoring removed or edited hooks', t => {
    const { install, file, write, game, run, hook } = fixture(t);
    install('codex');
    const current = read(file(config.codex));
    const previous = oldCodex(JSON.parse(current));
    write(config.codex, previous);
    install('codex', ['--upgrade']);
    assert.equal(read(file(config.codex)), current);
    const group = { hooks: [{ type: 'command', command: 'my-own-hook' }] };
    previous.hooks.UserPromptSubmit.unshift(group);
    previous.hooks.Stop[0].hooks[0].timeout = 42;
    delete previous.hooks.PreToolUse;
    write(config.codex, previous);
    const warn = t.mock.method(console, 'warn', () => {});
    const apply = planCodexUpgrade(game, ['codex']);
    assert.match(warn.mock.calls[0].arguments[0], /保留.*Stop/);
    write(config.codex, { concurrent: true });
    assert.throws(() => apply(require('../install.cjs').writeFile), /发生变化/);
    assert.deepEqual(JSON.parse(read(file(config.codex))), { concurrent: true });
    write(config.codex, previous);
    run(process.execPath, [join(__dirname, '../setup.cjs'), game, '--upgrade']);
    const migrated = JSON.parse(read(file(config.codex)));
    assert.deepEqual(migrated.hooks.Stop, previous.hooks.Stop);
    assert.equal(migrated.hooks.PreToolUse, undefined);
    assert.deepEqual(migrated.hooks.UserPromptSubmit, [group, ...JSON.parse(current).hooks.UserPromptSubmit]);
    write('assets/.codex/hooks.json', { hooks: {} });
    assert.match(hook('codex', 'UserPromptSubmit', { prompt: 'Explain the scene' }, file('assets'))
        .hookSpecificOutput.additionalContext, /Cocos 开工检查/);
});

test('confirmed release upgrades migrate existing custom preview launchers and never re-register deleted hooks', t => {
    const { install, file, game, write, run } = fixture(t);
    write('bench-preview.cjs', '// custom client\n');
    install('codex', ['--use-project-preview']);
    const current = read(file(config.codex));
    write(config.codex, oldCodex(JSON.parse(current), 'custom'));
    const update = file(tools + '/scripts/agent-update.cjs');
    for (const sceneFormat of ['text', 'json']) {
        write('settings/cocos.config.json', { sceneFormat });
        const id = /--confirm ([0-9a-f]{16})/.exec(run(process.execPath, [update]))[1];
        assert.match(run(process.execPath, [update, '--confirm', id]), /AGENT_UPDATED/);
        if (sceneFormat === 'text') {
            assert.equal(read(file(config.codex)), current);
            fs.unlinkSync(file(config.codex));
        } else assert.equal(fs.existsSync(file(config.codex)), false);
    }
    assert.equal(fs.existsSync(join(game, '.github/hooks')), false);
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
    assert.ok(text.includes(JSON.stringify(game)));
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
    const before = sourceFingerprint(game);
    assert.equal(JSON.parse(run(process.execPath, args, undefined, subdir)).request, id);
    assert.equal(sourceFingerprint(game), before);
    assert.ok(!fs.existsSync(file('assets/temp')));
    const next = hook('codex', 'UserPromptSubmit', { ...prompt, turn_id: 'new' });
    assert.ok(!next.hookSpecificOutput.additionalContext.includes(id));
    assert.match(run(process.execPath, args, undefined, undefined, true), /请求已结束/);
    assert.match(hook('codex', 'Stop', { turn_id: 'first' }).systemMessage, /UNVERIFIED/);
    assert.match(hook('codex', 'Stop', { turn_id: 'repair', stop_hook_active: true }).systemMessage, /UNVERIFIED/);
});

test('the installed goal, bind and Stop share the host project through a broken continuation', t => {
    const { install, file, write, hook, run, game } = fixture(t);
    const subdir = file('assets');
    const planFile = 'settings/game-agent-playtest.json';
    const plan = { scene: 'assets/Demo.scene', intent: 'Move', steps: [{ requirement: 'Move',
        inputs: [{ key: 'Space' }], observe: { node: 'Hero', field: 'x' }, before: 1, after: 2 }] };
    write(planFile, plan);
    install('claude');
    const goal = file(tools + '/scripts/game-goal.cjs');
    const invoke = (args, reject = false) => run(process.execPath, args, undefined, subdir, reject);
    const active = JSON.parse(run(process.execPath, [goal, 'set']));
    assert.equal(JSON.parse(invoke([goal, 'status'])).goal, active.goal);
    assert.equal(JSON.parse(invoke([goal, 'status', '--project', subdir])).status, 'EMPTY');
    const submit = (turn_id, prompt) => {
        const { additionalContext } = hook('claude', 'UserPromptSubmit', { turn_id, prompt }, subdir).hookSpecificOutput;
        assert.ok(additionalContext.includes(JSON.stringify(game)));
        assert.match(additionalContext, /goal verify/);
        return additionalContext;
    };
    const id = /bind ([a-f0-9]{32})/.exec(submit('A', 'Move'))[1];
    const args = [join(__dirname, '../web-playtest/request-hook.cjs'), 'bind', id, 'Move'];
    assert.equal(JSON.parse(invoke(args)).request, id);
    assert.match(submit('B', '继续'), /沿用上轮/);
    write(planFile, '{');
    assert.match(submit('C', '继续'), /game-agent-playtest\.json.*原需求/);
    const result = JSON.parse(invoke([goal, 'verify'], true));
    assert.equal(result.goal, active.goal);
    assert.equal(result.status, 'UNVERIFIED');
    write(planFile, plan);
    assert.equal(hook('claude', 'Stop', { turn_id: 'C' }, subdir).decision, 'block');
    assert.match(submit('D', '继续'), /原需求/);
    assert.ok(!fs.existsSync(file('assets/temp')));
});

test('missing turns never create a database and nested checkouts cannot bind an outer request', t => {
    const { install, hook, run, file, write } = fixture(t);
    install('claude');
    const bind = [file(tools + '/web-playtest/web-request.cjs'), 'bind', '0'.repeat(32), 'Move'];
    const child = file('assets');
    assert.match(run(process.execPath, bind, undefined, child, true), /工程根目录/);
    assert.match(hook('claude', 'Stop', {}, child).systemMessage, /缺少当前轮/);
    assert.ok(!fs.existsSync(file('temp/game-agent-web')));
    const preview = file(tools + '/hooks/pink-project-preview.cjs');
    write('settings/game-agent-playtest.json', { steps: [{ requirement: 'Move' }] });
    const event = { prompt: 'Move', turn_id: 'outer' };
    const text = hook('claude', 'UserPromptSubmit', event).hookSpecificOutput.additionalContext;
    bind[2] = /bind ([a-f0-9]{32})/.exec(text)[1];
    for (const boundary of ['.git', 'package.json', '.cocos-agent/partial']) {
        const marker = 'assets/nested/' + boundary;
        write(marker, '{}');
        const nested = file('assets/nested');
        assert.deepEqual(hook('claude', 'UserPromptSubmit', { ...event, turn_id: 'inner' }, nested), {});
        assert.match(run(process.execPath, bind, undefined, nested, true), /工程根目录/);
        assert.equal(JSON.parse(run(process.execPath, [preview], undefined, nested, true)).status, 'UNVERIFIED');
        assert.ok(!fs.existsSync(join(nested, 'temp')));
        fs.unlinkSync(file(marker));
    }
    assert.equal(JSON.parse(run(process.execPath, bind)).request, bind[2]);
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
    const { write, file, install, hook, run } = fixture(t);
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
    const preview = file(tools + '/hooks/pink-project-preview.cjs');
    assert.match(run(process.execPath, [preview], undefined, file('assets'), true), /test failed/);
    assert.equal(read(file('temp/attempts')), '11');
    assert.ok(!fs.existsSync(file('assets/temp')));
});
