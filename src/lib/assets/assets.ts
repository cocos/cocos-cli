import type { AnimationGraphChangedEvent, AnimationGraphExpectedVersion, AnimationGraphInspectorPropertyOperationRequest, AnimationGraphInspectorSnapshot, AnimationGraphMotionPreviewData, AnimationGraphPoseGraphAssetDragHandlersEntry, AnimationGraphSnapshot, AnimationGraphTarget, AssetOperationOption, AssetMoveOptions, IAssetMovePreflightResult, AssetPropertySchemaMap, CreateAssetByTypeOptions, DeleteAssetOptions, ExecuteAnimationGraphCommandRequest, IAssetFileSystemProvider, IAssetInfo, IAssetMeta, ISupportCreateType, MaterialDump, MaterialEffectInfo, MaterialTechniqueDump, QueryAssetsOption, ReloadAnimationGraphOptions, SaveAssetOptions, SerializedAssetPatch, SerializedAssetQueryResult, SetAnimationGraphInspectorPropertyRequest, AnimationMaskChange, AnimationMaskDump } from '../../core/assets/@types/public';
import type { CreateAssetOptions, IAssetConfig, IAssetDBInfo, ICreateMenuInfo, IUerDataConfigItem, QueryAssetType, ThumbnailInfo, ThumbnailSize } from '../../core/assets/@types/protected';
import type { FilterPluginOptions, IPluginScriptInfo } from '../../core/scripting/interface';
import {
    assetDBManager, assetManager, planAssetImportRemap as planImport, applyAssetImportRemap as applyImport,
} from '../../core/assets';
import type {
    AssetImportRemapOptions, AssetImportPlanResult, AssetImportApplyOptions, AssetImportApplyResult, QueryAssetInfoOptions,
} from '../../core/assets/@types/public';
import { isPathAllowedByProjectFormat, isTextSceneFile, resolveFreshProjectFormatMode } from '../../core/tscene/format-registry';
import type { AnimGraphVariantDump } from '../../core/assets/animation-graph-variant';
import { createReadStream, createWriteStream, existsSync, promises as fs, realpathSync } from 'fs';
import { dirname, extname, isAbsolute, normalize, relative, resolve, sep } from 'path';
import { pipeline } from 'stream/promises';
import { randomUUID } from 'crypto';
import JsZip from 'jszip';
import type { AssetInitializationOptions, AssetRegistration } from '../../core/assets/registration';
export type { AssetInitializationOptions, AssetRegistration, AssetHookName, AssetHookContext, AssetModuleReference } from '../../core/assets/registration';

/** Explicit resource registration protocol, independent of Builder registration. */
export const registrationVersion = 1;

export type * from '../../core/assets/@types/public';
export type { CreateAssetOptions, IAssetConfig, IAssetDBInfo, ICreateMenuInfo, IUerDataConfigItem, QueryAssetType } from '../../core/assets/@types/protected';
export type { FilterPluginOptions, IPluginScriptInfo } from '../../core/scripting/interface';
export type { AnimGraphVariantDump } from '../../core/assets/animation-graph-variant';

export async function init(options?: AssetInitializationOptions): Promise<void> {
    const { default: project } = await import('../../core/project');
    const { ensureProjectOwnership } = await import('../../core/project-backend/ownership');
    await ensureProjectOwnership(project.path);
    // 初始化资源数据库
    const { initAssetDB } = await import('../../core/assets');
    await initAssetDB(options);
}

/** Supply a declaration selected and authorized by the embedding host. */
export async function register(input: AssetRegistration): Promise<void> {
    const { registerAssetExtension } = await import('../../core/assets');
    await registerAssetExtension(input);
}

/**
 * Register asset filesystem provider before initializing the asset database.
 */
export function setFileSystemProvider(provider: IAssetFileSystemProvider): void {
    assetDBManager.setFileSystemProvider(provider);
}

/**
 * Start Asset DB // 启动资源数据库，开始扫描和导入资源
 */
export async function start(): Promise<void> {
    const { startAssetDB } = await import('../../core/assets');
    await startAssetDB();
}

