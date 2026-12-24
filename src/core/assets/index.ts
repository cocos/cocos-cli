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
export async function initAssetDB() {
    assetManager.resetMovePreflights();
    resetAssetImportPlans();
    // @ts-ignore HACK 目前引擎有在一些资源序列化会调用的接口里使用这个变量，没有合理的传参之前需要临时设置兼容
    globalThis.Build = true;
    const { scriptConfig } = await import('../scripting/shared/query-shared-settings');
    await scriptConfig.init();
    await assetConfig.init();
    newConsole.trackMemoryStart('assets:worker-init');
    await assetManager.init();
    await assetDBManager.init();
    newConsole.trackMemoryEnd('asset-db:worker-init');
}

/**
 * 启动资源数据库，开始扫描和导入资源
 */
export async function startAssetDB() {
    await assetDBManager.start();
}

/**
 * 停止资源数据库并移除已停止的实例，保留配置供下次启动重新创建。
 */
export async function stopAssetDB() {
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
