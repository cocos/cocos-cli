'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { identify, inspect, guide } = require('./game-profile.cjs');
const { command, context, stop } = require('./game-goal.cjs');
const { audit, review } = require('./game-qa.cjs');
const { sha, sourceFingerprint } = require('../web-playtest/web-source.cjs');
const { receiptKeyFor } = require('./playtest-identity.cjs');
const { resolvePlaytestEngine } = require('./engine-selection.cjs');
const preview = require('../hooks/pink-project-preview.cjs');

const step = { requirement: 'fire', observe: { node: 'Ship', field: 'count' }, inputs: [{ key: 'Space' }], before: 0, after: 3 };
const plan = { scene: 'assets/Demo.scene', intent: 'fire', steps: [step] };
const row = { ...step, inputs: [{ key: 'Space', holdMs: 60 }], idle: 0, controlBefore: 0, controlAfter: 0, controlSamples: 2 };
const launch = { name: 'Demo', uuid: 'bca13c3f-4d66-423d-90e7-b52a14953c60' };
const report = { ...plan, launchScenes: [launch, launch], status: 'PASS', steps: [row], errors: [], localResourcesOnly: true, visual: { visible: true,
        frames: [{ name: 'game-only.png', visibleSamples: 4, gameColors: 3, range: 24, contentFraction: 0.1 }] },
    screenshots: ['start.png', 'step-1.png', 'game-only.png'] };

const currentClient = require('../web-playtest/install.cjs').clientSource(null).toString('utf8');
const legacyClient = '// cocos-engine-host-v2\n// Ordinary .scene and .tscene preview without Goal receipts.\n';

function pinClient(write, source) {
    write(preview.MANAGED_CLIENT, source);
    write(preview.PIN, sha(source));
}

function fixture(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-goal ')));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    function write(file, value) {
        const name = path.join(root, file);
        fs.mkdirSync(path.dirname(name), { recursive: true });
        fs.writeFileSync(name, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
    }
    write('package.json', { version: '2.4.15', creator: { version: '4.0.0' } });
    write('settings/game-agent-playtest.json', plan);
    pinClient(write, currentClient);
    return { root, write };
}

test('project version ignores app releases, isolates older Creator and never guesses the CLI for unknown metadata', t => {
    const { root, write } = fixture(t);
    assert.equal(identify(root).major, 4);
    write('package.json', { version: '4.0.0' });
    assert.equal(identify(root).major, null);
    write('project.json', { engine: 'cocos-creator', version: '2.4.15' });
    assert.equal(inspect(root).mode, 'creator');
    assert.match(guide(root, inspect(root)), /\.fire/);
    write('package.json', { creator: { version: '3.8.8' } });
    const creator = inspect(root, { 'default-sdk': root });
    assert.deepEqual(creator.knowledge, ['common', 'creator-3']);
    assert.equal(creator.cli, undefined);
    assert.doesNotMatch(guide(root, creator), /\.fire|4\.x 托管试玩/);
    const engine = path.join(root, 'engine');
    write('engine/package.json', { version: '4.0.0' });
    assert.equal(inspect(root, { engine }).mode, 'inspect');
    write('engine/package.json', { version: '3.8.7' });
    assert.equal(inspect(root, { engine }).mode, 'inspect');
    write('engine/package.json', { version: '3.8.8' });
    assert.equal(inspect(root, { engine }).mode, 'creator');
    write('package.json', { pink: { from: 'pink' } });
    assert.equal(identify(root).major, 4);
});

test('profile only interprets scene formats for 4.x projects', t => {
    const { root, write } = fixture(t);
    assert.equal(inspect(root).sceneFormat, 'json');
    write('settings/cocos.config.json', { sceneFormat: 'text' });
    assert.equal(inspect(root).sceneFormat, 'text');
    write('settings/cocos.config.json', '{');
    const invalid = inspect(root);
    assert.equal(invalid.mode, 'inspect');
    assert.match(invalid.diagnostic, /cocos.config.json/);
    for (const version of ['2.4.15', '3.8.8', undefined]) {
        write('package.json', { creator: { version } });
        const profile = inspect(root);
        assert.equal(profile.sceneFormat, undefined);
        assert.doesNotMatch(profile.diagnostic || '', /cocos.config.json/);
    }
});

