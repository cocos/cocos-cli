import { installModuleMapDiagnostics } from './module-map-runtime.js';
/* global window, document, System, fetch */
import { runtimeResource, backendResource, resolveImportMap } from './runtime-resources.js';
let capabilityIds;
let pageSystem;

/**
 * 引擎加载公共流程。
 *
 * 浏览器游戏预览（game-boot.js）与场景编辑器预览（scene-editor-boot.js）共用这一段
 * 「web-env + SystemJS + import-map + 引擎 bundle」加载流程，唯一区别是运行模式：
 * 预览以 PREVIEW 模式（EDITOR=false / PREVIEW=true）加载，场景编辑器以默认编辑器模式加载。
 * 加载完成后各调用方自行 System.import('cc') 跑游戏，或 import scene-bundle 启服务。
 *
 * @param {{ preview?: boolean, backendBaseUrl?: string, runtimeResourceBase?: string }} [options] preview=true 时以 PREVIEW 模式加载引擎。
 * @returns {Promise<object>} 填充后的 window.WebEnv（含 serverURL / enginePath 等）。
 */
export async function loadEngine(options = {}) {
    const env = window.WebEnv = window.WebEnv || {};
    const backendBaseUrl = options.backendBaseUrl || env.serverURL;
    const runtimeResourceBase = options.runtimeResourceBase;
    const cliResourceBase = new URL('./', import.meta.url).href;
    const backend = name => backendResource(name, backendBaseUrl);
    const runtime = name => runtimeResource(name, cliResourceBase);
    const envRes = await fetch(backend('scripting/web-env'));
    if (!envRes.ok) throw new Error(`Web environment query failed: ${envRes.status}`);
    Object.assign(env, await envRes.json(), { serverURL: backendBaseUrl, runtimeResourceBase });
    if (options.gameView === true && env.previewSplashLogoRestore !== false) {
        installGameViewSplashOverlay(env.previewSplashTotalTime);
    }

    await import(runtime('polyfills.bundle.js'));
    await import(backend('scripting/systemjs/system.js'));
    await import(backend('scripting/systemjs/extras/named-register.js'));

    // 注入 import map。动态注入外部 src import-map 存在时序问题（System.import 可能
    // 在其 fetch 完成前就解析 'cc'），因此先 fetch 再以内联方式注入，保证同步解析就绪。
    const sources = [
        new URL('import-map.json', cliResourceBase).href,
        '/scripting/engine-dist/import-map.json',
        '/scripting/x/pack-import-map-url',
        '/scripting/import-map-global',
    ];
    for (const src of sources) {
        const sourceUrl = src.startsWith('http:') || src.startsWith('https:') ? src : backend(src);
        const res = await fetch(sourceUrl, { cache: 'no-store' });
        if (!res.ok) throw new Error(`Import map query failed: ${sourceUrl} (${res.status})`);
        const map = resolveImportMap(await res.json(), sourceUrl);
        if (sourceUrl === sources[0]) capabilityIds = Object.keys(map.imports).filter(id => id.startsWith('cocos-cli/browser/'));
        const script = document.createElement('script');
        script.type = 'systemjs-importmap';
        script.textContent = JSON.stringify(map);
        document.head.appendChild(script);
    }

    System.setResolutionDetailMapCallback(function () {
        const url = new URL(backend('scripting/x/resolution-detail-map'));
        return fetch(url).then((response) => response.json()).then((json) => ({ json, url: url.href }));
    });

    await System.prepareImport(true);
    pageSystem = System;
    const packMapURL = backend('scripting/x/pack-import-map-url');
    installModuleMapDiagnostics(System, backendBaseUrl, {
        packMapURL,
        diagnosticURL: backend('scripting/module-diagnostic'),
        mapBaseURL: packMapURL,
    });

    await import(runtime('editor-stub-preload.js'));
    if (options.preview) {
        // 游戏预览必须以 PREVIEW 模式运行，而不是编辑器编辑模式。
        // editor-stub-preload 会设置 window.CC_EDITOR=true（场景编辑器预览需要），
        // 但在游戏预览里这会让引擎 internal:constants 解析出 EDITOR=true，
        // 进而 physics-selector 的 runInEditor=!EDITOR=false，导致物理世界不被创建
        // （PhysicsSystem.physicsWorld 为 null，setDefaultPhysicsMaterial 崩溃）。
        // 这里在引擎加载前覆盖为 PREVIEW 模式：EDITOR=false / PREVIEW=true。
        window.CC_EDITOR = false;
        window.CC_PREVIEW = true;
    }
    await import(runtime('editor-extends.bundle.js'));
    await import(backend('scripting/engine-dist/bundled/index.js'));
    if (env.previewCustomPipelineFallback) {
        await installForwardPipelineMacroGuard();
    }
    if (env.webPipelineGeometryRendererGuard) {
        await installGeometryRendererCompatibilityGuard();
    }

    return env;
}

