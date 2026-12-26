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

module.exports = { assertUnlinked, fileInfo, openState, sha, sourceFingerprint };
