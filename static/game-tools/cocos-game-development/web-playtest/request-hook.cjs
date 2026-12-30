'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { emitHook, nodeToolCommand } = require('../hooks/hook-io.cjs');
const { ROLE_RECEIPTS, commandTurn, requiresPlaytest, submissionBaseline, verdict } = require('../hooks/pink-command-preview.cjs');
const { play, matchesCompilerCache } = require('../hooks/pink-project-preview.cjs');
const { assertUnlinked, fileInfo, openState, playtestGuide, sha, sourceFingerprint } = require('./web-source.cjs');
const { inputFingerprint } = require('../scripts/playtest-inputs.cjs');
const { playtestBinding, splitEngineSelection, statIfPresent } = require('../scripts/engine-selection.cjs');
const { fileHash } = require('../scripts/project-files.cjs');

const transcriptTail = 256 * 1024;
const maxEventBytes = 1024 * 1024;

function state(root) {
    const folder = assertUnlinked(root, path.join('temp', 'game-agent-web'));
    fs.mkdirSync(folder, { recursive: true });
    return openState(path.join(folder, 'turns.sqlite3'), 0x43575431,
        `CREATE TABLE IF NOT EXISTS web_turns (session TEXT PRIMARY KEY, id TEXT UNIQUE, prompt TEXT,
            baseline TEXT, check_unedited INTEGER, plan TEXT, selected TEXT, prompted INTEGER DEFAULT 0)`);
}

function plan(root) {
    const file = path.join(root, 'settings/game-agent-playtest.json');
    const info = fs.statSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 128000) {
        throw new Error('请核对 settings/game-agent-playtest.json，' + playtestGuide(root).note);
    }
    const raw = fs.readFileSync(file);
    const data = JSON.parse(raw.toString('utf8'));
    if (!Array.isArray(data?.steps)) throw new Error('验收方案缺少 steps。');
    return { digest: sha(raw), data };
}

function bind(db, root, id, steps) {
    db.exec('BEGIN IMMEDIATE');
    const prior = db.prepare('SELECT prompt FROM web_turns WHERE id=?').get(id);
    if (!prior) throw new Error('该请求已结束或编号错误。请使用本会话最近的开工回执。');
    const { digest, data } = plan(root);
    const requirements = new Set([
        ...data.steps.flatMap(step => [step.requirement, ...(step.alsoCovers ?? [])]),
        ...(data.profilerHud?.targets ?? []).map(target => target.name),
    ]);
    for (const name of steps) {
        if (!name.trim() || !requirements.has(name) || !prior.prompt.includes(name)) {
            throw new Error(`“${name}”须同时是本轮用户原文片段和已登记的步骤名称、alsoCovers 或 profilerHud 目标名称。`);
        }
    }
    const changed = db.prepare('UPDATE web_turns SET plan=?, selected=?, prompted=0 WHERE id=?')
        .run(digest, JSON.stringify(steps), id).changes;
    if (!changed) throw new Error('本轮已由新请求替代，请使用新请求编号。');
    db.prepare("UPDATE command_sessions SET baseline='',phase='pending' WHERE id=? AND phase IN ('checked','halted','pending')").run(id);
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

function submit(db, root, document, session, fingerprint) {
    const { prompt } = document;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('缺少本轮用户原文，请检查 UserPromptSubmit 事件。');
    const request = randomUUID().replace(/-/g, '');
    const verifyUnedited = requiresPlaytest(prompt);
    const current = submissionBaseline(fingerprint);
    commandTurn(db, 'UserPromptSubmit', request, () => current, null, 480, { verifyUnedited });
    const old = db.prepare('SELECT id FROM web_turns WHERE session=?').get(session);
    if (old) db.prepare('DELETE FROM command_sessions WHERE id=?').run(old.id);
    db.prepare('INSERT OR REPLACE INTO web_turns (session,id,prompt,baseline,check_unedited) VALUES (?,?,?,?,?)')
        .run(session, request, prompt, current, Number(verifyUnedited));
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '涉及玩法交付时先实现，再验收。' + bindHint(root, request) } };
}

function event(db, root, document) {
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
            const config = path.join(binding.sdk, 'config.local.json');
            inputs.push(process.env.COCOS_ENGINE_STORE, statIfPresent(config)?.isFile() && fileHash(config).toString('hex'));
        }
        // Both sides of a cache transition must match this same SDK binding.
        turnKey = game => sha(JSON.stringify([game, ...inputs]));
        return turnKey(inputFingerprint(root, source));
    };
    if (name === 'UserPromptSubmit') return submit(db, root, document, session, fingerprint);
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
    try { ({ digest } = plan(root)); } catch { /* A missing or invalid plan is unverified. */ }
    if (!row.plan || row.plan !== digest) {
        const prompted = db.prepare('UPDATE web_turns SET prompted=1 WHERE id=? AND prompted=0').run(request).changes;
        if (!prompted) return stopped('本轮仍缺实际试玩证据。交付状态待验。');
        const reason = unchanged
            ? 'Agent 需继续完成本轮任务。需要新增玩法时先做到可玩，再按开工指引自行准备并运行验收。'
            : 'Agent 需按开工指引自行核对当前试玩方案并实际验收。';
        return { hookSpecificOutput: { hookEventName: name, decision: 'block', reason: '试玩 UNVERIFIED。' + reason } };
    }
    const run = () => {
        const receipt = play(root, 480, { trigger: 'stop' });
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
        const root = fs.realpathSync.native(process.cwd());
        const document = binding ? null : await readEvent();
        db = state(root);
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

module.exports = { main, responseInterrupted };
if (require.main === module) void main(process.argv.slice(2));
