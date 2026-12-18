'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { basename, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { readHook, emitHook, nodeToolCommand, statePath, transaction } = require('./hook-io.cjs');
const { clientPin, projectClient, matchesCompilerCache, guidance, record } = require('./pink-project-preview.cjs');
const { gameFingerprint } = require('../scripts/playtest-gate.cjs');

const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const TERM_ID = /\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i;
const APPLICATION_ID = 0x43504642;
const DATABASE = 'cocos-preview-feedback.sqlite3';
const DELIVER = '当前工程的真实浏览器试玩已通过，交付门禁已接收这份验收。直接用本回执汇报修复和试玩结果，结束本轮。'
    + '不再读取 Hook、数据库或重复执行试玩。若需求中仍有未测试的动作，只补验缺少的动作。';

function direct(command, root) {
    if (typeof command !== 'string' || !command || command.length > 4000) return false;
    const projectRunner = join(root, 'tools/cocos-game-development/hooks/pink-project-preview.cjs');
    if (command.trim() === nodeToolCommand(projectRunner)) return true;
    const text = process.platform === 'win32' ? command.replace(/\\/g, '/') : command;
    const pattern = /(?:(?:"[^"]*"|'[^']*'|\\[^\n]|[^\s'";&|\\])+|&&|;)/gy;
    let args = [];
    let cursor = 0;
    while (cursor < text.length) {
        cursor += /^\s*/.exec(text.slice(cursor))[0].length;
        if (cursor === text.length) break;
        pattern.lastIndex = cursor;
        const match = pattern.exec(text);
        if (!match) return false;
        args.push(match[0].replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_, double, single, escaped) => double ?? single ?? escaped));
        cursor = pattern.lastIndex;
    }
    if (args[0] === 'cd' && args[2] === '&&') {
        if (fs.realpathSync.native(resolve(root, args[1])) !== root) return false;
        args = args.slice(3);
    }
    const suffix = args.indexOf(';');
    if (suffix >= 0) {
        const tail = args.slice(suffix + 1);
        if (!['echo', 'printf'].includes(tail[0]) || tail.some(token => [';', '&&'].includes(token))) return false;
        args = args.slice(0, suffix);
    }
    if (args.length < 2) return false;
    const [executable, ...rest] = args;
    if (/^cocos(?:\.cmd|\.exe)?$/i.test(basename(executable)) && rest.join(' ') === 'tools playtest') return rest.length === 2;
    if (!/^node(?:\.exe)?$/i.test(basename(executable)) || rest.length !== 1) return false;
    const script = fs.realpathSync(resolve(root, rest[0]));
    return [projectClient(root), projectRunner, join(__dirname, 'pink-project-preview.cjs')].includes(script);
}

function pinnedClient(root) {
    const client = projectClient(root);
    const expected = clientPin(root);
    const info = fs.lstatSync(client, { throwIfNoEntry: false });
    if (expected && info?.isFile() && fs.realpathSync(client) === client
        && createHash('sha256').update(fs.readFileSync(client)).digest('hex') === expected) return expected;
    return null;
}

// Record attempts at PreToolUse. Completion order and millisecond timestamps cannot order overlapping runs.
function latestCall(db, session) {
    return db.prepare('SELECT rowid, * FROM calls WHERE session=? ORDER BY rowid DESC LIMIT 1').get(session);
}

function observedPass(root, session, current, submitted) {
    try {
        const path = statePath(root, DATABASE, false);
        if (!fs.lstatSync(path, { throwIfNoEntry: false })?.isFile()) return '';
        const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
        try {
            if (db.prepare('PRAGMA application_id').get().application_id !== APPLICATION_ID) return '';
            const row = latestCall(db, session);
            return row?.status === 'PASS' && row.opened >= submitted && row.fingerprint === current
                && row.client === pinnedClient(root) ? row.source.slice(0, 16) : '';
        } finally { db.close(); }
    } catch { return ''; }
}

