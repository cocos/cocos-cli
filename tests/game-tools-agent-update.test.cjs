/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, __dirname, process */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const repository = join(__dirname, '..');
const skill = 'cocos-game-development';
const bundle = `static/game-tools/${skill}`;
const knowledge = `static/game-agent/${skill}`;
const read = file => fs.readFileSync(file, 'utf8');

function fixture(t, layout = 'docs/game-agent', installOptions = []) {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cocos-agent-update-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'user home');
    const cli = join(root, 'CLI with spaces');
    const game = join(root, 'game with spaces');
    fs.mkdirSync(home);
    fs.mkdirSync(join(game, 'assets'), { recursive: true });
    fs.writeFileSync(join(game, 'package.json'), '{"pink":{"from":"pink"}}');
    for (const dir of [bundle, knowledge]) fs.cpSync(join(repository, dir), join(cli, dir), { recursive: true });
    fs.copyFileSync(join(repository, 'package.json'), join(cli, 'package.json'));

    // Both the startup Hook and the embedded updater must work without global CLI discovery.
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(?:PATH$|COCOS_)/i.test(key)) delete env[key];
    Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, PATH: '' });
    function run(script, args = [], { input, reject = false } = {}) {
        const job = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args],
            { cwd: game, env, input, encoding: 'utf8' });
        assert.ifError(job.error);
        assert.equal(job.signal, null);
        const output = job.stdout + job.stderr;
        if (reject) {
            assert.notEqual(job.status, 0, output);
            assert.doesNotMatch(output, /\bAGENT_UPDATED\b/);
            return output;
        }
        assert.equal(job.status, 0, output);
        return job.stdout;
    }

    const release = join(game, '.cocos-agent/agent-release.json');
    const docs = join(game, layout, skill);
    if (layout === '.agents/skills') fs.mkdirSync(docs, { recursive: true });
    const tools = join(game, 'tools', skill);
    const update = join(cli, bundle, 'scripts/agent-update.cjs');
    const embedded = join(tools, 'scripts/agent-update.cjs');
    run(join(cli, bundle, 'setup.cjs'), [game, ...installOptions]);
    assert.ok(JSON.parse(read(release)));

    function startup(prompt = 'Explain the scene') {
        const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'check', cwd: game, prompt });
        const result = run(join(tools, 'hooks/pink-startup-check.cjs'), [], { input });
        const context = JSON.parse(result).hookSpecificOutput.additionalContext;
        assert.match(context, /项目已执行 Cocos 开工检查/);
        return context;
    }
    const check = () => run(join(tools, 'scripts/engine-update.cjs'), ['check']);
    return { cli, game, docs, tools, release, update, embedded, run, startup, check };
}

function notice(output) {
    assert.match(output, /\bAGENT_UPDATE\b/);
    const match = /\bcocos agent update --confirm ([0-9a-f]{16})\b/.exec(output);
    assert.ok(match, output);
    return match[1];
}

function setFormat(game, sceneFormat) {
    fs.mkdirSync(join(game, 'settings'), { recursive: true });
    fs.writeFileSync(join(game, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat }));
}

test('host-only installs retain registered hosts and local guide ownership across format upgrades', t => {
    const { cli, game, tools, docs, release, update, embedded, run } = fixture(t, 'docs/game-agent', ['--host', 'codex']);
    const setup = join(cli, bundle, 'setup.cjs');
    const config = join(game, '.codex/hooks.json');
    const original = read(config);
    const guide = '.cocos-agent/web-playtest.md';
    const edited = read(join(game, guide)) + '\n<!-- local playtest note -->\n';
    fs.writeFileSync(join(game, guide), edited);
    // Pre-merge host receipts have no sceneFormat. They still describe a JSON installation.
    for (const file of [release, join(game, '.cocos-agent/skill-install.json')]) {
        const record = JSON.parse(read(file));
        delete record.sceneFormat;
        fs.writeFileSync(file, JSON.stringify(record));
    }
    const check = (hosts, format) => {
        const record = JSON.parse(read(release));
        assert.deepEqual(record.hosts, hosts);
        assert.equal(record.sceneFormat, format);
        assert.equal(read(config), original);
        assert.equal(fs.existsSync(join(game, '.github/hooks')), false);
        assert.equal(fs.existsSync(join(game, '.vscode/settings.json')), false);
        assert.equal(Object.keys(JSON.parse(read(join(game, '.cocos-agent/web-install.json'))))
            .some(name => name.startsWith('.github/')), false);
        assert.equal(read(join(game, guide)), edited);
        assert.equal(read(join(docs, 'references/web-playtest.md')).includes('Main.tscene'), format === 'text');
        assert.equal(record.preservedGuides.find(entry => entry.file === guide)?.format, 'json');
        assert.deepEqual(record.formatConflicts ?? [], format === 'text' ? [guide] : []);
        assert.equal(require(join(tools, 'scripts/agent-release.cjs')).playtestProject(join(game, 'assets')), game);
    };
    setFormat(game, 'text');
    assert.match(run(embedded, ['--confirm', notice(run(update))]), /AGENT_UPDATED/);
    check(['codex'], 'text');
    run(setup, [game, '--host', 'claude', '--upgrade']);
    check(['codex', 'claude'], 'text');
    const claude = read(join(game, '.claude/settings.json'));
    // Recovering the release from the file manifests must not opt in to PinK.
    fs.unlinkSync(release);
    run(setup, [game, '--upgrade']);
    check(['codex', 'claude'], 'text');
    setFormat(game, 'json');
    assert.match(run(embedded, ['--confirm', notice(run(update))]), /AGENT_UPDATED/);
    check(['codex', 'claude'], 'json');
    assert.equal(read(join(game, '.claude/settings.json')), claude);
    assert.match(run(update), /AGENT_CURRENT/);
});

test('invalid host selections cannot authorize a format or workspace change during recovery', t => {
    const { cli, game, release, update, run } = fixture(t, 'docs/game-agent', ['--host', 'claude']);
    const manifest = join(game, '.cocos-agent/tools-install.json');
    const config = join(game, '.claude/settings.json');
    const original = read(config);
    setFormat(game, 'text');
    for (const [file, hosts] of [[release, ['invalid']], [manifest, []]]) {
        if (file === manifest) fs.unlinkSync(release);
        const invalid = JSON.stringify({ ...JSON.parse(read(file)), hosts });
        fs.writeFileSync(file, invalid);
        assert.match(run(update, [], { reject: true }), /hosts/);
        assert.match(run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade'], { reject: true }), /hosts/);
        assert.equal(read(file), invalid);
        assert.equal(read(config), original);
        assert.equal(fs.existsSync(join(game, '.github/hooks')), false);
        assert.equal(JSON.parse(read(join(game, '.cocos-agent/skill-install.json'))).sceneFormat, 'json');
    }
});

test('format-only updates replace both guides and their ownership receipts in either direction', t => {
    const { game, docs, release, run, update, embedded, startup } = fixture(t);
    const receipt = join(game, '.cocos-agent/skill-install.json');
    const original = JSON.parse(read(release));
    assert.equal(original.sceneFormat, 'json');
    // Old receipts never declared a format. No prompt is needed until the project changes.
    for (const file of [receipt, release]) {
        const record = JSON.parse(read(file));
        delete record.sceneFormat;
        fs.writeFileSync(file, JSON.stringify(record));
    }
    assert.match(run(update), /AGENT_CURRENT/);
    for (const format of ['text', 'json']) {
        setFormat(game, format);
        const id = notice(startup());
        assert.doesNotMatch(startup(), /AGENT_UPDATE/);
        assert.equal(notice(run(update)), id);
        assert.match(run(embedded, ['--confirm', id]), /AGENT_UPDATED/);
        assert.match(run(update), /AGENT_CURRENT/);
        const installed = JSON.parse(read(release));
        assert.equal(installed.sceneFormat, format);
        assert.equal(installed.digest === original.digest, format === 'json');
        const skill = JSON.parse(read(receipt));
        assert.equal(skill.sceneFormat, format);
        const text = format === 'text';
        for (const [name, expected] of [['references/pink-playtest.md', true], ['references/tscene.md', text]]) {
            assert.equal(fs.existsSync(join(docs, name)), expected);
            assert.equal(Object.hasOwn(skill.files, name), expected);
        }
        const pink = read(join(docs, 'references/pink-playtest.md'));
        assert.equal(pink.includes('tscene-validate'), text);
        assert.equal(pink.includes('pink_scene_bind'), !text);
        assert.equal(fs.existsSync(join(docs, 'variants')), false);
        assert.equal(read(join(docs, 'GUIDE.md')).includes('references/tscene.md'), text);
        const web = read(join(game, '.cocos-agent/web-playtest.md'));
        assert.equal(web, read(join(docs, 'references/web-playtest.md')));
        assert.equal(web.includes('Main.tscene'), text);
        assert.equal(web.includes('Main.scene'), !text);
    }
});

test('an unknown format in a receipt cannot authorize guide removal', t => {
    const { game, docs, release, update, run } = fixture(t);
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    const original = read(release);
    const invalid = file => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), sceneFormat: 'unknown' }));
    invalid(release);
    assert.match(run(update, [], { reject: true }), /sceneFormat/);
    fs.writeFileSync(release, original);
    invalid(join(game, '.cocos-agent/skill-install.json'));
    setFormat(game, 'json');
    const id = notice(run(update));
    assert.match(run(update, ['--confirm', id], { reject: true }), /sceneFormat/);
    assert.ok(fs.existsSync(join(docs, 'references/tscene.md')));
    assert.match(read(join(docs, 'references/pink-playtest.md')), /tscene-validate/);
    assert.equal(read(release), original);
});

