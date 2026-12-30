'use strict';

const path = require('node:path');
const { projectSceneFormat, readJson, readToolProfile, statIfPresent } = require('./engine-selection.cjs');
const { conflictNames, installed, receiptSceneFormat } = require('./agent-release.cjs');
const { sceneHint } = require('./scene-hint.cjs');

const TASKS = {
    "spine-animation": [
        [
            "sp.Skeleton",
            "sp.SkeletonData",
            "sp.Skeleton.setAnimation",
            "sp.Skeleton.setTrackEventListener",
            "sp.Skeleton.setEventListener"
        ],
        "references/spine.md",
        "用实际 SDK 导入骨骼、atlas 和纹理；按需读 Spine 指引，核对运行模式、真实时间线事件和中断的动作身份。",
        "实测播放到事件、事件前打断、重开再播放，核对真实骨骼姿态、可见反馈和每次事件的次数。"
    ],
    "ui-buttons": [
        [
            "View.setDesignResolutionSize",
            "ResolutionPolicy.SHOW_ALL",
            "UITransform",
            "Button",
            "Canvas",
            "Component.onLoad"
        ],
        "examples/CanvasButton2D.ts",
        "就地编辑已有启动组件，先确认它实际挂载的节点。挂在场景根时取得已有子 Canvas。先 new Node，再设置 layer、挂到 Canvas、设置 UITransform 尺寸并注册 Button.EventType.CLICK。",
        "玩法代码有改动后再预览。同版本失败先定位第一个错误。实际点击按钮并确认反馈，检查目标比例和更宽窗口。"
    ],
    "keyboard-grid": [
        [
            "Input.EventType",
            "KeyCode",
            "EventKeyboard"
        ],
        "examples/KeyboardMovement2D.ts",
        "用 KeyCode 的 ARROW_UP、ARROW_DOWN、ARROW_LEFT、ARROW_RIGHT。用 KEY_DOWN 处理单步，KEY_UP 释放，忽略长按重复。先判合法性再移动和计步。",
        "实按方向键验证单次移动、长按、撞墙不计步、胜利后不再移动、R 重开。"
    ],
    "first-playable-3d": [
        [
            "Camera",
            "MeshRenderer",
            "Material",
            "utils.MeshUtils.createMesh"
        ],
        "references/first-playable-3d.md",
        "复用启动场景、相机和已有入口。先在 assets/ 实现一个可控对象和可见反馈。需要创建组件时再读示例的挂载步骤。",
        "构建当前启动场景，检查出画、按住移动、松键停止、触发反馈和重开。若有胜负或超时，分别走完。"
    ],
    "effect-material": [
        [
            "Material.setProperty",
            "UIRenderer.customMaterial",
            "Renderer.setSharedMaterial",
            "Renderer.getMaterialInstance"
        ],
        "references/effect.md",
        "从实际 SDK 的 Sprite、Unlit 或 Surface 模板改写 assets/ 下的 .effect，先用 cocos tools check-effect 编译。通过材质引用或实际加载保留构建依赖。",
        "检查目标 Renderer 已绑定对应 Effect 和非空 Pass。实际触发属性变化，比较同一对象的前后像素并检查邻近对象。"
    ],
    "dynamic-mesh": [
        [
            "utils.MeshUtils.createDynamicMesh",
            "Mesh.updateSubMesh",
            "MeshRenderer.onGeometryChanged"
        ],
        "references/render-engine.md",
        "按最大容量建一次动态 Mesh。形变时更新同一 Mesh 的顶点，保留初始索引位宽与属性流顺序。局部包围盒变化后更新 Renderer 边界。按需读「运行时更新网格」。",
        "预览里实际触发形变，核对同一 Mesh 的位置和索引读回、前后画面以及需要穿过网格时的路线。"
    ],
    "custom-pipeline": [
        [
            "rendering.setCustomPipeline",
            "rendering.PipelineBuilder"
        ],
        "references/render-engine.md",
        "先确认目标包实际选用的 builder。按需读「项目自定义管线」，从同版内置 Pass 或后处理模板出发。替换 builder 时核对注册脚本和 CUSTOM_PIPELINE_NAME。",
        "在目标后端记录实际执行的 builder 与 Pass，实测效果开关、相机或窗口尺寸变化、退出再进，并检查中间资源。"
    ],
    "gfx-backend": [
        [
            "gfx.Device.gfxAPI",
            "gfx.Device.hasFeature",
            "gfx.Device.getFormatFeatures"
        ],
        "references/gfx-rhi.md",
        "启动后确认 gfxAPI，核对所需 feature 与格式能力，沿 GFX 资源、绑定和命令定位实际后端。优先从最小绘制或 Dispatch 取证。",
        "在实际目标后端提交一次可观察的绘制或 Dispatch，核对结果和资源释放。公共行为变更还需验证其他受影响后端或降级路径。"
    ],
    "worker-multithreading": [
        [
            "WorkerPool.run",
            "WorkerPool.backend",
            "getWorkerCapabilities",
            "checkWorkerScript"
        ],
        "references/worker-multithreading.md",
        "核对实际 SDK 的 worker 和 worker-pool 裁剪。Worker 只处理纯数据，主线程应用结果。脚本模式检查产物路径和任务协议，按目标平台保留等价回退。",
        "实测任务结果、实际后端和并发、缺脚本或超时回退与场景重进。同场景对比端到端延迟和主线程帧时间。"
    ],
    "profiler-capture": [
        [
            "Profiler.showStats",
            "Profiler.hideStats"
        ],
        "references/profiler.md",
        "先用实际引擎的 profiler 复现性能问题。需要节点、Draw 或 GPU 归因时，再按实际宿主选择可用的录制和查询方式。",
        "固定设备、后端、分辨率、场景和输入，采集预热后的同条件样本。对象归因保留帧、Pass 或 Draw 与对象的关联证据。"
    ],
    "mini-game-platform": [
        [
            "sys.hasFeature",
            "sys.getSafeAreaRect"
        ],
        "references/platform-api.md",
        "先用 cocos tools capabilities <目标> --project . --kind platform 查实际 CLI 插件的平台注册名与入口，再核对 builder 默认配置和项目模板。",
        "用目标配置构建，检查入口、分包和 manifest，并在目标宿主验证首屏与受影响操作。分别记录包内、开发者工具和真机结果。"
    ]
};

