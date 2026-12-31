'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { randomUUID } = require('node:crypto');
const { plan, assertUnlinked, fileInfo, openState, sha, sourceFingerprint } = require('../web-playtest/web-source.cjs');
const { ensureStateIgnore } = require('./engine-state.cjs');
const { playtestProject } = require('./agent-release.cjs');
const { identify } = require('./game-profile.cjs');
const { receiptKeyFor } = require('./playtest-identity.cjs');
const { planOf } = require('./playtest-plan.cjs');
const { assertReplayBudget } = require('./playtest-budget.cjs');
const { audit } = require('./game-qa.cjs');
const { resolvePlaytestEngine, matchesPlaytestEngine } = require('./engine-selection.cjs');
const preview = require('../hooks/pink-project-preview.cjs');

const statePath = path.join('.cocos-agent', 'game-goal.sqlite3');
const usage = 'Usage: cocos agent goal set | status | verify | pause | resume | clear <id> [--project DIR] [--full]';
const invalid = message => ({ status: 'UNVERIFIED', exit_code: 2, stage: 'qa', diagnostic: message.slice(0, 500) });

// One explicitly accepted plan per project. No worker, timer, or model session.
function withGoal(root, create, work) {
    const file = assertUnlinked(root, statePath);
    if (!create && !fileInfo(file)) return work(null, null);
    if (create) ensureStateIgnore(root, ['/game-goal.sqlite3*']);
    const db = openState(file, 0x43474731, 'CREATE TABLE IF NOT EXISTS goal (slot INTEGER PRIMARY KEY CHECK(slot=1), ' +
        'id TEXT, digest TEXT, title TEXT, paused INTEGER DEFAULT 0, revision INTEGER DEFAULT 0, result TEXT)');
    try {
        const row = db.prepare('SELECT * FROM goal WHERE slot=1').get();
        return work(db, row);
    } finally { db.close(); }
}

function describe(row) {
    return { goal: row.id, intent: row.title, plan_sha256: row.digest };
}

function locked(root, row) {
    const current = plan(root);
    if (current.digest !== row.digest) throw new Error('验收方案已变化。请保留原条件，变更需求须由开发者确认后重设目标。');
    return current.data;
}

function managed(root) {
    const { major } = identify(root);
    if (major && major !== 4) throw new Error('该版本未接入 4.x 托管试玩。');
    const client = assertUnlinked(root, path.normalize(preview.MANAGED_CLIENT));
    const pin = preview.clientPin(root);
    const bytes = pin && fileInfo(client)?.isFile() && fs.readFileSync(client);
    if (!bytes || pin !== sha(bytes) || preview.projectClient(root) !== client) {
        throw new Error('Game Goal 需使用已登记的托管 Web 客户端。');
    }
    preview.assertManagedProtocol(root, client, undefined, { source: bytes.toString('utf8'), goal: true });
    return pin;
}

function active(root) {
    return withGoal(root, false, (_, row) => row && !row.paused ? describe(row) : null);
}

function context(root, goal = active(root)) {
    return goal ? 'Game Goal ' + goal.goal + ' 已锁定。交付只跑 cocos agent goal verify，失败修实现，勿改验收条件。' : '';
}

