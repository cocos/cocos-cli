'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { openState } = require('./web-source.cjs');

const turnsId = 0x43575431;
const hostId = 0x43574831;

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-web-state-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, 'temp/game-agent-web');
    fs.mkdirSync(folder, { recursive: true });
    const run = (args, input) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args],
        { cwd: root, encoding: 'utf8', input, timeout: 10000 });
    return { turns: path.join(folder, 'turns.sqlite3'), host: path.join(folder, 'host.sqlite3'), run };
}

function execute(file, sql) {
    const db = new DatabaseSync(file);
    try { db.exec(sql); } finally { db.close(); }
}

test('a hook can retry after SQLite created the file but the first owner transaction did not commit', t => {
    const { turns, run } = fixture(t);
    const interrupted = run(['-e', `
        const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
        db.exec('BEGIN IMMEDIATE; PRAGMA application_id=${turnsId}');
        process.exit(0);
    `, turns]);
    assert.equal(interrupted.status, 0, interrupted.stderr);
    assert.equal(fs.statSync(turns).size, 0);
    const request = session_id => run([require.resolve('./request-hook.cjs')],
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'Create a game', session_id }));
    for (const session of ['first', 'second']) {
        const result = request(session);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(JSON.parse(result.stdout).hookSpecificOutput?.additionalContext, result.stdout);
    }
    const db = new DatabaseSync(turns, { readOnly: true });
    try {
        assert.equal(db.prepare('PRAGMA application_id').get().application_id, turnsId);
        assert.equal(db.prepare('SELECT count(*) AS count FROM web_turns').get().count, 2);
    } finally { db.close(); }
});

test('foreground playback recovers an empty or already owned host database without lease tables', t => {
    const { host, run } = fixture(t);
    for (const sql of ['', `PRAGMA application_id=${hostId}`]) {
        execute(host, sql);
        const result = run(['-e', 'require(process.argv[1]).main([], { root: process.cwd() })', require.resolve('./client.cjs')]);
        // No plan is present. Reaching plan validation means the client found no active lease.
        assert.equal(result.status, 2, result.stderr);
        assert.equal(JSON.parse(result.stdout).stage, 'plan', result.stdout);
        const db = new DatabaseSync(host, { readOnly: true });
        try {
            assert.equal(db.prepare('PRAGMA application_id').get().application_id, hostId);
            assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .all().map(row => row.name), ['host', 'requests']);
        } finally { db.close(); }
        fs.unlinkSync(host);
    }
});

test('schema initialization failure rolls back the state claim and permits a retry', t => {
    const { turns } = fixture(t);
    assert.throws(() => openState(turns, turnsId, 'CREATE TABLE partial(x); CREATE TABLE partial(y)').close(), /already exists/);
    assert.equal(fs.statSync(turns).size, 0);
    const db = openState(turns, turnsId, 'CREATE TABLE partial(x)');
    db.close();
});

test('state initialization preserves foreign databases and refuses links to empty files', t => {
    const { turns, host } = fixture(t);
    for (const sql of [`PRAGMA application_id=${hostId}`, 'PRAGMA user_version=9', 'CREATE TABLE ledger(x); INSERT INTO ledger VALUES (7)']) {
        execute(turns, sql);
        const original = fs.readFileSync(turns);
        assert.throws(() => openState(turns, turnsId), /保留已有数据库/);
        assert.deepEqual(fs.readFileSync(turns), original);
        fs.unlinkSync(turns);
    }
    fs.writeFileSync(host, '');
    for (const file of [turns, turns + '-journal', turns + '-shm', turns + '-wal']) {
        fs.linkSync(host, file);
        assert.throws(() => openState(turns, turnsId), /保留已占用/);
        assert.equal(fs.statSync(host).size, 0);
        fs.unlinkSync(file);
    }
});
