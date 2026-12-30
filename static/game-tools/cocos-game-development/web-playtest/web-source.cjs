'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { sourceFingerprint } = require('../scripts/project-files.cjs');
const { projectSceneFormat } = require('../scripts/engine-selection.cjs');
const { conflictNames, installed, playtestGuideMatchesFormat, receiptSceneFormat } = require('../scripts/agent-release.cjs');

const WEB_GUIDE = '.cocos-agent/web-playtest.md';
const SKILL_LAYOUT = '.agents/skills/cocos-game-development';
const DOCS_LAYOUT = 'docs/game-agent/cocos-game-development';

function readReceiptSafe(file) {
    try {
        const info = fileInfo(file);
        if (!info?.isFile() || info.size > 1048576) return null;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
}

function validSkillReceipt(data) {
    if (!data || data.format !== 1 || data.skill !== 'cocos-game-development') return null;
    if (data.layout !== SKILL_LAYOUT && data.layout !== DOCS_LAYOUT) return null;
    try {
        return { layout: data.layout, sceneFormat: receiptSceneFormat(data) };
    } catch {
        return null;
    }
}

function playtestGuide(root) {
    const format = projectSceneFormat(root);
    const extension = format === 'text' ? '.tscene' : '.scene';
    const releaseFile = path.join(root, '.cocos-agent/agent-release.json');
    const releaseExists = Boolean(fileInfo(releaseFile));
    let release = null;
    if (releaseExists) {
        try { release = installed(root, false); } catch { release = null; }
    }
    const skill = !releaseExists ? validSkillReceipt(readReceiptSafe(path.join(root, '.cocos-agent/skill-install.json'))) : null;
    const webReceipt = !releaseExists ? readReceiptSafe(path.join(root, '.cocos-agent/web-install.json')) : null;
    const conflicts = new Set(conflictNames(release?.formatConflicts));
    for (const entry of release?.preservedGuides || []) {
        if (entry && typeof entry === 'object' && entry.format !== format && entry.file) conflicts.add(entry.file);
    }
    const webGuidePath = path.join(root, WEB_GUIDE);
    const webGuideExists = Boolean(fileInfo(webGuidePath)?.isFile());
    const ownedWebGuide = release
        ? release.web === true && release.sceneFormat === format && !conflicts.has(WEB_GUIDE)
        : !releaseExists && format === 'json' && Boolean(webReceipt && Object.hasOwn(webReceipt, WEB_GUIDE))
            && (!skill || skill.sceneFormat === 'json');
    if (webGuideExists && ownedWebGuide && playtestGuideMatchesFormat(webGuidePath, format)) {
        return { guide: WEB_GUIDE, conflicting: false, format, extension, note: `格式见 ${WEB_GUIDE}。` };
    }
    const provenLayout = release && release.sceneFormat === format
        ? (release.pinkDocs ? DOCS_LAYOUT : SKILL_LAYOUT)
        : !releaseExists && skill && skill.sceneFormat === format
            ? skill.layout : null;
    if (provenLayout) {
        const candidate = `${provenLayout}/references/web-playtest.md`;
        const candidatePath = path.join(root, candidate);
        if (!conflicts.has(candidate) && fileInfo(candidatePath)?.isFile() && playtestGuideMatchesFormat(candidatePath, format)) {
            return {
                guide: candidate, conflicting: true, format, extension,
                note: `格式见 ${candidate}（当前 sceneFormat=${format}，scene 和 extraScenes 须使用 ${extension} 场景路径）。`,
            };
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
