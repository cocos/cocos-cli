import project from '../../../project';
import { isPathAllowedByProjectFormat, resolveFreshProjectFormatMode, resolveProjectFormatMode, type ProjectFormatMode } from '../../../tscene/format-registry';
import type { IAssetInfo } from '../../../assets/@types/public';
import type { IPreviewSettingsResult } from '../../../builder/@types/private/index';
import { CURRENT_SCENE_SNAPSHOT, needsSavedLaunchScene } from './launch-scene';

const INTERNAL_PREFIX = 'db://internal/';
const TEMPLATE_PREFIX = 'db://internal/default_file_content/';

/**
 * 动态预览的 settings 缓存。
 *
 * `getPreviewSettings()` 本身是无状态函数，每次调用都会重新计算 settings / bundleConfigs。
 * 这里按 `startScene` 维度缓存结果，避免每个 HTTP 请求都重新计算；脚本/资源变化时由
 * live-reload 调 `invalidatePreviewSettings()` 清空缓存，下次请求重新生成。
 */
const cache = new Map<string, IPreviewSettingsResult>();
// Builder 以及 buildAssetLibrary 使用了进程级共享状态，不能并发生成预览 settings。
// 同一个 HTTP 请求的 settings/ bundleConfigs 路由也会同时访问这里：先合并同 key
// 的请求，再把不同 key 的生成串行化，避免多个 Builder 相互覆盖进度和临时状态。
const pending = new Map<string, { version: number; promise: Promise<IPreviewSettingsResult>; }>();
let cacheVersion = 0;
let generationTail: Promise<void> = Promise.resolve();

function makeCacheKey(startScene: string, sceneEditor: boolean, mode: ProjectFormatMode, strict: boolean, projectPath: string): string {
    return JSON.stringify({ startScene, sceneEditor, mode, strict, projectPath });
}

/**
 * 预览尚未就绪时抛出。路由据此返回可重试的 503，而不是生成缺 builtinAssets 的坏 settings 或裸 500。
 *
 * 「就绪」不能只看 assetDBManager.ready：该标志在 asset-db.start() 里被置位（asset-db.ts:139）
 * 后才 step() 继续导入，内置资源库 / 内置 bundle（builtinAssets 的来源，见 builder
 * setting-task/asset.ts:52 的 bundleMap[INTERNAL]._rootAssets）可能尚未完全就绪。此时
 * getPreviewSettings 要么抛错（bundleMap[INTERNAL] 缺失）→ 裸 500，要么产出 builtinAssets 为空
 * 的坏 settings → 运行时 "PhysicsSystem initDefaultMaterial Failed to load builtinMaterial" /
 * "Graphics recompileShaders of null"。因此这里以**内容校验**为准：生成失败或 builtinAssets 为空
 * 都视为未就绪，抛本错误（映射 503）且**不缓存**。
 *
 * 自愈机制（不依赖客户端手动刷新）：预览页在加载 settings/引擎之前就注册了 socket
 * `browser:reload` 监听（见 static/web/game.ejs）。未就绪时本次请求快速失败 503、boot 失败；
 * live-reload 侧监听资源事件，待 settings 首次真正可用（校验通过）时广播 browser:reload，页面
 * 整页刷新完成自愈。
 */
export class PreviewNotReadyError extends Error {
    constructor(message = 'Preview asset database is not ready yet.') {
        super(message);
        this.name = 'PreviewNotReadyError';
    }
}

export type PreviewStartSceneErrorCode = 'START_SCENE_NOT_FOUND' | 'ASSET_FORMAT_MISMATCH';

/** The explicitly requested start scene cannot be launched. Not retryable; never cached. */
export class PreviewStartSceneError extends Error {
    readonly code: PreviewStartSceneErrorCode;
    readonly startScene: string;
    constructor(code: PreviewStartSceneErrorCode, startScene: string, message: string) {
        super(`[${code}] ${message}`);
        this.name = 'PreviewStartSceneError';
        this.code = code;
        this.startScene = startScene;
    }
}

export interface PreviewSettingsOptions {
    /** Defaults to true when a non-empty `startScene` is given. `false` restores warn-and-fall-back. */
    strictStartScene?: boolean;
}