test('switching format invalidates a pending confirmation even when an update is still available', t => {
    const { cli, game, release, update, run } = fixture(t);
    const before = read(release);
    fs.appendFileSync(join(cli, knowledge, 'variants/text/references/cli.md'), '\nNew text guidance.\n');
    assert.match(run(update), /AGENT_CURRENT/);
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nNew JSON guidance.\n');
    const json = notice(run(update));
    setFormat(game, 'text');
    run(update, ['--confirm', json], { reject: true });
    const text = notice(run(update));
    assert.notEqual(text, json);
    assert.equal(read(release), before);
    assert.match(run(update, ['--confirm', text]), /AGENT_UPDATED/);
});

test('explicit and confirmed format switches preserve locally edited variant and exclusive guides with a notice', t => {
    const { cli, game, docs, run, release, update } = fixture(t);
    const pink = join(docs, 'references/pink-playtest.md');
    const text = join(docs, 'references/tscene.md');
    fs.writeFileSync(pink, 'Custom project preview');
    setFormat(game, 'text');
    const setup = join(cli, bundle, 'setup.cjs');
    assert.match(run(setup, [game, '--upgrade']), /保留.*pink-playtest\.md/);
    assert.equal(read(pink), 'Custom project preview');
    assert.equal(JSON.parse(read(release)).sceneFormat, 'text');
    assert.match(run(update), /AGENT_CURRENT/);
    fs.writeFileSync(text, 'Custom YAML conventions');
    setFormat(game, 'json');
    const id = notice(run(update));
    assert.match(run(update, ['--confirm', id]), /保留.*tscene\.md/);
    assert.equal(read(text), 'Custom YAML conventions');
    assert.equal(read(pink), 'Custom project preview');
    assert.match(run(update), /AGENT_CURRENT/);
});

test('both upgrade paths roll back a retired guide when publishing the release fails', t => {
    const { cli, game, docs, run, release, update } = fixture(t);
    const setup = join(cli, bundle, 'setup.cjs');
    setFormat(game, 'text');
    run(setup, [game, '--upgrade']);
    const pink = join(docs, 'references/pink-playtest.md');
    const text = join(docs, 'references/tscene.md');
    const files = [pink, text, release, join(docs, 'GUIDE.md'), join(game, '.cocos-agent/skill-install.json'),
        join(game, '.cocos-agent/web-playtest.md'), join(game, '.cocos-agent/web-install.json')];
    const before = files.map(read);
    const locked = join(game, 'locked.cjs');
    fs.writeFileSync(locked, `
        const fs = require('node:fs');
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            if (to !== ${JSON.stringify(release)}) return rename(from, to);
            if (!fs.readFileSync(${JSON.stringify(pink)}, 'utf8').includes('pink_scene_bind') || fs.existsSync(${JSON.stringify(text)})) {
                throw new Error('format switch missing');
            }
            throw new Error('release locked');
        };
    `);
    setFormat(game, 'json');
    const id = notice(run(update));
    for (const args of [[update, '--confirm', id], [setup, game, '--upgrade']]) {
        assert.match(run('--require', [locked, ...args], { reject: true }), /release locked/);
        assert.deepEqual(files.map(read), before);
    }
    run(setup, [game, '--upgrade']);
    assert.match(read(pink), /pink_scene_bind/);
    assert.equal(fs.existsSync(text), false);
});

test('startup and engine checks share one notice per bundle and stale confirmations cannot authorize a different update', t => {
    const { cli, docs, tools, release, run, update, startup, check } = fixture(t);
    const reference = 'references/worker-multithreading.md';
    const source = join(cli, knowledge, reference);
    const original = read(join(docs, reference));
    const installed = read(release);
    const quiet = startup();
    assert.doesNotMatch(quiet, /\bAGENT_UPDATE\b/);
    assert.doesNotMatch(check(), /\bAGENT_UPDATE\b/);
    fs.utimesSync(source, 1_700_000_000, 1_700_000_000);
    assert.equal(startup(), quiet);

    // Source checkouts can change their payload without bumping the CLI version.
    fs.appendFileSync(source, '\nNew Worker guidance.\n');
    const prompted = startup();
    const first = notice(prompted);
    assert.match(prompted, /agent-update\.cjs/);
    assert.doesNotMatch(check(), /\bAGENT_UPDATE\b/);
    assert.equal(startup(), quiet);
    assert.equal(notice(run(update)), first);
    assert.equal(read(join(docs, reference)), original);
    assert.equal(read(release), installed);

    const optional = 'hooks/claude-asset-review.cjs';
    fs.appendFileSync(join(cli, bundle, optional), '\n// New optional review.\n');
    run(update, ['--confirm', first], { reject: true });
    assert.equal(read(release), installed);
    assert.equal(read(join(docs, reference)), original);
    const second = notice(check());
    assert.notEqual(second, first);
    assert.equal(startup(), quiet);
    assert.equal(notice(run(update)), second);
    assert.match(run(update, ['--confirm', second]), /\bAGENT_UPDATED\b/);
    run(update, ['--confirm', second], { reject: true });
    assert.notEqual(read(release), installed);
    assert.match(read(join(docs, reference)), /New Worker guidance/);
    assert.equal(read(join(tools, optional)), read(join(cli, bundle, optional)));
    assert.equal(startup(), quiet);
    assert.doesNotMatch(run(update), /\bAGENT_UPDATE\b/);
});

test('the installed updater writes only changed distribution files and preserves project edits and deletions', t => {
    const { cli, game, docs, tools, run, embedded, startup, check } = fixture(t);
    const local = new Map([
        [join(game, 'AGENTS.md'), 'Project instructions\n'],
        [join(game, '.vscode/settings.json'), '{\n  // Project preference\n  "chat.useHooks": false\n}\n'],
        [join(game, '.github/hooks/cocos-game-progress.json'), '{"hooks":{}}\n'],
        [join(docs, 'references/rules.md'), 'Project rules\n'],
        [join(tools, 'hooks/claude-asset-review.cjs'), '// Local review.\n'],
    ]);
    for (const [file, text] of local) fs.writeFileSync(file, text);
    const deleted = join(docs, 'references/spine.md');
    fs.unlinkSync(deleted);
    const stable = join(docs, 'references/cli.md');
    const sameGuide = join(cli, knowledge, 'references/cli.md');
    // The local checkout changed line endings, but no text changed in this file.
    const lf = read(sameGuide).replaceAll('\r\n', '\n');
    fs.writeFileSync(sameGuide, read(sameGuide) === lf ? lf.replaceAll('\n', '\r\n') : lf);
    fs.utimesSync(stable, 1_700_000_000, 1_700_000_000);
    const before = fs.statSync(stable).mtimeMs;
    assert.doesNotMatch(startup(), /\bAGENT_UPDATE\b/);

    for (const name of ['rules.md', 'spine.md', 'effect.md']) {
        fs.appendFileSync(join(cli, knowledge, 'references', name), '\nNew guidance.\n');
    }
    fs.appendFileSync(join(cli, bundle, 'hooks/claude-asset-review.cjs'), '\n// Distributed review.\n');
    const id = notice(startup());
    assert.match(run(embedded, ['--confirm', id]), /\bAGENT_UPDATED\b/);
    for (const [file, text] of local) assert.equal(read(file), text, file);
    assert.equal(fs.existsSync(deleted), false);
    assert.equal(fs.statSync(stable).mtimeMs, before);
    assert.match(read(join(docs, 'references/effect.md')), /New guidance/);
    assert.doesNotMatch(check(), /\bAGENT_UPDATE\b/);
    assert.doesNotMatch(run(embedded), /\bAGENT_UPDATE\b/);
});

test('a managed runtime conflict prevents the whole approved update and leaves release receipts unchanged', t => {
    const { cli, game, docs, tools, release, run, update, startup } = fixture(t);
    const dependency = 'scripts/project-files.cjs';
    const runtime = join(tools, dependency);
    fs.appendFileSync(join(cli, bundle, dependency), '\n// New runtime.\n');
    fs.appendFileSync(join(cli, knowledge, 'references/effect.md'), '\nNew material guidance.\n');
    const id = notice(startup());
    fs.appendFileSync(runtime, '\n// Edited locally after the notice.\n');
    const files = [runtime, release, join(docs, 'references/effect.md'), join(tools, 'web-playtest/bench-preview.cjs'),
        ...['skill-install.json', 'tools-install.json', 'web-install.json', 'preview-client.sha256'].map(name => join(game, '.cocos-agent', name))];
    const snapshot = files.map(read);
    const failure = run(update, ['--confirm', id], { reject: true });
    assert.match(failure, /project-files\.cjs/);
    assert.deepEqual(files.map(read), snapshot);
});