/**
 * 4.0 自定义 RenderGraph 管线 WebPipeline 将废弃属性 pipeline.geometryRenderer 实现为抛 'Method not implemented.'，
 * 而工程脚本（如 StaticOcclusionCulling.update -> debugDraw）在组件 update 阶段访问它，未捕获异常会打断本帧后续渲染。
 * 这里在原型的 getter 仍抛 'Method not implemented.' 时将其替换为基类兼容语义（返回 this._geometryRenderer || null），
 * 在 director BEGIN_FRAME / EVENT_RENDERER_INITED（均早于组件 updatePhase）确保首次 update 前完成补丁。
 */
async function installGeometryRendererCompatibilityGuard() {
    try {
        const ccModule = await System.import('cc');
        const cc = ccModule && ccModule.director ? ccModule : (ccModule && ccModule.default ? ccModule.default : window.cc);
        if (!cc || !cc.director) return;

        let patched = false;
        const patchProtoChain = (instance) => {
            let proto = Object.getPrototypeOf(instance);
            while (proto) {
                const desc = Object.getOwnPropertyDescriptor(proto, 'geometryRenderer');
                if (desc && typeof desc.get === 'function') {
                    let notImplemented = false;
                    try {
                        desc.get.call({});
                    } catch (err) {
                        notImplemented = !!(err && err.message === 'Method not implemented.');
                    }
                    if (notImplemented) {
                        Object.defineProperty(proto, 'geometryRenderer', {
                            configurable: true,
                            enumerable: desc.enumerable,
                            get() {
                                return this._geometryRenderer || null;
                            },
                        });
                        return true;
                    }
                }
                proto = Object.getPrototypeOf(proto);
            }
            return false;
        };

        const director = cc.director;
        const beginEvent = (cc.Director && (cc.Director.EVENT_BEGIN_FRAME || cc.Director.EVENT_BEFORE_UPDATE)) || 'director_begin_frame';
        const cleanup = () => {
            try {
                director.off(beginEvent, tryPatch);
                if (cc.game && cc.Game && cc.Game.EVENT_RENDERER_INITED) {
                    cc.game.off(cc.Game.EVENT_RENDERER_INITED, tryPatch);
                }
            } catch (offErr) {
                console.warn('[geometry-renderer-guard] remove guard listeners failed:', offErr);
            }
        };
        const tryPatch = () => {
            if (patched) return true;
            const root = director.root;
            const pipeline = root && root.pipeline;
            if (pipeline && patchProtoChain(pipeline)) {
                patched = true;
                cleanup();
                console.info('[geometry-renderer-guard] Patched WebPipeline.geometryRenderer to return _geometryRenderer || null instead of throwing.');
                return true;
            }
            return false;
        };

        director.on(beginEvent, tryPatch);
        if (cc.game && cc.Game && cc.Game.EVENT_RENDERER_INITED) {
            cc.game.on(cc.Game.EVENT_RENDERER_INITED, tryPatch);
        }
        tryPatch();
    } catch (err) {
        console.warn('[geometry-renderer-guard] installGeometryRendererCompatibilityGuard failed:', err);
    }
}

/**
 * PinK 内嵌「运行场景」Game 视图（startPlayRuntime → startEditorRuntime({ gameView: true })）走编辑器引擎：
 * CC_EDITOR=true 且 game-config 不含 splashScreen，引擎 SplashScreen.init 恒跳过，且画布全程被 LoadingOverlay 覆盖。
 * 这里在引擎与场景加载期间显示一个不依赖 WebGL 管线的深色 Cocos logo 启动浮层（盖住 LoadingOverlay），
 * 达到最小显示时长后淡出移除，不影响引擎内部 EDITOR / GAME_VIEW 语义。
 */