test('Goal rechecks the project format before freezing, resuming or running a plan', t => {
    const { root, write } = fixture(t);
    const config = 'settings/cocos.config.json';
    const file = 'settings/game-agent-playtest.json';
    const text = { ...plan, scene: 'assets/Demo.tscene', extraScenes: ['assets/Next.tscene'] };
    const play = t.mock.method(preview, 'play', () => assert.fail('invalid scene must never launch'));
    write(config, { sceneFormat: 'text' });
    assert.throws(() => command(root, 'set'), /sceneFormat=text/);
    write(file, { ...text, extraScenes: ['assets/Next.scene'] });
    assert.throws(() => command(root, 'set'), /sceneFormat=text/);
    assert.equal(command(root, 'status').status, 'EMPTY');
    write(file, text);
    const { goal } = command(root, 'set');
    assert.equal(command(root, 'pause').status, 'PAUSED');
    write(config, { sceneFormat: 'json' });
    assert.throws(() => command(root, 'resume'), /sceneFormat=json/);
    assert.equal(command(root, 'status').status, 'PAUSED');
    write(config, { project: { sceneFormat: 'text' } });
    assert.equal(command(root, 'resume').status, 'ACTIVE');
    write('cocos.config.json', { sceneFormat: 'json' });
    assert.equal(command(root, 'status').status, 'UNVERIFIED');
    assert.match(command(root, 'verify').diagnostic, /未迁移/);
    assert.equal(play.mock.callCount(), 0);
    write('cocos.config.json', {});
    assert.equal(command(root, 'status').goal, goal);
    assert.equal(command(root, 'status').status, 'ACTIVE');
});

test('a pinned preview-only client cannot lock a Goal or create any Goal state', t => {
    const { root, write } = fixture(t);
    const client = path.join(root, preview.MANAGED_CLIENT);
    const marker = path.join(root, 'executed');
    pinClient(write, legacyClient + `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unexpected');`);
    preview.assertManagedProtocol(root, client);
    assert.throws(() => command(root, 'set'), /Game Goal.*cocos agent install --upgrade/);
    assert.equal(command(root, 'status').status, 'EMPTY');
    assert.equal(fs.existsSync(path.join(root, '.cocos-agent/game-goal.sqlite3')), false);
    assert.equal(fs.existsSync(path.join(root, '.cocos-agent/.gitignore')), false);
    assert.equal(fs.existsSync(marker), false);
    pinClient(write, currentClient);
    assert.equal(command(root, 'set').status, 'ACTIVE');
});

test('Goal checks the actual launcher and pin before suggesting an upgrade', t => {
    const { root, write } = fixture(t);
    write(preview.MANAGED_CLIENT, legacyClient);
    assert.throws(() => command(root, 'set'), /已登记的托管 Web 客户端/);
    pinClient(write, currentClient);
    write('bench-preview.cjs', currentClient);
    assert.throws(() => command(root, 'set'), /已登记的托管 Web 客户端/);
    assert.equal(command(root, 'status').status, 'EMPTY');
});

test('Goal compatibility follows the pinned launcher, including pre-header Goal bundles', t => {
    const { root, write } = fixture(t);
    const play = t.mock.method(preview, 'play', () => assert.fail('must not launch a legacy client'));
    assert.ok(currentClient.startsWith(preview.GOAL_RECEIPTS + '\n'));
    pinClient(write, currentClient.replace(preview.GOAL_RECEIPTS, '// cocos-game-goal-receipts:v2'));
    assert.throws(() => command(root, 'set'), /Game Goal.*cocos agent install --upgrade/);
    const unmarked = currentClient.slice(currentClient.indexOf("'use strict';"));
    pinClient(write, unmarked);
    const first = command(root, 'set');
    assert.equal(first.status, 'ACTIVE');
    pinClient(write, legacyClient);
    for (const result of [command(root, 'status'), command(root, 'verify'), stop(root, 0)]) {
        assert.equal(result.status, 'UNVERIFIED');
        assert.match(result.diagnostic, /cocos agent install --upgrade/);
    }
    assert.equal(play.mock.callCount(), 0);
    assert.equal(command(root, 'pause').status, 'PAUSED');
    assert.throws(() => command(root, 'resume'), /cocos agent install --upgrade/);
    assert.equal(command(root, 'status').status, 'PAUSED');
    pinClient(write, currentClient);
    assert.equal(command(root, 'resume').goal, first.goal);
    pinClient(write, legacyClient);
    assert.equal(command(root, 'clear', first.goal).status, 'CLEARED');
});