test('a Web client update checks the entire group and publishes the matching pin only on success', t => {
    const { cli, game, tools, docs, run, update, startup } = fixture(t);
    const client = join(tools, 'web-playtest/bench-preview.cjs');
    const pin = join(game, '.cocos-agent/preview-client.sha256');
    const guide = join(game, '.cocos-agent/web-playtest.md');
    const worker = join(docs, 'references/worker-multithreading.md');
    const before = [client, pin, worker].map(read);
    fs.appendFileSync(join(cli, bundle, 'web-playtest/replay.cjs'), '\n// New browser check\n');
    fs.appendFileSync(join(cli, knowledge, 'references/worker-multithreading.md'), '\nUpdated Worker\n');
    fs.appendFileSync(join(cli, knowledge, 'references/web-playtest.md'), '\nUpdated web guide\n');
    fs.writeFileSync(guide, 'My own playtest instructions');
    const id = notice(startup());
    fs.writeFileSync(pin, 'project pin');
    assert.match(run(update, ['--confirm', id], { reject: true }), /preview-client\.sha256/);
    assert.deepEqual([client, pin, worker].map(read), [before[0], 'project pin', before[2]]);
    fs.writeFileSync(pin, before[1]);
    assert.match(run(update, ['--confirm', id]), /AGENT_UPDATED/);
    assert.notEqual(read(client), before[0]);
    assert.equal(read(pin).trim(), createHash('sha256').update(read(client)).digest('hex'));
    assert.match(read(worker), /Updated Worker/);
    assert.equal(read(guide), 'My own playtest instructions');
});

test('a failed pin replacement leaves the previous launcher usable and upgradable to a later release', t => {
    const { cli, game, docs, tools, release, run, update, startup } = fixture(t);
    const client = join(tools, 'web-playtest/bench-preview.cjs');
    const source = join(cli, bundle, 'web-playtest/replay.cjs');
    const pin = join(game, '.cocos-agent/preview-client.sha256');
    const guide = join(game, '.cocos-agent/web-playtest.md');
    fs.writeFileSync(guide, 'My own playtest instructions');
    const hook = 'hooks/pink-project-preview.cjs';
    const reference = 'references/web-playtest.md';
    const files = [client, pin, release, guide, join(tools, hook), join(docs, reference),
        ...['skill', 'tools', 'web'].map(name => join(game, '.cocos-agent', name + '-install.json'))];
    const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const before = new Map(files.map(file => [file, digest(file)]));

    // Simulate a Windows reader denying delete sharing on the old pin.
    const locked = join(game, 'locked-pin.cjs');
    fs.writeFileSync(locked, `
        const fs = require('node:fs');
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            if (to !== ${JSON.stringify(pin)}) return rename(from, to);
            const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(${JSON.stringify(client)})).digest('hex');
            const assert = require('node:assert/strict');
            assert.notEqual(hash, fs.readFileSync(to, 'utf8').trim());
            assert.equal(hash, fs.readFileSync(from, 'utf8').trim());
            throw Object.assign(new Error('EPERM: pin locked after launcher replacement'), { code: 'EPERM' });
        };
    `);
    fs.appendFileSync(source, '\n// Interrupted preview release\n');
    fs.appendFileSync(join(cli, bundle, hook), '\n// Updated preview hook\n');
    fs.appendFileSync(join(cli, knowledge, reference), '\nUpdated guide\n');
    const first = notice(startup());
    const failure = run('--require', [locked, update, '--confirm', first], { reject: true });
    assert.match(failure, /EPERM: pin locked after launcher replacement/);
    for (const [file, hash] of before) assert.equal(digest(file), hash, file);
    // This game has no plan. Reaching plan validation proves the pinned client ran.
    const preview = run(join(tools, hook), [], { reject: true });
    assert.match(preview, /"stage":\s*"plan"/, preview);

    fs.appendFileSync(source, '\n// Later preview release\n');
    const next = notice(startup());
    assert.notEqual(next, first);
    assert.match(run(update, ['--confirm', next]), /\bAGENT_UPDATED\b/);
    assert.ok(read(client).includes('Later preview release'));
    assert.notEqual(digest(release), before.get(release));
    assert.equal(read(pin).trim(), digest(client));
    assert.match(read(join(tools, hook)), /Updated preview hook/);
    assert.match(read(join(docs, reference)), /Updated guide/);
    assert.equal(read(guide), 'My own playtest instructions');
});

test('a locked final Agent release restores the installed bundle and CLI selection on both upgrade paths', t => {
    const { cli, game, docs, tools, release, update, run } = fixture(t);
    const next = cli + ' next';
    fs.cpSync(cli, next, { recursive: true });
    const root = join(next, bundle);
    const hook = 'hooks/pink-project-preview.cjs';
    const reference = 'references/cli.md';
    fs.appendFileSync(join(root, 'web-playtest/replay.cjs'), '\n// New preview\n');
    fs.appendFileSync(join(root, hook), '\n// New hook\n');
    fs.appendFileSync(join(next, knowledge, reference), '\nNew guidance\n');
    const profile = run('-p', [`require(${JSON.stringify(join(root, 'scripts/engine-selection.cjs'))}).toolProfile(process.cwd())`]).trim();
    const client = join(tools, 'web-playtest/bench-preview.cjs');
    const pin = join(game, '.cocos-agent/preview-client.sha256');
    const payload = [client, pin, join(tools, hook), join(docs, reference),
        ...['skill', 'tools', 'web'].map(name => join(game, '.cocos-agent', name + '-install.json'))];
    const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const snapshot = () => Object.fromEntries([...payload, profile, release].map(file => [file, hash(file)]));
    const before = snapshot();

    // Deny only the last replacement, once the new bundle and all ownership receipts are on disk.
    const locked = join(game, 'locked-release.cjs');
    fs.writeFileSync(locked, `
        const fs = require('node:fs');
        const assert = require('node:assert/strict');
        const hash = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            if (to !== ${JSON.stringify(release)}) return rename(from, to);
            const before = ${JSON.stringify(before)};
            for (const file of ${JSON.stringify(payload)}) assert.notEqual(hash(file), before[file], file);
            assert.equal(hash(${JSON.stringify(client)}), fs.readFileSync(${JSON.stringify(pin)}, 'utf8').trim());
            assert.notEqual(hash(from), before[to]);
            throw Object.assign(new Error('EPERM: release locked'), { code: 'EPERM' });
        };
    `);
    const candidate = join(root, 'scripts/agent-update.cjs');
    const id = notice(run(candidate));
    for (const args of [[candidate, '--confirm', id], [join(root, 'setup.cjs'), game, '--upgrade']]) {
        assert.match(run('--require', [locked, ...args], { reject: true }), /EPERM: release locked/);
        assert.deepEqual(snapshot(), before);
        assert.match(run(update), /AGENT_CURRENT/);
        assert.equal(notice(run(candidate)), id);
    }
    assert.match(run(candidate, ['--confirm', id]), /AGENT_UPDATED/);
    assert.equal(JSON.parse(read(profile)).agentRoot, root);
    assert.notEqual(hash(release), before[release]);
    assert.equal(read(pin).trim(), hash(client));
    assert.match(run(candidate), /AGENT_CURRENT/);
});

test('the previous embedded updater can still call plan followed by record without a second publication', t => {
    const { cli, docs, run } = fixture(t);
    const root = join(cli, bundle);
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nNew release\n');
    run('-e', [`
        const assert = require('node:assert/strict');
        const base = require(${JSON.stringify(join(root, 'install.cjs'))});
        const agent = require(${JSON.stringify(join(root, 'scripts/agent-release.cjs'))});
        const project = process.cwd();
        const before = agent.installed(project);
        const target = agent.release(base.HERE, before.sceneFormat);
        const plan = base.planUpdate(project, before);
        plan();
        assert.equal(agent.installed(project).digest, target.digest);
        agent.record(base, project, before, target, before, () => assert.fail('duplicate publication'));
    `]);
    assert.match(read(join(docs, 'references/cli.md')), /New release/);
});

test('a CLI version bump alone, test edits and a downgrade do not prompt or execute candidate code', t => {
    const { cli, game, startup, run, update } = fixture(t);
    const version = value => fs.writeFileSync(join(cli, 'package.json'), JSON.stringify({ version: value }));
    version('9.0.0');
    fs.appendFileSync(join(cli, bundle, 'web-playtest/client.test.cjs'), '\n// test only\n');
    assert.doesNotMatch(startup(), /AGENT_UPDATE/);
    version('0.0.1');
    const marker = join(game, 'unexpected-execution');
    fs.appendFileSync(join(cli, bundle, 'install.cjs'),
        `\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, "unexpected");\n`);
    assert.doesNotMatch(startup(), /AGENT_UPDATE/);
    assert.match(run(update), /AGENT_OLDER_CLI/);
    version('9.0.1');
    const id = notice(startup());
    assert.equal(notice(run(update)), id);
    assert.equal(fs.existsSync(marker), false);
});

test('a different terminal CLI cannot substitute its bundle for a startup notice', t => {
    const { cli, docs, run, startup } = fixture(t);
    const other = cli + ' terminal';
    fs.cpSync(cli, other, { recursive: true });
    const entry = join(other, bundle, 'scripts/agent-update.cjs');
    const file = 'references/cli.md';
    fs.appendFileSync(join(cli, knowledge, file), '\nApproved installation\n');
    fs.appendFileSync(join(other, knowledge, file), '\nDifferent installation\n');
    const id = notice(startup());
    assert.match(run(entry, ['--confirm', id]), /AGENT_UPDATED/);
    assert.match(read(join(docs, file)), /Approved installation/);
    assert.doesNotMatch(read(join(docs, file)), /Different installation/);
    assert.doesNotMatch(startup(), /AGENT_UPDATE/);
});

