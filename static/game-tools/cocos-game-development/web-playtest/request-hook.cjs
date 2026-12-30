'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { emitHook, nodeToolCommand } = require('../hooks/hook-io.cjs');
const { playtestProject } = require('../scripts/agent-release.cjs');
const { ROLE_RECEIPTS, commandTurn, requiresPlaytest, submissionBaseline, verdict } = require('../hooks/pink-command-preview.cjs');
const { play, matchesCompilerCache } = require('../hooks/pink-project-preview.cjs');
const { plan, assertUnlinked, fileInfo, openState, playtestGuide, sha, sourceFingerprint } = require('./web-source.cjs');
const { inputFingerprint } = require('../scripts/playtest-inputs.cjs');
const { globalEngineConfigPath, playtestBinding, splitEngineSelection, statIfPresent } = require('../scripts/engine-selection.cjs');
const { fileHash } = require('../scripts/project-files.cjs');

const transcriptTail = 256 * 1024;
const maxEventBytes = 1024 * 1024;

function state(root, create = true) {
    const folder = assertUnlinked(root, path.join('temp', 'game-agent-web'));
    const file = path.join(folder, 'turns.sqlite3');
    if (create) fs.mkdirSync(folder, { recursive: true });
    else if (!fileInfo(file)?.size) return null;
    return openState(file, 0x43575431, create &&
        `CREATE TABLE IF NOT EXISTS web_turns (session TEXT PRIMARY KEY, id TEXT UNIQUE, prompt TEXT,
            baseline TEXT, check_unedited INTEGER, plan TEXT, selected TEXT, prompted INTEGER DEFAULT 0)`);
}

// Older installations and projects without a Game Goal have no link table.
function takeGoalLink(db, session) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_goal_turns'").get()) {
        return db.prepare('DELETE FROM web_goal_turns WHERE session=? RETURNING request,goal').get(session);
    }
}

function associate(db, session, id, digest, selected, goal) {
    const changed = db.prepare('UPDATE web_turns SET plan=?, selected=?, prompted=0 WHERE session=? AND id=?')
        .run(digest, selected, session, id).changes;
    if (!changed) throw new Error('本轮已由新请求替代，请使用新请求编号。');
    if (goal) {
        db.exec('CREATE TABLE IF NOT EXISTS web_goal_turns (session TEXT PRIMARY KEY, request TEXT, goal TEXT)');
        db.prepare('INSERT OR REPLACE INTO web_goal_turns VALUES (?,?,?)').run(session, id, goal);
    } else takeGoalLink(db, session);
    db.prepare("UPDATE command_sessions SET baseline='',phase='pending' WHERE id=? AND phase IN ('checked','halted','pending')").run(id);
}

function bind(db, root, id, steps) {
    db.exec('BEGIN IMMEDIATE');
    const prior = db.prepare('SELECT session,prompt FROM web_turns WHERE id=?').get(id);
    if (!prior) throw new Error('该请求已结束或编号错误。请使用本会话最近的开工回执。');
    const { digest, data } = plan(root, { bindingOnly: true });
    const requirements = new Set([
        ...data.steps.flatMap(step => [step.requirement, ...(step.alsoCovers ?? [])]),
        ...(data.profilerHud?.targets ?? []).map(target => target.name),
    ]);
    for (const name of steps) {
        if (!name.trim() || !requirements.has(name) || !prior.prompt.includes(name)) {
            throw new Error(`“${name}”须同时是本轮用户原文片段和已登记的步骤名称、alsoCovers 或 profilerHud 目标名称。`);
        }
    }
    const current = activeGoal(root)?.active(root);
    if (current && current.plan_sha256 !== digest) throw new Error('验收方案已变化，请先核对锁定的 Game Goal。');
    associate(db, prior.session, id, digest, JSON.stringify(steps), current?.goal);
    return { request: id, plan_sha256: digest, requirements: steps };
}