test('goal management is opt-in, preserves frozen criteria, pauses, and rejects late results', t => {
    const { root, write } = fixture(t);
    assert.deepEqual(command(root, 'status'), { status: 'EMPTY' });
    assert.equal(context(root), '');
    assert.equal(stop(root), null);
    const state = path.join(root, '.cocos-agent/game-goal.sqlite3');
    assert.equal(fs.existsSync(state), false);
    write('settings/game-agent-playtest.json', { ...plan, steps: [{ ...step, after: 0 }] });
    assert.throws(() => command(root, 'set'));
    assert.equal(fs.existsSync(state), false);
    write('settings/game-agent-playtest.json', plan);
    const first = command(root, 'set');
    assert.ok(context(root).includes(first.goal));
    assert.throws(() => command(root, 'set'));
    assert.equal(command(root, 'pause').status, 'PAUSED');
    assert.equal(context(root), '');
    assert.equal(stop(root), null);
    assert.throws(() => command(root, 'verify'));
    assert.equal(command(root, 'resume').status, 'ACTIVE');
    write('settings/game-agent-playtest.json', { ...plan, steps: [{ ...step, after: 2 }] });
    const spy = t.mock.method(preview, 'play', () => {
        command(root, 'pause');
        return { status: 'PASS' };
    });
    assert.equal(command(root, 'status').status, 'UNVERIFIED');
    assert.equal(command(root, 'verify').status, 'UNVERIFIED');
    assert.equal(stop(root).status, 'UNVERIFIED');
    assert.equal(spy.mock.callCount(), 0);
    write('settings/game-agent-playtest.json', plan);
    assert.equal(command(root, 'verify').status, 'UNVERIFIED');
    assert.equal(spy.mock.callCount(), 1);
    assert.equal(command(root, 'status').status, 'PAUSED');
    assert.throws(() => command(root, 'clear', 'wrong'));
    assert.equal(command(root, 'clear', first.goal).status, 'CLEARED');
    assert.equal(command(root, 'status').status, 'EMPTY');
});

function spacePlan(count) {
    return { ...plan, steps: Array.from({ length: count }, (_, i) => ({ ...step, before: i, after: i + 1 })) };
}

test('goal set checks replayed prefixes and frame sampling before creating the goal database', t => {
    const { root, write } = fixture(t);
    const file = 'settings/game-agent-playtest.json';
    const state = path.join(root, '.cocos-agent/game-goal.sqlite3');
    const shorter = spacePlan(29);
    // Default Space takes 2,560 ms per replayed step. The 30-step plan replays
    // 3 + 6 + ... + 30 steps (422,400 ms), while 29 steps cost 396,800 ms.
    for (const data of [spacePlan(30), { ...shorter, quality: { performance: { samples: 60, maxP95Ms: 400 } } }]) {
        write(file, data);
        assert.throws(() => command(root, 'set'), /试玩时间|预算/);
        assert.equal(fs.existsSync(state), false);
    }
    write(file, shorter);
    assert.equal(command(root, 'set').status, 'ACTIVE');
});

