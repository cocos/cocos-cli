/* global window, document, System, globalThis, fetch, location */
/**
 * 预览页面的启动脚本：以预览模式加载引擎，按工程的 settings 初始化，再运行启动场景。
 * 启动场景默认取工程设置，地址里带 ?scene=<uuid 或 db:// 地址> 时用指定的场景。
 *
 * window.__previewState 给自动化脚本判断进度：loading、running、failed（失败原因在 window.__previewError）。
 */
import { createBrowserHost } from '/scripting/browser-runtime/host.js';

const server = location.origin;
const requestedScene = new URLSearchParams(location.search).get('scene') || '';

function report(state, error) {
    window.__previewState = state;
    const status = document.getElementById('status');
    if (status) status.style.display = state === 'loading' ? 'block' : 'none';
    if (state !== 'failed') return;
    window.__previewError = (error && (error.stack || error.message)) || String(error);
    const box = document.getElementById('error');
    if (box) {
        box.style.display = 'block';
        box.textContent = window.__previewError;
    }
    console.error('[Preview] Failed to start:', window.__previewError);
}

/** 资源库刚启动时 settings 可能还生成不出来，服务回 503，等一会儿再取 */
async function fetchSettings() {
    const url = `${server}/preview/settings.json${requestedScene ? `?scene=${encodeURIComponent(requestedScene)}` : ''}`;
    for (let attempt = 0; ; attempt++) {
        const response = await fetch(url, { cache: 'no-store' });
        if (response.ok) return response.json();
        if (response.status !== 503 || attempt >= 120) throw new Error(`Preview settings are not available: ${response.status} ${await response.text()}`);
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
}

/** 工程选用的物理后端。预览用的引擎里各个后端都在，默认的是最后注册的那个，不一定是工程选的 */
function physicsBackends(modules) {
    const backends3d = { 'physics-cannon': 'cannon.js', 'physics-ammo': 'bullet', 'physics-builtin': 'builtin', 'physics-physx': 'physx' };
    const backends2d = { 'physics-2d-box2d': 'box2d', 'physics-2d-box2d-wasm': 'box2d-wasm', 'physics-2d-builtin': 'builtin' };
    let backend = 'builtin';
    let backend2d = 'builtin';
    for (const name of modules || []) {
        if (name in backends3d) backend = backends3d[name];
        else if (name in backends2d) backend2d = backends2d[name];
    }
    return { backend, backend2d };
}

function loadScene(cc, json, assetId) {
    return new Promise((resolve, reject) => {
        cc.assetManager.loadWithJson(json, { assetId }, () => {}, (error, sceneAsset) => {
            if (error) return reject(error instanceof Error ? error : new Error(String(error)));
            try {
                const scene = sceneAsset.scene;
                scene._name = sceneAsset._name;
                cc.director.runSceneImmediate(scene, () => resolve());
            } catch (failure) {
                reject(failure);
            }
        });
    });
}

async function boot() {
    report('loading');
    const settings = await fetchSettings();
    // 预览不放引擎的启动画面：它每次加载固定占 2 秒，页面在后台标签里还会一直停在这一步
    if (settings.splashScreen) settings.splashScreen.totalTime = 0;
    window._CCSettings = settings;

    // 预览模式：EDITOR=false、PREVIEW=true
    const env = await createBrowserHost(server).loadEngine({ preview: true });
    const pageSystem = System;
    const cc = await System.import('cc');
    // 加载工程脚本时全局的 System 可能被换掉，后面还要用页面这一份的 import map
    globalThis.System = pageSystem;

    let modules;
    try {
        modules = await (await fetch(`${env.serverURL}/scripting/engine/modules`)).json();
    } catch (error) {
        console.warn('[Preview] Cannot read the engine modules of the project; using the default physics backend:', error);
    }

    const overrideSettings = Object.assign({}, settings);
    // 资源都由预览服务提供，不用工程构建配置里的远程地址
    overrideSettings.assets = Object.assign({}, settings.assets, {
        server: env.serverURL,
        importBase: 'assets/general/import',
        nativeBase: 'assets/general/native',
        remoteBundles: [],
        subpackages: [],
    });
    // 启动场景由这里加载，不让引擎自己去加载
    overrideSettings.launch = Object.assign({}, settings.launch, { launchScene: '' });
    // 固定用 WebGL（renderMode 2）。预览模式下引擎会优先选 WebGPU，而预览用的引擎在 WebGPU 下会黑屏
    overrideSettings.rendering = Object.assign({}, settings.rendering, { renderMode: 2 });
    if (Array.isArray(modules)) {
        overrideSettings.rendering.customPipeline = modules.includes('custom-pipeline');
        // 预览用的引擎里两个 Spine 版本都有，要在引擎初始化之前说明工程用哪个
        globalThis._CC_SPINE_VERSION = modules.includes('spine-4.2') ? '4.2' : '3.8';
    }

    // 物理世界在 game.init 里创建，创建之后再换后端，工程脚本在初始化时做的设置会丢。
    // 所以在各后端注册之后、世界创建之前，把工程选的后端重新注册成默认的
    const { backend, backend2d } = physicsBackends(modules);
    const engine = window.cc || globalThis.cc || cc;
    cc.game.once(cc.Game.EVENT_PRE_SUBSYSTEM_INIT, () => {
        const select = (selector, id) => {
            if (selector && selector.backend && selector.backend[id]) selector.register(id, selector.backend[id]);
        };
        try {
            select(engine.physics && engine.physics.selector, backend);
            select(engine.internal && engine.internal.physics2d && engine.internal.physics2d.selector, backend2d);
        } catch (error) {
            console.warn('[Preview] Cannot select the physics backend of the project:', error);
        }
    });

    await cc.game.init({ debugMode: cc.DebugMode ? cc.DebugMode.INFO : 1, overrideSettings });

    // 按工程的设计分辨率和适配策略显示，和构建出来的一致
    const resolution = settings.screen && settings.screen.designResolution;
    if (resolution) {
        let policy = resolution.policy;
        if (policy === undefined || policy === null) {
            const fitWidth = resolution.fitWidth !== false;
            const fitHeight = resolution.fitHeight === true;
            policy = fitWidth && !fitHeight ? cc.ResolutionPolicy.FIXED_WIDTH
                : !fitWidth && fitHeight ? cc.ResolutionPolicy.FIXED_HEIGHT
                    : cc.ResolutionPolicy.SHOW_ALL;
        }
        cc.view.setDesignResolutionSize(Number(resolution.width) || 1280, Number(resolution.height) || 720, policy);
    }

    const launchScene = requestedScene || (settings.launch && settings.launch.launchScene) || '';
    if (!launchScene) throw new Error('The project has no scene to preview.');

    // game.run 不等回调结束，回调里的错误也传不出来，所以用一个 Promise 把结果带出来
    await new Promise((resolve, reject) => {
        cc.game.run(async () => {
            try {
                cc.game.pause();
                const url = `${env.serverURL}/scene/${encodeURIComponent(launchScene)}.json`;
                const response = await fetch(url, { cache: 'no-store' });
                if (!response.ok) throw new Error(`Cannot load scene ${launchScene}: ${response.status} ${url}`);
                const json = await response.json();
                // 场景资源的 uuid 记在序列化数据的第二项里；地址里给的可能是 db:// 地址
                let assetId = launchScene;
                try { assetId = json[1]._id || assetId; } catch (error) { /* 用地址里给的 */ }
                await loadScene(cc, json, assetId);
                cc.game.resume();
                resolve();
            } catch (error) {
                reject(error);
            }
        });
    });
    report('running');
}

boot().catch(error => report('failed', error));
