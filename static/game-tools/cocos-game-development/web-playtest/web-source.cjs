'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const projectFiles = [
    'assets', 'settings', 'build-templates', 'package.json', 'tsconfig.json', 'profiles', 'extensions',
    'preview-template', 'project.json', 'cocos.config.json', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'node_modules/.package-lock.json',
];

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

function compareNames(left, right) {
    const a = Array.from(process.platform === 'win32' ? left.toLowerCase() : left);
    const b = Array.from(process.platform === 'win32' ? right.toLowerCase() : right);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const difference = a[i].codePointAt(0) - b[i].codePointAt(0);
        if (difference) return difference;
    }
    return a.length - b.length;
}

function sourceFingerprint(root) {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    function addFile(file) {
        const relative = path.relative(root, file);
        const fileHash = createHash('sha256');
        const fd = fs.openSync(file, 'r');
        try {
            let bytes;
            while ((bytes = fs.readSync(fd, chunk)) > 0) fileHash.update(chunk.subarray(0, bytes));
        } finally {
            fs.closeSync(fd);
        }
        hash.update(`${relative}\0`);
        hash.update(fileHash.digest());
    }
    function visit(file) {
        const info = fileInfo(file);
        if (!info) return;
        const followed = info.isSymbolicLink() ? fs.statSync(file, { throwIfNoEntry: false }) : info;
        if (followed?.isDirectory()) {
            if (info.isSymbolicLink()) throw new Error(`请在当前工程内配置实际构建目录，暂不支持目录链接：${path.relative(root, file)}`);
            for (const name of fs.readdirSync(file).sort(compareNames)) visit(path.join(file, name));
        } else if (followed?.isFile() && path.basename(file) !== '.DS_Store') {
            addFile(file);
        }
    }
    for (const name of projectFiles) visit(path.join(root, name));
    return hash.digest('hex');
}

function openState(file, applicationId) {
    for (const suffix of ['', '-journal', '-shm', '-wal']) {
        const info = fileInfo(file + suffix);
        if (info && (!info.isFile() || info.nlink !== 1)) {
            throw new Error(`保留已占用的试玩状态文件：${path.basename(file + suffix)}`);
        }
    }
    const existed = Boolean(fileInfo(file));
    const db = new DatabaseSync(file, { timeout: 5000 });
    try {
        db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
        const owner = db.prepare('PRAGMA application_id').get().application_id;
        if (owner !== applicationId) {
            if (existed || owner || db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
                throw new Error(`保留已有数据库 ${path.basename(file)}。请维护者核对并移开冲突文件后重试。`);
            }
            db.exec(`PRAGMA application_id=${Number(applicationId)}`);
        }
        db.exec('COMMIT');
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

module.exports = { assertUnlinked, fileInfo, openState, sha, sourceFingerprint };