/**
 * Reconcile the current project's enabled Localization Runtime builtin mount.
 * The caller supplies no mount identity or registration data: the host
 * re-reads the persisted enable flag and packaged manifest, then uses the
 * canonical register info with AssetDBManager.addDB().
 */
export async function reconcileLocalizationRuntimeMount(): Promise<void> {
    if (!assetDBManager.ready) {
        throw new Error('Asset database is not ready; call Assets.start before reconciling the Localization Runtime.');
    }

    const { default: assetConfig } = await import('../../core/assets/asset-config');
    const registerInfo = assetConfig.resolveBuiltinLocalizationMount();
    const existing = assetDBManager.assetDBMap[registerInfo.name];
    if (existing) {
        if (normalize(existing.options.target) !== normalize(registerInfo.target)) {
            throw new Error(`Localization Runtime AssetDB target conflict for '${registerInfo.name}'.`);
        }
    } else {
        await assetDBManager.addDB(registerInfo);
    }

    if (!assetDBManager.assetDBMap[registerInfo.name]) {
        throw new Error(`Localization Runtime AssetDB '${registerInfo.name}' was not registered.`);
    }
    if (!assetConfig.data.assetDBList.some((info) => info.name === registerInfo.name)) {
        assetConfig.data.assetDBList.push(registerInfo);
    }
}

/**
 * Register listener for when all asset databases are fully initialized.
 * 
 * 注册数据库初始化完全完成后的事件监听。
 * 
 * **注意事项 (Notice)**:
 * - 触发此事件代表**所有**注册的资源数据库都已经完全导入并初始化完成（启动阶段结束）。
 * - 收到此事件后，表示所有的资源查询、操作 API 都可以安全调用。
 * - 每轮 ready 后停止发送 progress，直到下一轮启动。
 * 
 * @param listener 回调函数
 * @returns 移除监听的函数
 */
export function onReady(listener: () => void): () => void {
    return assetManager.onReady(listener);
}

/**
 * Register listener for when a specific database finishes starting.
 * 
 * 注册单个数据库启动完成后的事件监听。
 * 
 * **注意事项 (Notice)**:
 * - 这个事件可能会被触发多次（如果项目存在多个子数据库，如 `assets`, `internal`）。
 * - 主要用于需要做更精细化并行控制的上层逻辑，通常情况下普通的业务逻辑不需要关心此事件，直接监听 `onReady` 即可。
 * 
 * @param listener 回调函数，接收启动完成的 dbInfo
 * @returns 移除监听的函数
 */
export function onDBReady(listener: (dbInfo: IAssetDBInfo) => void): () => void {
    return assetManager.onDBReady(listener);
}

/**
 * Register listener for initialization progress.
 * 
 * 注册初始化过程中的进度监听。
 * 
 * **注意事项 (Notice)**:
 * - **仅在每轮启动阶段有效**。该轮触发 `ready` 后停止发送进度消息，重新启动时恢复。
 * - 启动时的资源冷导入会抛出密集的进度信息，建议在 UI 层面进行适当的节流（throttle）渲染。
 * 
 * @param listener 回调函数，包含当前进度、总数、当前处理的资源 url 和导入状态
 * @returns 移除监听的函数
 */
export function onProgress(listener: (current: number, total: number, url: string, state: 'processing' | 'success' | 'failed') => void): () => void {
    return assetManager.onProgress(listener);
}

/**
 * Delete Asset // 删除资源
 */
export async function deleteAsset(dbPath: string, options?: DeleteAssetOptions): Promise<IAssetInfo | null> {
    return await assetManager.removeAsset(dbPath, options);
}

/**
 * Refresh Asset Directory // 刷新资源目录
 */
export async function refresh(dir: string): Promise<number> {
    return await assetManager.refreshAsset(dir);
}

/**
 * Query an asset by UUID, database URL or absolute path. Set compatibleFormat
 * to match project tree visibility while retaining the requested sub-asset.
 */
