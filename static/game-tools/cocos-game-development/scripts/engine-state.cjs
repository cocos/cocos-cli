'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { deflateSync, inflateSync } = require('node:zlib');
const { sortedJson } = require('./engine-format.cjs');

const STATE_FILE = '.cocos-agent/engine-state-v1.sqlite3';

// Both installation and standalone learning can be the first writer. Keep existing
// project rules intact, including CRLF, and ignore SQLite journals as well as the DB.
function ensureStateIgnore(project, extra = []) {
    const file = path.join(project, path.dirname(STATE_FILE), '.gitignore');
    const rules = ['/' + path.basename(STATE_FILE) + '*', ...extra];
    try {
        fs.writeFileSync(file, [...rules, '/.gitignore', ''].join('\n'), { flag: 'wx' });
        return;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error(`保留被其他文件或链接占用的忽略规则：${file}`);
    const content = fs.readFileSync(file, 'utf8');
    const lines = new Set(content.replace(/^\uFEFF/, '').split(/\r?\n/));
    const missing = rules.filter(rule => !lines.has(rule));
    if (!missing.length) return;
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    const separator = !content || content.endsWith('\n') ? '' : newline;
    const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    try {
        const current = fs.fstatSync(fd);
        if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1 || current.size !== info.size) {
            throw new Error(`忽略规则已发生变化，请重试：${file}`);
        }
        fs.writeFileSync(fd, separator + missing.join(newline) + newline);
    } finally { fs.closeSync(fd); }
}

function get(db, key, fallback = null) {
    const row = db.prepare('SELECT value FROM state WHERE key=?').get(key);
    return row ? JSON.parse(inflateSync(row.value).toString('utf8')) : fallback;
}

function put(db, key, value) {
    db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run(key, deflateSync(Buffer.from(sortedJson(value)), { level: 1 }));
}

function learningBindings(db) {
    const bindings = get(db, 'bindings', {});
    // Older engine-only bindings did not record the auto-selected CLI.
    if (bindings.engine && !bindings.cli && !Object.hasOwn(bindings, 'engineCli')) {
        const sources = get(db, 'observed')?.sources;
        if (sources?.engine?.root === bindings.engine) bindings.engineCli = sources.cli?.root ?? null;
    }
    return bindings;
}

module.exports = { STATE_FILE, ensureStateIgnore, get, put, learningBindings };