test('goal set requires the minimum replay time to be strictly below 420,000 ms', t => {
    const { root, write } = fixture(t);
    const data = spacePlan(30);
    // The first step runs ten times, so shortening it by 240 ms reaches exactly 420,000 ms.
    data.steps[0].timeoutMs = 2260;
    write('settings/game-agent-playtest.json', data);
    assert.throws(() => command(root, 'set'), /试玩时间|预算/);
    assert.equal(fs.existsSync(path.join(root, '.cocos-agent/game-goal.sqlite3')), false);
    data.steps[29].timeoutMs = 2499; // The final step runs once.
    write('settings/game-agent-playtest.json', data);
    assert.equal(command(root, 'set').status, 'ACTIVE');
});

test('resume preserves a paused legacy goal whose locked plan exceeds the replay budget', t => {
    const { root, write } = fixture(t);
    const { goal } = command(root, 'set');
    command(root, 'pause');
    // Simulate a previous release accepting the long plan, including its matching digest.
    const raw = JSON.stringify(spacePlan(30));
    write('settings/game-agent-playtest.json', raw);
    const db = new DatabaseSync(path.join(root, '.cocos-agent/game-goal.sqlite3'));
    try {
        db.prepare('UPDATE goal SET digest=? WHERE id=?').run(sha(raw), goal);
        const query = db.prepare('SELECT * FROM goal');
        const before = query.all();
        assert.throws(() => command(root, 'resume'), /试玩时间|预算/);
        assert.deepEqual(query.all(), before);
        assert.throws(() => command(root, 'set'));
        assert.deepEqual(query.all(), before);
        assert.equal(command(root, 'status').status, 'PAUSED');
    } finally { db.close(); }
});

function goalTurns(t) {
    const { root, write } = fixture(t);
    const web = require('../web-playtest/request-hook.cjs');
    const db = web.state(root);
    function prompt(text, session = 'one') {
        const result = web.event(db, root, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: text });
        if (db.isTransaction) db.exec('COMMIT');
        return result.hookSpecificOutput.additionalContext;
    }
    function bind(id) {
        try {
            const result = web.bind(db, root, id, ['fire']);
            db.exec('COMMIT');
            return result.request;
        } finally {
            if (db.isTransaction) db.exec('ROLLBACK');
        }
    }
    const request = hint => hint.match(/bind ([0-9a-f]{32})/)[1];
    const associate = () => bind(request(prompt('fire')));
    const finish = () => web.event(db, root, { hook_event_name: 'Stop', session_id: 'one' });
    return { root, write, db, prompt, request, associate, bind, finish };
}

test('only an explicit continuation of the last bound game goal carries over in the same session', t => {
    const { root, write, db, prompt, associate } = goalTurns(t);
    // Windows requires the database to be closed before fixture cleanup runs.
    try {
        const first = command(root, 'set');
        associate();
        assert.match(prompt('继续修复', 'other'), /playtest bind/);
        assert.match(prompt('继续修复'), /沿用上轮/);
        assert.match(prompt('continue.'), /沿用上轮/);
        assert.match(prompt('继续修复，换一种玩法'), /playtest bind/);
        assert.match(prompt('继续'), /playtest bind/);
        associate();
        command(root, 'clear', first.goal);
        command(root, 'set');
        assert.match(prompt('继续修复'), /playtest bind/);
        associate();
        write('settings/game-agent-playtest.json', { ...plan, intent: 'fire again' });
        const changed = prompt('继续修复');
        assert.match(changed, /playtest bind/);
        assert.match(changed, /原需求|需求原文/);
    } finally { db.close(); }
});

test('binding a goal set after submission works without a prior link table and respects its locked plan', t => {
    const { root, write, db, prompt, request, bind } = goalTurns(t);
    try {
        const id = request(prompt('fire'));
        // A project may still use the previous installer when its CLI is updated.
        db.exec('DROP TABLE IF EXISTS web_goal_turns');
        command(root, 'set');
        write('settings/game-agent-playtest.json', { ...plan, intent: 'a different goal' });
        assert.throws(() => bind(id), /方案已变化/);
        write('settings/game-agent-playtest.json', plan);
        assert.equal(bind(id), id);
        assert.match(prompt('继续'), /沿用上轮/);
    } finally { db.close(); }
});

