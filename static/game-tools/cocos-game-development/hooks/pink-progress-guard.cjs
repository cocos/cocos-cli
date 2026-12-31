'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { extname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { readHook, emitHook, statePath, transaction } = require('./hook-io.cjs');

const MAX_BYTES = 2 * 1024 * 1024;
const WINDOW = 90;
const HISTORY = 600;
const DATABASE = 'cocos-read-progress.sqlite3';
const ASSETS = new Set(['.ts', '.js', '.tsx', '.scene', '.prefab', '.tscene', '.tprefab', '.effect', '.mtl', '.chunk', '.meta']);
const GUIDES = new Set(['.agents/skills/cocos-game-development', 'docs/game-agent/cocos-game-development']);
const REASON = '同一文件的这个行范围已读过两次，已保存内容无变化。请使用前次结果定位问题；'
    + '需要更多上下文时读取缺少的行，已有修复方案时编辑目标文件，再运行预览验证。';
const COVERED = '前面已读范围完整覆盖这次请求，最近也已回查过一次。请用已有内容检查具体报错；'
    + '如需要新的上下文，读取缺少的行，或编辑代码后运行预览。';

function digest(value) { return createHash('sha256').update(value).digest('hex'); }

function readRange(data) {
    if (!data || typeof data !== 'object') return undefined;
    const keys = Object.keys(data).filter(key => key !== 'filePath');
    if (keys.length === 2 && keys.includes('startLine') && keys.includes('endLine')) {
        const { startLine, endLine } = data;
        if (Number.isInteger(startLine) && Number.isInteger(endLine) && 1 <= startLine && startLine <= endLine) return ['lines', startLine, endLine];
    } else if (keys.every(key => ['offset', 'limit'].includes(key))) {
        const { offset = 1, limit = null } = data;
        if (Number.isInteger(offset) && offset >= 1 && (!Object.hasOwn(data, 'limit') || Number.isInteger(limit) && limit >= 1)) return ['offset', offset, limit];
    }
    return undefined;
}