export async function queryAssetInfo(
    urlOrUUIDOrPath: string,
    dataKeys?: string[],
    options?: QueryAssetInfoOptions,
): Promise<IAssetInfo | null> {
    const info = await assetManager.queryAssetInfo(urlOrUUIDOrPath, dataKeys as (keyof IAssetInfo)[] | undefined, options);
    // This module is exposed through the Electron MessagePort RPC bridge. Some
    // asset-db implementations attach helper functions to otherwise plain asset
    // data; those functions cannot be structured-cloned and made Asset Preview's
    // queryAssetInfo() fail before it can resolve FBX Prefab sub-assets.
    return info ? JSON.parse(JSON.stringify(info)) as IAssetInfo : null;
}

/**
 * Query Asset Metadata // 查询资源元数据
 */
export async function queryAssetMeta(urlOrUUIDOrPath: string): Promise<IAssetMeta<'unknown'> | null> {
    return await assetManager.queryAssetMeta(urlOrUUIDOrPath);
}

/**
 * Query Creatable Asset Map // 查询可创建资源映射表
 */
export async function queryCreateMap(): Promise<ICreateMenuInfo[]> {
    return await assetManager.getCreateMap();
}

/**
 * Batch Query Asset Info // 批量查询资源信息
 */
export async function queryAssetInfos(options?: QueryAssetsOption, dataKeys?: (keyof IAssetInfo)[]): Promise<IAssetInfo[]> {
    const query = options?.compatibleFormat === undefined ? { ...options, compatibleFormat: true } : options;
    return await assetManager.queryAssetInfos(query, dataKeys);
}

/**
 * Query All Asset Database Info // 查询所有资源数据库信息
 */
export async function queryAssetDBInfos(): Promise<Record<string, IAssetDBInfo>> {
    return assetDBManager.assetDBInfo;
}

/**
 * Resolve a db:// target without writing or reserving it. With rename, targetUrl
 * is the available name. exists always describes the original aligned name.
 */
export async function resolveCreateTarget(url: string, options?: { rename?: boolean }): Promise<{
    targetUrl: string;
    exists: boolean;
    availableUrl: string;
}> {
    return assetManager.resolveCreateTarget(url, options);
}

/**
 * Create Asset By Type // 按类型创建资源
 */
export async function createAssetByType(
    ccType: ISupportCreateType,
    dirOrUrl: string,
    baseName: string,
    options?: CreateAssetByTypeOptions
): Promise<IAssetInfo> {
    return await assetManager.createAssetByType(ccType, dirOrUrl, baseName, options);
}

/**
 * Create Asset // 创建资源
 */
export async function createAsset(
    options: CreateAssetOptions
): Promise<IAssetInfo> {
    return await assetManager.createAsset(options);
}

/**
 * Import Asset // 导入资源
 */
export async function importAsset(
    source: string,
    target: string,
    options?: AssetOperationOption
): Promise<IAssetInfo[]> {
    return await assetManager.importAsset(source, target, options);
}

/** Stage a remapped import on the host and return a serializable, single-use plan. */
export async function planAssetImportRemap(options: AssetImportRemapOptions): Promise<AssetImportPlanResult> {
    const result = await planImport(options);
    if (!result.ok) return result;
    const { apply: _apply, ...plan } = result.plan;
    return { ok: true, planToken: plan.planToken, plan };
}

/** Apply a plan in the same host session before it expires. */
export function applyAssetImportRemap(planToken: string, options?: AssetImportApplyOptions): Promise<AssetImportApplyResult> {
    return applyImport(planToken, options);
}

/**
 * Copy Asset // 复制资源及其完整元数据
 */
export async function copyAsset(
    source: string,
    target: string,
    options?: AssetOperationOption
): Promise<IAssetInfo> {
    return await assetManager.copyAsset(source, target, options);
}

/**
 * Export project assets and their metadata as a ZIP package.
 * Plugin scripts can use globals without recorded dependencies. Their metadata is preserved,
 * but project-level plugin load order must be configured separately in the destination project.
 * @param urls Selected asset database URLs, including folders or sub-assets.
 * @param destination Absolute path of the output ZIP file outside the asset database.
 * @param includeDependencies Whether to include referenced project assets and all project plugin scripts.
 * @returns Number of exported asset files and directories.
 */