test('a broken continuation plan starts an unbound turn and prevents inheritance across the gap', t => {
    const { root, write, db, prompt, request, associate, bind, finish } = goalTurns(t);
    const file = 'settings/game-agent-playtest.json';
    try {
        command(root, 'set');
        for (const broken of ['{', undefined, {}]) {
            const previous = associate();
            if (broken === undefined) fs.unlinkSync(path.join(root, file));
            else write(file, broken);

            const hint = prompt('继续');
            assert.ok(hint.includes(file), hint);
            assert.match(hint, /原需求|需求原文/);
            const current = request(hint);
            assert.notEqual(current, previous);
            const turn = db.prepare('SELECT plan, selected FROM web_turns WHERE id=?').get(current);
            assert.equal(turn.plan, null);
            assert.equal(turn.selected, null);
            assert.equal(db.prepare('SELECT 1 FROM web_goal_turns').get(), undefined);
            assert.equal(db.prepare('SELECT 1 FROM command_sessions WHERE id=?').get(previous), undefined);
            assert.throws(() => bind(current));
            assert.equal(command(root, 'verify').status, 'UNVERIFIED');

            write(file, plan);
            assert.throws(() => bind(previous), /请求已结束|替代/);
            assert.throws(() => bind(current), /原文/);
            const stop = finish().hookSpecificOutput;
            assert.equal(stop.decision, 'block');
            assert.match(stop.reason, /原需求/);
            const retry = prompt('继续');
            assert.match(retry, /playtest bind/);
            assert.match(retry, /原需求|需求原文/);
            associate();
            assert.match(prompt('继续'), /沿用上轮/);
        }
    } finally { db.close(); }
});

test('goal rejects a bare PASS and distinguishes execution failure from missing evidence', t => {
    const { root, write } = fixture(t);
    command(root, 'set');
    const play = t.mock.method(preview, 'play', () => ({ status: 'PASS', exit_code: 0 }));
    assert.equal(command(root, 'verify').status, 'UNVERIFIED');
    play.mock.mockImplementation(() => ({ status: 'FAIL', exit_code: 1, stage: 'browser', diagnostic: 'two bullets' }));
    assert.equal(command(root, 'verify').status, 'FAIL');
    assert.equal(command(root, 'status').last, 'FAIL');
    write(preview.MANAGED_CLIENT, 'changed');
    assert.equal(command(root, 'verify').status, 'UNVERIFIED');
    assert.equal(play.mock.callCount(), 2);
});

test('review compares the frozen requirements against inputs, controls, visual, engine and HUD evidence', () => {
    review(plan, report, launch.uuid);
    for (const change of [{ requirement: 'other' }, { inputs: [] }, { observe: {} }, { after: 2 }, { idle: 1 },
        { controlAfter: 3 }, { controlSamples: 0 }, { before: 10 }]) {
        assert.throws(() => review(plan, { ...report, steps: [{ ...row, ...change }] }, launch.uuid));
    }
    for (const change of [{ steps: [] }, { localResourcesOnly: false }, { visual: {} }, { visual: { visible: true, frames: [] } }, { errors: ['render'] },
        { scene: 'assets/Other.scene' }, { screenshots: ['game-only.png'] }]) {
        assert.throws(() => review(plan, { ...report, ...change }, launch.uuid));
    }
    const withReference = { ...report, launchScenes: [launch, launch, launch] };
    assert.throws(() => review({ ...plan, meshEffect: { nodes: ['Ship'] } }, withReference, launch.uuid), /MeshRenderer/);
    assert.throws(() => review({ ...plan, profilerHud: { afterStep: 0, targets: [{ name: 'goal' }] } }, withReference, launch.uuid), /Profiler HUD/);
    assert.throws(() => review({ ...plan, quality: { performance: { maxP95Ms: 20 } } }, report, launch.uuid));
    const unchanged = { ...step, unchanged: true, before: 3 };
    delete unchanged.after;
    const stable = { ...row, unchanged: true, samples: 3, before: 3, controlBefore: 3, controlAfter: 3, idle: 3 };
    const repeated = { ...plan, steps: [step, unchanged] };
    const screenshots = [...report.screenshots, 'step-2.png'];
    review(repeated, { ...withReference, steps: [row, stable], screenshots }, launch.uuid);
    assert.throws(() => review(repeated, { ...withReference, steps: [row, { ...stable, after: 4 }], screenshots }, launch.uuid));
});

