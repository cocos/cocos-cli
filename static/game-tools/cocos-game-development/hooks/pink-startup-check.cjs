'use strict';

const { spawnSync } = require('node:child_process');
const { lstatSync, realpathSync, statSync } = require('node:fs');
const { isAbsolute, join, relative, resolve, sep } = require('node:path');
const { readHook, emitHook, nodeToolCommand } = require('./hook-io.cjs');
const { clientPin, projectClient } = require('./pink-project-preview.cjs');
const { projectSceneFormat, resolveExecutable } = require('../scripts/engine-selection.cjs');

const routesByTask = new Map([
    ['spine-animation', [/(?<![a-z0-9_])spine(?![a-z0-9_])|sp\.skeleton/i]],
    ['custom-pipeline', [/自定义(?:渲染)?管线|后处理(?:链|\s*Pass|管线)|\bcustom\s+(?:render(?:ing)?\s+)?pipeline\b|(?<![a-z0-9_])(?:setCustomPipeline|CUSTOM_PIPELINE_NAME)(?![a-z0-9_])/i]],
    ['gfx-backend', [
        /图形后端|GFX\s*(?:后端|设备|backend\b)|(?<![a-z0-9_])RHI(?![a-z0-9_])/i,
        /(?<![a-z0-9_])(?:WebGPU|WebGL2?|Metal|Vulkan)\s*(?:后端|设备|backend\b|device\b)/i,
        /(?<![a-z0-9_])gfx\.(?:Device|CommandBuffer|FormatFeatureBit)(?![a-z0-9_])/i,
    ]],
    ['worker-multithreading', [
        /多线程|线程池|Worker\s*(?:脚本|打包|线程|并发|池|后端|降级|回退|分包|计算)/i,
        /(?<![a-z0-9_-])(?:Web\s+Worker|WorkerPool|createWorker|getWorkerCapabilities|checkWorkerScript|worker-pool)(?![a-z0-9_-])/i,
    ]],
    ['profiler-capture', [/(?<![a-z0-9_])profiler(?![a-z0-9_])|\.(?:cprof|cctrace)(?![a-z0-9_])|性能录制|性能剖析|(?:分析|诊断|定位).{0,8}(?:掉帧|卡顿|帧耗时)/i]],
    ['mini-game-platform', [/(?:微信|字节(?:跳动)?|抖音|支付宝|淘宝|OPPO|vivo|荣耀|华为|小米)\s*(?:小游戏|快游戏)|小游戏\s*(?:平台|构建|分包|宿主|适配|真机|SDK)|(?<![a-z0-9_-])(?:wechatgame(?:-playable)?|bytedance(?:-playable)?|alipay-mini-game|taobao(?:-playable)?|oppo-mini-game|vivo-mini-game|huawei-quick-game|xiaomi-quick-game|fb-instant-games|openpaas)(?![a-z0-9_-])/i]],
    ['ui-buttons', [/按钮|button layout/i]],
    ['keyboard-grid', [/键盘棋盘|方向键.{0,8}(?:棋盘|网格)|keyboard grid/i]],
    ['first-playable-3d', [/首个\s*3d\s*回合|首个可玩\s*3d|3d\s*(?:[\u3400-\u9fff]{0,12}(?:游戏|关卡|闯关)|game\b)/i]],
    ['effect-material', [/\.effect(?![a-z0-9_])|(?:用|拿|写|移植|编译)\s*(?:cocos\s*)?effect.{0,18}(?:shader|着色器|材质)|自定义材质|custom\s+(?:cocos\s+)?(?:effect|material)/i]],
    ['dynamic-mesh', [/动态网格|动态\s*mesh|dynamic\s+mesh|(?<![a-z0-9_])createDynamicMesh(?![a-z0-9_])|(?:更新|修改|改变).{0,6}顶点(?:位置|高度|坐标)|dynamic\s+(?:vertex|mesh)/i]],
]);