function proof(root, data, receipt, { pin = managed(root), freshlyChecked = false }) {
    if (receipt.source !== sourceFingerprint(root)) throw new Error('游戏源码已变化。');
    const tools = resolvePlaytestEngine(root);
    if (!matchesPlaytestEngine(receipt, tools)) throw new Error('引擎或 SDK 选择已变化。');
    // Only the pinned client knows whether the actual build was reusable.
    // A one-off run can still pass QA, but cannot satisfy a later status or Stop.
    const identity = receipt.build_identity;
    const freshInputs = freshlyChecked && /^[a-f0-9]{64}$/.test(receipt.build_inputs);
    if (freshlyChecked && !freshInputs && !identity) {
        throw new Error('试玩回执缺少 Game Goal 构建信息。请运行 cocos agent install --upgrade，若已启动试玩宿主请重启。');
    }
    // Reconcile a hosted PASS with the caller, even for an older launcher.
    // The pinned client already scanned these files at the end of the run.
    if (!freshInputs || (identity && receipt.transport === 'project-host')) {
        const browser = require('../web-playtest/portable-tools.cjs').locateBrowser(root, tools);
        const active = { ...tools, ...browser };
        const inputs = freshInputs ? { digest: receipt.build_inputs, reusable: true }
            : require('../web-playtest/build-inputs.cjs').buildInputFingerprint(active,
                root, path.join(root, 'temp/game-agent-web'), performance.now() + 60000);
        if (!inputs?.digest) throw new Error(inputs?.diagnostic || '无法复核当前构建输入。');
        const key = receiptKeyFor({ source: receipt.source, planDigest: receipt.plan_sha256, pin, tools: active });
        if (!identity || identity !== key(inputs)) {
            throw new Error(freshInputs
                ? '试玩宿主与当前验收环境不一致。请核对工程试玩客户端版本及工具配置后再验收。'
                : '构建输入或环境已变动，请重新验收。');
        }
    }
    const { digest, summary } = receipt.status === 'FAIL' ? { digest: 'failed' } : audit(root, data, receipt);
    return { key: identity && sha(JSON.stringify([identity, digest])), summary };
}

function current(root, row, data, previous, pin) {
    const receipt = previous.receipt;
    if (receipt.plan_sha256 !== row.digest || !previous.key || proof(root, data, receipt, { pin }).key !== previous.key) {
        throw new Error('构建输入或运行证据已变动，请重新验收。');
    }
    return receipt;
}

function verify(root, db, row, { trigger = 'author', since } = {}) {
    const data = locked(root, row);
    const pin = managed(root);
    const previous = row.result && JSON.parse(row.result);
    // Stop can acknowledge an explicit verification from this turn, including
    // a performance run. A new explicit verify still requests new timing data.
    if (trigger === 'stop' && previous?.finished >= since && previous.key) {
        let verified;
        try { verified = current(root, row, data, previous, pin); }
        catch { /* Re-test changed inputs with the original, locked criteria. */ }
        if (verified) {
            if (!db.prepare('SELECT 1 FROM goal WHERE id=? AND revision=?').get(row.id, row.revision)) {
                return invalid('复核期间目标已变化。');
            }
            return { ...verified, reused: true };
        }
    }
    const receipt = preview.play(root, 480, { trigger, goal: true });
    let checked;
    try {
        locked(root, row);
        if (receipt.status === 'PASS') {
            if (receipt.plan_sha256 !== row.digest) throw new Error('浏览器使用了不同的验收方案。');
            checked = proof(root, data, receipt, { freshlyChecked: true });
            receipt.qa = checked.summary;
        } else if (receipt.status === 'FAIL' && receipt.stage === 'browser' && receipt.plan_sha256 === row.digest &&
            receipt.build_inputs && receipt.local_resources_only) {
            // Keep the first diagnostic even if the SDK is no longer available.
            try { checked = proof(root, data, receipt, { freshlyChecked: true }); } catch { /* No reuse. */ }
        }
    } catch (error) {
        Object.assign(receipt, invalid(error.message));
    }
    const result = JSON.stringify({ receipt, key: checked?.key, finished: Date.now() / 1000 });
    // Do not hold a database lock during a build or attach a late result to a new goal.
    const updated = db.prepare('UPDATE goal SET result=?,revision=revision+1 WHERE id=? AND revision=? AND paused=0')
        .run(result, row.id, row.revision);
    if (!updated.changes) return invalid('验收期间目标已变化或已有其他结果。');
    return receipt;
}

function stop(root, since) {
    try {
        return withGoal(root, false, (db, row) => !row || row.paused ? null : verify(root, db, row, { trigger: 'stop', since }));
    } catch (error) { return invalid(error.message); }
}