test('a restricted first engine scan still records a single independent Agent notice', t => {
    const { cli, game, tools, run, startup } = fixture(t);
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nCLI update\n');
    const denied = join(game, 'restricted-scan.cjs');
    fs.writeFileSync(denied, `
        const fs = require('node:fs');
        const read = fs.readFileSync;
        fs.readFileSync = function (file, ...args) {
            if (file === require('node:path').join(process.cwd(), 'package.json')) {
                throw Object.assign(new Error('restricted'), { code: 'EACCES' });
            }
            return read.call(this, file, ...args);
        };
        require(${JSON.stringify(join(tools, 'scripts/engine-update.cjs'))}).main(['check']);
    `);
    const first = run(denied);
    assert.match(first, /^SOURCES_LIMITED /);
    notice(first);
    assert.doesNotMatch(startup(), /AGENT_UPDATE/);
});

test('a missing distribution is reported once and recovery resumes the normal update check', t => {
    const { cli, startup } = fixture(t);
    const release = join(cli, bundle);
    fs.renameSync(release, release + '.offline');
    assert.match(startup(), /AGENT_CHECK_UNAVAILABLE/);
    assert.doesNotMatch(startup(), /AGENT_CHECK_UNAVAILABLE/);
    fs.renameSync(release + '.offline', release);
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nRecovered distribution\n');
    notice(startup());
});

for (const [layout, entry] of [['docs/game-agent', 'GUIDE.md'], ['.agents/skills', 'SKILL.md']]) {
    test(entry + ' blocks a customized entry before any switch and accepts CRLF in both directions', t => {
        const { cli, game, docs, update, release, run, startup } = fixture(t, layout);
        const setup = join(cli, bundle, 'setup.cjs');
        const file = join(docs, entry);
        const receipt = join(game, '.cocos-agent/skill-install.json');
        const crlf = data => data.replace(/\r?\n/g, '\r\n');
        for (const format of ['text', 'json']) {
            const guide = read(file);
            const pink = join(docs, 'references/pink-playtest.md');
            const text = join(docs, 'references/tscene.md');
            const tracked = [release, receipt, pink];
            if (format === 'json') tracked.push(text);
            const before = tracked.map(read);
            setFormat(game, format);
            fs.appendFileSync(file, '\ncustom entry\n');
            const id = notice(run(update));
            for (const [script, args] of [[setup, [game, '--upgrade']], [update, ['--confirm', id]]]) {
                const error = run(script, args, { reject: true });
                assert.match(error, /备份自定义内容、恢复原入口文件/);
                assert.ok(error.includes(file));
                assert.deepEqual(tracked.map(read), before);
                assert.equal(fs.existsSync(text), format === 'json');
                assert.equal(read(file), guide + '\ncustom entry\n');
            }
            fs.writeFileSync(file, crlf(guide));
            fs.writeFileSync(pink, crlf(read(pink)));
            if (format === 'json') fs.writeFileSync(text, crlf(read(text)));
            if (format === 'text') run(update, ['--confirm', id]);
            else run(setup, [game, '--upgrade']);
            assert.equal(read(pink).includes('tscene-validate'), format === 'text');
            assert.equal(fs.existsSync(text), format === 'text');
            assert.equal(JSON.parse(read(release)).sceneFormat, format);
            assert.equal(read(file).includes('references/tscene.md'), format === 'text');
            assert.doesNotMatch(startup(), /AGENT_FORMAT_/);
        }
    });

    test(entry + ' reports kept paths, persists conflicts across updates and clears resolved conflicts', t => {
        const { cli, game, docs, update, release, run, startup } = fixture(t, layout);
        const custom = ['references/cli.md', 'references/pink-playtest.md'];
        const original = read(join(docs, custom[0]));
        for (const name of [...custom, 'references/spine.md']) fs.appendFileSync(join(docs, name), '\nCustom\n');
        setFormat(game, 'text');
        const result = run(update, ['--confirm', notice(run(update))]);
        for (const name of [...custom, 'references/spine.md']) assert.ok(result.includes(join(docs, name)), result);
        const conflicts = () => JSON.parse(read(release)).formatConflicts;
        const conflictFiles = () => conflicts()?.map(item => typeof item === 'string' ? item : item.file).sort();
        const expected = custom.map(name => [layout, skill, name].join('/'));
        assert.deepEqual(conflictFiles(), expected);
        for (let i = 0; i < 2; i++) assert.match(startup(), /AGENT_FORMAT_CONFLICT .*pink-playtest/);
        const upgrade = () => run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
        upgrade();
        assert.deepEqual(conflictFiles(), expected);
        // Merging a customized reference clears its conflict while preserving the custom content.
        fs.unlinkSync(join(docs, custom[1]));
        fs.writeFileSync(join(docs, custom[0]), original + '\nMerged for text\n');
        upgrade();
        assert.equal(conflicts(), undefined);
        assert.equal(read(join(docs, custom[0])), original + '\nMerged for text\n');
        assert.doesNotMatch(startup(), /AGENT_FORMAT_CONFLICT/);
    });
}

test('unapplied conversion warns every startup and resolves only existing distribution guides', t => {
    const { cli, game, tools, release, run, startup } = fixture(t);
    const task = name => run(join(tools, 'scripts/engine-update.cjs'), ['task', name]);
    assert.doesNotMatch(startup(), /工程试玩入口/);
    setFormat(game, 'text');
    notice(startup());
    const repeated = startup();
    assert.match(repeated, /AGENT_FORMAT_MISMATCH .*cocos agent update/);
    assert.match(repeated, /工程试玩入口 cocos tools playtest/);
    assert.doesNotMatch(repeated, /\bAGENT_UPDATE\b/);
    for (const [name, file] of [['first-playable-3d', 'first-playable-3d.md'], ['text-scene', 'tscene.md']]) {
        assert.ok(task(name).includes('EXAMPLE ' + join(cli, knowledge, 'variants/text/references', file)));
    }
    assert.ok(startup('添加场景节点').includes(join(cli, knowledge, 'variants/text/references/tscene.md')));
    fs.unlinkSync(release);
    assert.ok(task('first-playable-3d').includes(join(cli, knowledge, 'variants/text/references/first-playable-3d.md')));
    fs.renameSync(join(cli, bundle), join(cli, bundle) + '.offline');
    const missing = task('text-scene');
    assert.match(missing, /AGENT_FORMAT_MISMATCH .*cocos agent install --upgrade/);
    assert.doesNotMatch(missing, /^EXAMPLE/m);
    for (let i = 0; i < 2; i++) assert.match(startup(), /AGENT_FORMAT_MISMATCH/);
});