function* parsedReceipts(output) {
    const text = output.replace(ANSI, '').replace(/\r/g, '\n');
    for (const match of text.matchAll(/^[ \t]*\{/gm)) {
        const start = match.index + match[0].length - 1;
        let depth = 1;
        let string = false;
        let escaped = false;
        for (let cursor = start + 1; cursor < text.length && cursor - start <= 65536; cursor++) {
            const char = text[cursor];
            if (string) {
                if (!escaped && char === '"') string = false;
                escaped = !escaped && char === '\\';
                continue;
            }
            if (char === '"') string = true;
            else if (char === '{') depth++;
            else if (char === '}' && --depth === 0) {
                try {
                    const candidate = JSON.parse(text.slice(start, cursor + 1));
                    if (['PASS', 'FAIL', 'UNVERIFIED'].includes(candidate?.status) && Object.hasOwn(candidate, 'exit_code')) yield candidate;
                } catch { /* Shell banners can contain non-JSON braces. */ }
                break;
            }
        }
    }
}

function durable(root, db, started, now) {
    // A file without a call ID cannot distinguish concurrent terminals, even across sessions.
    const since = started.opened;
    const overlap = db.prepare(`SELECT 1 FROM calls WHERE rowid<>?
        AND (finished>=? OR (finished IS NULL AND opened>=?)) LIMIT 1`).get(started.rowid, since, now - 1200);
    if (overlap) return undefined;
    const directory = join(root, '.bench-ipc');
    const requests = [];
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (!entry.isFile() || !/^[0-9a-f]{32}\.request$/.test(entry.name)) continue;
            if (fs.statSync(join(directory, entry.name)).mtimeMs < since * 1000) continue;
            requests.push(join(directory, entry.name.replace(/\.request$/, '.response.json')));
            if (requests.length > 1) return undefined;
        }
    }
    const file = requests[0] ?? join(root, 'temp/game-agent-web/latest.json');
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.mtimeMs < since * 1000 || info.size > 65536 || fs.realpathSync(file) !== file) return undefined;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return requests.length ? data : data?.result;
}

function ownedDatabase(path) {
    const file = fs.openSync(path, 'r');
    try {
        const header = Buffer.alloc(72);
        return fs.readSync(file, header) === header.length && header.subarray(0, 16).toString() === 'SQLite format 3\0'
            && header.readUInt32BE(68) === APPLICATION_ID;
    } finally { fs.closeSync(file); }
}

