'use strict';

const { spawnSync } = require('node:child_process');
const { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } = require('node:fs');
const { basename, dirname, resolve, join, relative, isAbsolute, sep } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { EXIT, compact, executeReceipt, unverified } = require('./pink-command-preview.cjs');
const { emitHook } = require('./hook-io.cjs');
const { projectSceneFormat, readJson, readToolProfile, realPath } = require('../scripts/engine-selection.cjs');
const { conflictNames, installed, playtestProject, receiptSceneFormat } = require('../scripts/agent-release.cjs');

const PIN = '.cocos-agent/preview-client.sha256';
const MANAGED_CLIENT = 'tools/cocos-game-development/web-playtest/bench-preview.cjs';
const CLIENT = 'bench-preview.cjs';
const MATERIAL = '多个 Renderer 共用 Effect 时的独立属性';
const references = [
    [/\blocalSetLayout\b/i, 'effect', '网格材质的 Pass 就绪与回退'],
    [/texSubImage2D|copyTexImagesToTexture|packToDynamicAtlas/i, 'effect', '从 RGBA 像素数组创建 SpriteFrame'],
    [/\bEFX2205\b|(?:UBO|uniform block).{0,60}implicit padding/i, 'effect', 'EFX2205 与 uniform block 的对齐'],
    [/EFX\d+|shader.*(?:compil|error)|\.effect\b.*(?:error|include)/i, 'effect', '离线运行 CLI 的 Effect 编译器'],
    [/spine|sp\.Skeleton|TrackEntry|setTrackEventListener/i, 'spine', '时间线事件、抢断和重开'],
    [/(?:(?:material|renderer|uniform).{0,45}(?:bleed|leak|串色|isolation)|shared.material.{0,30}instance)/i, 'effect', MATERIAL],
    [/(?:(?:independent|distinct|separate).{0,32}materials?\b|(?:独立|分开).{0,12}材质实例)/i, 'effect', MATERIAL],
    [/(?:effect|shader|custom.material|custom-effect|自定义材质|着色器).{0,80}(?:draw|绘制|加载|property|uniform)|illegal property name/i, 'effect', '接入游戏并验收'],
    [/UITransform|Widget|\bHUD\b|(?:label|文本|计数|提示|按钮).{0,50}(?:不可见|遮挡|offscreen|clipp|occlu)|(?:offscreen|clipp|occlu).{0,32}(?:label|text|button)/i, 'gameplay', '扩展成多关卡游戏'],
    [/dynamic.mesh|MeshRenderer|SubMesh|vertex buffer|index buffer|顶点|索引网格/i, 'render-engine', '运行时更新网格'],
    [/\b(?:addRenderPass|addComputePass|RenderingModule|PipelineBuilder)\b|\brender graph\b/i, 'render-engine', '项目自定义管线'],
    [/\bgfx\.(?:Device|Buffer|Texture|CommandBuffer)\b|\bGFX (?:backend|后端)/i, 'render-engine', '定制引擎与 GFX 后端'],
    [/__id__|missing (?:script|component)|missing class|脚本挂载|组件丢失/i, 'cli', '把游戏脚本绑定到真实场景对象'],
    [/\b(?:KeyCode|EventKeyboard|Collider|RigidBody|touch|keydown)\b|碰撞|按键|输入事件/i, 'gameplay', '从一个回合开始'],
];
const nextSteps = new Map([
    [MATERIAL, '定位游戏里设置该属性的代码。若多个 Renderer 共用同一 Material，且改色使用 getSharedMaterial(slot) 的返回值，只在各 Renderer 绑定后改取 getMaterialInstance(slot) 再写属性。保留玩法，重跑原步骤。'],
    ['EFX2205 与 uniform block 的对齐', '查看报错中的 Effect 和成员，调整 UBO 或 uniform block 的顺序与对齐。复验实际绑定的 Effect 和 Pass。'],
    ['时间线事件、抢断和重开', '若事件已到而状态没变，先核对回调过滤条件。Web/WASM 的 TrackEntry 包装对象可能不同，可用本次播放序号作废旧动作，并按 track、动画和事件名过滤。实际验证命中、抢断、重开。'],
]);