function fileStamp(info) { return digest([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(',')); }

function sourceInfo(project, data) {
    const region = readRange(data);
    if (!region || typeof data.filePath !== 'string' || data.filePath.split(/[/\\]/).includes('..')) return;
    const path = resolve(project, data.filePath);
    const name = relative(project, path);
    if (!name || name === '..' || name.startsWith(`..${sep}`) || isAbsolute(name)) return;
    const parts = name.split(sep);
    const prefix = parts.slice(0, 3).join('/');
    const suffix = extname(path);
    const isGuide = GUIDES.has(prefix) && (['SKILL.md', 'GUIDE.md'].includes(parts.slice(3).join('/'))
        || ['references', 'examples'].includes(parts[3]) && ['.md', '.ts'].includes(suffix));
    const asset = parts[0] === 'assets' && ASSETS.has(suffix.toLowerCase());
    const example = prefix === 'tools/cocos-game-development/examples' && suffix === '.ts';
    if (!asset && !isGuide && !example && name !== 'AGENTS.md') return;
    if (parts.slice(isGuide ? 1 : 0).some(part => part.startsWith('.'))) return;
    let target = project;
    let stat;
    for (const part of parts) {
        target = join(target, part);
        stat = fs.lstatSync(target, { bigint: true });
        if (stat.isSymbolicLink() || fs.realpathSync(target) !== target) return;
    }
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_BYTES)) return;
    const normalized = parts.join('/');
    const encodedName = JSON.stringify(normalized).replace(/[\u0080-\uffff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
    return { key: digest(`[${encodedName}, [${region.map(value => JSON.stringify(value)).join(', ')}]]`),
        target, stamp: fileStamp(stat), pathKey: digest(normalized),
        bounds: region[0] === 'lines' && region[2] <= MAX_BYTES + 1 && region[2] - region[1] < 300 ? region.slice(1) : null };
}

function byteSignature(target, stamp, bounds) {
    const handle = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const stat = fs.fstatSync(handle, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || fileStamp(stat) !== stamp) return;
        const buffer = Buffer.allocUnsafe(Number(stat.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(handle, buffer, length, buffer.length - length);
            if (!count) break;
            length += count;
        }
        const content = buffer.subarray(0, length);
        if (fileStamp(fs.fstatSync(handle, { bigint: true })) !== stamp || BigInt(length) !== stat.size || content.includes(0)) return;
        const version = `${stamp}:${digest(content)}`;
        if (bounds) {
            try {
                const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
                const lines = text.split(/\r\n|\r|\n/);
                const [start] = bounds;
                const end = Math.min(bounds[1], lines.length);
                if (text.trim() && start <= end && lines.slice(start - 1, end).every(line => line.length <= 4000)) return { version, actual: [start, end] };
            } catch { /* An incomplete UTF-8 read carries no coverage. */ }
        }
        return { version };
    } finally { fs.closeSync(handle); }
}

function reset(db, session, now) {
    db.exec(`CREATE TABLE IF NOT EXISTS turns (s TEXT PRIMARY KEY, opened INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS pending (s TEXT REFERENCES turns(s) ON DELETE CASCADE,
            call TEXT, k TEXT, version TEXT, PRIMARY KEY(s,call));
        CREATE TABLE IF NOT EXISTS reads (s TEXT REFERENCES turns(s) ON DELETE CASCADE,
            k TEXT, version TEXT, hits INTEGER, last_read REAL, PRIMARY KEY(s,k));`);
    db.prepare('DELETE FROM turns WHERE s=? OR opened<?').run(session, now - 7 * 86400);
    db.prepare('INSERT INTO turns VALUES (?,?)').run(session, now);
}

function fullyCovered(db, session, pathKey, version, bounds, now) {
    let [start, end] = bounds;
    const rows = db.prepare(`SELECT lo,hi FROM intervals WHERE s=? AND path=? AND version=?
        AND last_read>? AND last_read<=? AND lo<=? AND hi>=? ORDER BY lo`)
        .all(session, pathKey, version, now - HISTORY, now, end, start);
    for (const row of rows) {
        if (row.lo > start) return false;
        start = Math.max(start, row.hi + 1);
        if (start > end) return true;
    }
    return false;
}

function deny(reason) {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

function observe(db, event, session, call, source, now, response) {
    if (!db.prepare('SELECT 1 FROM turns WHERE s=?').get(session)) return {};
    db.exec(`CREATE TABLE IF NOT EXISTS intervals (s TEXT REFERENCES turns(s) ON DELETE CASCADE,
        path TEXT, version TEXT, lo INTEGER, hi INTEGER, last_read REAL, reviewed REAL, PRIMARY KEY(s,path,lo,hi))`);
    const { key, target, stamp, pathKey, bounds } = source;
    if (event === 'PostToolUse') {
        const pending = db.prepare('SELECT version FROM pending WHERE s=? AND call=? AND k=?').get(session, call, key);
        if (!pending || pending.version.split(':')[0] !== stamp) return {};
        db.prepare('DELETE FROM pending WHERE s=? AND call=? AND k=?').run(session, call, key);
        if (response !== '') return {};
        const observed = byteSignature(target, stamp, bounds);
        if (!observed) return {};
        const { version, actual } = observed;
        db.prepare(`INSERT INTO reads VALUES (?,?,?,1,?) ON CONFLICT(s,k) DO UPDATE SET hits=CASE WHEN version=excluded.version
            THEN min(2,hits+1) ELSE 1 END, version=excluded.version, last_read=excluded.last_read`).run(session, key, version, now);
        if (actual) {
            const reviewed = pending.version === version ? now : null;
            db.prepare(`INSERT INTO intervals VALUES (?,?,?,?,?,?,?) ON CONFLICT(s,path,lo,hi) DO UPDATE SET last_read=excluded.last_read,
                reviewed=CASE WHEN version=excluded.version THEN COALESCE(excluded.reviewed,reviewed)
                ELSE excluded.reviewed END, version=excluded.version`).run(session, pathKey, version, ...actual, now, reviewed);
        }
        return {};
    }
    const row = db.prepare('SELECT version,hits,last_read FROM reads WHERE s=? AND k=?').get(session, key);
    const exact = row && row.hits >= 2 && now - row.last_read >= 0 && now - row.last_read < WINDOW && row.version.startsWith(stamp + ':');
    const overlap = bounds && db.prepare(`SELECT 1 FROM intervals WHERE s=? AND path=? AND version LIKE ?
        AND last_read>? AND last_read<=? AND lo<=? AND hi>=? LIMIT 1`).get(session, pathKey, stamp + ':%', now - HISTORY, now, bounds[1], bounds[0]);
    let pending = stamp;
    if (exact || overlap) {
        const signature = byteSignature(target, stamp);
        if (signature) {
            const { version } = signature;
            if (exact && row.version === version) return deny(REASON);
            if (overlap && fullyCovered(db, session, pathKey, version, bounds, now)) {
                if (db.prepare(`SELECT 1 FROM intervals WHERE s=? AND path=? AND version=? AND reviewed>? AND reviewed<=? LIMIT 1`)
                    .get(session, pathKey, version, now - WINDOW, now)) return deny(COVERED);
                pending = version;
            }
        }
    }
    db.prepare('INSERT OR REPLACE INTO pending VALUES (?,?,?,?)').run(session, call, key, pending);
    return {};
}

function handle(document, project, now = Date.now() / 1000) {
    const event = document?.hook_event_name;
    if (!['UserPromptSubmit', 'PreToolUse', 'PostToolUse'].includes(event)) return {};
    if (event !== 'UserPromptSubmit' && document.tool_name !== 'read_file') return {};
    const validID = id => typeof id === 'string' && id.length > 0 && id.length <= 1024;
    try {
        if (!validID(document.session_id)) return {};
        const root = fs.realpathSync.native(project);
        if (!document.cwd || fs.realpathSync.native(document.cwd) !== root || !fs.statSync(join(root, 'assets')).isDirectory()
            || !fs.statSync(join(root, 'package.json')).isFile()) return {};
        const session = digest(document.session_id);
        let source;
        if (event !== 'UserPromptSubmit') {
            if (!validID(document.tool_use_id) || !fs.lstatSync(join(root, 'temp', DATABASE), { throwIfNoEntry: false })?.isFile()) return {};
            source = sourceInfo(root, document.tool_input);
            if (!source) return {};
        }
        const path = statePath(root, DATABASE);
        try { fs.closeSync(fs.openSync(path, 'wx', 0o600)); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const db = new DatabaseSync(path, { timeout: 1000 });
        try {
            db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
            return transaction(db, () => {
                if (event === 'UserPromptSubmit') { reset(db, session, now); return {}; }
                return observe(db, event, session, digest(document.tool_use_id), source, now, document.tool_response);
            });
        } finally { db.close(); }
    } catch { return {}; }
}

if (require.main === module) {
    try { emitHook(handle(readHook(MAX_BYTES), process.cwd())); }
    catch { emitHook({}); }
}
module.exports = { handle };