function bindHint(root, request) {
    const installedHook = path.join(root, 'tools/cocos-game-development/web-playtest/web-request.cjs');
    const fallback = nodeToolCommand(installedHook, ['bind', request, '本轮原文中的步骤']);
    return '有可玩内容后，由你按原需求生成或复用 settings/game-agent-playtest.json。' +
        `自行运行 cocos tools playtest bind ${request} "本轮原文中的步骤"（可列多项），再实际试玩。` +
        `若当前终端找不到 cocos，从游戏根使用安装时登记的 Node 入口：\n${fallback}\n` +
        '方案' + playtestGuide(root).note;
}

function transcriptTime(value) {
    const match = typeof value === 'string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z$/.exec(value);
    if (!match) throw new Error('Expected a UTC timestamp');
    const instant = new Date(`${match[1]}Z`);
    if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 19) !== match[1]) {
        throw new Error('Expected a UTC timestamp');
    }
    return instant.getTime() / 1000 + Number(match[2] ?? 0);
}

function readableTail(file, session) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const info = fs.fstatSync(fd);
        if (!info.isFile()) return null;
        const header = Buffer.alloc(Math.min(info.size, 16384));
        const headerLength = fs.readSync(fd, header, 0, header.length, 0);
        const headerEnd = header.subarray(0, headerLength).indexOf(10) + 1;
        if (!headerEnd) return null;
        const first = JSON.parse(header.subarray(0, headerEnd).toString('utf8'));
        if (first.type !== 'session.start' || first.data?.version !== 1 || first.data.producer !== 'copilot-agent' || first.data.sessionId !== session) return null;
        const offset = Math.max(headerEnd, info.size - transcriptTail);
        const tail = Buffer.alloc(Math.min(info.size - offset, transcriptTail));
        const actual = tail.subarray(0, fs.readSync(fd, tail, 0, tail.length, offset));
        if (actual.at(-1) !== 10) return null;
        const start = offset > headerEnd ? actual.indexOf(10) + 1 : 0;
        return new TextDecoder('utf-8', { fatal: true }).decode(actual.subarray(start, -1)).split(/\r?\n/);
    } finally { fs.closeSync(fd); }
}

function responseInterrupted(document, submitted) {
    try {
        const stopTime = transcriptTime(document.timestamp);
        const file = document.transcript_path;
        const session = document.session_id;
        if (!path.isAbsolute(file) || path.basename(file) !== `${session}.jsonl` ||
            path.basename(path.dirname(file)) !== 'transcripts' || !fileInfo(file)?.isFile()) return false;
        const records = readableTail(file, session);
        if (!records?.length) return false;
        let turn;
        for (const line of records.reverse()) {
            const record = JSON.parse(line);
            const at = transcriptTime(record.timestamp);
            if (at > stopTime) continue;
            if (at < submitted) return false;
            if (!turn) {
                if (record.type !== 'assistant.turn_end') return false;
                turn = record.data?.turnId;
                if (typeof turn !== 'string' || !turn) return false;
            } else if (record.type === 'assistant.turn_start') {
                // A successful model result, even an empty one, has an assistant.message.
                return record.data?.turnId === turn;
            } else if (!['tool.execution_start', 'tool.execution_complete'].includes(record.type)) return false;
        }
    } catch { /* Leave the normal gate enabled if the transcript cannot be attributed. */ }
    return false;
}

const stopped = message => ({ continue: false, stopReason: '试玩 UNVERIFIED。' + message });

function activeGoal(root) {
    return fileInfo(path.join(root, '.cocos-agent/game-goal.sqlite3')) ? require('../scripts/game-goal.cjs') : null;
}

const continuation = /^(?:继续(?:修复|修复上次问题|完成当前目标)?|继续上次任务|continue(?: fixing)?|resume)(?:[。.!！])?$/iu;

// Retire the last request in the same transaction as the host turn. Reading
// the plan is optional for inheritance, never a prerequisite for registration.
function replaceTurn(db, session, request, prompt, baseline, checkUnedited) {
    const old = db.prepare('SELECT id,plan,selected FROM web_turns WHERE session=?').get(session);
    const link = old && takeGoalLink(db, session);
    if (old) db.prepare('DELETE FROM command_sessions WHERE id=?').run(old.id);
    db.prepare('INSERT OR REPLACE INTO web_turns (session,id,prompt,baseline,check_unedited) VALUES (?,?,?,?,?)')
        .run(session, request, prompt, baseline, Number(checkUnedited));
    return old && link?.request === old.id ? { ...old, goal: link.goal } : null;
}

