/**
 * 资源导入、构建的对外调度，后续可能移除
 */
import { newConsole } from '../base/console';
import assetDBManager from './manager/asset-db';
import assetManager from './manager/asset';
import { resetAssetImportPlans } from './manager/asset-copy';
import assetConfig from './asset-config';
import { getRawInstanceFromImportFile } from './utils';
import { registerEngineAssetSource } from '../engine/asset-source';
import { AssetRegistrationRegistry, type AssetInitializationOptions, type AssetRegistration } from './registration';
import { assertAssetOperationAllowed, runAssetHook, setAssetExtensionRegistry } from './extension-runtime';
import assetHandlerManager from './manager/asset-handler';

let initialization: Promise<void> | undefined;
let initializationOptions: AssetInitializationOptions | undefined;
let registrations: AssetRegistrationRegistry | undefined;
let prepared = false;
let starting: Promise<void> | undefined;
let initializationFailure: Error | undefined;

// 引擎初始化要读 bundle 列表和骨骼动画资源，引擎在资源库之下，由资源库把查询入口交给它
registerEngineAssetSource({
    queryBundleNames: () => assetManager.queryAssets({ isBundle: true }).map((item: any) => item.meta?.userData?.bundleName ?? item.name),
    queryAssetMeta: (uuid) => assetManager.queryAssetMeta(uuid),
    queryAssetInfo: (uuid) => assetManager.queryAssetInfo(uuid),
    getRawInstanceFromImportFile,
});

/**
 * 初始化资源数据库相关配置与管理器
 */
export function initAssetDB(options?: AssetInitializationOptions): Promise<void> {
    if (options && options.discovery !== 'external') {
        return Promise.reject(new Error('Unsupported asset discovery mode.'));
    }
    if (options?.restoreAssetDBFromCache !== undefined && typeof options.restoreAssetDBFromCache !== 'boolean') {
        return Promise.reject(new Error('restoreAssetDBFromCache must be a boolean.'));
    }
    if (initialization) {
        if (options?.discovery !== initializationOptions?.discovery || options?.restoreAssetDBFromCache !== initializationOptions?.restoreAssetDBFromCache) {
            return Promise.reject(new Error('Asset initialization options cannot change.'));
        }
        return initialization;
    }
    initializationOptions = options && { ...options };
    initializationFailure = undefined;
    initialization = initialize(initializationOptions).catch(error => {
        initializationFailure = error instanceof Error ? error : new Error(String(error));
        // Standalone initialization was retryable before explicit registration.
        // External sessions retain their failure and require a process reload.
        if (initializationOptions?.discovery !== 'external') {
            initialization = undefined;
        }
        throw error;
    });
    return initialization;
}

async function initialize(options?: AssetInitializationOptions): Promise<void> {
    assetManager.resetMovePreflights();
    resetAssetImportPlans();
    // @ts-ignore HACK 目前引擎有在一些资源序列化会调用的接口里使用这个变量，没有合理的传参之前需要临时设置兼容
    globalThis.Build = true;
    const { scriptConfig } = await import('../scripting/shared/query-shared-settings');
    await scriptConfig.init();
    await assetConfig.init(options);
    if (options?.discovery === 'external') {
        const { assetHandlerInfos } = await import('./asset-handler/config');
        registrations = new AssetRegistrationRegistry(
            assetConfig.data.root, assetConfig.data.libraryRoot,
            assetConfig.data.assetDBList, assetHandlerInfos.map(info => info.name),
        );
        setAssetExtensionRegistry(registrations);
        return;
    }
    await initializeManagers();
    prepared = true;
}

async function initializeManagers(): Promise<void> {
    newConsole.trackMemoryStart('assets:worker-init');
    await assetManager.init();
    await assetDBManager.init();
    newConsole.trackMemoryEnd('asset-db:worker-init');
}

/** Register data only; neither factories nor hooks run during collection. */
export async function registerAssetExtension(input: AssetRegistration): Promise<void> {
    if (!initialization) { throw new Error('Call assets.init({ discovery: "external" }) before register.'); }
    await initialization;
    if (!registrations || initializationOptions?.discovery !== 'external') {
        throw new Error('Explicit asset registration requires external discovery.');
    }
    await registrations.register(input);
}

/**
 * 启动资源数据库，开始扫描和导入资源
 */
export function startAssetDB(): Promise<void> {
    assertAssetOperationAllowed('start');
    if (starting) { return starting; }
    // Preserve callers that prepare the core managers directly (standalone tools).
    if (!initialization) {
        return initializationFailure ? Promise.reject(initializationFailure) : assetDBManager.start();
    }
    starting = startRegisteredAssets().finally(() => { starting = undefined; });
    return starting;
}

async function startRegisteredAssets(): Promise<void> {
    await initialization;
    if (initializationFailure) { throw initializationFailure; }
    try {
        if (registrations && !prepared) {
            await registrations.freeze();
            assetConfig.data.assetDBList.push(...registrations.mounts);
            await runAssetHook('beforeInit');
            await initializeManagers();
            for (const item of registrations.handlers) {
                assetHandlerManager.register(item.extensionId, item.handlers, false);
            }
            await runAssetHook('afterInit');
            prepared = true;
        }
        if (!assetDBManager.ready) { await assetDBManager.start(); }
    } catch (error) {
        // Explicit sessions must be reloaded after failure; never reuse a partial set.
        if (registrations) {
            initializationFailure = error instanceof Error ? error : new Error(String(error));
            try { await assetDBManager.stop(); } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'Asset startup and cleanup failed.');
            }
        }
        throw error;
    }
}

/**
 * 停止资源数据库并移除已停止的实例，保留配置供下次启动重新创建。
 */
export async function stopAssetDB() {
    assertAssetOperationAllowed('stop');
    assetManager.resetMovePreflights();
    resetAssetImportPlans();
    await assetDBManager.stop();
}

export { default as assetManager } from './manager/asset';
export { default as assetDBManager } from './manager/asset-db';

/** @internal Direct host imports only. */
export {
    planAssetImportRemap,
    applyAssetImportRemap,
    resetAssetImportPlans,
    type AssetImportPlanResult,
    type AssetImportPlanSnapshot,
    type AssetImportSelection,
    type AssetImportRemapOptions,
    type AssetImportConflictCode,
    type AssetImportConflict,
    type AssetImportPlannedFile,
    type AssetImportExternalRef,
    type AssetImportApplyOptions,
    type AssetImportRefreshFailure,
    type AssetImportApplyResult,
    type AssetImportRemapPlan,
    type AssetImportPreflight,
} from './manager/asset-copy';
