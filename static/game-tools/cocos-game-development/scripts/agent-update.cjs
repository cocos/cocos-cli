#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');
const { get, put, STATE_FILE } = require('./engine-state.cjs');
const { projectSceneFormat, readToolProfile, realPath } = require('./engine-selection.cjs');
const { conflictNames, installed, older, release, releaseVersion } = require('./agent-release.cjs');
const LEGACY_NOTICE = 'agent-update';
const NOTICE = 'agent-update-format';
const fingerprint = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const stale = '升级确认与当前版本不符，请重新运行 cocos agent update 并征得开发者确认。';

function clearNotices(db, origin, force = false) {
    for (const key of [NOTICE, LEGACY_NOTICE]) {
        const entry = get(db, key);
        if (entry && (force || entry.origin === origin)) put(db, key, null);
    }
}

// PinK does not necessarily inherit the terminal PATH. The CLI that distributed
// the Agent can also be different from the SDK selected for building the game.
function distribution(project, expected) {
    const here = path.resolve(__dirname, '..');
    if (path.basename(path.dirname(here)) === 'game-tools') {
        const cli = fs.realpathSync.native(here);
        if (!expected || fingerprint(cli) === expected) return cli;
    }
    // The terminal may point at a different CLI from the one that raised
    // the notice. Never obtain a path to execute from the project database.
    const { agentRoot } = readToolProfile(project);
    if (typeof agentRoot !== 'string' || !path.isAbsolute(agentRoot)) throw new Error('本机未登记分发 CLI，请用 cocos agent update 检查。');
    const root = fs.realpathSync.native(agentRoot);
    if (expected && fingerprint(root) !== expected) throw new Error(stale);
    return root;
}