function fileInfo(file) {
    return lstatSync(file, { throwIfNoEntry: false });
}

function projectRelative(project, path) {
    const name = relative(project, path);
    return name === '..' || name.startsWith(`..${sep}`) || isAbsolute(name) ? path : name.split(sep).join('/');
}

function spineEventFailure(project, text) {
    if (!/\banimation\b|动画/i.test(text) || !/\b(?:events?|callbacks?|listeners?)\b|帧事件|事件回调/i.test(text)) return false;
    for (const entry of readdirSync(join(project, 'assets'), { withFileTypes: true, recursive: true })) {
        if (!entry.name.endsWith('.atlas')) continue;
        for (const extension of ['.json.meta', '.skel.meta']) {
            const path = join(entry.parentPath, entry.name.slice(0, -6) + extension);
            try {
                const info = fileInfo(path);
                if (info?.isFile() && info.size <= 65536 && JSON.parse(readFileSync(path, 'utf8'))?.importer === 'spine-data') return true;
            } catch { /* Missing or malformed asset metadata cannot prove a Spine issue. */ }
        }
    }
    return false;
}

function validSkillReceipt(data, locations) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.format !== 1 || data.skill !== 'cocos-game-development') return null;
    if (!locations.includes(data.layout)) return null;
    try {
        return { layout: data.layout, sceneFormat: receiptSceneFormat(data) };
    } catch {
        return null;
    }
}

function guidePath(project, topic) {
    const example = `references/${topic}.md`;
    const text = projectSceneFormat(project) === 'text';
    const format = text ? 'text' : 'json';
    const locations = ['docs/game-agent/cocos-game-development', '.agents/skills/cocos-game-development'];
    let receipt = null;
    let receiptFormat = null;
    let receiptValid = true;
    try {
        const skill = join(project, '.cocos-agent/skill-install.json');
        receipt = installed(project);
        if (!receipt && fileInfo(skill)?.isFile()) {
            receipt = validSkillReceipt(readJson(skill), locations);
            if (!receipt) receiptValid = false;
        }
        if (receiptValid && !receipt) {
            const legacyRoot = locations.find(root =>
                fileInfo(join(project, root, '.cocos-game-development-install.json'))?.isFile());
            if (legacyRoot) receipt = { layout: legacyRoot, sceneFormat: 'json' };
        }
        if (receipt) receiptFormat = receiptSceneFormat(receipt);
    } catch {
        receiptValid = false;
    }
    if (receiptValid && (receipt ? receiptFormat === format : format !== 'text')) {
        const layout = receipt?.layout ?? (receipt && locations[receipt.pinkDocs ? 0 : 1]);
        const conflictFiles = conflictNames(receipt?.formatConflicts);
        for (const root of locations) {
            if ((layout && layout !== root) || conflictFiles.includes(root + '/' + example)) continue;
            const candidate = join(project, root, example);
            if (fileInfo(candidate)?.isFile()) return candidate;
        }
    }
    const here = resolve(__dirname, '..');
    try {
        const { agentRoot } = readToolProfile(project);
        for (const root of [agentRoot, here]) {
            if (typeof root !== 'string' || !isAbsolute(root) || basename(dirname(root)) !== 'game-tools'
                || !fileInfo(root)?.isDirectory()) continue;
            const docs = resolve(root, '../../game-agent/cocos-game-development');
            if (text) {
                const variant = join(docs, 'variants/text', example);
                if (fileInfo(variant)?.isFile()) return variant;
                if (!fileInfo(join(docs, 'variants/text/SKILL.md'))?.isFile()) continue;
            }
            const common = join(docs, example);
            if (fileInfo(common)?.isFile()) return common;
        }
    } catch { /* A missing or unreadable distribution cannot supply guidance. */ }
    return undefined;
}