export async function exportAssetPackage(urls: string[], destination: string, includeDependencies = true): Promise<number> {
    if (!Array.isArray(urls) || urls.length === 0 || urls.some(url => typeof url !== 'string')) {
        throw new TypeError('Select at least one asset to export.');
    }
    if (typeof destination !== 'string' || !isAbsolute(destination) || extname(destination).toLowerCase() !== '.zip') {
        throw new TypeError('The export destination must be an absolute .zip file path.');
    }
    if (typeof includeDependencies !== 'boolean') {
        throw new TypeError('includeDependencies must be a boolean.');
    }

    const database = assetDBManager.assetDBMap.assets;
    if (!database) {
        throw new Error('The project asset database is not ready.');
    }
    const root = resolve(database.options.target);
    const realRoot = realpathSync(root);
    const insideRoot = (file: string, base = root): boolean => {
        const path = relative(base, file);
        return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
    };
    if (insideRoot(resolve(destination)) || insideRoot(realpathSync(dirname(destination)), realRoot)) {
        throw new Error('Export the ZIP outside the project assets directory.');
    }

    const projectPath = dirname(root);
    const mode = resolveFreshProjectFormatMode(projectPath);
    const allAssets = assetManager.queryAssetInfos({ compatibleFormat: true }).filter(info => info.url.startsWith('db://assets/'));
    const children = new Map<string, IAssetInfo[]>();
    for (const info of allAssets) {
        const parent = info.url.slice(0, info.url.lastIndexOf('/'));
        const siblings = children.get(parent) ?? [];
        siblings.push(info);
        children.set(parent, siblings);
    }

    const resolveMainAsset = (info: IAssetInfo | null): IAssetInfo | null => {
        const main = info?.uuid.includes('@') ? assetManager.queryAssetInfo(info.uuid.split('@')[0]) : info;
        return main?.file && (main.url === 'db://assets' || main.url.startsWith('db://assets/')) ? main : null;
    };
    const isCompatible = (main: IAssetInfo) => main.isDirectory || isPathAllowedByProjectFormat(mode, projectPath, main.file, main.url);
    const assertCompatible = (main: IAssetInfo, referrer?: IAssetInfo) => {
        if (isCompatible(main)) return;
        const actual = isTextSceneFile(main.file) ? 'text' : 'json';
        const reference = referrer ? `, referenced by ${referrer.url}` : '';
        throw new Error(`[ASSET_FORMAT_MISMATCH] ${main.url} is incompatible with sceneFormat=${mode} (asset format=${actual}${reference})`);
    };
    const pending: IAssetInfo[] = [];
    for (const url of urls) {
        const selectedInfo = assetManager.queryAssetInfo(url);
        const info = resolveMainAsset(selectedInfo);
        if (!selectedInfo || !info) {
            throw new Error(`Cannot export an unknown or non-project asset: ${url}`);
        }
        assertCompatible(info);
        pending.push(selectedInfo);
    }

    const plugins = includeDependencies ? assetManager.querySortedPlugins() : [];
    const pluginUuids = new Set(plugins.map(plugin => plugin.uuid));
    for (const plugin of plugins) {
        const info = assetManager.queryAssetInfo(plugin.uuid);
        if (info?.url.startsWith('db://assets/')) {
            pending.push(info);
        }
    }

    const included = new Map<string, IAssetInfo>();
    const visited = new Set<string>();
    while (pending.length > 0) {
        const referenceInfo = pending.pop()!;
        if (visited.has(referenceInfo.uuid)) {
            continue;
        }
        visited.add(referenceInfo.uuid);
        const info = resolveMainAsset(referenceInfo);
        // Folder members are optional. Explicit selections and references are checked before enqueueing.
        if (!info || !isCompatible(info)) {
            continue;
        }

        if (!included.has(info.url)) {
            included.set(info.url, info);
            if (includeDependencies || info.isDirectory || info.url === 'db://assets') {
                pending.push(...(children.get(info.url) ?? []));
            }
        }

        if (includeDependencies && info.url !== 'db://assets') {
            const dependencies = await assetManager.queryAssetDependencies(referenceInfo.uuid, 'all');
            if (referenceInfo.type === 'cc.Script' && !pluginUuids.has(referenceInfo.uuid)) {
                const { default: scriptManager } = await import('../../core/scripting');
                dependencies.push(...await scriptManager.queryScriptDependencies(referenceInfo.file));
            }
            for (const uuid of dependencies) {
                const dependencyInfo = assetManager.queryAssetInfo(uuid);
                const dependency = resolveMainAsset(dependencyInfo);
                if (dependencyInfo && dependency?.url.startsWith('db://assets/')) {
                    assertCompatible(dependency, info);
                    pending.push(dependencyInfo);
                }
            }
        }

        // Virtual sub-assets share their source file with the parent asset, but can have
        // dependencies of their own. Traverse both the virtual asset and its parent.
        if (referenceInfo.uuid !== info.uuid) {
            pending.push(info);
        }
    }

    const zip = new JsZip();
    const added = new Map<string, string>();
    const addFile = (file: string, optional = false): void => {
        if (optional && !existsSync(file)) {
            return;
        }
        const actual = realpathSync(file);
        if (!insideRoot(resolve(file)) || !insideRoot(actual, realRoot)) {
            throw new Error(`Asset file is outside the project assets directory: ${file}`);
        }
        const entry = relative(root, file).split(sep).join('/');
        if (!added.has(entry)) {
            added.set(entry, file);
        }
    };
    let exportedCount = 0;
    for (const info of included.values()) {
        const file = realpathSync(info.file);
        if (!insideRoot(resolve(info.file)) || !insideRoot(file, realRoot)) {
            throw new Error(`Asset file is outside the project assets directory: ${info.file}`);
        }
        if (file !== realRoot) {
            exportedCount++;
            const entry = relative(root, info.file).split(sep).join('/');
            if (info.isDirectory) {
                zip.folder(entry);
            } else {
                addFile(info.file);
            }
            addFile(`${info.file}.meta`);
            for (let parent = dirname(info.file); parent !== root && insideRoot(parent); parent = dirname(parent)) {
                zip.folder(relative(root, parent).split(sep).join('/'));
                addFile(`${parent}.meta`, true);
            }
        }
    }

    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
        for (const [entry, file] of added) {
            zip.file(entry, createReadStream(file));
        }
        await pipeline(zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true }), createWriteStream(temporary));
        await fs.rename(temporary, destination);
    } catch (error) {
        await fs.rm(temporary, { force: true }).catch(cleanupError => console.warn('Failed to remove incomplete asset package:', cleanupError));
        throw error;
    }
    return exportedCount;
}