const textRoutes = new Map([
    ['custom-pipeline', routesByTask.get('custom-pipeline')],
    ['post-process', [
        /(?<![a-z0-9_])(?:Bloom|Tone[ -]?Mapping|FXAA|FSR|MSAA|DOF|Color[ -]?Grading|BuiltinPipelineSettings|post[ -]?process(?:ing)?)(?![a-z0-9_])/i,
        /后处理(?!链|\s*Pass|管线)|泛光|辉光|色调映射|景深|调色(?!板|盘)/i,
    ]],
    ...routesByTask,
    ['text-scene', [
        /\.t(?:scene|prefab)(?![a-z0-9_])/i,
        /预制体|(?:场景|节点).{0,12}(?:添加|新增|新建|创建|放|挂载|修改|删除)|(?:添加|新增|新建|创建|放|挂载|修改|删除).{0,12}(?:场景|节点)/,
        /\b(?:add|create|new|edit|modify|update|delete|remove|mount|attach|place|put|instantiate|rename|move|wire|bind)\b.{0,24}\b(?:scenes?|prefabs?|nodes?(?!\.js\b))\b/i,
        /\b(?:scenes?|prefabs?|nodes?(?!\.js\b))\b.{0,24}\b(?:add|create|edit|modify|update|delete|remove|mount|attach|instantiate|rename)\b/i,
    ]],
]);

function routes(prompt, project) {
    const available = project && projectSceneFormat(project) === 'text' ? textRoutes : routesByTask;
    const explicit = [...prompt.matchAll(/(?<!\S)--task(?:\s+|=)([\w-]+)/g)].map(match => match[1]);
    if (explicit.length) return explicit.every(name => available.has(name)) ? [...new Set(explicit)] : [];
    return [...available].filter(([, patterns]) => patterns.some(pattern => pattern.test(prompt))).map(([name]) => name);
}

function message(additionalContext) {
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } };
}

