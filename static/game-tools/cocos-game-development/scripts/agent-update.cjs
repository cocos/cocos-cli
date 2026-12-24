#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');
const { get, put, STATE_FILE } = require('./engine-state.cjs');
const { projectSceneFormat, readToolProfile, realPath } = require('./engine-selection.cjs');
const { installed, release } = require('./agent-release.cjs');
const NOTICE = 'agent-update';
const fingerprint = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const stale = '升级确认与当前版本不符，请重新运行 cocos agent update 并征得开发者确认。';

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

function older(before, after) {
    const version = value => /^(\d+\.\d+\.\d+)(?:-([^+]+))?/.exec(value);
    const a = version(before);
    const b = version(after);
    if (!a || !b) return false;
    const compare = (x, y) => x.localeCompare(y, 'en', { numeric: true });
    const main = compare(a[1], b[1]);
    return main ? main > 0 : Boolean(b[2] && (!a[2] || compare(a[2], b[2]) > 0));
}

function check(project, db, { automatic = false, confirm } = {}) {
    const before = installed(project, true);
    if (!before) {
        if (automatic) return;
        throw new Error('尚未登记 Agent 版本。首次安装请用 cocos agent install，旧项目请用 cocos agent install --upgrade。');
    }
    const pending = get(db, NOTICE);
    if (confirm !== undefined && (!pending?.origin || pending.id !== confirm)) throw new Error(stale);
    const root = distribution(project, confirm === undefined ? undefined : pending.origin);
    const origin = fingerprint(root);
    const target = release(root);
    const currentFormat = projectSceneFormat(project);
    const formatChanged = currentFormat !== before.sceneFormat;
    const id = fingerprint([project, origin, before.digest, before.hash, target, currentFormat]).slice(0, 16);
    const available = formatChanged || (target.digest !== before.digest && !older(before.version, target.version));
    if (confirm !== undefined) {
        if (!available || id !== confirm) throw new Error(stale);
        const base = require(path.join(root, 'install.cjs'));
        if (typeof base.planReleaseUpdate !== 'function') {
            throw new Error('所选分发 CLI 不支持升级失败回滚，请先更新该 CLI 并重新检查。');
        }
        const plan = base.planReleaseUpdate(project, before, target, currentFormat);
        // No project writes until the entire dependency group has passed
        // preflight and the proposed release has been verified a second time.
        const current = release(root);
        const previous = installed(project, true);
        if (projectSceneFormat(project) !== currentFormat || current.digest !== target.digest || current.version !== target.version ||
            previous?.hash !== before.hash || previous?.digest !== before.digest) {
            throw new Error('升级检查期间版本发生变化，请重新检查。');
        }
        const { count, kept } = plan();
        put(db, NOTICE, null);
        return 'AGENT_UPDATED ' + target.version + ' ' + target.digest.slice(0, 8) + ' 写入 ' + count + ' 个文件，保留 ' + kept + ' 处定制';
    }
    if (!available) {
        if (pending?.origin === origin) put(db, NOTICE, null);
        if (!automatic) return (before.digest === target.digest ? 'AGENT_CURRENT ' : 'AGENT_OLDER_CLI ') + before.version;
        return;
    }
    if (automatic && pending?.id === id) return;
    put(db, NOTICE, { origin, id });
    const label = item => item.version + '@' + item.digest.slice(0, 8);
    return 'AGENT_UPDATE ' + label(before) + ' → ' + label(target)
        + (formatChanged ? ` (sceneFormat: ${before.sceneFormat} → ${currentFormat})` : '')
        + ' 询问开发者是否升级 Agent，未同意沿用当前版。仅明确同意本版后由你执行 cocos agent update --confirm ' + id;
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