function carryOver(root, active, old) {
    if (!old?.selected || old.goal !== active.goal || old.plan !== active.plan_sha256) return {};
    let digest;
    try { ({ digest } = plan(root, { bindingOnly: true })); }
    catch { return { diagnostic: '无法读取或解析 settings/game-agent-playtest.json，请恢复锁定的方案。' }; }
    if (digest !== old.plan) return { diagnostic: 'settings/game-agent-playtest.json 已变化，请核对锁定的方案。' };
    return { selected: old.selected };
}

function submit(db, root, document, session, fingerprint, compact) {
    const { prompt } = document;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('缺少本轮用户原文，请检查 UserPromptSubmit 事件。');
    const request = randomUUID().replace(/-/g, '');
    const goals = activeGoal(root);
    const active = goals?.active(root);
    const continuing = Boolean(active && continuation.test(prompt.trim()));
    const verifyUnedited = continuing || requiresPlaytest(prompt);
    // A continuation always needs verification. A broken input must not
    // prevent it from replacing the previous turn before the next Stop.
    const current = continuing ? '' : submissionBaseline(fingerprint);
    commandTurn(db, 'UserPromptSubmit', request, () => current, null, 480, { verifyUnedited });
    const old = replaceTurn(db, session, request, prompt, current, verifyUnedited);
    const goal = active && goals.context(root, active);
    const { selected, diagnostic } = continuing ? carryOver(root, active, old) : {};
    if (selected) {
        associate(db, session, request, active.plan_sha256, selected, active.goal);
        return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: goal + ' 已沿用上轮关联步骤。' } };
    }
    if (goal) {
        const hint = 'cocos tools playtest bind ' + request + ' "原文步骤"';
        const action = continuing ? (diagnostic ?? '') + '本轮无法沿用。仅当本轮原文含所需步骤时运行 ' + hint +
            '，否则请用户重发原需求，再用新回执绑定。' : '先 ' + hint + '。';
        return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: goal + ' ' + action } };
    }
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: compact
        ? `玩法交付按 .cocos-agent/web-playtest.md 自行验收，先 cocos tools playtest bind ${request} "原文步骤"。`
        : '涉及玩法交付时先实现，再验收。' + bindHint(root, request) } };
}