function openTables(db, existed, now) {
    const id = db.prepare('PRAGMA application_id').get().application_id;
    if (id !== APPLICATION_ID) {
        if (existed || id || db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) return false;
        db.exec(`PRAGMA application_id=${APPLICATION_ID}`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS calls (session TEXT, call TEXT, opened REAL, terminal TEXT,
            fingerprint TEXT, client TEXT, status TEXT, source TEXT, finished REAL, PRIMARY KEY(session,call));
        CREATE TABLE IF NOT EXISTS seen (session TEXT, failure TEXT, seen REAL, PRIMARY KEY(session,failure));`);
    // Older databases kept successes separately from calls, losing the ordering of failed attempts.
    // Only new calls can have a verified status. Do not import legacy passes.
    const fields = new Set(db.prepare('PRAGMA table_info(calls)').all().map(row => row.name));
    for (const field of ['fingerprint', 'client', 'status', 'source', 'finished']) {
        if (!fields.has(field)) db.exec(`ALTER TABLE calls ADD COLUMN ${field} ${field === 'finished' ? 'REAL' : 'TEXT'}`);
    }
    db.prepare('DELETE FROM calls WHERE opened<?').run(now - 86400);
    db.prepare('DELETE FROM seen WHERE seen<?').run(now - 86400);
    return true;
}

function feedback(event, root) {
    const { hook_event_name: name, tool_name: tool, tool_input: args, session_id: session, tool_use_id: call } = event ?? {};
    if (!['PreToolUse', 'PostToolUse'].includes(name) || !['run_in_terminal', 'get_terminal_output'].includes(tool)
        || !args || typeof args !== 'object' || tool === 'run_in_terminal' && !direct(args.command, root)
        || event.cwd && fs.realpathSync.native(event.cwd) !== root) return {};
    if (![session, call].every(value => typeof value === 'string' && value.length && value.length <= 1024)
        || tool === 'get_terminal_output' && name !== 'PostToolUse') return {};
    const client = pinnedClient(root);
    if (!client) return {};
    const database = statePath(root, DATABASE, tool === 'run_in_terminal');
    const existed = Boolean(fs.lstatSync(database, { throwIfNoEntry: false }));
    if (tool === 'get_terminal_output' && !existed || existed && !ownedDatabase(database)) return {};
    const now = Date.now() / 1000;
    const db = new DatabaseSync(database, { timeout: 1000 });
    let failure;
    try {
        db.exec('PRAGMA trusted_schema=OFF');
        const result = transaction(db, () => {
            if (!openTables(db, existed, now)) return {};
            if (name === 'PreToolUse') {
                db.prepare("INSERT OR IGNORE INTO calls (session,call,opened,fingerprint,client,status) VALUES (?,?,?,?,?,'pending')")
                    .run(session, call, now, gameFingerprint(root), client);
                return {};
            }
            const output = event.tool_response;
            if (typeof output !== 'string') return {};
            const started = latestCall(db, session);
            if (started?.status !== 'pending' || started.client !== client || started.opened < now - 1200) return {};
            if (tool === 'run_in_terminal' ? started.call !== call : !started.terminal || started.terminal !== args.id) return {};
            const receipts = [...parsedReceipts(output)];
            if (receipts.length > 1) return {};
            const receipt = receipts[0] ?? (!output.trim() && durable(root, db, started, now));
            if (!receipt || typeof receipt !== 'object') {
                if (tool === 'run_in_terminal') {
                    const ids = new Set(output.match(new RegExp(TERM_ID, 'gi')) ?? []);
                    if (ids.size === 1) db.prepare('UPDATE calls SET terminal=? WHERE session=? AND call=?').run([...ids][0], session, call);
                }
                return {};
            }
            const { diagnostic, source } = receipt;
            const sha = typeof source === 'string' && /^[a-f0-9]{64}$/.test(source);
            const after = sha && gameFingerprint(root);
            const current = sha && (after === started.fingerprint || matchesCompilerCache(root, receipt, started.fingerprint, after));
            const passed = current && receipt.status === 'PASS' && receipt.exit_code === 0 && receipt.stage === 'browser';
            const failed = current && receipt.status === 'FAIL' && receipt.exit_code === 1;
            db.prepare('UPDATE calls SET status=?,source=?,finished=?,fingerprint=? WHERE rowid=?')
                .run(passed ? 'PASS' : failed ? 'FAIL' : 'UNVERIFIED', sha ? source : null, now,
                    current ? after : started.fingerprint, started.rowid);
            if (passed) {
                return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: DELIVER } };
            }
            if (!failed || typeof diagnostic !== 'string' || !diagnostic.trim() || receipt.knowledge) return {};
            const hint = guidance(root, diagnostic);
            const { knowledge = '', next_step: next = '' } = hint;
            if (!knowledge && !next) return {};
            const key = createHash('sha256').update([source, diagnostic.trim().split(/\r?\n/, 1)[0], knowledge, next].join('\0')).digest('hex');
            if (db.prepare('INSERT OR IGNORE INTO seen VALUES (?,?,?)').run(session, key, now).changes !== 1) return {};
            db.exec('DELETE FROM seen WHERE rowid IN (SELECT rowid FROM seen ORDER BY seen DESC LIMIT 1 OFFSET 256)');
            failure = { ...receipt, ...hint };
            const reference = knowledge ? `${next ? ' 参考 ' : '首错参考 '}${knowledge}。` : '';
            return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: next + reference } };
        });
        if (failure) {
            try { record(root, 'terminal', failure); } catch { /* Local history does not affect feedback. */ }
        }
        return result;
    } finally { db.close(); }
}

if (require.main === module) {
    try { emitHook(feedback(readHook(), fs.realpathSync.native(process.cwd()))); }
    catch { emitHook({}); }
}
module.exports = { observedPass, feedback, direct };