function check(project, db, { automatic = false, confirm } = {}) {
    const before = installed(project, true);
    if (!before) {
        if (automatic) return;
        throw new Error('尚未登记 Agent 版本。首次安装请用 cocos agent install，旧项目请用 cocos agent install --upgrade。');
    }
    const currentFormat = projectSceneFormat(project, { strict: true });
    const formatChanged = currentFormat !== before.sceneFormat;
    // These warnings are independent of the once-per-version prompt and must
    // survive even when the registered CLI is offline.
    if (automatic && formatChanged) {
        console.log(`AGENT_FORMAT_MISMATCH ${before.sceneFormat} → ${currentFormat}，请运行 cocos agent update。`);
    }
    const conflictFiles = conflictNames(before.formatConflicts);
    if (confirm === undefined && conflictFiles.length) {
        console.log(`AGENT_FORMAT_CONFLICT 请核对保留的定制文件 ${conflictFiles.join('、')}，处理后运行 cocos agent install --upgrade。`);
    }
    const pending = get(db, NOTICE);
    const legacyPending = get(db, LEGACY_NOTICE);
    const matchedPending = confirm === undefined ? pending
        : (pending?.origin && pending.id === confirm ? pending
            : legacyPending?.origin && legacyPending.id === confirm ? legacyPending : null);
    if (confirm !== undefined && !matchedPending) throw new Error(stale);
    const root = distribution(project, confirm === undefined ? undefined : matchedPending.origin);
    const origin = fingerprint(root);
    // Older CLIs may have no variants/text tree to hash at all.
    const version = releaseVersion(root);
    const textVariant = path.join(path.resolve(root, '../../..'), 'static/game-agent/cocos-game-development/variants/text');
    const supportsFormat = Boolean(fs.lstatSync(textVariant, { throwIfNoEntry: false })?.isDirectory());
    if ((formatChanged || currentFormat === 'text') && !supportsFormat) {
        if (confirm !== undefined) {
            throw new Error('分发 CLI 不支持 sceneFormat，请使用新版 CLI 执行 cocos agent update。');
        }
        clearNotices(db, origin);
        return `AGENT_OLDER_CLI ${before.version} (分发 CLI 不支持 sceneFormat=${currentFormat}，请使用新版 CLI 执行 cocos agent update)`;
    }
    const target = formatChanged && older(before.version, version) ? { version } : release(root, currentFormat);
    const downgrade = older(before.version, target.version);
    const available = !downgrade && (formatChanged || target.digest !== before.digest);
    if (formatChanged && downgrade) {
        clearNotices(db, origin);
        return `AGENT_OLDER_CLI ${before.version} (sceneFormat 已变更为 ${currentFormat}，请使用新版 CLI 执行 cocos agent update)`;
    }
    const id = fingerprint([project, origin, before.digest, before.hash, target, currentFormat]).slice(0, 16);
    const label = item => item.version + '@' + item.digest.slice(0, 8);
    const updateNotice = () => 'AGENT_UPDATE ' + label(before) + ' → ' + label(target)
        + (formatChanged ? ` (sceneFormat: ${before.sceneFormat} → ${currentFormat})` : '')
        + ' 询问开发者是否升级 Agent，未同意沿用当前版。仅明确同意本版后由你执行 cocos agent update --confirm ' + id;
    if (confirm !== undefined) {
        if (!available) throw new Error(stale);
        if (id !== confirm) {
            // Transition cleanly from a pre-sceneFormat (9d8446f8) notice whose ID
            // hashed the whole tree without sceneFormat, only when inputs still match.
            const legacyTarget = release(root);
            const legacyId = fingerprint([project, origin, before.digest, before.hash, legacyTarget]).slice(0, 16);
            if (confirm === legacyId) {
                put(db, NOTICE, { origin, id });
                return `旧版升级确认已切换为按场景格式（sceneFormat=${currentFormat}）校验，请使用新的确认编号。\n` + updateNotice();
            }
            throw new Error(stale);
        }
        const base = require(path.join(root, 'install.cjs'));
        if (typeof base.planReleaseUpdate !== 'function') {
            throw new Error('所选分发 CLI 不支持升级失败回滚，请先更新该 CLI 并重新检查。');
        }
        if (base.supportsSceneFormat !== true) {
            throw new Error('分发 CLI 不支持 sceneFormat，请使用新版 CLI 执行 cocos agent update。');
        }
        const plan = base.planReleaseUpdate(project, before, target, currentFormat);
        // No project writes until the entire dependency group has passed
        // preflight and the proposed release has been verified a second time.
        const current = release(root, currentFormat);
        const previous = installed(project, true);
        if (projectSceneFormat(project, { strict: true }) !== currentFormat || current.digest !== target.digest || current.version !== target.version ||
            previous?.hash !== before.hash || previous?.digest !== before.digest) {
            throw new Error('升级检查期间版本发生变化，请重新检查。');
        }
        const { count, kept } = plan();
        clearNotices(db, origin, true);
        return 'AGENT_UPDATED ' + target.version + ' ' + target.digest.slice(0, 8) + ' 写入 ' + count + ' 个文件，保留 ' + kept + ' 处定制';
    }
    if (!available) {
        clearNotices(db, origin);
        if (!automatic) return (before.digest === target.digest ? 'AGENT_CURRENT ' : 'AGENT_OLDER_CLI ') + before.version;
        return;
    }
    if (automatic && pending?.id === id) return;
    put(db, NOTICE, { origin, id });
    return updateNotice();
}

function main(args) {
    const { values } = parseArgs({ args, options: {
        project: { type: 'string', short: 'j' }, confirm: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) return console.log('Usage: cocos agent update [--project <game>] [--confirm <id>]');
    const project = fs.realpathSync.native(path.resolve(values.project || '.'));
    const file = path.join(project, STATE_FILE);
    if (realPath(file) !== file || !installed(project, true)) throw new Error('请先安装 Agent，旧项目通过 cocos agent install --upgrade 接入。');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { timeout: 5000 });
    try {
        db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB NOT NULL)');
        const result = check(project, db, values);
        db.exec('COMMIT');
        console.log(result);
    } finally { db.close(); }
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { check };