function isLaunchable(info: IAssetInfo | null, mode: ProjectFormatMode, projectPath: string): info is IAssetInfo {
    return !!info && info.type === 'cc.SceneAsset' && !info.invalid && info.imported !== false
        && !info.url.startsWith(INTERNAL_PREFIX)
        && isPathAllowedByProjectFormat(mode, projectPath, info.file || info.url, info.url);
}

/** Strict explicit selection. Throws PreviewStartSceneError / PreviewNotReadyError; returns the scene uuid. */
async function resolveExplicitStartScene(requested: string, projectPath: string, mode: ProjectFormatMode): Promise<string> {
    const { assetManager, assetDBManager } = await import('../../../assets/index');
    const info = assetManager.queryAssetInfo(requested);
    if (!info) {
        if (typeof assetDBManager.isBusy === 'function' && assetDBManager.isBusy()) {
            throw new PreviewNotReadyError(`Asset database is still importing; start scene ${requested} is not available yet.`);
        }
        throw new PreviewStartSceneError('START_SCENE_NOT_FOUND', requested, `Start scene ${requested} does not exist.`);
    }
    if (!isPathAllowedByProjectFormat(mode, projectPath, info.file || info.url, info.url)) {
        throw new PreviewStartSceneError('ASSET_FORMAT_MISMATCH', requested, `${info.url} is incompatible with sceneFormat=${mode}`);
    }
    if (info.url.startsWith(INTERNAL_PREFIX)) {
        throw new PreviewStartSceneError('START_SCENE_NOT_FOUND', requested, `${info.url} is a built-in asset, not a project scene.`);
    }
    if (info.imported === false && !info.invalid) {
        throw new PreviewNotReadyError(`Start scene ${info.url} is still importing.`);
    }
    if (info.invalid || info.type !== 'cc.SceneAsset') {
        throw new PreviewStartSceneError('START_SCENE_NOT_FOUND', requested,
            `${info.url} is not a valid imported scene asset (${info.invalid ? 'import failed' : 'type ' + info.type}).`);
    }
    return info.uuid;
}

/**
 * 获取（带缓存的）预览 settings。
 * @param startScene 启动场景的 uuid 或 db:// url，留空表示使用项目默认启动场景
 */
export async function getCachedPreviewSettings(startScene = '', options?: PreviewSettingsOptions): Promise<IPreviewSettingsResult> {
    return await getCachedSettings(startScene, false, options);
}

export async function getCachedSceneEditorSettings(): Promise<IPreviewSettingsResult> {
    return await getCachedSettings('', true);
}

async function getCachedSettings(startScene: string, sceneEditor: boolean, options?: PreviewSettingsOptions): Promise<IPreviewSettingsResult> {
    const { assetDBManager } = await import('../../../assets/index');
    if (!assetDBManager.ready) throw new PreviewNotReadyError();
    const requested = String(startScene ?? '').trim();
    const strict = !sceneEditor && requested.length > 0 && requested !== CURRENT_SCENE_SNAPSHOT && options?.strictStartScene !== false;
    const projectPath = project.path;
    const mode = sceneEditor || !projectPath ? 'json' : resolveProjectFormatMode(projectPath);
    if (strict) await resolveExplicitStartScene(requested, projectPath, mode);
    const cacheKey = makeCacheKey(requested, sceneEditor, mode, strict, projectPath);
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const pendingEntry = pending.get(cacheKey);
    if (pendingEntry && pendingEntry.version === cacheVersion) {
        return await pendingEntry.promise;
    }

    const version = cacheVersion;
    const promise = runSettingsGeneration(async () => {
        const latest = sceneEditor || !projectPath ? 'json' : resolveFreshProjectFormatMode(projectPath);
        const result = await generatePreviewSettings(requested, sceneEditor, projectPath, latest, strict);
        // 资源变化后不能让已经过期的异步生成重新写入缓存。
        if (version === cacheVersion) {
            cache.set(makeCacheKey(requested, sceneEditor, latest, strict, projectPath), result);
        }
        return result;
    });
    pending.set(cacheKey, { version, promise });
    try {
        return await promise;
    } finally {
        const current = pending.get(cacheKey);
        if (current?.promise === promise) {
            pending.delete(cacheKey);
        }
    }
}