function evidence(root, write) {
    write(plan.scene, []);
    write(plan.scene + '.meta', { uuid: launch.uuid });
    const dir = path.join('temp', 'game-agent-web', 'run-X');
    const receipt = { status: 'PASS', stage: 'browser', exit_code: 0, execution: 'COMPLETED', build_exit_code: 0,
        browser_exit_code: 0, local_resources_only: true, evidence: path.join(dir, 'browser.json'),
        build_evidence: path.join(dir, 'build.log') };
    write(receipt.evidence, report);
    write(receipt.build_evidence, 'build log');
    assert.throws(() => audit(root, plan, receipt));
    for (const name of report.screenshots) write(path.join(dir, name), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    return receipt;
}

test('independent QA compares every launch against the project scene, including same-name controls', t => {
    const { root, write } = fixture(t);
    const receipt = evidence(root, write);
    const other = { ...launch, uuid: '1c51db54-12f0-40cd-86a6-209ba8f0d7b4' };
    const extra = 'assets/chapter-two/Demo.scene';
    const multi = { ...plan, extraScenes: [extra] };
    write(extra, []);
    write(extra + '.meta', { uuid: other.uuid });
    audit(root, multi, receipt);
    for (const launchScenes of [undefined, [], [launch], [other, launch], [launch, other], [launch, { name: 'Demo' }]]) {
        write(receipt.evidence, { ...report, launchScenes });
        assert.throws(() => audit(root, multi, receipt), /UUID/);
    }
    write(receipt.evidence, report);
    for (const uuid of [other.uuid, '', undefined]) {
        write(plan.scene + '.meta', { uuid });
        assert.throws(() => audit(root, plan, receipt), /UUID/);
    }
    write(plan.scene + '.meta', '{');
    assert.throws(() => audit(root, plan, receipt), /Demo\.scene\.meta/);
    write(plan.scene + '.meta', { uuid: other.uuid });
    assert.throws(() => audit(root, multi, receipt), /重复/);
});

test('Text scene QA checks both browser pages against the actual launch asset and current format', t => {
    const { root, write } = fixture(t);
    const receipt = evidence(root, write);
    const text = { ...plan, scene: 'assets/Demo.Tscene' };
    const actual = { ...report, scene: text.scene };
    write('settings/cocos.config.json', { sceneFormat: 'text' });
    write(text.scene, '---');
    write(text.scene + '.meta', { uuid: launch.uuid });
    write(receipt.evidence, actual);
    audit(root, text, receipt);
    for (const change of [{ name: 'Other' }, { uuid: '1c51db54-12f0-40cd-86a6-209ba8f0d7b4' }]) {
        write(receipt.evidence, { ...actual, launchScenes: [launch, { ...launch, ...change }] });
        assert.throws(() => audit(root, text, receipt), /UUID/);
    }
    write(receipt.evidence, actual);
    write('settings/cocos.config.json', { sceneFormat: 'json' });
    assert.throws(() => audit(root, text, receipt), /sceneFormat=json/);
});

test('QA reads linked scene assets like the project snapshot', { skip: process.platform === 'win32' }, t => {
    const { root, write } = fixture(t);
    const receipt = evidence(root, write);
    for (const name of [plan.scene, plan.scene + '.meta']) {
        const file = path.join(root, name);
        fs.renameSync(file, file + '.source');
        fs.symlinkSync(file + '.source', file);
    }
    audit(root, plan, receipt);
});

test('independent audit binds the browser JSON, log and screenshots and rejects missing files or path escapes', t => {
    const { root, write } = fixture(t);
    const receipt = evidence(root, write);
    const proof = audit(root, plan, receipt);
    write(receipt.build_evidence, 'replaced');
    assert.notEqual(audit(root, plan, receipt).digest, proof.digest);
    assert.throws(() => audit(root, plan, { ...receipt, execution: 'FAILED' }));
    assert.throws(() => audit(root, plan, { ...receipt, evidence: '../browser.json' }));
});

test('Goal status and Stop recognize the default Playwright browser until the executable changes', t => {
    const { locateBrowser } = require('../web-playtest/portable-tools.cjs');
    const { buildInputFingerprint } = require('../web-playtest/build-inputs.cjs');
    const { root, write } = fixture(t);
    const sdk = fixture(t);
    const runtime = fixture(t);
    sdk.write('dist/cli.js', '');
    sdk.write('packages/engine/package.json', {});
    const browser = path.join(runtime.root, 'browser.exe');
    runtime.write('playwright/package.json', { name: 'playwright-core' });
    runtime.write('browser.exe', 'first');
    fs.chmodSync(browser, 0o755);
    runtime.write('playwright/launcher.cjs', `exports.chromium = { executablePath: () => ${JSON.stringify(browser)} };`);
    const original = process.env;
    t.after(() => { process.env = original; });
    process.env = { ...original, COCOS_AGENT_SDK: sdk.root, COCOS_AGENT_NODE: process.execPath, COCOS_ENGINE_ROOT: '',
        PLAYWRIGHT_MODULE: path.join(runtime.root, 'playwright/launcher.cjs'), CHROME_BIN: '', SELENIUM_REMOTE_URL: '' };
    const goal = command(root, 'set');
    const resolved = resolvePlaytestEngine(root);
    const tools = { ...resolved, ...locateBrowser(root, resolved) };
    assert.equal(tools.chrome, browser);
    const files = evidence(root, write);
    const inputs = buildInputFingerprint(tools, root, path.join(root, 'temp/game-agent-web'), performance.now() + 60000);
    assert.equal(inputs?.reusable, true, inputs?.diagnostic);
    const source = sourceFingerprint(root);
    const receipt = { ...files, source, plan_sha256: goal.plan_sha256, sdk: tools.sdk, engine: tools.engine,
        sdk_initialization: null, engine_key: tools.engineKey, build_inputs: inputs.digest,
        build_identity: receiptKeyFor({ source, planDigest: goal.plan_sha256, pin: preview.clientPin(root), tools })(inputs) };
    const play = t.mock.method(preview, 'play', () => receipt);
    assert.equal(command(root, 'verify').status, 'PASS');
    assert.equal(command(root, 'status').status, 'PASS');
    assert.equal(stop(root, 0).reused, true);
    assert.equal(play.mock.callCount(), 1);
    runtime.write('browser.exe', 'replaced');
    assert.equal(command(root, 'status').status, 'UNVERIFIED');
    process.env.SELENIUM_REMOTE_URL = 'http://localhost:4444';
    assert.equal(buildInputFingerprint(tools, root, path.join(root, 'temp/game-agent-web'), performance.now() + 60000).reusable, false);
});

test('browser lookup prefers an explicit executable, then the default headless shell, then full Chromium', t => {
    const { locateBrowser } = require('../web-playtest/portable-tools.cjs');
    const original = process.env;
    t.after(() => { process.env = original; });
    process.env = { ...original, PWDEBUG: '' };
    const { root, write } = fixture(t);
    const shell = path.join(root, 'shell.exe');
    const full = path.join(root, 'full.exe');
    write('node_modules/playwright/package.json', { name: 'playwright' });
    write('node_modules/playwright/index.js', `exports.chromium = { executablePath: () => ${JSON.stringify(full)} };`);
    write('node_modules/playwright-core/lib/coreBundle.js', `exports.registry = { registry: {
        findExecutable: name => name === 'chromium-headless-shell' && { executablePath: () => ${JSON.stringify(shell)} },
    } };`);
    const lookup = chrome => locateBrowser(root, { node: process.execPath, sdk: root, paths: { chrome } }).chrome;
    assert.equal(lookup(), '');
    write('full.exe', 'full');
    fs.chmodSync(full, 0o755);
    assert.equal(lookup(), full);
    write('shell.exe', 'headless');
    fs.chmodSync(shell, 0o755);
    assert.equal(lookup(), shell);
    assert.equal(lookup(full), full);
    process.env.PWDEBUG = '1';
    assert.equal(lookup(), full);
    process.env.PWDEBUG = '';
    assert.throws(() => lookup(path.join(root, 'missing.exe')), /Chrome/);
    fs.unlinkSync(full);
    assert.equal(lookup(), shell);
    write('node_modules/playwright/package.json', { name: 'custom-launcher' });
    write('node_modules/playwright/index.js', "require('fs').writeFileSync(__filename + '.ran', '');");
    assert.equal(lookup(), '');
    assert.equal(fs.existsSync(path.join(root, 'node_modules/playwright/index.js.ran')), false);
});

test('Goal reuses a verified turn only with the same normalized build environment and reusable inputs', t => {
    const { root, write } = fixture(t);
    const original = process.env;
    t.after(() => { process.env = original; });
    process.env = { ...original, COCOS_AGENT_SDK: root, COCOS_AGENT_NODE: process.execPath, GAME_VARIANT: 'blue' };
    write('dist/cli.js', '');
    write('packages/engine/package.json', {});
    const goal = command(root, 'set');
    const tools = resolvePlaytestEngine(root);
    const browser = { chrome: process.execPath, playwright: __filename };
    const inputs = { digest: sha('same files'), reusable: true };
    const files = evidence(root, write);
    const source = sourceFingerprint(root);
    const receipt = { ...files, source, plan_sha256: goal.plan_sha256, sdk: tools.sdk, engine: tools.engine,
        sdk_initialization: null, engine_key: tools.engineKey, build_inputs: inputs.digest };
    t.mock.method(require('../web-playtest/portable-tools.cjs'), 'locateBrowser', () => browser);
    const scan = t.mock.method(require('../web-playtest/build-inputs.cjs'), 'buildInputFingerprint', () => inputs);
    const play = t.mock.method(preview, 'play', () => ({ ...receipt, build_identity: receiptKeyFor({
        source, planDigest: goal.plan_sha256, pin: preview.clientPin(root), tools: { ...tools, ...browser },
    })(inputs) }));
    assert.equal(command(root, 'verify').status, 'PASS');
    assert.equal(scan.mock.callCount(), 0);
    process.env.TMPDIR = root;
    assert.equal(stop(root, 0).reused, true);
    assert.equal(play.mock.callCount(), 1);
    process.env.GAME_VARIANT = 'green';
    assert.equal(command(root, 'status').status, 'UNVERIFIED');
    assert.equal(stop(root, 0).status, 'PASS');
    assert.equal(play.mock.callCount(), 2);
    inputs.reusable = false;
    assert.equal(command(root, 'status').status, 'UNVERIFIED');
    assert.equal(stop(root, 0).status, 'PASS');
    assert.equal(play.mock.callCount(), 3);
    inputs.reusable = true;
    assert.equal(command(root, 'status').status, 'UNVERIFIED');
    assert.equal(stop(root, 0).status, 'PASS');
    assert.equal(play.mock.callCount(), 4);

    // An older host may return a PASS without negotiating the caller's environment.
    const hosted = { ...play.mock.calls.at(-1).result, transport: 'project-host' };
    play.mock.mockImplementation(() => ({ ...hosted }));
    const scans = scan.mock.callCount();
    assert.equal(command(root, 'verify').status, 'PASS');
    process.env.GAME_VARIANT = 'red';
    const mismatch = command(root, 'verify');
    assert.equal(mismatch.status, 'UNVERIFIED');
    assert.match(mismatch.diagnostic, /宿主/);
    assert.equal(scan.mock.callCount(), scans);

    // A client or host returning preview-only evidence is not a changed build.
    play.mock.mockImplementation(() => ({ ...hosted, build_inputs: undefined, build_identity: undefined }));
    const incomplete = command(root, 'verify');
    assert.equal(incomplete.status, 'UNVERIFIED');
    assert.match(incomplete.diagnostic, /回执.*cocos agent install --upgrade/);
    assert.equal(scan.mock.callCount(), scans);
});