function guidance(project, diagnostic) {
    const split = diagnostic.indexOf('\nFailed checks');
    const first = split < 0 ? diagnostic : diagnostic.slice(0, split);
    const checks = split < 0 ? '' : diagnostic.slice(split);
    let found = references.find(([pattern]) => pattern.test(first))?.slice(1);
    if (!found && /\buniforms?\b/i.test(first) && /\b(?:independent|distinct|separate)[\w -]{0,32}materials?\b|(?:独立|分开).{0,12}材质/i.test(checks)) {
        found = ['effect', MATERIAL];
    }
    if (!found && spineEventFailure(project, first)) found = ['spine', '时间线事件、抢断和重开'];
    if (!found) return { next_step: '先查当前项目的首个失败点及其直接调用者。修复已确认的问题后重跑原步骤。' };
    const [topic, heading] = found;
    const step = nextSteps.get(heading);
    const result = step ? { next_step: step } : {};
    const path = guidePath(project, topic);
    if (!path) return result;
    let lines;
    try { lines = readFileSync(path, 'utf8').split(/\r?\n/); } catch { return result; }
    const start = lines.findIndex(line => line.startsWith('#') && line.replace(/^#+/, '').trim() === heading);
    const name = projectRelative(project, path);
    result.engine_topic = topic;
    if (start < 0) result.knowledge = name;
    else {
        const remaining = lines.slice(start + 1);
        const nextHeading = remaining.findIndex(line => /^#{1,3} /.test(line));
        const end = nextHeading < 0 ? lines.length : start + nextHeading + 1;
        result.knowledge = `${name}:${start + 1}-${Math.min(end, start + 25)}（${heading}）`;
    }
    return result;
}

function record(project, trigger, receipt) {
    const directory = join(project, 'temp');
    const state = join(directory, 'cocos-project-previews.sqlite3');
    if (fileInfo(directory)?.isSymbolicLink()) return;
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const info = fileInfo(state + suffix);
        if (info && (!info.isFile() || info.nlink !== 1)) return;
    }
    mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(state, { timeout: 3000 });
    try {
        db.exec(`BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS previews (id INTEGER PRIMARY KEY, at REAL, trigger TEXT,
                status TEXT, source TEXT, stage TEXT, attempt TEXT, reused INTEGER, knowledge TEXT, diagnostic TEXT)`);
        db.prepare('INSERT INTO previews VALUES (NULL,?,?,?,?,?,?,?,?,?)').run(Date.now() / 1000, trigger,
            receipt.status ?? null, receipt.source ?? null, receipt.stage ?? null, receipt.attempt ?? null,
            receipt.reused === undefined ? null : Number(receipt.reused), receipt.knowledge ?? null, receipt.diagnostic ?? null);
        db.exec('DELETE FROM previews WHERE id <= (SELECT MAX(id)-100 FROM previews); COMMIT');
    } finally { db.close(); }
}

function authoredClient(project) {
    const files = ['cjs', 'js', 'mjs'].map(ext => join(project, `bench-preview.${ext}`)).filter(file => fileInfo(file));
    if (files.length > 1) throw new Error('找到多个工程试玩脚本。请保留一个可确认的 bench-preview 客户端。');
    return files[0];
}

function hasManagedWeb(project) {
    if (!fileInfo(join(project, MANAGED_CLIENT))?.isFile()) return false;
    if (['web-install.json', 'web-install.pending.json'].some(file => fileInfo(join(project, '.cocos-agent', file))?.isFile())) {
        return true;
    }
    if (!fileInfo(join(project, 'tools/cocos-game-development/web-playtest/web-request.cjs'))?.isFile()) return false;
    const hook = join(project, '.github/hooks/cocos-game-development-preview.json');
    if (fileInfo(hook)?.isFile() && !readFileSync(hook, 'utf8').includes('web-request.cjs')) return false;
    return true;
}

function projectClient(project) {
    const managed = join(project, MANAGED_CLIENT);
    if (hasManagedWeb(project)) return managed;
    return authoredClient(project) ?? (fileInfo(managed) ? managed : join(project, CLIENT));
}

function clientPin(project) {
    const pin = join(project, PIN);
    if (fileInfo(pin)?.isFile() && realpathSync(pin) === pin) {
        const expected = readFileSync(pin, 'utf8').trim();
        if (/^[a-f0-9]{64}$/.test(expected)) return expected;
    }
    return undefined;
}

const GOAL_RECEIPTS = '// cocos-game-goal-receipts:v1';

function supportsGoalReceipts(source) {
    if (source.startsWith(GOAL_RECEIPTS + '\n')) return true;
    // Before the header, managed Goal bundles already emitted both pieces of
    // build evidence. Recognize only that unversioned format, never run it.
    return source.startsWith("'use strict';\nconst factories = {") &&
        source.includes('function attachGoalIdentity(') && source.includes('result.build_inputs = inputs.digest;') &&
        source.includes('result.build_identity = identity;') && source.includes('launchScenes');
}

function assertManagedProtocol(project, path, sceneFormat = projectSceneFormat(project),
    { source = readFileSync(path, 'utf8'), goal = false } = {}) {
    if (goal && !supportsGoalReceipts(source)) {
        throw new Error('当前工程的试玩客户端不支持 Game Goal 验收回执，请先运行 cocos agent install --upgrade。');
    }
    // Older managed launchers accepted host-only overrides for normal runs.
    if (!source.includes('cocos-engine-host-v2')) {
        const installed = ['web-install.json', 'web-install.pending.json'].some(file => fileInfo(join(project, '.cocos-agent', file))?.isFile());
        throw new Error('已登记的 Web 客户端需要升级以核对宿主引擎。' + (installed
            ? '请核对工程后使用 cocos agent install --upgrade。'
            : '缺少安装清单，请维护者核对原客户端与登记来源后升级。'));
    }
    if (sceneFormat === 'text' && !source.includes('.tscene')) {
        const installed = ['web-install.json', 'web-install.pending.json'].some(file => fileInfo(join(project, '.cocos-agent', file))?.isFile());
        throw new Error('已登记的 Web 客户端不支持 text 场景格式（.tscene），需要升级。' + (installed
            ? '请核对工程后使用 cocos agent install --upgrade。'
            : '缺少安装清单，请维护者核对原客户端与登记来源后升级。'));
    }
}

function approvedClient(project, engine) {
    const expected = clientPin(project);
    const path = projectClient(project);
    if (!expected || !fileInfo(path)?.isFile() || realpathSync(path) !== path) return undefined;
    if (path === join(project, MANAGED_CLIENT)) assertManagedProtocol(project, path);
    else if (engine) {
        throw new Error('--engine-path 需要支持引擎选择的托管 Web 客户端。请核对工程的自定义试玩入口。');
    }
    return { path, expected, engine };
}

function pinnedCommand(client, args = []) {
    const preloader = join(__dirname, 'pinned-preview.cjs');
    if (client.engine) args = ['--playtest-engine', client.engine, ...args];
    return { argv: [process.execPath, '--require', preloader, client.path, ...args],
        env: { ...process.env, COCOS_PREVIEW_CLIENT_SHA256: client.expected } };
}

function projectReceipt(project, timeout, engine, trigger, goal) {
    try {
        const client = approvedClient(project, engine);
        if (!client) return unverified('请核对工程已登记的试玩客户端和摘要。');
        // Only a foreground playtest can provision a new base engine. Stop,
        // receipt comparisons and custom clients never request installation.
        const prepare = trigger === 'author' && client.path === join(project, MANAGED_CLIENT);
        const args = prepare ? ['--prepare-engine'] : [];
        if (goal && client.path === join(project, MANAGED_CLIENT)) args.push('--goal');
        const { argv, env } = pinnedCommand(client, args);
        const receipt = executeReceipt(project, argv, timeout, env);
        if (client.path !== join(project, MANAGED_CLIENT)) delete receipt.compiler_cache;
        if (engine && receipt.status === 'PASS' && (!receipt.engine || realpathSync.native(receipt.engine) !== engine)) {
            return unverified('浏览器回执与本次 --engine-path 指定的引擎不一致。');
        }
        if (receipt.status === 'PASS' && (receipt.stage !== 'browser' || !/^[a-f0-9]{64}$/.test(receipt.source))) {
            return unverified('通过回执缺少当前游戏的浏览器验收阶段或完整源码摘要。');
        }
        if (receipt.status === 'FAIL') {
            const hint = guidance(project, receipt.diagnostic);
            delete receipt.engine_topic;
            if (hint.engine_topic) receipt.engine_topic = hint.engine_topic;
            for (const [key, value] of Object.entries(hint)) receipt[key] ??= value;
        }
        return receipt;
    } catch (error) { return unverified(compact(error.message)); }
}

// A pinned managed client can account for the exact change to a compiler
// cache inside node_modules. Never relax the check for a custom client.
function matchesCompilerCache(project, receipt, before, after, key = value => value) {
    const change = receipt?.compiler_cache;
    return Boolean(change && receipt.reused === false && receipt.execution === 'COMPLETED' && receipt.build_exit_code === 0 &&
        ['PASS', 'FAIL'].includes(receipt.status) && projectClient(project) === join(project, MANAGED_CLIENT) &&
        key(change.before) === before && key(change.after) === after);
}

function play(project, timeout = 480, { trigger = 'author', engine, goal = false } = {}) {
    let receipt;
    try {
        const { gameFingerprint } = require('../scripts/playtest-gate.cjs');
        const before = trigger === 'stop' ? null : gameFingerprint(project);
        receipt = projectReceipt(project, timeout, engine, trigger, goal);
        if (before) {
            const after = gameFingerprint(project);
            if (before !== after && !matchesCompilerCache(project, receipt, before, after)) {
                receipt = unverified('试玩期间游戏源码发生变化，请验证最新版本。');
            }
        }
    } catch (error) { receipt = unverified(compact(error.message)); }
    try { record(project, trigger, receipt); } catch { /* Optional local history is independent of the host receipt. */ }
    return receipt;
}

function invokeApproved(project, expected, args, engine) {
    const client = approvedClient(project, engine);
    if (!client || client.expected !== expected) return undefined;
    const { argv: [command, ...parameters], env } = pinnedCommand(client, args);
    const child = spawnSync(command, parameters, { cwd: project, env, stdio: 'inherit' });
    if (child.error) throw child.error;
    return child.status ?? (child.signal === 'SIGINT' ? 130 : 2);
}

function main(args) {
    let result;
    try {
        let engine;
        if (args[0] === '--engine-path') {
            engine = realPath(args[1]);
            args = args.slice(2);
        }
        // The internal launcher must use exactly the working directory it approved.
        const project = args[0] === '--approved-client' ? realpathSync(process.cwd()) : playtestProject();
        if (args[0] === '--approved-client' && args.length === 2 || args.length === 1 && args[0] === '--serve') {
            const served = args[0] === '--serve';
            const exit = invokeApproved(project, served ? clientPin(project) : args[1], served ? args : [], engine);
            if (exit !== undefined) return exit;
            result = unverified('请核对工程已登记的试玩客户端和摘要。');
        } else if (args.length) {
            result = unverified('从工程根运行试玩命令，使用 --serve 可启动已登记的试玩宿主。');
        } else if (!clientPin(project)) {
            // No registered project owns a preview history in this directory.
            result = unverified('请从游戏工程根目录运行试玩，并核对已登记的试玩客户端和摘要。');
        } else result = play(project, undefined, { engine });
    } catch (error) { result = unverified(compact(error.message)); }
    emitHook(result);
    return EXIT[result.status];
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { PIN, CLIENT, MANAGED_CLIENT, GOAL_RECEIPTS, assertManagedProtocol, authoredClient, projectClient, clientPin,
    matchesCompilerCache, guidance, record, play, main };