function installGameViewSplashOverlay(rawMinMs) {
    try {
        if (window.__cocosGameViewSplash && !window.__cocosGameViewSplash.closed) {
            return window.__cocosGameViewSplash;
        }
        const n = Number(rawMinMs);
        const minMs = Number.isFinite(n) && n >= 200 ? Math.floor(n) : 2000;
        const parent = document.body || document.documentElement;
        const el = document.createElement('div');
        el.setAttribute('data-cocos-splash-overlay', 'game-view');
        el.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483647;background:rgb(4,9,10);display:flex;flex-direction:column;align-items:center;justify-content:center;opacity:1;transition:opacity 280ms ease-out;pointer-events:auto;';

        const logoBase64 = window._CCSettings && window._CCSettings.splashScreen
            && window._CCSettings.splashScreen.logo && window._CCSettings.splashScreen.logo.base64;
        if (logoBase64) {
            const img = document.createElement('img');
            img.setAttribute('alt', 'Cocos');
            img.src = logoBase64;
            img.style.cssText = 'width:min(38vw,240px);max-height:45vh;object-fit:contain;display:block;';
            el.appendChild(img);
        } else {
            console.warn('[preview-splash] gameView splash logo base64 missing in window._CCSettings; showing background only');
        }

        parent.appendChild(el);
        const state = {
            shownAt: performance.now(),
            minMs,
            closed: false,
            el,
            hide: () => {
                if (state.closed) return;
                state.closed = true;
                el.style.opacity = '0';
                setTimeout(() => {
                    try { el.remove(); } catch (removeErr) { console.warn('[preview-splash] remove overlay failed:', removeErr); }
                }, 320);
            },
        };
        window.__cocosGameViewSplash = state;
        setTimeout(() => state.hide(), minMs);
        return state;
    } catch (err) {
        console.warn('[preview-splash] installGameViewSplashOverlay failed:', err);
        return null;
    }
}

/**
 * 预览/场景编辑器回退到非 deferred 自定义管线（如 Builtin）时，工程 3.x 自定义管线脚本仍可能在
 * EVENT_RENDERER_INITED 或组件回调里把 CC_PIPELINE_TYPE 强制设为 1（deferred G-Buffer 输出），
 * 导致 opaque 材质向前向 RenderPass 输出 G-Buffer 而整屏发黑。这里在非 deferred WebPipeline 上
 * 把 CC_PIPELINE_TYPE 纠正回 0（forward），不影响真正的 deferred 管线（usesDeferredPipeline=true）。
 */
async function installForwardPipelineMacroGuard() {
    try {
        const ccModule = await System.import('cc');
        const cc = ccModule && ccModule.director ? ccModule : (ccModule && ccModule.default ? ccModule.default : window.cc);
        if (!cc || !cc.director) return;
        const director = cc.director;
        const enforce = () => {
            try {
                const root = director.root;
                const ppl = root && root.pipeline;
                if (!root || !root.usesCustomPipeline || !ppl) return;
                if (!ppl.usesDeferredPipeline && ppl.getMacroInt('CC_PIPELINE_TYPE') !== 0) {
                    ppl.setMacroInt('CC_PIPELINE_TYPE', 0);
                }
            } catch (err) {
                console.warn('[preview-pipeline] enforce CC_PIPELINE_TYPE=0 failed:', err);
            }
        };
        director.on('director_before_draw', enforce);
        if (cc.game && cc.Game && cc.Game.EVENT_RENDERER_INITED) {
            cc.game.on(cc.Game.EVENT_RENDERER_INITED, () => {
                // 等排在后面注册的工程 EVENT_RENDERER_INITED 监听器执行完后再纠正
                Promise.resolve().then(enforce).catch(err => console.warn('[preview-pipeline] post-init enforce failed:', err));
            });
        }
    } catch (err) {
        console.warn('[preview-pipeline] installForwardPipelineMacroGuard failed:', err);
    }
}

/** Resolve shared implementations before evaluating the private view service classes. */
export async function prepareSceneCapabilities(environment) {
    if (!capabilityIds?.length) throw new Error('Load the engine before preparing scene capabilities');
    // ScriptService bundles an Executor-owned SystemJS that assigns globalThis.System
    // while evaluating. Keep the page loader instance so the import maps stay available
    // for the remaining capability modules and for the private view bundle.
    const system = pageSystem ?? System;
    await system.import('cocos-cli/browser/scene');
    if (globalThis.System !== system) globalThis.System = system;
    const modules = Object.create(null);
    for (const id of capabilityIds) {
        const namespace = await system.import(id);
        modules[id.slice('cocos-cli/browser/'.length)] = namespace.default || namespace;
    }
    return Object.freeze({ apiVersion: 1, identity: system, modules: Object.freeze(modules), environment });
}