test('format switches refuse older and format-unaware distributions', t => {
    const { cli, game, release, update, embedded, run, startup } = fixture(t);
    const before = read(release);
    const version = value => fs.writeFileSync(join(cli, 'package.json'), JSON.stringify({ version: value }));
    setFormat(game, 'text');
    version('0.0.1');
    for (const message of [startup(), startup(), run(update)]) {
        assert.match(message, /AGENT_OLDER_CLI .*新版 CLI.*cocos agent update/);
        assert.doesNotMatch(message, /--confirm/);
    }
    assert.match(run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade'], { reject: true }), /AGENT_OLDER_CLI/);
    const overlay = join(cli, knowledge, 'variants/text');
    fs.renameSync(overlay, overlay + '.missing');
    assert.match(run(embedded), /AGENT_OLDER_CLI/);
    fs.renameSync(overlay + '.missing', overlay);
    version('9.0.0');
    fs.appendFileSync(join(cli, bundle, 'install.cjs'), '\ndelete module.exports.supportsSceneFormat;\n');
    const id = notice(run(update));
    assert.match(run(embedded, ['--confirm', id], { reject: true }), /不支持 sceneFormat/);
    assert.equal(read(release), before);
});

test('strict reads fail closed on malformed and locked settings after installing text guides', t => {
    const { cli, game, release, update, run } = fixture(t);
    const setup = join(cli, bundle, 'setup.cjs');
    setFormat(game, 'text');
    run(setup, [game, '--upgrade']);
    const before = read(release);
    const config = join(game, 'settings/cocos.config.json');
    const lock = join(game, 'deny.cjs');
    fs.writeFileSync(lock, [
        "const fs = require('node:fs'), read = fs.readFileSync;",
        "fs.readFileSync = (file, ...args) => {",
        "  if (file === " + JSON.stringify(config) + ") throw Object.assign(new Error('locked'), {code:'EACCES'});",
        "  return read(file, ...args);",
        "};",
    ].join('\n'));
    for (const script of [[update], [setup, game, '--upgrade'], [join(cli, bundle, 'install.cjs'), game, '--pink-docs', '--upgrade']]) {
        assert.ok(run('--require', [lock, ...script], { reject: true }).includes(config));
        fs.writeFileSync(config, '{');
        assert.ok(run(script[0], script.slice(1), { reject: true }).includes(config));
        setFormat(game, 'text');
        assert.equal(read(release), before);
    }
});

test('release hashes only effective Markdown and retires new text-only files by ownership', t => {
    const { cli, game, docs, update, run } = fixture(t);
    const root = join(cli, bundle);
    const { release } = require(join(root, 'scripts/agent-release.cjs'));
    const digest = format => release(root, format).digest;
    const json = digest('json');
    const legacy = release(root).digest;
    const text = digest('text');
    const name = 'references/new-text-only.md';
    fs.writeFileSync(join(cli, knowledge, 'variants/text', name), 'Text only\n');
    assert.equal(digest('json'), json);
    assert.notEqual(release(root).digest, legacy);
    assert.notEqual(digest('text'), text);
    const updated = digest('text');
    for (const file of ['references/cli.md', 'references/pink-playtest.md', 'references/gameplay.md']) {
        fs.appendFileSync(join(cli, knowledge, file), '\nJSON only\n');
        assert.equal(digest('text'), updated);
    }
    const switchTo = format => {
        setFormat(game, format);
        run(update, ['--confirm', notice(run(update))]);
    };
    switchTo('text');
    assert.equal(read(join(docs, name)), 'Text only\n');
    fs.writeFileSync(join(docs, name), 'Text only\r\n');
    switchTo('json');
    assert.equal(fs.existsSync(join(docs, name)), false);
});

test('transient destination locks retry with fresh hashes, including rollback', t => {
    const { cli, game, run } = fixture(t);
    run('-e', [`
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const { writeFile, withInstallRollback, fileHash } = require(${JSON.stringify(join(cli, bundle, 'install.cjs'))});
        const file = ${JSON.stringify(join(game, 'locked.md'))};
        const read = () => fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, 'before');
        const rename = fs.renameSync;
        const unlink = fs.unlinkSync;
        let attempts = 0;
        const lock = code => { throw Object.assign(new Error('locked'), { code }); };
        fs.renameSync = (from, to) => {
            if (to === file && ++attempts % 2) lock('EBUSY');
            return rename(from, to);
        };
        assert.throws(() => withInstallRollback(process.cwd(), ({ write }) => {
            write(file, 'after', 0o644, fileHash(file));
            throw new Error('undo');
        }), /^Error: undo$/);
        assert.equal(attempts, 4);
        assert.equal(read(), 'before');
        fs.renameSync = () => {
            fs.writeFileSync(file, 'changed');
            lock('EPERM');
        };
        assert.throws(() => writeFile(file, 'after', 0o644, fileHash(file)), /发生变化/);
        assert.equal(read(), 'changed');
        attempts = 0;
        fs.unlinkSync = name => {
            if (name === file && ++attempts === 1) lock('EACCES');
            return unlink(name);
        };
        withInstallRollback(process.cwd(), ({ remove }) => remove(file, fileHash(file)));
        assert.equal(attempts, 2);
        assert.equal(fs.existsSync(file), false);
        // A locked staging cleanup after publishing warns instead of rolling back.
        const published = path.join(process.cwd(), 'published.md');
        const originalRm = fs.rmSync;
        let warnings = 0;
        const originalWarn = console.warn;
        console.warn = () => { warnings++; };
        fs.rmSync = (target, options) => {
            if (String(target).includes('.cocos-install-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
            return originalRm(target, options);
        };
        try {
            withInstallRollback(process.cwd(), ({ write }) => write(published, Buffer.from('ok'), 0o644, null));
        } finally {
            fs.rmSync = originalRm;
            console.warn = originalWarn;
        }
        assert.equal(warnings, 1);
        assert.equal(fs.readFileSync(published, 'utf8'), 'ok');
    `]);
});

test('a managed web guide stays customized without transferring ownership on either switch path', t => {
    const { cli, game, release, update, run } = fixture(t, '.agents/skills');
    const name = '.cocos-agent/web-playtest.md';
    const file = join(game, name);
    const original = read(file);
    const owner = () => JSON.parse(read(join(game, '.cocos-agent/web-install.json')))[name];
    const hash = owner();
    fs.writeFileSync(file, 'custom');
    setFormat(game, 'text');
    assert.ok(run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']).includes(file));
    assert.deepEqual(JSON.parse(read(release)).formatConflicts, [name]);
    assert.equal(JSON.parse(read(release)).preservedGuides.find(item => item.file === name).format, 'json');
    assert.equal(owner(), hash);
    setFormat(game, 'json');
    assert.ok(run(update, ['--confirm', notice(run(update))]).includes(file));
    assert.equal(read(file), 'custom');
    assert.equal(owner(), hash);
    // Switching back to the customization's originating format clears the conflict automatically,
    // and subsequent --upgrade runs continue preserving the customization without error.
    assert.equal(JSON.parse(read(release)).formatConflicts, undefined);
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    assert.equal(read(file), 'custom');
    assert.equal(owner(), hash);
    assert.equal(JSON.parse(read(release)).formatConflicts, undefined);
    fs.writeFileSync(file, original);
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    assert.equal(JSON.parse(read(release)).formatConflicts, undefined);
});

test('text -> json -> text -> json round-trip preserves customized guides and re-emits AGENT_FORMAT_CONFLICT on both JSON switches', t => {
    const { cli, game, docs, release, update, run, startup } = fixture(t);
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    const tsceneGuide = join(docs, 'references/tscene.md');
    const cliGuide = join(docs, 'references/cli.md');
    const webGuide = join(game, '.cocos-agent/web-playtest.md');
    const customTscene = '# custom text tscene guide\n';
    const customCli = '# custom text cli guide\n';
    const customWeb = '# custom text web guide\n';
    fs.writeFileSync(tsceneGuide, customTscene);
    fs.writeFileSync(cliGuide, customCli);
    fs.writeFileSync(webGuide, customWeb);
    // Switch 1: text -> json
    setFormat(game, 'json');
    run(update, ['--confirm', notice(run(update))]);
    const firstJson = JSON.parse(read(release));
    assert.equal(firstJson.sceneFormat, 'json');
    assert.deepEqual(firstJson.formatConflicts.slice().sort(), [
        '.cocos-agent/web-playtest.md',
        'docs/game-agent/cocos-game-development/references/cli.md',
        'docs/game-agent/cocos-game-development/references/tscene.md',
    ]);
    assert.match(startup(), /AGENT_FORMAT_CONFLICT/);
    assert.equal(read(tsceneGuide), customTscene);
    assert.equal(read(cliGuide), customCli);
    assert.equal(read(webGuide), customWeb);
    // Switch 2: json -> text (no conflict warning in text mode, bytes intact)
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    const backText = JSON.parse(read(release));
    assert.equal(backText.sceneFormat, 'text');
    assert.equal(backText.formatConflicts, undefined);
    assert.doesNotMatch(startup(), /AGENT_FORMAT_CONFLICT/);
    assert.equal(read(tsceneGuide), customTscene);
    assert.equal(read(cliGuide), customCli);
    assert.equal(read(webGuide), customWeb);
    // Switch 3: text -> json (must re-emit AGENT_FORMAT_CONFLICT for all 3, including retired tscene.md!)
    setFormat(game, 'json');
    run(update, ['--confirm', notice(run(update))]);
    const secondJson = JSON.parse(read(release));
    assert.equal(secondJson.sceneFormat, 'json');
    assert.deepEqual(secondJson.formatConflicts.slice().sort(), [
        '.cocos-agent/web-playtest.md',
        'docs/game-agent/cocos-game-development/references/cli.md',
        'docs/game-agent/cocos-game-development/references/tscene.md',
    ]);
    assert.match(startup(), /AGENT_FORMAT_CONFLICT/);
    assert.equal(read(tsceneGuide), customTscene);
    assert.equal(read(cliGuide), customCli);
    assert.equal(read(webGuide), customWeb);
});

test('pre-versioned projects preserve formatConflicts across setup/install and managedWeb syncs restored clean files', t => {
    const { cli, game, docs, release, run } = fixture(t);
    const webGuide = join(game, '.cocos-agent/web-playtest.md');
    const cliGuide = join(docs, 'references/cli.md');
    // Simulate a pre-versioned project (no agent-release.json, only skill/tools/web receipts).
    fs.unlinkSync(release);
    fs.writeFileSync(webGuide, '# custom json web guide\n');
    fs.writeFileSync(cliGuide, '# custom json cli guide\n');
    setFormat(game, 'text');
    // Standalone install.cjs --upgrade must reject format switch on pre-versioned managedWeb project.
    const blocked = run(join(cli, bundle, 'install.cjs'), [game, '--pink-docs', '--upgrade'], { reject: true });
    assert.match(blocked, /切换场景格式需同时升级 Web 试玩/);
    // Full setup.cjs --upgrade records formatConflicts for both web-playtest.md and cli.md.
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    const afterUpgrade = JSON.parse(read(release));
    assert.equal(afterUpgrade.sceneFormat, 'text');
    assert.deepEqual(afterUpgrade.formatConflicts.slice().sort(), [
        '.cocos-agent/web-playtest.md',
        'docs/game-agent/cocos-game-development/references/cli.md',
    ]);
    // Restoring cli.md (deleting custom file) and running install.cjs --upgrade clears cli.md while keeping web-playtest.md.
    fs.unlinkSync(cliGuide);
    run(join(cli, bundle, 'install.cjs'), [game, '--pink-docs', '--upgrade']);
    const afterRestore = JSON.parse(read(release));
    assert.deepEqual(afterRestore.formatConflicts, ['.cocos-agent/web-playtest.md']);
});

test('legacy 9d8446f8 notice transition issues a fresh format-specific ID and planReleaseUpdate records canonical digest', t => {
    const { cli, game, release, update, run } = fixture(t);
    const { release: calcRelease, installed } = require(join(cli, bundle, 'scripts/agent-release.cjs'));
    const { planReleaseUpdate } = require(join(cli, bundle, 'install.cjs'));
    const { DatabaseSync } = require('node:sqlite');
    const { put, STATE_FILE } = require(join(cli, bundle, 'scripts/engine-state.cjs'));
    const fingerprint = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');

    // Modify distribution so an update is available.
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nupdate v2\n');
    const root = fs.realpathSync.native(join(cli, bundle));
    const origin = fingerprint(root);
    const before = installed(game, true);
    const legacyTarget = calcRelease(root); // whole-tree digest (no sceneFormat)
    const canonicalTarget = calcRelease(root, 'json');
    assert.notEqual(legacyTarget.digest, canonicalTarget.digest);
    const legacyId = fingerprint([game, origin, before.digest, before.hash, legacyTarget]).slice(0, 16);

    // Seed DB with legacy 9d8446f8 notice.
    const db = new DatabaseSync(join(game, STATE_FILE));
    try {
        db.exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB NOT NULL)');
        put(db, 'agent-update', { origin, id: legacyId });
    } finally { db.close(); }

    // Entry point 1: new CLI --confirm <legacyId> issues a fresh format-specific confirmation ID.
    const transitioned = run(update, ['--confirm', legacyId]);
    assert.match(transitioned, /旧版升级确认已切换/);
    const freshId = notice(transitioned);
    assert.notEqual(freshId, legacyId);
    // Confirming the fresh ID upgrades cleanly and records the canonical format-specific digest.
    assert.match(run(update, ['--confirm', freshId]), /AGENT_UPDATED/);
    assert.equal(JSON.parse(read(release)).digest, canonicalTarget.digest);
    assert.match(run(update), /AGENT_CURRENT/);

    // Entry point 1 negative: if actual inputs change after legacy notice, legacyId must be rejected.
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nupdate v3\n');
    const beforeV3 = installed(game, true);
    const staleLegacyTarget = calcRelease(root);
    const staleLegacyId = fingerprint([game, origin, beforeV3.digest, beforeV3.hash, staleLegacyTarget]).slice(0, 16);
    const db2 = new DatabaseSync(join(game, STATE_FILE));
    try { put(db2, 'agent-update', { origin, id: staleLegacyId }); } finally { db2.close(); }
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nchanged after notice\n');
    assert.match(run(update, ['--confirm', staleLegacyId], { reject: true }), /升级确认与当前版本不符/);

    // Entry point 2: older 9d8446f8 client calling planReleaseUpdate(game, before, wholeTreeTarget) without sceneFormat
    // must record the canonical format-specific digest (not the whole-tree digest).
    const beforeLegacyCall = installed(game, true);
    const wholeTreeNow = calcRelease(root);
    const canonicalNow = calcRelease(root, 'json');
    assert.notEqual(wholeTreeNow.digest, canonicalNow.digest);
    const apply = planReleaseUpdate(game, beforeLegacyCall, wholeTreeNow);
    apply();
    assert.equal(JSON.parse(read(release)).digest, canonicalNow.digest);
    assert.match(run(update), /AGENT_CURRENT/);
});

test('agent-update returns AGENT_OLDER_CLI cleanly when distribution lacks variants/text on text switch', t => {
    const { cli, game, update, run, check } = fixture(t);
    fs.rmSync(join(cli, knowledge, 'variants'), { recursive: true, force: true });
    setFormat(game, 'text');
    const out = run(update);
    assert.match(out, /^AGENT_OLDER_CLI /);
    assert.doesNotMatch(out, /分发目录无效/);
    const startupCheck = check();
    assert.match(startupCheck, /AGENT_OLDER_CLI /);
    assert.doesNotMatch(startupCheck, /AGENT_CHECK_UNAVAILABLE/);
});

test('conflicting .cocos-agent/web-playtest.md routes both request hook and client to matching docs guide or inline extension', t => {
    const { cli, game, docs, tools, run } = fixture(t);
    const webGuide = join(game, '.cocos-agent/web-playtest.md');
    const customContent = '# my local json playtest notes\n';
    fs.writeFileSync(webGuide, customContent);
    setFormat(game, 'text');
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    assert.equal(read(webGuide), customContent);
    const hookInput = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'guide-check', cwd: game, prompt: '添加按钮并试玩' });
    const hookOut = JSON.parse(run(join(tools, 'web-playtest/web-request.cjs'), [], { input: hookInput }));
    const ctx = hookOut.hookSpecificOutput.additionalContext;
    assert.match(ctx, /docs\/game-agent\/cocos-game-development\/references\/web-playtest\.md/);
    assert.match(ctx, /\.tscene/);
    // Missing plan through client preflight also links matching docs guide.
    const clientRes = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(tools, 'web-playtest/bench-preview.cjs')],
        { cwd: game, encoding: 'utf8' });
    assert.equal(clientRes.status, 2);
    const missingPlan = JSON.parse(clientRes.stdout);
    assert.match(missingPlan.diagnostic, /docs\/game-agent\/cocos-game-development\/references\/web-playtest\.md/);
    assert.match(missingPlan.diagnostic, /\.tscene/);
    // When docs guide is also missing/conflicting, state .tscene inline without recommending stale .cocos-agent/web-playtest.md.
    fs.unlinkSync(join(docs, 'references/web-playtest.md'));
    const hookOutInline = JSON.parse(run(join(tools, 'web-playtest/web-request.cjs'), [], { input: hookInput }));
    assert.match(hookOutInline.hookSpecificOutput.additionalContext, /sceneFormat=text.*\.tscene/);
    const clientInline = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(tools, 'web-playtest/bench-preview.cjs')],
        { cwd: game, encoding: 'utf8' });
    assert.match(JSON.parse(clientInline.stdout).diagnostic, /sceneFormat=text.*\.tscene/);
    assert.equal(read(webGuide), customContent);
});