function handle(event, project) {
    if (event?.hook_event_name !== 'UserPromptSubmit') return {};
    if (!statSync(join(project, 'assets'), { throwIfNoEntry: false })?.isDirectory()
        || !statSync(join(project, 'package.json'), { throwIfNoEntry: false })?.isFile()) return {};
    if (event.cwd && realpathSync.native(event.cwd) !== project) return {};
    const toolDir = realpathSync.native(resolve(__dirname, '..'));
    const script = join(toolDir, 'scripts/engine-update.cjs');
    const unavailable = 'Cocos 启动检查未完成。请从当前工程根运行 cocos tools engine-update check。'
        + `\n直接运行：\n${nodeToolCommand(script, ['check'])}`;
    if (!statSync(script, { throwIfNoEntry: false })?.isFile()) return message(unavailable);
    const prompt = typeof event.prompt === 'string' ? event.prompt : '';
    const [task, ...other] = routes(prompt, project);
    const args = [script, 'check', '--dates'];
    if (task) args.push('--task', task);
    const result = spawnSync(process.execPath, args, { cwd: project, timeout: 40000, encoding: 'utf8', windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'] });
    if (result.error) return message(unavailable);
    const rows = result.stdout.split(/\r?\n/);
    const limited = rows.find(line => line.startsWith('SOURCES_LIMITED '));
    const status = limited ?? rows.find(line => /^(?:CURRENT|DEFERRED|FIRST|UPDATE|LEARNING) [0-9a-f]{12,64}\b/.test(line));
    const ready = status && result.status === 0;
    const parts = ready ? ['项目已执行 Cocos 开工检查，可复用本轮结果。', status.slice(0, 150)] : [unavailable];
    for (const code of ['AGENT_FORMAT_MISMATCH', 'AGENT_FORMAT_CONFLICT', 'AGENT_OLDER_CLI']) {
        const warning = rows.find(line => line.startsWith(code + ' '));
        if (warning) parts.push(warning);
    }
    const update = rows.find(line => /^(AGENT_UPDATE|AGENT_CHECK_UNAVAILABLE) /.test(line));
    if (update) {
        parts.push(update);
        const id = /--confirm ([a-f0-9]{16})\b/.exec(update)?.[1];
        if (id && !resolveExecutable('cocos')) {
            parts.push('CLI 不在 PATH，获准后改用 ' +
                nodeToolCommand('tools/cocos-game-development/scripts/agent-update.cjs', ['--confirm', id]));
        }
    }
    if (!ready) return message(parts.join('\n'));
    if (/^(CURRENT|DEFERRED) /.test(status)) {
        parts.push('本版检查已结束，直接处理当前需求；已有挂载可就地修改。');
    } else if (limited) {
        parts.push(...rows.filter(line => /^(PROJECT_SOURCES|SDK_BIND) /.test(line)));
    } else if (/^(FIRST|UPDATE) /.test(status)) {
        parts.push('向开发者提示本版可选本地学习、同步后学习或暂缓（references/updates.md）。本轮任务可查当前工程和 SDK；登记、学习或同步另等选择。');
        parts.push(...rows.filter(line => line.startsWith('SOURCE_DATE ')).map(line => line.slice(0, 100)));
    } else parts.push('按 references/updates.md 处理当前学习状态。');
    parts.push(...rows.filter(line => line !== status && /^(REMOTE|UPSTREAM_UNAVAILABLE|SOURCES_LIMITED|DECLARATION_SOURCE_DIFFERS) /.test(line))
        .map(line => line.slice(0, 100)));
    if (rows.some(line => line.startsWith('REMOTE '))) parts.push('另有上游变化，按 references/upstream.md 提示开发者；当前任务可沿用本地 SDK。');
    if (task && rows.includes(`TASK ${task}`)) {
        parts.push(`TASK ${task}`, ...rows.filter(line => line.startsWith('USE ')).map(line => line.slice(0, 165)));
        const scene = rows.find(line => line.startsWith('SCENE '));
        if (scene) parts.push(scene.slice(0, 165));
        const api = rows.filter(line => line.startsWith('API '));
        if (task === 'ui-buttons') {
            const names = api.map(line => line.split(/\s+/)[1])
                .filter(name => /(?:\.View\.setDesignResolutionSize|\.ResolutionPolicy\.SHOW_ALL)$/.test(name));
            if (names.length) parts.push('当前声明 ' + names.join('、'));
        } else parts.push(...api.map(line => line.slice(0, 165)));
        parts.push(...rows.filter(line => line.startsWith('VERIFY ')).map(line => line.slice(0, 165)));
        if (!scene || task === 'text-scene') {
            const example = rows.find(line => line.startsWith('EXAMPLE '))?.slice(8);
            const local = example && isAbsolute(example) && relative(project, example);
            if (local && !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep)) {
                parts.push('按需示例 ' + local.split(sep).join('/'));
            } else if (local && example.endsWith('.md') && statSync(example, { throwIfNoEntry: false })?.isFile()) {
                parts.push('分发版指南 ' + example);
            }
        }
        const missing = rows.filter(line => line.startsWith('API_UNRESOLVED ')).map(line => line.split(/\s+/).at(-1));
        if (missing.length) parts.push('用到时核对未解析的 ' + missing.join('、') + '。');
        if (other.length) parts.push('做到对应功能时用 cocos tools engine-update task 查询 ' + other.join('、') + '。');
    }
    if (projectSceneFormat(project) === 'text'
        || (!status.startsWith('LEARNING ') && (task || /bench-preview\.|cocos tools playtest/.test(prompt)))) {
        const preview = projectClient(project);
        if (lstatSync(preview, { throwIfNoEntry: false })?.isFile()) {
            if (clientPin(project)) {
                parts.push('工程试玩入口 cocos tools playtest，按回执查阅当前失败对应的知识。'
                    + `\nCLI 不在 PATH 时，从当前工程根直接运行：\n${nodeToolCommand(join(toolDir, 'hooks', 'pink-project-preview.cjs'))}`);
            } else {
                parts.push(`玩法可操作后从当前工程根运行以下命令，按回执的首个失败修复：\n${nodeToolCommand(preview)}`);
            }
        }
    }
    return message(parts.join('\n'));
}

if (require.main === module) {
    try { emitHook(handle(readHook(), realpathSync.native(process.cwd()))); }
    catch { emitHook({}); }
}
module.exports = { handle, routes };