/**
 * Reimport Asset // 重新导入资源
 */
export async function reimportAsset(pathOrUrlOrUUID: string): Promise<IAssetInfo> {
    return await assetManager.reimportAsset(pathOrUrlOrUUID);
}

/**
 * Save Asset // 保存资源
 */
export async function saveAsset(
    pathOrUrlOrUUID: string,
    data: string | Buffer,
    options?: SaveAssetOptions,
): Promise<IAssetInfo> {
    return await assetManager.saveAsset(pathOrUrlOrUUID, data, options);
}

export const animationGraphVariant = {
    query(uuid: string): Promise<AnimGraphVariantDump> {
        return assetManager.queryAnimationGraphVariant(uuid);
    },

    change(uuid: string, dump: AnimGraphVariantDump): Promise<AnimGraphVariantDump> {
        return assetManager.changeAnimationGraphVariant(uuid, dump);
    },

    save(uuid: string): Promise<void> {
        return assetManager.saveAnimationGraphVariant(uuid);
    },
};

export const animationGraph = {
    query(uuidOrUrlOrPath: string): Promise<AnimationGraphSnapshot> {
        return assetManager.queryAnimationGraph(uuidOrUrlOrPath);
    },

    queryInspector(
        uuidOrUrlOrPath: string,
        target: AnimationGraphTarget,
    ): Promise<AnimationGraphInspectorSnapshot> {
        return assetManager.queryAnimationGraphInspector(uuidOrUrlOrPath, target);
    },

    queryMotionPreviewData(
        uuidOrUrlOrPath: string,
        target: Extract<AnimationGraphTarget, { kind: 'motion' }>,
    ): Promise<AnimationGraphMotionPreviewData> {
        return assetManager.queryAnimationGraphMotionPreviewData(uuidOrUrlOrPath, target);
    },

    queryPoseGraphAssetDragHandlers(): Promise<AnimationGraphPoseGraphAssetDragHandlersEntry[]> {
        return assetManager.queryAnimationGraphPoseGraphAssetDragHandlers();
    },

    queryStateMachineComponentTypes(): Promise<string[]> {
        return assetManager.queryAnimationGraphStateMachineComponentTypes();
    },

    setInspectorProperty(
        uuidOrUrlOrPath: string,
        request: SetAnimationGraphInspectorPropertyRequest,
    ): Promise<AnimationGraphInspectorSnapshot> {
        return assetManager.setAnimationGraphInspectorProperty(uuidOrUrlOrPath, request);
    },

    resetInspectorProperty(
        uuidOrUrlOrPath: string,
        request: AnimationGraphInspectorPropertyOperationRequest,
    ): Promise<AnimationGraphInspectorSnapshot> {
        return assetManager.resetAnimationGraphInspectorProperty(uuidOrUrlOrPath, request);
    },

    createInspectorProperty(
        uuidOrUrlOrPath: string,
        request: AnimationGraphInspectorPropertyOperationRequest,
    ): Promise<AnimationGraphInspectorSnapshot> {
        return assetManager.createAnimationGraphInspectorProperty(uuidOrUrlOrPath, request);
    },

    execute(
        uuidOrUrlOrPath: string,
        request: ExecuteAnimationGraphCommandRequest,
    ): Promise<AnimationGraphSnapshot> {
        return assetManager.executeAnimationGraphCommand(uuidOrUrlOrPath, request);
    },

    save(
        uuidOrUrlOrPath: string,
        expected: AnimationGraphExpectedVersion,
        sourceId?: string,
    ): Promise<AnimationGraphSnapshot> {
        return assetManager.saveAnimationGraph(uuidOrUrlOrPath, expected, sourceId);
    },

    reload(
        uuidOrUrlOrPath: string,
        options?: ReloadAnimationGraphOptions,
        sourceId?: string,
    ): Promise<AnimationGraphSnapshot> {
        return assetManager.reloadAnimationGraph(uuidOrUrlOrPath, options, sourceId);
    },

    onChanged(listener: (event: AnimationGraphChangedEvent) => void): () => void {
        return assetManager.onAnimationGraphChanged(listener);
    },
};