test('startup emits tscene.md EXAMPLE for text-scene even when a script is already mounted, while keeping suppression for first-playable-3d', t => {
    const { cli, game, run, startup } = fixture(t);
    setFormat(game, 'text');
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    fs.writeFileSync(join(game, 'assets/Game.ts'), "@ccclass('PlayGame')\nexport class Game extends Component {}\n");
    fs.writeFileSync(join(game, 'assets/Main.tscene'), 'format: tscene\n.: {name: Main}\nCanvas:\n  PlayGame: {}\n');
    const textSceneCtx = startup('在 Main.tscene 添加节点');
    assert.match(textSceneCtx, /SCENE .*Game\.ts/);
    assert.match(textSceneCtx, /按需示例 .*tscene\.md/);
    const first3dCtx = startup('做一个 3D 闯关游戏');
    assert.match(first3dCtx, /SCENE .*Game\.ts/);
    assert.doesNotMatch(first3dCtx, /按需示例 .*first-playable-3d\.md/);
});

test('setup rejects .scene-only standalone Web launcher when switching to text and does not let leftover managed client hijack --use-project-preview', t => {
    const { cli, game, tools, run } = fixture(t);
    const managed = join(tools, 'web-playtest/bench-preview.cjs');
    const pin = join(game, '.cocos-agent/preview-client.sha256');
    // Convert to standalone Web (no web-install.json) with a 9d8446f8-style .scene-only launcher containing cocos-engine-host-v2.
    fs.unlinkSync(join(game, '.cocos-agent/web-install.json'));
    const legacyLauncher = '// cocos-engine-host-v2\n// assets/*.scene only\n';
    fs.writeFileSync(managed, legacyLauncher);
    fs.writeFileSync(pin, createHash('sha256').update(legacyLauncher).digest('hex') + '\n');
    setFormat(game, 'text');
    const rejected = run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade'], { reject: true });
    assert.match(rejected, /不支持 text 场景格式/);
});

test('setup --upgrade rejects invalid/corrupt sceneFormat declarations before writing anything even with lower-priority json fallback', t => {
    const { cli, game, docs, release, run } = fixture(t);
    setFormat(game, 'text');
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    const skillReceipt = join(game, '.cocos-agent/skill-install.json');
    const tsceneGuide = join(docs, 'references/tscene.md');
    const configPath = join(game, 'settings/cocos.config.json');
    const fallbackPath = join(game, 'settings/v2/packages/project.json');
    fs.mkdirSync(join(game, 'settings/v2/packages'), { recursive: true });
    fs.writeFileSync(fallbackPath, '{"sceneFormat":"json"}\n');
    assert.equal(JSON.parse(read(release)).sceneFormat, 'text');
    assert.ok(fs.existsSync(tsceneGuide));
    const releaseBefore = read(release);
    const skillBefore = read(skillReceipt);
    const tsceneBefore = read(tsceneGuide);
    for (const [raw, pattern] of [
        ['{"sceneFormat":"tex"}\n', /"tex"/],
        ['{"sceneFormat":null}\n', /null/],
        ['{"sceneFormat":""}\n', /""/],
        ['[]\n', /JSON 对象/],
    ]) {
        fs.writeFileSync(configPath, raw);
        const err = run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade'], { reject: true });
        assert.match(err, /cocos\.config\.json/);
        assert.match(err, pattern);
        assert.equal(read(release), releaseBefore);
        assert.equal(read(skillReceipt), skillBefore);
        assert.equal(read(tsceneGuide), tsceneBefore);
    }
});