const TEXT_TASKS = {
    ...TASKS,
    'text-scene': [
        ['Node', 'Component', 'Prefab'],
        'references/tscene.md',
        '直接编辑 .tscene 或 .tprefab 的 YAML。用节点路径挂载组件，以 $ref 指向节点或组件，修改后运行 tscene-validate。',
        '检查诊断和资源引用，构建并试玩目标场景，核对组件启动和预制体实例覆盖。'
    ],
    'post-process': [
        ['Camera', 'BuiltinPipelineSettings'],
        'references/tscene.md',
        '在 Camera 同节点的 BuiltinPipelineSettings 直接配置各效果及材质。HDR 和 Bloom 需启用 ENABLE_FLOAT_OUTPUT。',
        '运行 tscene-validate，构建后在目标相机上对比效果开关前后的画面。'
    ],
};

function taskFor(project, task) {
    const text = projectSceneFormat(project) === 'text';
    const tasks = text ? TEXT_TASKS : TASKS;
    if (!Object.hasOwn(tasks, task)) throw new Error('未知任务');
    return { text, definition: tasks[task] };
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

function guide(project, example, text) {
    if (!example.startsWith('references/')) return path.join(__dirname, '..', example);
    const format = text ? 'text' : 'json';
    const locations = ['docs/game-agent/cocos-game-development', '.agents/skills/cocos-game-development'];
    let receipt = null;
    let receiptFormat = null;
    let receiptValid = true;
    try {
        const skill = path.join(project, '.cocos-agent/skill-install.json');
        receipt = installed(project);
        if (!receipt && statIfPresent(skill)?.isFile()) {
            receipt = validSkillReceipt(readJson(skill), locations);
            if (!receipt) receiptValid = false;
        }
        if (receiptValid && !receipt) {
            const legacyRoot = locations.find(root =>
                statIfPresent(path.join(project, root, '.cocos-game-development-install.json'))?.isFile());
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
            const candidate = path.join(project, root, example);
            if (statIfPresent(candidate)?.isFile()) return candidate;
        }
    }
    // Only a distribution contains sibling game-agent sources. An embedded
    // tools/ directory must never be used to construct a project guide path.
    const here = path.resolve(__dirname, '..');
    try {
        const { agentRoot } = readToolProfile(project);
        for (const root of [agentRoot, here]) {
            if (typeof root !== 'string' || !path.isAbsolute(root) || path.basename(path.dirname(root)) !== 'game-tools'
                || !statIfPresent(root)?.isDirectory()) continue;
            const docs = path.resolve(root, '../../game-agent/cocos-game-development');
            if (text) {
                const variant = path.join(docs, 'variants/text', example);
                if (statIfPresent(variant)?.isFile()) return variant;
                if (!statIfPresent(path.join(docs, 'variants/text/SKILL.md'))?.isFile()) continue;
            }
            const common = path.join(docs, example);
            if (statIfPresent(common)?.isFile()) return common;
        }
    } catch { /* A missing or unreadable distribution cannot supply guidance. */ }
    console.log('AGENT_FORMAT_MISMATCH 请运行 cocos agent update 或 cocos agent install --upgrade。');
}

function showTask(project, task, options = {}) {
    const { queryApi } = require('./capabilities.cjs');
    const { text, definition: [symbols, example, usage, verification] } = taskFor(project, task);
    const evidence = queryApi(project, symbols, options);
    console.log('TASK', task);
    console.log('USE', usage);
    if (['ui-buttons', 'keyboard-grid', 'first-playable-3d', 'text-scene'].includes(task)) {
        const hint = sceneHint(project);
        if (hint) console.log('SCENE', hint);
    }
    for (const symbol of symbols) {
        const finding = evidence.results[symbol]?.[0];
        if (finding) console.log('API', finding.name, `${finding.path}:${finding.line}`, finding.detail.slice(0, 160));
        else console.log('API_UNRESOLVED', symbol);
    }
    if (!Object.values(evidence.results).some(rows => rows.length)) {
        console.log('API_SOURCE', evidence.warnings.slice(0, 2).join(' / ') || '用实际 SDK 初始化游戏声明，再查询对应 API。');
    }
    const reference = guide(project, example, text);
    if (reference) console.log('EXAMPLE', reference);
    console.log('PREFLIGHT', '首次构建前用 cocos tools check-script "<实际 cocos-cli 根>" 核对本轮修改的 .ts 路径。',
        text ? '场景或预制体改动后运行 tscene-validate {fix:true}，复查引用与入口挂载。若复用既有入口脚本，确认其生命周期会启动本次新玩法。'
            : '新入口保存后重开回读，复用入口则确认生命周期会启动新玩法。');
    console.log('VERIFY', verification);
}

module.exports = { TASKS, taskFor, showTask };
