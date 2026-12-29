'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { lstatSync, realpathSync } = require('node:fs');
const { isAbsolute, relative, resolve, sep } = require('node:path');
const { readHook, emitHook, statePath } = require('./hook-io.cjs');
const { playtestProject } = require('../scripts/agent-release.cjs');

const digest = value => createHash('sha256').update(value).digest('hex');
const context = (hookEventName, ...parts) => {
    const additionalContext = parts.filter(Boolean).join('\n');
    return additionalContext ? { hookSpecificOutput: { hookEventName, additionalContext } } : {};
};

function tool(event, root, host, mode) {
    const { hook_event_name: name, tool_name: tool, tool_input: input, tool_response: response } = event;
    if (name === 'PostToolUse' && host === 'claude') {
        const hint = require('./claude-asset-review.cjs').assetGuidance(event, root);
        if (hint) return context(name, hint);
    }
    if (!['Bash', 'PowerShell'].includes(tool) || event.is_interrupt || !input?.command) return {};
    // Scope terminal receipts to direct playtest commands at the game root.
    if (event.cwd !== root || !/playtest|preview/.test(input.command)) return {};
    const failed = name === 'PostToolUseFailure';
    const output = failed ? event.error : typeof response === 'string' ? response : response?.stdout ?? response?.output;
    if (name !== 'PreToolUse' && (typeof output !== 'string' || !output.trim())) return {};
    // A shell error is never a pass. Managed Web acceptance also needs the
    // request's bound plan and effective SDK, checked by web-request at Stop.
    if ((failed || response?.exit_code || response?.exitCode) && name !== 'PreToolUse'
        && (!/"status"\s*:\s*"FAIL"/.test(output) || /"status"\s*:\s*"PASS"/.test(output))) return {};
    const { feedback } = require('./pink-preview-feedback.cjs');
    const result = feedback({ ...event, hook_event_name: failed ? 'PostToolUse' : name,
        tool_name: 'run_in_terminal', tool_response: output }, root);
    if (mode === 'web' && !/"status"\s*:\s*"FAIL"/.test(output)) return {};
    return context(name, result.hookSpecificOutput?.additionalContext);
}

function delivery(db, root, event, web) {
    if (web) {
        return web.event(db, root, event, { compact: true });
    }
    const { projectClient, authoredClient } = require('./pink-project-preview.cjs');
    if (projectClient(root) !== authoredClient(root)) throw new Error('工程自有试玩客户端与登记不符。');
    return require('./pink-delivery-stop.cjs').handle(event, root, { projectPreview: true });
}

const missingTurn = () => ({ systemMessage: '试玩 UNVERIFIED。缺少当前轮的开工回执，请核对宿主 Hook。' });

// Keep only hashes and a continuation marker. A Stop retry must not create
// a new Web request, discard the binding or reset the retry budget.
function turn(db, document, root, host, web) {
    const event = { ...document, cwd: root };
    const { hook_event_name: name, session_id: session, turn_id: id, prompt } = event;
    db.exec('PRAGMA trusted_schema=OFF');
    if (name === 'UserPromptSubmit') {
        db.exec('CREATE TABLE IF NOT EXISTS host_turns (session TEXT PRIMARY KEY, turn TEXT, prompt TEXT, reply TEXT)');
    } else if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_turns'").get()) return missingTurn();
    const key = id ? digest(id) : '';
    const prior = db.prepare('SELECT * FROM host_turns WHERE session=?').get(session);
    if (name === 'UserPromptSubmit') {
        const text = digest(prompt.trim());
        if (prior && ((prior.reply && (prompt.includes(prior.reply) || event.stop_hook_active === true))
            || (key && key === prior.turn && text === prior.prompt))) {
            if (key && key !== prior.turn) db.prepare('UPDATE host_turns SET turn=? WHERE session=?').run(key, session);
            return {};
        }
        const result = delivery(db, root, event, web);
        if (result.decision === 'block' || result.continue === false) return result;
        db.prepare('INSERT OR REPLACE INTO host_turns VALUES (?,?,?,NULL)').run(session, key, text);
        if (db.isTransaction) db.exec('COMMIT');
        const startup = require('./pink-startup-check.cjs').handle(event, root);
        return context(name, document.cwd !== root && '请将本轮命令的工作目录设为游戏工程根目录 ' + JSON.stringify(root) + '。',
            host === 'claude' && !prior && 'Cocos 项目入口见 AGENTS.md。',
            startup.hookSpecificOutput?.additionalContext, result.hookSpecificOutput?.additionalContext);
    }
    if (!prior || key && prior.turn && key !== prior.turn && !(event.stop_hook_active && prior.reply)) {
        return missingTurn();
    }
    const result = delivery(db, root, event, web);
    const stop = result.hookSpecificOutput;
    if (stop?.decision === 'block') {
        // Hosts may wrap the reason or combine it with other hooks' feedback.
        const reply = '[Cocos-' + randomBytes(8).toString('hex') + ']';
        const changed = db.prepare('UPDATE host_turns SET reply=? WHERE session=? AND turn=? AND prompt=?')
            .run(reply, session, prior.turn, prior.prompt).changes;
        if (changed) return { decision: 'block', reason: stop.reason + '\n' + reply };
        return { systemMessage: '试玩 UNVERIFIED。当前请求已更换。' };
    }
    // A terminal diagnostic must not cancel another host hook or mask a model error.
    if (result.continue === false) return { systemMessage: result.stopReason };
    return result;
}

function handle(document, root, host, mode) {
    const name = document?.hook_event_name;
    if (!['UserPromptSubmit', 'Stop', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(name)
        || document.agent_id || document.permission_mode === 'plan' || document.is_interrupt) return {};
    if (!['codex', 'claude'].includes(host) || !['web', 'custom'].includes(mode)) throw new Error('未知宿主或试玩方式。');
    const { session_id: session, cwd } = document;
    if (typeof session !== 'string' || !session || session.length > 1024 || !cwd || !isAbsolute(cwd)) throw new Error('缺少会话或工作目录。');
    const current = realpathSync.native(cwd);
    const local = relative(root, current);
    if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return {};
    if (local && playtestProject(current) !== root) return {};
    const event = { ...document, session_id: host + ':' + digest(session), cwd: current, transcript_path: undefined };
    if (name.endsWith('ToolUse') || name === 'PostToolUseFailure') return tool(event, root, host, mode);
    const web = mode === 'web' && require('../web-playtest/web-request.cjs');
    const submit = name === 'UserPromptSubmit';
    if (submit && (typeof event.prompt !== 'string' || !event.prompt.trim())) return {};
    let db;
    if (web) db = web.state(root, submit);
    else {
        const file = statePath(root, 'cocos-playtest-hooks.sqlite3', submit);
        if (submit || lstatSync(file, { throwIfNoEntry: false })?.size) {
            db = new (require('node:sqlite').DatabaseSync)(file, { timeout: 4000 });
        }
    }
    if (!db) return missingTurn();
    try {
        const result = turn(db, event, root, host, web);
        if (db.isTransaction) db.exec('COMMIT');
        return result;
    } finally { db.close(); }
}

function main() {
    try {
        const root = realpathSync.native(resolve(__dirname, '../../..'));
        return handle(readHook(), root, process.argv[2], process.argv[3]);
    } catch (error) {
        return { systemMessage: 'Cocos Hook UNVERIFIED。' + error.message.slice(0, 300) };
    }
}

if (require.main === module) emitHook(main());
module.exports = { handle };