test('10 customized guides fit well under 4096-byte receipt limit, reopen cleanly, and oversized receipts reject before writing', t => {
    const { cli, game, docs, release, update, run } = fixture(t);
    const { installed, record, MAX_RECEIPT_BYTES } = require(join(cli, bundle, 'scripts/agent-release.cjs'));
    const base = require(join(cli, bundle, 'install.cjs'));
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    const refsDir = join(docs, 'references');
    const textGuides = fs.readdirSync(refsDir).filter(name => name.endsWith('.md')).sort();
    // Ensure we customize at least 10 guides (including .cocos-agent/web-playtest.md and text-variant docs).
    const customized = new Map();
    for (const name of textGuides.slice(0, 10)) {
        const file = join(refsDir, name);
        const body = `# custom text note for ${name}\n`;
        fs.writeFileSync(file, body);
        customized.set(file, body);
    }
    const webGuide = join(game, '.cocos-agent/web-playtest.md');
    fs.writeFileSync(webGuide, '# custom text web guide\n');
    customized.set(webGuide, '# custom text web guide\n');
    // Switch text -> json: receipt must fit comfortably under 4096 bytes and reopen cleanly.
    setFormat(game, 'json');
    run(update, ['--confirm', notice(run(update))]);
    const receiptBytes = fs.readFileSync(release);
    assert.ok(receiptBytes.length <= MAX_RECEIPT_BYTES, `expected <= ${MAX_RECEIPT_BYTES} bytes, got ${receiptBytes.length}`);
    const parsed = installed(game, true);
    assert.equal(parsed.sceneFormat, 'json');
    assert.ok(parsed.preservedGuides.length >= 1);
    // Run another upgrade (json -> text) and verify all local edits are preserved.
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    assert.ok(fs.readFileSync(release).length <= MAX_RECEIPT_BYTES);
    assert.equal(installed(game, true).sceneFormat, 'text');
    for (const [file, body] of customized) assert.equal(read(file), body);
    // Oversized receipt (> 4096 bytes) must throw before writing.
    const hugePreserved = Array.from({ length: 40 }, (_, i) => ({
        file: `docs/game-agent/cocos-game-development/references/very-long-guide-name-${String(i).padStart(2, '0')}.md`,
        hash: 'a'.repeat(64),
        format: 'text',
    }));
    let wrote = false;
    assert.throws(() => record(base, game, parsed, { version: parsed.version, digest: parsed.digest }, {
        pinkDocs: true, web: true, sceneFormat: 'json', preservedGuides: hugePreserved,
    }, (target) => { if (target === release) wrote = true; }), /4096 字节上限/);
    assert.equal(wrote, false);
});

test('legacy 9d8446f8 planReleaseUpdate normalizes missing sceneFormat without false switch or invalid receipt', t => {
    const { cli, game, release, update, run } = fixture(t);
    const { installed, release: calcRelease } = require(join(cli, bundle, 'scripts/agent-release.cjs'));
    const { planReleaseUpdate } = require(join(cli, bundle, 'install.cjs'));
    const webGuide = join(game, '.cocos-agent/web-playtest.md');
    fs.writeFileSync(webGuide, '# custom json playtest guide\n');
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nlegacy upgrade v2\n');
    const root = fs.realpathSync.native(join(cli, bundle));
    // Simulate a 9d8446f8 project agent-update.cjs whose installed() omits sceneFormat.
    const legacyBefore = { ...installed(game, true) };
    delete legacyBefore.sceneFormat;
    const wholeTreeTarget = calcRelease(root);
    const apply = planReleaseUpdate(game, legacyBefore, wholeTreeTarget);
    apply();
    const after = installed(game, true);
    assert.equal(after.sceneFormat, 'json');
    assert.equal(after.formatConflicts, undefined);
    assert.equal(after.preservedGuides, undefined);
    assert.equal(read(webGuide), '# custom json playtest guide\n');
    assert.match(run(update), /AGENT_CURRENT/);
});

test('re-editing retired tscene.md or shared guides after format switch tracks current format and reports conflicts accurately', t => {
    const { cli, game, docs, release, update, run, startup } = fixture(t);
    // Part A (#8): retired references/tscene.md edited again in text after text -> json -> text.
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    const tsceneGuide = join(docs, 'references/tscene.md');
    fs.writeFileSync(tsceneGuide, '# note 1\n');
    setFormat(game, 'json');
    run(update, ['--confirm', notice(run(update))]);
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    fs.writeFileSync(tsceneGuide, '# note 1\n# note 2\n');
    setFormat(game, 'json');
    run(update, ['--confirm', notice(run(update))]);
    const afterTsceneReedit = JSON.parse(read(release));
    assert.ok(afterTsceneReedit.formatConflicts.includes('docs/game-agent/cocos-game-development/references/tscene.md'));
    assert.match(startup(), /AGENT_FORMAT_CONFLICT/);
    assert.equal(read(tsceneGuide), '# note 1\n# note 2\n');

    // Part B (N9): shared guides edited in text after json -> text conflict, then switched back to json without intermediate upgrade.
    fs.unlinkSync(tsceneGuide);
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    const refWeb = join(docs, 'references/web-playtest.md');
    const managedWeb = join(game, '.cocos-agent/web-playtest.md');
    fs.writeFileSync(refWeb, '# custom json ref web\n');
    fs.writeFileSync(managedWeb, '# custom json managed web\n');
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    assert.deepEqual(JSON.parse(read(release)).formatConflicts.slice().sort(), [
        '.cocos-agent/web-playtest.md',
        'docs/game-agent/cocos-game-development/references/web-playtest.md',
    ]);
    // User merges text-format instructions into both guides while in text mode, then switches back to json without intermediate upgrade.
    fs.writeFileSync(refWeb, '# merged text ref web (.tscene)\n');
    fs.writeFileSync(managedWeb, '# merged text managed web (.tscene)\n');
    setFormat(game, 'json');
    run(update, ['--confirm', notice(run(update))]);
    const afterSharedReedit = JSON.parse(read(release));
    assert.deepEqual(afterSharedReedit.formatConflicts.slice().sort(), [
        '.cocos-agent/web-playtest.md',
        'docs/game-agent/cocos-game-development/references/web-playtest.md',
    ]);
    for (const file of ['.cocos-agent/web-playtest.md', 'docs/game-agent/cocos-game-development/references/web-playtest.md']) {
        assert.equal(afterSharedReedit.preservedGuides.find(e => e.file === file).format, 'text');
    }
    assert.match(startup(), /AGENT_FORMAT_CONFLICT/);
});

test('legacy UserPromptSubmit hook writing agent-update cannot clobber new format-specific confirmation B', t => {
    const { cli, game, release, update, run } = fixture(t);
    const { release: calcRelease, installed } = require(join(cli, bundle, 'scripts/agent-release.cjs'));
    const { DatabaseSync } = require('node:sqlite');
    const { put, STATE_FILE } = require(join(cli, bundle, 'scripts/engine-state.cjs'));
    const fingerprint = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');

    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nlegacy hook race v2\n');
    const root = fs.realpathSync.native(join(cli, bundle));
    const origin = fingerprint(root);
    const before = installed(game, true);
    const legacyTarget = calcRelease(root);
    const legacyIdA = fingerprint([game, origin, before.digest, before.hash, legacyTarget]).slice(0, 16);

    const writeOldHookNotice = () => {
        const db = new DatabaseSync(join(game, STATE_FILE));
        try {
            db.exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB NOT NULL)');
            put(db, 'agent-update', { origin, id: legacyIdA });
        } finally { db.close(); }
    };
    // 1. Old project hook fires UserPromptSubmit -> writes legacy ID A into 'agent-update'.
    writeOldHookNotice();
    // 2. New CLI --confirm A transitions to format-specific ID B under separate key.
    const transitioned = run(update, ['--confirm', legacyIdA]);
    const idB = notice(transitioned);
    assert.notEqual(idB, legacyIdA);
    // 3. Another UserPromptSubmit from the old hook overwrites 'agent-update' with A again.
    writeOldHookNotice();
    // 4. Confirming B must still succeed!
    assert.match(run(update, ['--confirm', idB]), /AGENT_UPDATED/);
    assert.equal(JSON.parse(read(release)).digest, calcRelease(root, 'json').digest);
    // 5. Negative: if sceneFormat changes after B is issued, B must be rejected.
    fs.appendFileSync(join(cli, knowledge, 'references/cli.md'), '\nlegacy hook race v3\n');
    const idB2 = notice(run(update));
    setFormat(game, 'text');
    assert.match(run(update, ['--confirm', idB2], { reject: true }), /升级确认与当前版本不符/);
});

test('ENOTDIR on settings/v2 fails closed before any writes while absent config preserves json default', t => {
    const { cli, game, docs, release, update, run } = fixture(t);
    setFormat(game, 'text');
    run(update, ['--confirm', notice(run(update))]);
    const tsceneGuide = join(docs, 'references/tscene.md');
    assert.equal(fs.existsSync(tsceneGuide), true);
    const receipts = [release, ...['skill', 'tools', 'web'].map(n => join(game, '.cocos-agent', `${n}-install.json`))];
    const beforeFiles = new Map([tsceneGuide, ...receipts].map(file => [file, fs.readFileSync(file)]));

    // Replace settings/v2 with a regular file (ENOTDIR when reading settings/v2/packages/project.json).
    fs.rmSync(join(game, 'settings/v2'), { recursive: true, force: true });
    fs.writeFileSync(join(game, 'settings/v2'), 'not-a-directory');
    const err = run(update, [], { reject: true });
    assert.match(err, /project\.json/);
    for (const [file, bytes] of beforeFiles) assert.deepEqual(fs.readFileSync(file), bytes, file);

    // Remove settings/v2 and settings/cocos.config.json -> genuinely absent config defaults to json.
    fs.unlinkSync(join(game, 'settings/v2'));
    fs.rmSync(join(game, 'settings/cocos.config.json'), { force: true });
    const id = notice(run(update));
    assert.match(run(update, ['--confirm', id]), /\bAGENT_UPDATED\b/);
    assert.equal(JSON.parse(read(release)).sceneFormat, 'json');
    assert.equal(fs.existsSync(tsceneGuide), false);
});