export const animationMask = {
    async query(uuid: string): Promise<AnimationMaskDump> {
        const { queryAnimationMask } = await import('../../core/assets/animation-mask');
        return queryAnimationMask(uuid);
    },

    async importSkeleton(uuid: string, skeletonSourceUuid: string): Promise<AnimationMaskDump> {
        const { importAnimationMaskSkeleton } = await import('../../core/assets/animation-mask');
        return importAnimationMaskSkeleton(uuid, skeletonSourceUuid);
    },

    async clearNodes(uuid: string): Promise<AnimationMaskDump> {
        const { clearAnimationMaskNodes } = await import('../../core/assets/animation-mask');
        return clearAnimationMaskNodes(uuid);
    },

    async changeDump(uuid: string, changes: AnimationMaskChange[]): Promise<AnimationMaskDump> {
        const { changeAnimationMaskDump } = await import('../../core/assets/animation-mask');
        return changeAnimationMaskDump(uuid, changes);
    },

    async save(uuid: string): Promise<void> {
        const { saveAnimationMask } = await import('../../core/assets/animation-mask');
        return saveAnimationMask(uuid);
    },
};

/**
 * Query serialized asset dump data.
 */
export async function querySerializedData(uuidOrUrlOrPath: string): Promise<SerializedAssetQueryResult> {
    return await assetManager.querySerializedData(uuidOrUrlOrPath);
}

