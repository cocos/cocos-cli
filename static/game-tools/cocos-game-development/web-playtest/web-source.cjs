'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { sourceFingerprint } = require('../scripts/project-files.cjs');
const { projectSceneFormat } = require('../scripts/engine-selection.cjs');

const WEB_GUIDE = '.cocos-agent/web-playtest.md';

function readReceiptSafe(file) {
    try {
        const info = fileInfo(file);
        if (!info?.isFile() || info.size > 1048576) return null;
        return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch { return null; }
}

function playtestGuide(root) {
    const format = projectSceneFormat(root);
    const extension = format === 'text' ? '.tscene' : '.scene';
    const release = readReceiptSafe(path.join(root, '.cocos-agent/agent-release.json'));
    const skill = release ? null : readReceiptSafe(path.join(root, '.cocos-agent/skill-install.json'));
    const receipt = release || skill;
    const receiptFormat = receipt?.sceneFormat ?? 'json';
    const conflicts = new Set((release?.formatConflicts || [])
        .map(entry => typeof entry === 'string' ? entry : entry?.file)
        .filter(Boolean));
    const webGuideExists = Boolean(fileInfo(path.join(root, WEB_GUIDE))?.isFile());
    const webConflicts = !webGuideExists || (receipt && receiptFormat !== format) || conflicts.has(WEB_GUIDE);
    if (!webConflicts) {
        return { guide: WEB_GUIDE, conflicting: false, format, extension, note: `格式见 ${WEB_GUIDE}。` };
    }
    if (receipt && receiptFormat === format) {
        const candidates = receipt.pinkDocs === false || receipt.layout === '.agents/skills/cocos-game-development'
            ? ['.agents/skills/cocos-game-development/references/web-playtest.md',
                'docs/game-agent/cocos-game-development/references/web-playtest.md']
            : ['docs/game-agent/cocos-game-development/references/web-playtest.md',
                '.agents/skills/cocos-game-development/references/web-playtest.md'];
        for (const candidate of candidates) {
            if (!conflicts.has(candidate) && fileInfo(path.join(root, candidate))?.isFile()) {
                return {
                    guide: candidate, conflicting: true, format, extension,
                    note: `格式见 ${candidate}（当前 sceneFormat=${format}，scene 和 extraScenes 须使用 ${extension} 场景路径）。`,
                };
            }
        }
    }
    return {
        guide: null, conflicting: true, format, extension,
        note: `当前 sceneFormat=${format}，scene 和 extraScenes 须使用 ${extension} 场景路径（${WEB_GUIDE} 与当前格式不一致，请先运行 cocos agent update 或按当前格式编写）。`,
    };
}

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

module.exports = { assertUnlinked, fileInfo, openState, playtestGuide, sha, sourceFingerprint };
