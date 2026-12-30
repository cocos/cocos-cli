'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { sourceFingerprint } = require('../scripts/project-files.cjs');

function fileInfo(file) {
    try { return fs.lstatSync(file); } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
    }
}

function sha(value) {
    return createHash('sha256').update(value).digest('hex');
}

function assertUnlinked(root, relative) {
    const parts = relative.split(path.sep);
    let target = root;
    for (const part of parts) {
        target = path.join(target, part);
        if (fileInfo(target)?.isSymbolicLink()) throw new Error(`试玩状态路径不能使用链接：${relative}`);
    }
    return target;
}

function openState(file, applicationId, schema) {
    for (const suffix of ['', '-journal', '-shm', '-wal']) {
        const info = fileInfo(file + suffix);
        if (info && (!info.isFile() || info.nlink !== 1)) {
            throw new Error(`保留已占用的试玩状态文件：${path.basename(file + suffix)}`);
        }
    }
    const db = new DatabaseSync(file, { timeout: 5000 });
    try {
        db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
        const owner = db.prepare('PRAGMA application_id').get().application_id;
        if (owner !== applicationId) {
            // A crash before the first commit can leave a zero-byte file. Check it under
            // the write lock so a concurrent initializer's committed state takes precedence.
            const info = fileInfo(file);
            if (owner || !info?.isFile() || info.nlink !== 1 || info.size !== 0 ||
                db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
                throw new Error(`保留已有数据库 ${path.basename(file)}。请维护者核对并移开冲突文件后重试。`);
            }
            db.exec(`PRAGMA application_id=${Number(applicationId)}`);
        }
        if (schema) db.exec(schema);
        db.exec('COMMIT');
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

function plan(root) {
    const file = assertUnlinked(root, path.join('settings', 'game-agent-playtest.json'));
    const info = fs.statSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 128000) {
        throw new Error('请核对 settings/game-agent-playtest.json，格式见 .cocos-agent/web-playtest.md。');
    }
    const raw = fs.readFileSync(file);
    const data = JSON.parse(raw.toString('utf8'));
    if (!Array.isArray(data?.steps)) throw new Error('验收方案缺少 steps。');
    return { digest: sha(raw), data };
}

// Resolve the plan against this project for both build and independent QA.
// The launch path is always first. Never infer a scene asset from its basename.
function projectScenes(root, data) {
    const scenes = [];
    const ids = new Set();
    for (const name of new Set([data.scene, ...(data.extraScenes ?? [])])) {
        // projectSnapshot and the build copy both follow individual asset file links.
        const scene = path.join(root, name);
        const meta = scene + '.meta';
        if (!fs.statSync(scene, { throwIfNoEntry: false })?.isFile() || !fs.statSync(meta, { throwIfNoEntry: false })?.isFile()) {
            throw new Error(`请核对工程场景及其 .meta：${name}`);
        }
        let uuid;
        try { uuid = JSON.parse(fs.readFileSync(meta, 'utf8'))?.uuid; }
        catch { throw new Error(`无法读取场景 UUID：${name}.meta`); }
        if (typeof uuid !== 'string' || !uuid.trim() || uuid !== uuid.trim() || ids.has(uuid)) {
            throw new Error(`场景 .meta 的 UUID 缺失、无效或重复：${name}`);
        }
        ids.add(uuid);
        scenes.push({ url: `db://${name}`, uuid });
    }
    return scenes;
}

module.exports = { plan, projectScenes, assertUnlinked, fileInfo, openState, sha, sourceFingerprint };