/**
 * Save serialized asset dump data.
 */
export async function saveSerializedData(
    uuidOrUrlOrPath: string,
    patch: SerializedAssetPatch
): Promise<SerializedAssetQueryResult> {
    return await assetManager.saveSerializedData(uuidOrUrlOrPath, patch);
}

export const serializedData = {
    query: querySerializedData,
    save: saveSerializedData,
};

/**
 * Query all available material effects.
 */
export async function queryMaterialAllEffects(): Promise<Record<string, MaterialEffectInfo>> {
    return await assetManager.queryMaterialAllEffects();
}

/**
 * Query one material effect dump by UUID or effect name.
 */
export async function queryMaterialEffect(effectNameOrUuid: string): Promise<MaterialTechniqueDump[]> {
    return await assetManager.queryMaterialEffect(effectNameOrUuid);
}

/**
 * Query material dump data.
 */
export async function queryMaterial(uuidOrUrlOrPath: string): Promise<MaterialDump> {
    return await assetManager.queryMaterial(uuidOrUrlOrPath);
}

/**
 * Save material dump data.
 */
export async function saveMaterial(uuidOrUrlOrPath: string, dump: MaterialDump): Promise<void> {
    return await assetManager.saveMaterial(uuidOrUrlOrPath, dump);
}

export const material = {
    query: queryMaterial,
    queryEffect: queryMaterialEffect,
    queryAllEffects: queryMaterialAllEffects,
    save: saveMaterial,
};

/**
 * Query Asset UUID // 查询资源 UUID
 */
export async function queryUUID(urlOrPath: string): Promise<string | null> {
    return assetManager.queryUUID(urlOrPath);
}

/**
 * Query Asset Path // 查询资源路径
 */
export async function queryPath(urlOrUuid: string): Promise<string> {
    return assetManager.queryPath(urlOrUuid);
}

/**
 * Query Asset URL // 查询资源 URL
 */
export async function queryUrl(uuidOrPath: string): Promise<string> {
    return assetManager.queryUrl(uuidOrPath);
}

/**
 * Query Asset Dependencies // 查询资源依赖
 */
export async function queryAssetDependencies(
    uuidOrUrl: string,
    type: QueryAssetType = 'asset'
): Promise<string[]> {
    return await assetManager.queryAssetDependencies(uuidOrUrl, type);
}

/**
 * Query Asset Users // 查询资源使用者
 */
export async function queryAssetUsers(
    uuidOrUrl: string,
    type: QueryAssetType = 'asset'
): Promise<string[]> {
    return await assetManager.queryAssetUsers(uuidOrUrl, type);
}

/**
 * Query Sorted Plugin Scripts // 查询排序后的插件脚本
 */
export async function querySortedPlugins(
    filterOptions: FilterPluginOptions = {}
): Promise<IPluginScriptInfo[]> {
    return assetManager.querySortedPlugins(filterOptions);
}

/**
 * Rename Asset // 重命名资源
 */
export async function renameAsset(
    source: string,
    newName: string,
    options: AssetOperationOption = {}
): Promise<any> {
    return await assetManager.renameAsset(source, newName, options);
}

/**
 * Inspects one move without changing files. The destination parent must exist
 * inside a writable Asset DB. Return the token to the matching moveAsset call.
 */
export async function preflightMoveAsset(
    source: string,
    target: string,
): Promise<IAssetMovePreflightResult> {
    return assetManager.preflightMoveAsset(source, target);
}

/**
 * Moves a resource and returns its final identity and URL. A supplied preflight
 * token is single-use and must still match the request and observed state.
 */
export async function moveAsset(
    source: string,
    target: string,
    options: AssetMoveOptions = {}
): Promise<IAssetInfo> {
    return await assetManager.moveAsset(source, target, options);
}

/**
 * Update Default User Data // 更新默认用户数据
 */
