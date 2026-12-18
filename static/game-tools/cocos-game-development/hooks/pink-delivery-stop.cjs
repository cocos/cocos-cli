'use strict';

const { createHash } = require('node:crypto');
const { statSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { readHook, emitHook, statePath, transaction } = require('./hook-io.cjs');
const { commandTurn, executeReceipt, requiresPlaytest, submissionBaseline, verdict } = require('./pink-command-preview.cjs');

const VERIFY = '尚缺当前版本和配置的有效试玩验收。请运行真实游戏，验证本次玩家操作与画面，保存报告，直到 cocos tools playtest-gate status 返回 PASS。';
const UNVERIFIED = '试玩仍未验收，本轮已中止。请查看运行问题或证据报告，再继续此任务。';
const UNAVAILABLE = '试玩门禁未能核对工程。请检查工程根目录、临时目录或 cocos tools playtest-gate 后重试。';

function fail(event, message) {
    if (event === 'UserPromptSubmit') return { decision: 'block', reason: message };
    return { continue: false, stopReason: message };
}

function gateResult(project, action) {
    const { gameFingerprint, deliveryFingerprint, status } = require('../scripts/playtest-gate.cjs');
    if (action === 'delivery') return deliveryFingerprint(project);
    if (action === 'fingerprint') return gameFingerprint(project);
    if (action === 'status') return Boolean(status(project).report);
    throw new Error('Invalid gate action');
}

function missingProject(db, scope, commandMode) {
    // Non-game workspaces do not participate. Once a game has submitted this
    // request, a broken project must not bypass the receipt check at Stop.
    const table = commandMode ? 'command_sessions' : 'sessions';
    const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
        && db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(scope);
    return known ? fail('Stop', '试玩 UNVERIFIED。当前工程缺少 package.json 或 assets/，请恢复工程结构后重新试玩。') : {};
}

function handle(document, project, options = {}) {
    const { verify = gateResult, command, timeout = 480, projectPreview = false } = options;
    const event = document?.hook_event_name;
    if (!['UserPromptSubmit', 'Stop'].includes(event)) return {};
    try {
        const root = realpathSync.native(project);
        const valid = Boolean(statSync(join(root, 'package.json'), { throwIfNoEntry: false })?.isFile()
            && statSync(join(root, 'assets'), { throwIfNoEntry: false })?.isDirectory());
        if (!valid && event !== 'Stop') return {};
        if (document.cwd && realpathSync.native(document.cwd) !== root) throw new Error('workspace mismatch');
        const session = document.session_id;
        if (typeof session !== 'string' || !session || session.length > 1024) throw new Error('missing session');
        const prompt = document.prompt;
        const newRequest = typeof prompt === 'string' && Boolean(prompt.trim());
        const gameplayRequest = requiresPlaytest(prompt);
        const key = createHash('sha256').update(session).digest('hex');
        const scope = projectPreview ? `project:${key}`
            : command ? createHash('sha256').update(JSON.stringify([key, command, timeout])).digest('hex') : key;
        const file = statePath(root, 'cocos-playtest-hooks.sqlite3', valid);
        if (!valid && !statSync(file, { throwIfNoEntry: false })) return {};
        const db = new DatabaseSync(file, { timeout: 4000, readOnly: !valid });
        try {
            db.exec('PRAGMA trusted_schema=OFF');
            if (!valid) return missingProject(db, scope, projectPreview || command);
            return transaction(db, () => {
                if (projectPreview) {
                    const { play, matchesCompilerCache } = require('./pink-project-preview.cjs');
                    const { observedPass } = require('./pink-preview-feedback.cjs');
                    const result = commandTurn(db, event, scope, () => verify(root, 'fingerprint'),
                        () => play(root, timeout, { trigger: 'stop' }), timeout, {
                            repairLimit: 3, verifyUnedited: gameplayRequest, newRequest,
                            matchesCompilerCache: (receipt, before, after) => matchesCompilerCache(root, receipt, before, after),
                            observedPass: (current, submitted) => observedPass(root, session, current, submitted),
                        });
                    if (event === 'UserPromptSubmit' && !Object.keys(result).length && gameplayRequest) {
                        return { hookSpecificOutput: { hookEventName: event, additionalContext:
                            '在工程根用 cocos tools playtest 试玩。维修先取当前回执，新玩法可操作时跑。'
                            + 'FAIL 优先按诊断小改并复验。收到当前版本的 browser PASS 后，直接汇报已验动作并交付。' } };
                    }
                    return result;
                }
                if (command) {
                    const argv = command[0] === 'node' ? [process.execPath, ...command.slice(1)] : command;
                    return commandTurn(db, event, scope, () => verify(root, 'fingerprint'),
                        () => verdict(executeReceipt(root, argv, timeout)), timeout, { verifyUnedited: gameplayRequest, newRequest });
                }
                db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, baseline TEXT NOT NULL, phase TEXT NOT NULL)');
                const lookup = db.prepare('SELECT rowid, baseline, phase FROM sessions WHERE id=?');
                const row = lookup.get(key);
                if (event === 'UserPromptSubmit') {
                    // A request to verify the game must recheck the served build even without a source edit.
                    const baseline = gameplayRequest ? '' : !newRequest && row && row.phase !== 'checked'
                        ? row.baseline : submissionBaseline(() => verify(root, 'delivery'));
                    // A fresh rowid distinguishes two requests even when their baselines are identical.
                    db.prepare("INSERT OR REPLACE INTO sessions VALUES (?,?, 'pending')").run(key, baseline);
                    return {};
                }
                if (!row) return fail(event, '此请求未记录开工版本。请确认 UserPromptSubmit 和 Stop 两项均已启用，再发送新请求。');
                const current = verify(root, 'delivery');
                let passed = current === row.baseline;
                if (!passed) {
                    // A status check may contact the preview server. Never hold the write lock across it.
                    db.exec('COMMIT');
                    passed = verify(root, 'status');
                    db.exec('BEGIN IMMEDIATE');
                    const active = lookup.get(key);
                    if (active?.rowid !== row.rowid || active.phase !== row.phase) {
                        return fail(event, '已有新请求或其他验收更新了本轮状态，请核对最新结果。');
                    }
                }
                if (passed) {
                    db.prepare("UPDATE sessions SET baseline=?,phase='checked' WHERE id=?").run(current, key);
                    return {};
                }
                if (row.phase === 'retry') return fail(event, UNVERIFIED);
                db.prepare("UPDATE sessions SET phase='retry' WHERE id=?").run(key);
                return { hookSpecificOutput: { hookEventName: 'Stop', decision: 'block', reason: VERIFY } };
            });
        } finally { db.close(); }
    } catch (error) {
        return fail(event, error.code === 'PLAYTEST_MODULE_INPUT' ? '试玩 UNVERIFIED。' + error.message : UNAVAILABLE);
    }
}

function main(argv) {
    let options;
    try {
        const index = argv.indexOf('--preview-command');
        const command = index < 0 ? undefined : argv.slice(index + 1);
        const { values } = parseArgs({ args: index < 0 ? argv : argv.slice(0, index), options: {
            'preview-timeout': { type: 'string' }, 'project-preview': { type: 'boolean' },
        } });
        const timeout = Number(values['preview-timeout'] ?? 480);
        if (command && (!command.length || values['project-preview']) || !Number.isInteger(timeout) || timeout <= 0) throw new Error('invalid options');
        options = { timeout, command, projectPreview: values['project-preview'] };
    } catch { return fail('Stop', '请检查试玩命令及超时配置。'); }
    try { return handle(readHook(), process.cwd(), options); }
    catch { return fail('Stop', '试玩门禁不能读取本轮 Hook 输入。'); }
}

if (require.main === module) emitHook(main(process.argv.slice(2)));
module.exports = { gateResult, handle };
