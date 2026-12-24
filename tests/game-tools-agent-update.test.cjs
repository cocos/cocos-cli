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

function fixture(t) {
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
    const docs = join(game, 'docs/game-agent', skill);
    const tools = join(game, 'tools', skill);
    const update = join(cli, bundle, 'scripts/agent-update.cjs');
    const embedded = join(tools, 'scripts/agent-update.cjs');
    run(join(cli, bundle, 'setup.cjs'), [game]);
    assert.ok(JSON.parse(read(release)));

    function startup() {
        const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'check', cwd: game, prompt: 'Explain the scene' });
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
        assert.equal(installed.digest, original.digest);
        const skill = JSON.parse(read(receipt));
        assert.equal(skill.sceneFormat, format);
        const text = format === 'text';
        for (const [name, expected] of [['references/pink-playtest.md', !text], ['references/tscene.md', text]]) {
            assert.equal(fs.existsSync(join(docs, name)), expected);
            assert.equal(Object.hasOwn(skill.files, name), expected);
        }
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
    const original = read(release);
    const invalid = file => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), sceneFormat: 'unknown' }));
    invalid(release);
    assert.match(run(update, [], { reject: true }), /sceneFormat/);
    fs.writeFileSync(release, original);
    invalid(join(game, '.cocos-agent/skill-install.json'));
    setFormat(game, 'text');
    const id = notice(run(update));
    assert.match(run(update, ['--confirm', id], { reject: true }), /sceneFormat/);
    assert.ok(fs.existsSync(join(docs, 'references/pink-playtest.md')));
    assert.equal(read(release), original);
});

test('switching format invalidates a pending confirmation even when an update is still available', t => {
    const { cli, game, release, update, run } = fixture(t);
    const before = read(release);
    fs.appendFileSync(join(cli, knowledge, 'variants/text/references/cli.md'), '\nNew text guidance.\n');
    const json = notice(run(update));
    setFormat(game, 'text');
    run(update, ['--confirm', json], { reject: true });
    const text = notice(run(update));
    assert.notEqual(text, json);
    assert.equal(read(release), before);
    assert.match(run(update, ['--confirm', text]), /AGENT_UPDATED/);
});

test('explicit and confirmed format switches preserve locally edited exclusive guides with a notice', t => {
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
    const pink = join(docs, 'references/pink-playtest.md');
    const text = join(docs, 'references/tscene.md');
    const files = [pink, release, join(docs, 'GUIDE.md'), join(game, '.cocos-agent/skill-install.json'),
        join(game, '.cocos-agent/web-playtest.md'), join(game, '.cocos-agent/web-install.json')];
    const before = files.map(read);
    const locked = join(game, 'locked.cjs');
    fs.writeFileSync(locked, `
        const fs = require('node:fs');
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            if (to !== ${JSON.stringify(release)}) return rename(from, to);
            if (fs.existsSync(${JSON.stringify(pink)}) || !fs.existsSync(${JSON.stringify(text)})) {
                throw new Error('format switch missing');
            }
            throw new Error('release locked');
        };
    `);
    setFormat(game, 'text');
    const id = notice(run(update));
    for (const args of [[update, '--confirm', id], [join(cli, bundle, 'setup.cjs'), game, '--upgrade']]) {
        assert.match(run('--require', [locked, ...args], { reject: true }), /release locked/);
        assert.deepEqual(files.map(read), before);
        assert.equal(fs.existsSync(text), false);
    }
    run(join(cli, bundle, 'setup.cjs'), [game, '--upgrade']);
    assert.equal(fs.existsSync(pink), false);
    assert.ok(fs.existsSync(text));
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
        const target = agent.release(base.HERE);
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