function event(db, root, document, { compact = false } = {}) {
    const name = document?.hook_event_name;
    if (!['UserPromptSubmit', 'Stop'].includes(name)) return {};
    const sessionId = document.session_id;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 1024 ||
        document.cwd && fs.realpathSync.native(document.cwd) !== root) throw new Error('请核对游戏工作区与本轮 Hook 会话。');
    const session = sha(sessionId);
    // The browser reports the bytes staged in its disposable project. A turn
    // must also notice dependency-only repairs and changes to the SDK binding.
    // Resolve script dependencies without starting a browser or loading game code.
    let source;
    let turnKey;
    const fingerprint = () => {
        source = sourceFingerprint(root);
        const binding = playtestBinding(root);
        const inputs = [binding];
        if (binding.sdk && !binding.override.value && splitEngineSelection(binding.sdk)) {
            for (const config of [globalEngineConfigPath(), path.join(binding.sdk, 'config.local.json')]) {
                inputs.push(config, statIfPresent(config)?.isFile() && fileHash(config).toString('hex'));
            }
        }
        // Both sides of a cache transition must match this same SDK binding.
        turnKey = game => sha(JSON.stringify([game, ...inputs]));
        return turnKey(inputFingerprint(root, source));
    };
    if (name === 'UserPromptSubmit') return submit(db, root, document, session, fingerprint, compact);
    const row = db.prepare('SELECT * FROM web_turns WHERE session=?').get(session);
    if (!row) return stopped('尚无本会话的 UserPromptSubmit。');
    const request = row.id;
    if (document.transcript_path) {
        const turn = db.prepare('SELECT submitted FROM command_sessions WHERE id=?').get(request);
        if (turn && responseInterrupted(document, turn.submitted)) return {};
    }
    const unchanged = !row.plan && row.baseline === fingerprint();
    if (!row.check_unedited && !row.plan && unchanged) return {};
    let digest;
    try { ({ digest } = plan(root, { bindingOnly: true })); } catch { /* A missing or invalid plan is unverified. */ }
    if (!row.plan || row.plan !== digest) {
        const prompted = db.prepare('UPDATE web_turns SET prompted=1 WHERE id=? AND prompted=0').run(request).changes;
        if (!prompted) return stopped('本轮仍缺实际试玩证据。交付状态待验。');
        if (!row.plan && row.check_unedited && continuation.test(row.prompt.trim())) {
            return { hookSpecificOutput: { hookEventName: name, decision: 'block',
                reason: '试玩 UNVERIFIED。本轮未能沿用上轮步骤，缺少需求原文时请用户重发原需求。' } };
        }
        const reason = unchanged
            ? 'Agent 需继续完成本轮任务。需要新增玩法时先做到可玩，再按开工指引自行准备并运行验收。'
            : 'Agent 需按开工指引自行核对当前试玩方案并实际验收。';
        return { hookSpecificOutput: { hookEventName: name, decision: 'block', reason: '试玩 UNVERIFIED。' + reason } };
    }
    const run = () => {
        const goal = activeGoal(root);
        const since = goal && db.prepare('SELECT submitted FROM command_sessions WHERE id=?').get(request)?.submitted;
        const receipt = goal?.stop(root, since) ?? play(root, 480, { trigger: 'stop' });
        if (receipt.status === 'PASS') {
            if (receipt.plan_sha256 !== digest) return ['UNVERIFIED', '浏览器实际使用的方案与本轮关联的方案不同。'];
            if (receipt.source !== source) return ['UNVERIFIED', '浏览器实际使用的源码与当前游戏不同。'];
        }
        return ROLE_RECEIPTS && receipt.plan_sha256 === digest ? receipt : verdict(receipt);
    };
    const result = commandTurn(db, name, request, fingerprint, run, 480,
        { repairLimit: 3, receiptSource: () => source,
            matchesCompilerCache: (receipt, before, after) => matchesCompilerCache(root, receipt, before, after, turnKey) });
    const active = db.prepare('SELECT id,plan FROM web_turns WHERE session=?').get(session);
    if (!active || active.id !== request || active.plan !== digest) return stopped('本次试玩期间已提交新请求或更换验收方案。');
    if (result.systemMessage) {
        return { systemMessage: `本轮已关联步骤的浏览器试玩 PASS。${JSON.parse(row.selected).join('、')}。` };
    }
    return result;
}

async function readEvent() {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += data.length;
        if (size > maxEventBytes) throw new Error('Hook 事件过大');
        chunks.push(data);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

async function main(args) {
    if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
        console.log('Usage: cocos tools playtest bind <request-id> <原文步骤...>');
        return;
    }
    const binding = args[0] === 'bind';
    let result;
    let db;
    try {
        if (args.length && (!binding || args.length < 3)) throw new Error('Usage: cocos tools playtest bind <request-id> <原文步骤...>');
        const root = binding ? playtestProject() : fs.realpathSync.native(process.cwd());
        const document = binding ? null : await readEvent();
        if (!binding && !['UserPromptSubmit', 'Stop'].includes(document?.hook_event_name)) return emitHook({});
        db = state(root, document?.hook_event_name === 'UserPromptSubmit');
        if (!db) throw new Error('缺少开工回执，请从游戏工程根目录运行，并先通过宿主提交请求。');
        result = binding ? bind(db, root, args[1], args.slice(2)) : event(db, root, document);
        if (db.isTransaction) db.exec('COMMIT');
    } catch (error) {
        if (db?.isTransaction) db.exec('ROLLBACK');
        if (binding || args.length) {
            console.error(error.message);
            process.exitCode = 2;
            return;
        }
        result = stopped(error.message);
    } finally { db?.close(); }
    emitHook(result);
}

module.exports = { main, bind, event, state, responseInterrupted };
if (require.main === module) void main(process.argv.slice(2));