test('dangling settings/v2 symlink fails closed on strict upgrade while working symlink stays in text mode', t => {
    if (process.platform === 'win32') return t.skip('directory symlinks require elevation on Windows');
    const { game, docs, release, update, run } = fixture(t);
    fs.rmSync(join(game, 'settings/cocos.config.json'), { force: true });
    fs.mkdirSync(join(game, 'settings/v2/packages'), { recursive: true });
    fs.writeFileSync(join(game, 'settings/v2/packages/project.json'), JSON.stringify({ sceneFormat: 'text' }));
    run(update, ['--confirm', notice(run(update))]);
    const tsceneGuide = join(docs, 'references/tscene.md');
    assert.equal(fs.existsSync(tsceneGuide), true);

    // Move settings/v2 to settings/moved and symlink settings/v2 -> moved (working control).
    fs.renameSync(join(game, 'settings/v2'), join(game, 'settings/moved'));
    fs.symlinkSync('moved', join(game, 'settings/v2'));
    assert.match(run(update), /\bAGENT_CURRENT\b/);
    assert.equal(JSON.parse(read(release)).sceneFormat, 'text');

    // Break the symlink target -> strict upgrade must fail before writing anything.
    const receipts = [release, ...['skill', 'tools', 'web'].map(n => join(game, '.cocos-agent', `${n}-install.json`))];
    const beforeFiles = new Map([tsceneGuide, ...receipts].map(file => [file, fs.readFileSync(file)]));
    fs.renameSync(join(game, 'settings/moved'), join(game, 'settings/gone'));
    const err = run(update, [], { reject: true });
    assert.match(err, /project\.json/);
    for (const [file, bytes] of beforeFiles) assert.deepEqual(fs.readFileSync(file), bytes, file);
});

test('note-only edit and missing agent-release.json recovery keep incompatible playtest guide conflicting until migrated', t => {
    const { cli, game, docs, release, run } = fixture(t);
    const setupScript = join(cli, 'static/game-tools/cocos-game-development/setup.cjs');
    const webGuide = join(game, '.cocos-agent/web-playtest.md');
    const refGuide = join(docs, 'references/web-playtest.md');
    const { playtestGuide } = require(join(cli, 'static/game-tools/cocos-game-development/web-playtest/web-source.cjs'));

    // 1. Append a local note to .cocos-agent/web-playtest.md in JSON mode (keeping Main.scene example).
    fs.appendFileSync(webGuide, '\n<!-- note-1 -->\n');
    setFormat(game, 'text');
    run(setupScript, [game, '--upgrade']);
    assert.ok(JSON.parse(read(release)).formatConflicts?.includes('.cocos-agent/web-playtest.md'));
    assert.equal(playtestGuide(game).guide, 'docs/game-agent/cocos-game-development/references/web-playtest.md');

    // 2. Append a second note in text mode WITHOUT migrating Main.scene -> conflict must stay active!
    fs.appendFileSync(webGuide, '\n<!-- note-2 -->\n');
    run(setupScript, [game, '--upgrade']);
    assert.ok(JSON.parse(read(release)).formatConflicts?.includes('.cocos-agent/web-playtest.md'));
    assert.equal(playtestGuide(game).guide, 'docs/game-agent/cocos-game-development/references/web-playtest.md');
    assert.match(read(webGuide), /note-1[\s\S]*note-2/);

    // 3. Recovery case: customize both guides with Main.scene, move aside agent-release.json, re-run upgrade.
    fs.writeFileSync(refGuide, read(refGuide).replace(/\.tscene/g, '.scene') + '\n<!-- ref-note -->\n');
    fs.unlinkSync(release);
    run(setupScript, [game, '--upgrade']);
    const recovered = JSON.parse(read(release));
    assert.ok(recovered.formatConflicts?.includes('.cocos-agent/web-playtest.md'));
    assert.ok(recovered.formatConflicts?.includes('docs/game-agent/cocos-game-development/references/web-playtest.md'));
    assert.equal(playtestGuide(game).guide, null);

    // 4. Genuine migration: replace .scene with .tscene in web-playtest.md -> conflict clears, both notes survive.
    fs.writeFileSync(webGuide, read(webGuide).replace(/\.scene/g, '.tscene'));
    run(setupScript, [game, '--upgrade']);
    const migrated = JSON.parse(read(release));
    assert.ok(!migrated.formatConflicts?.includes('.cocos-agent/web-playtest.md'));
    assert.equal(playtestGuide(game).guide, '.cocos-agent/web-playtest.md');
    assert.match(read(webGuide), /note-1[\s\S]*note-2/);

    // 5. Bracketed folder name inside extraScenes: incompatible `.scene` must stay flagged,
    // while valid `.tscene` inside `[Boss]` keeps the local guide usable.
    const bracketedBad = '# Playtest\n\n```json\n{\n  "scene": "assets/Main.tscene",\n  "extraScenes": ["assets/scenes/[Boss]/Level.scene"]\n}\n```\n<!-- note-bracket -->\n';
    fs.writeFileSync(webGuide, bracketedBad);
    run(setupScript, [game, '--upgrade']);
    assert.ok(JSON.parse(read(release)).formatConflicts?.includes('.cocos-agent/web-playtest.md'));
    assert.notEqual(playtestGuide(game).guide, '.cocos-agent/web-playtest.md');

    const bracketedGood = bracketedBad.replace('Level.scene', 'Level.tscene');
    fs.writeFileSync(webGuide, bracketedGood);
    run(setupScript, [game, '--upgrade']);
    assert.ok(!JSON.parse(read(release)).formatConflicts?.includes('.cocos-agent/web-playtest.md'));
    assert.equal(playtestGuide(game).guide, '.cocos-agent/web-playtest.md');
    assert.match(read(webGuide), /note-bracket/);
});

test('migrating playtest guide examples before first format-switch upgrade clears conflicts across repeated upgrades', t => {
    const { cli, game, docs, release, update, run } = fixture(t);
    const setupScript = join(cli, 'static/game-tools/cocos-game-development/setup.cjs');
    const webGuide = join(game, '.cocos-agent/web-playtest.md');
    const refGuide = join(docs, 'references/web-playtest.md');
    const { playtestGuide } = require(join(cli, 'static/game-tools/cocos-game-development/web-playtest/web-source.cjs'));

    // Before switching/upgrading, migrate both guides' .scene examples to .tscene and add team notes.
    fs.writeFileSync(webGuide, read(webGuide).replace(/\.scene/g, '.tscene') + '\n<!-- team-web-note -->\n');
    fs.writeFileSync(refGuide, read(refGuide).replace(/\.scene/g, '.tscene') + '\n<!-- team-ref-note -->\n');
    setFormat(game, 'text');

    for (let i = 0; i < 2; i++) {
        run(setupScript, [game, '--upgrade']);
        const rec = JSON.parse(read(release));
        assert.equal(rec.sceneFormat, 'text');
        assert.equal(rec.formatConflicts, undefined);
        const guideEntry = rec.preservedGuides?.find(e => e.file === '.cocos-agent/web-playtest.md');
        const refEntry = rec.preservedGuides?.find(e => e.file === 'docs/game-agent/cocos-game-development/references/web-playtest.md');
        assert.equal(guideEntry?.format, 'text');
        assert.equal(refEntry?.format, 'text');
        assert.doesNotMatch(run(update), /AGENT_FORMAT_CONFLICT/);
        assert.equal(playtestGuide(game).guide, '.cocos-agent/web-playtest.md');
        assert.match(read(webGuide), /team-web-note/);
        assert.match(read(refGuide), /team-ref-note/);
    }

    // Preceding ```sh fence + JSONC comments / trailing comma must still be inspected accurately across format switches.
    const shAndJsonc = [
        '# Playtest',
        '```sh',
        'npm run dev',
        '```',
        '```jsonc',
        '// custom comment before jsonc',
        '{',
        '  "scene": "assets/Main.tscene",',
        '  "extraScenes": ["assets/scenes/[Boss]/Level.tscene",],',
        '}',
        '```',
        '<!-- sh-jsonc-note -->',
    ].join('\n') + '\n';
    fs.writeFileSync(webGuide, shAndJsonc);
    for (let i = 0; i < 2; i++) {
        run(setupScript, [game, '--upgrade']);
        const rec = JSON.parse(read(release));
        assert.equal(rec.formatConflicts, undefined);
        assert.equal(rec.preservedGuides?.find(e => e.file === '.cocos-agent/web-playtest.md')?.format, 'text');
        assert.equal(playtestGuide(game).guide, '.cocos-agent/web-playtest.md');
        assert.match(read(webGuide), /sh-jsonc-note/);
    }
    // Switching back to json must flag the `.tscene` JSONC guide as conflicting.
    setFormat(game, 'json');
    run(setupScript, [game, '--upgrade']);
    assert.ok(JSON.parse(read(release)).formatConflicts?.includes('.cocos-agent/web-playtest.md'));
    assert.notEqual(playtestGuide(game).guide, '.cocos-agent/web-playtest.md');
});
