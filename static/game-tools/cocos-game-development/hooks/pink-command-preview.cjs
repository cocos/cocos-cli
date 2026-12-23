'use strict';

const { spawnSync } = require('node:child_process');
const { failureObservation } = require('./project-role.cjs');

const EXIT = Object.freeze({ PASS: 0, FAIL: 1, UNVERIFIED: 2 });
const ROLE_RECEIPTS = true;

const negation = /不要|不用|无需|不必|禁止|(?<![分特区个])别|不需要|跳过|\b(?:do not|don['’]t|never|skip|without|no(?: need to)?)\b/i;
const gameplay = [
    /(?:制作|开发|做|创建|修复?|完成|修改|实现|交付|验收|验证|实测|测试).{0,35}(?:游戏|玩法|关卡|跳跃|射击|碰撞|可玩|可交付|点击|获胜|重开)/,
    /(?:游戏|玩法|关卡).{0,30}(?:修复|交付|验收)/,
    /\b(?:make|create|build|fix|finish|test|verify)\b.{0,50}\b(?:game|gameplay|level|playable|clicks?|jumping|shooting|restart)\b/i,
];
const discussion = /解释|说明|介绍|如何|怎么|为什么|只读|讲解|讲讲|\b(?:explain|describe|how|why|what|read[- ]only)\b/i;

// An imperative can name any game. In a discussion or as the object of
// another verb, require a complete event ("run a playtest on ...") or an
// explicit object ("playtest it"). "Playtest" can also modify another noun.
const imperative = /^(?:please\s+)?play[- ]?test\b(?!\s+(?:status|reports?|results?|plans?|logs?|data|coverage|(?:\w+\s+)?(?:tests?|suites?))\b)/i;
// Keep acceptance steps in the same clause as their verb, including opt-outs.
const steps = /^(?:[:：(（—–]|-\s)/;
const eventTail = /^(?:and|or|on|in|of|for|with|without|to|using|against|before|after|now|again|once|please)\b/i;
const directObject = /^(?:it|them|this|that|these|those|the|a|an|my|our|your|\d+|\w+ing)\b/i;
function playtestRequest(text, anchored = false) {
    if (!anchored && imperative.test(text.trimStart())) return true;
    for (const match of text.matchAll(/(玩通|试玩(?!状态|报告|结果|(?:单元|回归|集成)?测试))|\bplay[- ]?test(?:ing)?\b/ig)) {
        if (anchored && match.index !== 0) return false;
        if (match[1]) return true;
        const tail = text.slice(match.index + match[0].length).trimStart();
        if (!tail || steps.test(tail) || eventTail.test(tail) || directObject.test(tail)) return true;
    }
    return false;
}

// Check the verb's direct target in both requests and opt-outs. Running or
// skipping unit tests for a playtest report says nothing about launching it.
function actionTarget(fragment) {
    const action = fragment.trim().replace(/^(?:再|实际|自动|直接|亲自|帮我|先|去|在当前版本中?|actually\b)*/i, '').trimStart();
    const verb = /^(?:运行|启动|执行|跑|测试|进行|做|(?:run(?:ning)?|launch(?:ing)?|test(?:ing)?|perform(?:ing)?|start(?:ing)?|conduct|execute|do)\b)/i.exec(action);
    const target = action.slice(verb?.[0].length ?? 0).trimStart()
        .replace(/^(?:or|and)\s+/i, '').replace(/^(?:一次|本轮|本次|这次|当前|这个|这款|(?:the|a|this|one)\s+)/i, '')
        .replace(/^(?:quick|actual)\s+/i, '');
    return { action, verb, target };
}

function skipsPlaytest(fragment) {
    const { action, verb, target } = actionTarget(fragment);
    if (imperative.test(action) || playtestRequest(target, true) || target.startsWith('验收')) return true;
    return Boolean(verb) && /^(?:$|游戏|项目|预览|(?:game|project|preview|it)\b)/i.test(target);
}

function joinedPlaytest(fragment) {
    const { action, verb, target } = actionTarget(fragment);
    return imperative.test(action) || playtestRequest(verb ? target : action, true);
}

// Preserve a coordinated instruction after a discussion, without turning
// "explain how to build and run a playtest" into a request to execute it.
function explainsSteps(topic) {
    if (/如何|怎么|是否|\bwhether\b/i.test(topic)) return true;
    const question = /\b(?:how|why|when|where)\b/i.exec(topic);
    if (!question) return false;
    // Scope "to" to the question or an auxiliary. A preposition in "sent to
    // the server" or a complement in "hard to control" does not govern "run".
    const rest = topic.slice(question.index + question[0].length).trimStart();
    return /^(?:best\s+)?to\b/i.test(rest)
        || /\b(?:do|can|could|should|would|must|might|(?:needs?|have|has|ought)\s+to)\b/i.test(rest);
}

function discussionPlaytest(text) {
    const [topic, ...joined] = text.split(/\band\b|并且?/i);
    let instructions = explainsSteps(topic);
    let requested;
    for (const clause of joined) {
        const next = clause.search(discussion);
        const request = (next < 0 ? clause : clause.slice(0, next)).trim();
        const action = request.replace(/^(?:please\b|请)\s*/i, '');
        const explaining = instructions && action === request;
        if (next >= 0 || /是否|\bwhether\b/i.test(clause)) instructions = explainsSteps(clause);
        if (explaining) continue;

        // A negated verb can govern both actions ("don't run and playtest").
        const [positive, ...excluded] = action.split(negation);
        if (excluded.some(skipsPlaytest)) return false;
        if (joinedPlaytest(positive)) requested = true;
    }
    return requested;
}

// This only decides whether an unchanged game needs a run. Edits and bound plans have their own checks.
function requiresPlaytest(prompt) {
    if (typeof prompt !== 'string') return false;
    let explicit;
    let implied = false;
    for (const part of prompt.split(/[，。！？；,;!?\n]|\.(?=\s|$)|然后|但是|\b(?:then|but)\b/i)) {
        const explanation = part.search(discussion);
        const request = explanation < 0 ? part : part.slice(0, explanation);
        const [positive, ...excluded] = request.split(negation);
        if (excluded.some(skipsPlaytest)) explicit = false;
        else if (playtestRequest(request)) explicit = true;
        else if (gameplay.some(pattern => pattern.test(positive))) implied = true;
        if (explanation >= 0) explicit = discussionPlaytest(part.slice(explanation)) ?? explicit;
    }
    return explicit ?? implied;
}

function compact(value) {
    return value.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '').trim().slice(0, 1000);
}

function unverified(diagnostic) {
    return { status: 'UNVERIFIED', exit_code: 2, diagnostic };
}

function executeReceipt(project, argv, timeout, env = process.env) {
    const [command, ...args] = argv;
    const child = spawnSync(command, args, { cwd: project, env, timeout: timeout * 1000,
        stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024, windowsHide: true });
    if (child.error?.code === 'ETIMEDOUT') return unverified(`试玩命令超过 ${timeout} 秒。`);
    if (child.error && child.error.code !== 'ENOBUFS') return unverified(compact(child.error.message));
    try {
        if (child.stdout.length > 65536) throw new Error('oversized receipt');
        const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(child.stdout));
        if (!Object.hasOwn(EXIT, receipt.status) || EXIT[receipt.status] !== child.status
            || receipt.exit_code !== child.status || typeof receipt.diagnostic !== 'string' && receipt.diagnostic !== undefined
            || receipt.status !== 'PASS' && !receipt.diagnostic?.trim()) throw new Error('invalid receipt');
        return receipt;
    } catch {
        const detail = compact(child.stderr?.subarray(0, 1500).toString('utf8') ?? '');
        return unverified(`试玩命令退出 ${child.status}，缺少一致的 JSON 回执。${detail}`);
    }
}

function verdict(receipt) {
    if (receipt.status === 'PASS') return ['PASS', /^[a-f0-9]{64}$/.test(receipt.source) ? receipt.source.slice(0, 16) : ''];
    let detail = compact(receipt.diagnostic);
    if (typeof receipt.next_step === 'string' && receipt.next_step) detail += '\n' + compact(receipt.next_step);
    if (typeof receipt.knowledge === 'string' && receipt.knowledge) detail += '\n首错参考 ' + compact(receipt.knowledge) + '。';
    return [receipt.status, detail];
}

function stopped(stopReason) {
    return { continue: false, stopReason };
}

function begin(db) {
    if (!db.isTransaction) db.exec('BEGIN IMMEDIATE');
}

// A request may be asking to fix a broken import. An empty baseline can
// never match a valid fingerprint. Stop and receipt checks remain strict.
function submissionBaseline(read) {
    try { return read(); }
    catch (error) {
        if (error.code !== 'PLAYTEST_MODULE_INPUT') throw error;
        return '';
    }
}

function commandTurn(db, event, key, fingerprint, run, timeout, options = {}) {
    const { repairLimit = 1, verifyUnedited = false, observedPass, newRequest = false,
        receiptSource } = options;
    db.exec(`CREATE TABLE IF NOT EXISTS command_sessions (id TEXT PRIMARY KEY, baseline TEXT,
        phase TEXT, source TEXT, diagnostic TEXT, started REAL, repairs INTEGER NOT NULL DEFAULT 0,
        submitted REAL NOT NULL DEFAULT 0)`);
    const current = event === 'UserPromptSubmit' ? submissionBaseline(fingerprint) : fingerprint();
    const now = Date.now() / 1000;
    begin(db);
    const columns = new Set(db.prepare('PRAGMA table_info(command_sessions)').all().map(row => row.name));
    for (const [column, type] of [
        ['repairs', 'INTEGER NOT NULL DEFAULT 0'], ['submitted', 'REAL NOT NULL DEFAULT 0'],
        ['role_observation', "TEXT NOT NULL DEFAULT ''"], ['role_offered', 'INTEGER NOT NULL DEFAULT 0'],
    ]) {
        if (!columns.has(column)) db.exec(`ALTER TABLE command_sessions ADD COLUMN ${column} ${type}`);
    }
    const row = db.prepare('SELECT * FROM command_sessions WHERE id=?').get(key);
    if (row && ['checking', 'rechecking'].includes(row.phase)) {
        if (now - row.started <= timeout + 60) {
            if (event === 'UserPromptSubmit' && newRequest) {
                db.prepare("UPDATE command_sessions SET baseline=?,submitted=?,role_observation='',role_offered=0 WHERE id=?")
                    .run(verifyUnedited ? '' : current, now, key);
            }
            return event === 'UserPromptSubmit' ? {} : stopped('当前会话的试玩正在运行，等待该次回执。');
        }
        row.phase = 'halted';
        row.diagnostic = '上次试玩中断，请从新请求恢复。';
        db.prepare("UPDATE command_sessions SET phase='halted',diagnostic=? WHERE id=?").run(row.diagnostic, key);
    }
    if (event === 'UserPromptSubmit') {
        if (!row || row.phase === 'checked' || newRequest) {
            db.prepare(`INSERT OR REPLACE INTO command_sessions (id,baseline,phase,source,diagnostic,started,submitted)
                VALUES (?,?,'pending','','',0,?)`).run(key, verifyUnedited ? '' : current, now);
        } else if (row.phase === 'halted') {
            db.prepare("UPDATE command_sessions SET phase='pending',repairs=0,submitted=? WHERE id=?").run(now, key);
        } else {
            db.prepare('UPDATE command_sessions SET submitted=? WHERE id=?').run(now, key);
        }
        return {};
    }
    if (!row) return stopped('尚无修改前的游戏指纹。请对 UserPromptSubmit 和 Stop 配置同一试玩命令，再发送请求。');
    if (current === row.baseline) {
        db.prepare("UPDATE command_sessions SET phase='checked', diagnostic='' WHERE id=?").run(key);
        return {};
    }
    const passed = row.submitted && observedPass?.(current, row.submitted);
    if (passed) {
        db.prepare("UPDATE command_sessions SET baseline=?,phase='checked',diagnostic='' WHERE id=?").run(current, key);
        return { systemMessage: `项目试玩 PASS。回执源码 ${passed}。` };
    }
    if (row.phase === 'halted' || row.phase === 'retry' && row.source === current) {
        db.prepare("UPDATE command_sessions SET phase='halted' WHERE id=?").run(key);
        return stopped('当前版本仍未通过试玩。' + row.diagnostic);
    }
    const checking = row.phase === 'retry' ? 'rechecking' : 'checking';
    db.prepare('UPDATE command_sessions SET phase=?,source=?,started=? WHERE id=?').run(checking, current, now, key);
    db.exec('COMMIT');
    const receipt = run();
    let [status, diagnostic] = Array.isArray(receipt) ? receipt : verdict(receipt);
    const sourceMatches = !receiptSource || receipt.source === receiptSource();
    const after = fingerprint();
    if (current !== after && !options.matchesCompilerCache?.(receipt, current, after)) {
        [status, diagnostic] = ['UNVERIFIED', '试玩期间游戏源码发生变化，请验证最新版本。'];
    } else if (status === 'PASS' && !sourceMatches) {
        [status, diagnostic] = ['UNVERIFIED', '浏览器实际使用的源码与当前游戏不同。'];
    }
    begin(db);
    const superseded = db.prepare(`UPDATE command_sessions SET phase='pending',source='',diagnostic='',started=0,repairs=0
        WHERE id=? AND started=? AND submitted<>?`).run(key, now, row.submitted).changes;
    if (superseded) return stopped('试玩期间已提交新请求，请验证新请求。');
    if (status === 'PASS') {
        db.prepare("UPDATE command_sessions SET baseline=?,phase='checked',diagnostic='' WHERE id=? AND started=?")
            .run(after, key, now);
        return { systemMessage: '项目试玩 PASS。' + (diagnostic ? `回执源码 ${diagnostic}。` : '') };
    }
    const retry = status === 'FAIL' && row.repairs < repairLimit;
    let observation = '';
    let roleHint = '';
    const failure = retry && sourceMatches && !row.role_offered && !Array.isArray(receipt) && failureObservation(receipt);
    if (failure) {
        const [specialist, signature, failedSource] = failure;
        const [previousSignature, previousSource] = row.role_observation.split(':');
        observation = `${signature}:${failedSource}`;
        if (previousSignature === signature && previousSource !== failedSource) {
            roleHint = `角色介入：不同源码的实际试玩在同一 SDK、同一方案下再次出现该故障。需要时只请 ${specialist}`
                + ' 提出一项修复建议，再由主会话修改和复验。若本轮已请过角色或宿主不支持，沿首错参考继续。详见 references/role-intervention.md。';
        }
    }
    // A cold compiler cache is not a repair. Retry only after a subsequent edit.
    db.prepare(`UPDATE command_sessions SET phase=?,source=?,diagnostic=?,repairs=?,role_observation=?,role_offered=?
        WHERE id=? AND started=?`).run(retry ? 'retry' : 'halted', retry ? after : current, diagnostic,
        row.repairs + Number(retry), observation, Number(Boolean(row.role_offered || roleHint)), key, now);
    const reason = `试玩 ${status}\n${diagnostic}` + (roleHint ? '\n' + roleHint : '');
    if (!retry) return stopped(reason);
    return { hookSpecificOutput: { hookEventName: 'Stop', decision: 'block', reason: reason + '\n修复后结束本轮，Hook 会对新版本再试玩一次。' } };
}

module.exports = { EXIT, ROLE_RECEIPTS, compact, executeReceipt, verdict, commandTurn, requiresPlaytest, submissionBaseline, unverified };
