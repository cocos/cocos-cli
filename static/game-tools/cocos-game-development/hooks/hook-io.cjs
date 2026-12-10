'use strict';

const { lstatSync, mkdirSync, readSync, realpathSync } = require('node:fs');
const { join } = require('node:path');

function readHook(limit = 1024 * 1024) {
    const data = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    while (length < data.length) {
        const n = readSync(0, data, length, data.length - length);
        if (!n) break;
        length += n;
    }
    if (length > limit) throw new Error('Hook event exceeds the size limit');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, length)));
}

function emitHook(result) {
    // Keep the host protocol readable even when its shell decodes output by code page or pipe chunk.
    const encoded = JSON.stringify(result).replace(/[\u0080-\uffff]/g, character =>
        `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
    console.log(encoded);
}

function nodeToolCommand(script, args = []) {
    const argv = [process.execPath, '--disable-warning=ExperimentalWarning', script, ...args];
    if (process.platform === 'win32') {
        return '& ' + argv.map(value => `'${value.replaceAll("'", "''")}'`).join(' ');
    }
    return argv.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(' ');
}

function statePath(project, name, create = true) {
    const folder = join(project, 'temp');
    if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('linked state directory');
    if (create) mkdirSync(folder, { recursive: true });
    if (lstatSync(folder, { throwIfNoEntry: false }) && realpathSync(folder) !== folder) throw new Error('linked state directory');
    const path = join(folder, name);
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
        const info = lstatSync(path + suffix, { throwIfNoEntry: false });
        if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('linked state');
    }
    return path;
}

function transaction(db, work) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const value = work();
        if (db.isTransaction) db.exec('COMMIT');
        return value;
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
    }
}

module.exports = { readHook, emitHook, nodeToolCommand, statePath, transaction };