export async function updateDefaultUserData(
    handler: string,
    path: string,
    value: any
): Promise<void> {
    return await assetManager.updateDefaultUserData(handler, path, value);
}

/**
 * Query Asset User Data Config // 查询资源用户数据配置
 */
export async function queryAssetUserDataConfig(
    urlOrUuidOrPath: string
): Promise<false | Record<string, IUerDataConfigItem> | undefined> {
    const asset = assetManager.queryAsset(urlOrUuidOrPath);
    if (asset) {
        return await assetManager.queryAssetUserDataConfig(asset);
    } else {
        return false;
    }
}

/**
 * Update Asset User Data // 更新资源用户数据
 */
export async function updateAssetUserData(
    urlOrUuidOrPath: string,
    userData: Record<string, any>
): Promise<any> {
    return await assetManager.updateUserData(urlOrUuidOrPath, userData);
}

/**
 * Update Asset User Data By Path // 按路径更新资源用户数据
 */
export async function updateAssetUserDataByPath(
    urlOrUuidOrPath: string,
    path: string,
    value: any
): Promise<any> {
    return await assetManager.updateUserDataByPath(urlOrUuidOrPath, path, value);
}

/**
 * Query Asset Config Map // 查询资源配置映射表
 */
export async function queryAssetConfigMap(): Promise<Record<string, IAssetConfig>> {
    return await assetManager.queryAssetConfigMap();
}

/**
 * Query Asset Property Schema // 查询资源导入属性 schema
 */
export async function queryPropertySchema(importer: string): Promise<AssetPropertySchemaMap> {
    return await assetManager.queryPropertySchema(importer);
}

/**
 * Query Thumbnail Handlers // 查询支持缩略图生成的资源处理器列表
 */
export function queryThumbnailHandlers(): string[] {
    return assetManager.queryThumbnailHandlers();
}

/**
 * Generate Thumbnail // 生成资源缩略图
 */
export async function generateThumbnail(
    urlOrUUIDOrPath: string, size?: ThumbnailSize
): Promise<ThumbnailInfo | null> {
    return assetManager.generateThumbnail(urlOrUUIDOrPath, size);
}

/**
 * Listen to Asset Added Event // 监听资源添加事件
 * @param listener Callback function that receives asset information
 * @returns Function to remove the listener
 * 
 * 推荐用法：
 * ```typescript
 * const removeListener = onAssetAdded((info) => {
 *     console.log(`资源已添加: ${info.name}`);
 *     console.log(`  逻辑路径: ${info.url}`);
 *     console.log(`  物理路径: ${info.file}`);
 * });
 * // 稍后移除监听
 * removeListener();
 * ```
 */
export function onAssetAdded(listener: (info: IAssetInfo) => void): () => void {
    return assetManager.onAssetAdded(listener);
}

/**
 * Listen to Asset Changed Event // 监听资源变更事件
 * @param listener Callback function that receives asset information
 * @returns Function to remove the listener
 * 
 * 推荐用法：
 * ```typescript
 * const removeListener = onAssetChanged((info) => {
 *     console.log(`资源已变更: ${info.name}`);
 * });
 * // 稍后移除监听
 * removeListener();
 * ```
 */
export function onAssetChanged(listener: (info: IAssetInfo) => void): () => void {
    return assetManager.onAssetChanged(listener);
}

/**
 * Listen to Asset Removed Event // 监听资源删除事件
 * @param listener Callback function that receives asset information
 * @returns Function to remove the listener
 * 
 * 推荐用法：
 * ```typescript
 * const removeListener = onAssetRemoved((info) => {
 *     console.log(`资源已删除: ${info.name}`);
 * });
 * // 稍后移除监听
 * removeListener();
 * ```
 */
export function onAssetRemoved(listener: (info: IAssetInfo) => void): () => void {
    return assetManager.onAssetRemoved(listener);
}

/** Alias for onAssetRemoved. Includes assets that leave the compatible project tree. */
export function onAssetDeleted(listener: (info: IAssetInfo) => void): () => void {
    return assetManager.onAssetDeleted(listener);
}