function command(root, action, id) {
    if (action === 'set') {
        managed(root);
        const { data, digest } = plan(root);
        assertReplayBudget(planOf(data));
        return withGoal(root, true, (db, row) => {
            if (row) throw new Error('已有目标 ' + row.id + '。重设需先确认并清除旧目标。');
            const goal = randomUUID().replaceAll('-', '').slice(0, 16);
            db.prepare('INSERT INTO goal(slot,id,digest,title) VALUES(1,?,?,?)').run(goal, digest, data.intent.slice(0, 240));
            return { goal, intent: data.intent.slice(0, 240), plan_sha256: digest, status: 'ACTIVE', steps: data.steps.length };
        });
    }
    return withGoal(root, false, (db, row) => {
        if (!row && action === 'status') return { status: 'EMPTY' };
        if (!row) throw new Error('尚未设置 Game Goal。');
        const base = describe(row);
        if (action === 'clear') {
            if (id !== row.id || !db.prepare('DELETE FROM goal WHERE id=? AND revision=?').run(id, row.revision).changes) {
                throw new Error('目标编号不匹配或状态已变化。');
            }
            return { goal: id, status: 'CLEARED' };
        }
        if (action === 'pause' || action === 'resume') {
            if (action === 'resume') {
                managed(root);
                assertReplayBudget(planOf(locked(root, row)));
            }
            const changed = db.prepare('UPDATE goal SET paused=?,revision=revision+1 WHERE id=? AND revision=?')
                .run(Number(action === 'pause'), row.id, row.revision);
            if (!changed.changes) throw new Error('目标已变化。');
            return { ...base, status: action === 'pause' ? 'PAUSED' : 'ACTIVE' };
        }
        if (row.paused) {
            if (action === 'verify') throw new Error('目标已暂停。');
            return { ...base, status: 'PAUSED' };
        }
        try {
            if (action === 'verify') return { ...base, ...verify(root, db, row) };
            const data = locked(root, row);
            const pin = managed(root);
            if (!row.result) return { ...base, status: 'ACTIVE' };
            const previous = JSON.parse(row.result);
            if (previous.receipt.status !== 'PASS') return { ...base, status: 'ACTIVE', last: previous.receipt.status,
                diagnostic: previous.receipt.diagnostic, evidence: previous.receipt.evidence };
            const receipt = current(root, row, data, previous, pin);
            return { ...base, status: 'PASS', evidence: receipt.evidence, qa: receipt.qa };
        } catch (error) { return { ...base, ...invalid(error.message) }; }
    });
}

function main(args) {
    const { values, positionals: [action, ...ids] } = parseArgs({ args, allowPositionals: true, options: {
        project: { type: 'string', short: 'j' }, 'engine-path': { type: 'string' }, full: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) return console.log(usage);
    if (!['set', 'status', 'verify', 'pause', 'resume', 'clear'].includes(action) || ids.length !== Number(action === 'clear')) {
        throw new Error(usage);
    }
    const root = values.project === undefined ? playtestProject() : fs.realpathSync.native(path.resolve(values.project));
    if (values['engine-path'] && ['set', 'resume', 'status', 'verify'].includes(action) &&
        fs.realpathSync.native(values['engine-path']) !== resolvePlaytestEngine(root).engine) {
        throw new Error('Game Goal 与宿主使用同一个已登记引擎。请先用 cocos --engine-path <目录> agent install 登记所选引擎。');
    }
    const result = command(root, action, ids[0]);
    if (action === 'verify' && !values.full) {
        const { goal, status, exit_code, stage, diagnostic, execution, reused, evidence, qa, knowledge, next_step } = result;
        console.log(JSON.stringify({ goal, status, exit_code, stage, execution, reused, evidence, qa,
            diagnostic: diagnostic || undefined, knowledge, next_step }));
    } else console.log(JSON.stringify(result));
    process.exitCode = result.exit_code ?? 0;
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.log(JSON.stringify(invalid(error.message))); process.exitCode = 2; }
}
module.exports = { active, command, context, stop };