async function runSettingsGeneration<T>(task: () => Promise<T>): Promise<T> {
    const previous = generationTail;
    let release!: () => void;
    generationTail = new Promise<void>((resolve) => {
        release = resolve;
    });
    await previous;
    try {
        return await task();
    } finally {
        release();
    }
}

/**
 * 生成并**校验**预览 settings。未就绪（生成抛错或 builtinAssets 为空）时抛 PreviewNotReadyError。
 * 抽出为独立函数，供 getCachedPreviewSettings 与 live-reload 的就绪探测复用；不写缓存。
 */
async function generatePreviewSettings(
    startScene: string, sceneEditor: boolean, projectPath: string, mode: ProjectFormatMode, strict: boolean,
): Promise<IPreviewSettingsResult> {
    const { assetManager } = await import('../../../assets/index');
    let result: IPreviewSettingsResult;
    try {
        // 只引用构建器里和预览共用的那一层，不引用产出文件的 builder/index
        const { getPreviewSettings, queryRegisteredBuildConfigByPlatform } = await import('../../../builder/core');
        const { fillIncludeModulesFromProjectConfig } = await import('../../../builder/share/common-options-validator');
        const tmp = await queryRegisteredBuildConfigByPlatform('web-desktop');
        const options = JSON.parse(JSON.stringify(tmp));
        // 预览必须 debug=true，否则内置 bundle 加载即崩（Cannot read properties of undefined (reading 'cc.EffectAsset')）。
        // 原因：预览的 getPreviewSettings 只跑 data/setting task，不跑 bundle 构建，bundle 配置永远不经过
        // bundle.compress()——config.paths 里类型保留为字符串（'cc.EffectAsset' 等），config.types 数组也从未生成。
        // 而引擎 asset-manager/config.ts processOptions 仅在 config.debug === false 时才把 entry[1] 当索引去
        // types[entry[1]] 解压；此时 config.types 为 undefined，就会 undefined['cc.EffectAsset'] 抛错。
        // config.debug 直接取自 options.debug，故这里必须置 true，让引擎按未压缩格式读取，跳过解压分支。
        options.debug = true;
        // 与正式构建（builder createBuildTask）保持一致：从 cocos.config.json 补全 includeModules。
        // 预览路径原本不补全，options.includeModules 为空/默认时，内置资源包会漏掉当前模块（尤其是所选
        // 物理后端 physics-cannon/ammo/physx/builtin）的 dependentAssets，比如内置物理材质
        // default-physics-material (ba21476f)。运行时 PhysicsSystem.initDefaultMaterial() 便会
        // builtinResMgr.get 到 null，报 "Failed to load builtinMaterial"(errorID 9642)。
        // 同时这也让浏览器预览真正按项目配置的物理后端运行（切后端后能生效）。
        await fillIncludeModulesFromProjectConfig(options as any);
        // 游戏预览只能启动打包名单内的项目场景。场景编辑器保留内置模板和原始候选值。
        const allScenes = assetManager.queryAssetInfos({ ccType: 'cc.SceneAsset' }) || [];
        const eligibleScenes = sceneEditor ? allScenes : allScenes.filter(scene =>
            !scene.invalid && !scene.url.startsWith(TEMPLATE_PREFIX)
            && isPathAllowedByProjectFormat(mode, projectPath, scene.file || scene.url, scene.url));
        let effectiveScene = '';
        if (strict) {
            effectiveScene = await resolveExplicitStartScene(startScene, projectPath, mode);
            if (!eligibleScenes.some(scene => scene.uuid === effectiveScene && isLaunchable(scene, mode, projectPath))) {
                throw new PreviewStartSceneError('START_SCENE_NOT_FOUND', startScene,
                    `Start scene ${startScene} is not included in the preview build.`);
            }
        } else {
            const candidates = [startScene, options.startScene, options.packages?.['web-desktop']?.startScene];
            for (const candidate of candidates) {
                if (!candidate) continue;
                const info = assetManager.queryAssetInfo(candidate);
                if (sceneEditor) {
                    if (!info) continue;
                    effectiveScene = candidate;
                } else if (isLaunchable(info, mode, projectPath) && eligibleScenes.some(scene => scene.uuid === info.uuid)) {
                    effectiveScene = info.uuid;
                } else {
                    console.warn('[Preview Server] Skipping unavailable start scene for sceneFormat=' + mode, candidate);
                    continue;
                }
                break;
            }
            if (!effectiveScene) {
                if (sceneEditor) {
                    effectiveScene = eligibleScenes[0]?.uuid ?? '';
                } else {
                    const { getDefaultScenes } = await import('../../../builder/share/common-options-validator');
                    const preferred = new Set(getDefaultScenes().filter(s => !s.bundle).map(s => s.uuid));
                    const launchable = eligibleScenes.filter(scene => isLaunchable(scene, mode, projectPath));
                    effectiveScene = (launchable.find(scene => preferred.has(scene.uuid)) ?? launchable[0])?.uuid ?? '';
                }
            }
        }
        // PinK 0.0.2.4 在 launchScene 为空时仍会请求 /scene/.json；预览不得把空启动场景交给 boot。
        // 场景编辑器路径不走该 boot，「在编辑器里运行」跑的是实时场景快照，这两种允许空。
        if (!effectiveScene && needsSavedLaunchScene(startScene, sceneEditor)) {
            throw new PreviewNotReadyError(
                'No launchable start scene for preview. Configure a start scene outside custom Asset Bundles, or pass an explicit scene override.',
            );
        }
        options.startScene = effectiveScene;
        (options as any).sceneEditor = sceneEditor;
        (options as any).scenes = eligibleScenes.map(scene => ({ url: scene.url, uuid: scene.uuid }));
        result = await getPreviewSettings(options);
    } catch (err) {
        if (err instanceof PreviewStartSceneError || err instanceof PreviewNotReadyError) throw err;
        // asset-db.ready 置位后、内置资源库/内置 bundle 尚未完全导入时，getPreviewSettings 会因
        // bundleMap[INTERNAL] 缺失等抛错。这属于「尚未就绪」，转成可重试错误（503）而非裸 500，
        // 且不缓存，交由 live-reload 在真正就绪后推送 browser:reload 自愈。
        throw new PreviewNotReadyError(
            'Preview settings generation failed (likely asset db not fully ready): ' + ((err as Error)?.message || String(err)),
        );
    }

    // 内容校验：builtinAssets 为空说明内置资源库/内置 bundle 尚未就绪。此时若放行，运行时会报
    // builtinMaterial 加载失败 / graphics recompileShaders null。视为未就绪，抛可重试错误、不缓存。
    const builtinAssets = (result as any)?.settings?.engine?.builtinAssets;
    if (!Array.isArray(builtinAssets) || builtinAssets.length === 0) {
        throw new PreviewNotReadyError('Preview settings has empty builtinAssets (asset db not fully ready).');
    }

    // 动态预览「只托管不构建」，但 getPreviewSettings 给出的 rendering.effectSettingsPath 默认指向
    // 构建产物 'src/effect.bin'（见 setting-task/utils/project-options.ts）。该文件在预览下不存在，
    // 浏览器请求 GET /src/effect.bin 会 404，引擎再把 404 页面当二进制解析，报
    // "RangeError: Offset is outside the bounds of the DataView"。
    // 自定义渲染管线时改指向动态 effect-settings 路由，与场景编辑器（engine/index.ts）一致，
    // 由服务端从 temp/asset-db/effect/effect.bin 提供。
    const rendering: any = (result as any)?.settings?.rendering;
    if (rendering && rendering.effectSettingsPath) {
        rendering.effectSettingsPath = '/scripting/engine/effect-settings';
    }

    return result;
}

/**
 * 探测预览 settings 是否已可用（校验通过并已写入缓存）。供 live-reload 在资源事件后判定「首次就绪」。
 * 返回 true 表示可用（缓存已预热）；未就绪返回 false；其它非就绪类异常向上抛出。
 */
export async function isPreviewSettingsReady(startScene = '', options?: PreviewSettingsOptions): Promise<boolean> {
    try {
        await getCachedPreviewSettings(startScene, options);
        return true;
    } catch (err) {
        if (err instanceof PreviewNotReadyError) {
            return false;
        }
        throw err;
    }
}

/**
 * 清空预览 settings 缓存。脚本重编译或资源变化后调用。
 */
export function invalidatePreviewSettings(): void {
    cacheVersion++;
    cache.clear();
    pending.clear();
}
