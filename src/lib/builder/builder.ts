import type { BuildInitializationOptions, BuildRegistration } from '../../core/builder/registration';
export type { BuildInitializationOptions, BuildRegistration };
/** Explicit registration, platform-scoped processors and task hook lifecycle. */
export const registrationVersion = 2;

import type { BuildStageProgressCallback, IBuildCommandOption, IBuildResultData, IBuildStageOptions, IBuildTaskOption, IBundleBuildOptions, IPackOptions, IPreviewSettingsResult, Platform, PreviewPackResult } from '../../core/builder/@types/private';
import type { BuildConfiguration } from '../../core/builder/@types/config-export';
import type { BuildCheckResult, PlatformBuildSchema, PlatformConfigItem } from '../../core/builder/@types/protected';
import type { BuildCacheScope, ClearCacheOptions, ClearCacheResult } from '../../core/builder/cache';
import type { BuildStageTask } from '../../core/builder/worker/builder/stage-task-manager';
import { importPackModule } from '../../core/packs';

export type * from '../../core/builder/@types/private';
export type * from '../../core/builder/@types/config-export';
export type { BuildCacheScope, ClearCacheOptions, ClearCacheResult };
export function init(platform?: string[]): Promise<void>;
export function init(platform?: string[] | BuildInitializationOptions): Promise<void>;
export async function init(platform?: string[] | BuildInitializationOptions): Promise<void> {
    const builder = await import('../../core/builder');
    return builder.init(platform);
}

/** Consumes explicit configuration, translations and worker hook module paths. */
export async function register(input: BuildRegistration): Promise<void> {
    const builder = await import('../../core/builder');
    return builder.register(input);
}

export async function build<P extends Platform>(platform: P, options?: IBuildCommandOption): Promise<IBuildResultData> {
    const builder = await import('../../core/builder');
    // API callers schedule subsequent stages separately; let plugins distinguish this entry from panel tasks.
    return builder.build(platform, {
        ...options,
        isApiBuild: true,
    });
}

export async function createBuildTask<P extends Platform>(platform: P, options?: IBuildCommandOption) {
    const builder = await import('../../core/builder');
    return builder.createBuildTask(platform, options);
}

export async function buildBundleOnly(bundleOptions: IBundleBuildOptions): Promise<IBuildResultData> {
    const builder = await import('../../core/builder');
    return builder.buildBundleOnly(bundleOptions);
}

export async function createBundleBuildTask(bundleOptions: IBundleBuildOptions) {
    const builder = await import('../../core/builder');
    return builder.createBundleBuildTask(bundleOptions);
}

export async function executeBuildStageTask(taskId: string, stageName: string, options: IBuildStageOptions, onProgress?: BuildStageProgressCallback): Promise<IBuildResultData> {
    const builder = await import('../../core/builder');
    return builder.executeBuildStageTask(taskId, stageName, options, onProgress);
}

export async function createBuildStageTask(taskId: string, stageName: string, options: IBuildStageOptions): Promise<BuildStageTask> {
    const builder = await import('../../core/builder');
    return builder.createBuildStageTask(taskId, stageName, options);
}

export async function make(platform: Platform, dest: string) {
    const { default: Launcher } = await import('../../core/launcher');
    return Launcher.make(platform, dest);
}

export async function run(platform: Platform, dest: string) {
    const { default: Launcher } = await import('../../core/launcher');
    return Launcher.run(platform, dest);
}

export async function getPreviewUrl(dest: string, platform?: string): Promise<string> {
    const commonUtils = await importPackModule<typeof import('../../core/builder/platforms/web-common/utils')>('builder-web-common', 'core/builder/platforms/web-common/utils');
    return commonUtils.getPreviewUrl(dest, platform);
}

export async function upload(platform: Platform, dest: string, accessToken?: string) {
    const { default: Launcher } = await import('../../core/launcher');
    return Launcher.upload(platform, dest, accessToken);
}

export async function publish(platform: Platform, dest: string) {
    const { default: Launcher } = await import('../../core/launcher');
    return Launcher.publish(platform, dest);
}

export async function queryBuildConfig(): Promise<BuildConfiguration> {
    const builder = await import('../../core/builder');
    return builder.queryBuildConfig();
}

export async function queryDefaultBuildConfigByPlatform(platform: Platform) {
    const builder = await import('../../core/builder');
    return builder.queryDefaultBuildConfigByPlatform(platform);
}

// 获取分包配置
export async function queryBundleConfig() {
    const builder = await import('../../core/builder');
    return builder.queryBundleConfig();
}

// 获取纹理压缩配置
export async function queryTextureCompressConfig() {
    const builder = await import('../../core/builder');
    return builder.queryTextureCompressConfig();
}

/**
 * Replace the current Builder session's display names, keyed by platform ID.
 * Omitted IDs use their registered names. Pass {} to clear all overrides.
 */
export async function updatePlatformDisplayNames(names: Record<string, string>): Promise<void> {
    const builder = await import('../../core/builder');
    builder.updatePlatformDisplayNames(names);
}

export async function queryPlatformConfig(): Promise<PlatformConfigItem[]> {
    const builder = await import('../../core/builder');
    return builder.queryPlatformConfig();
}

export async function getPlatformBuildSchema(platform: Platform | string): Promise<PlatformBuildSchema> {
    const builder = await import('../../core/builder');
    // Prepares the platform first: an encrypted platform package has no configuration to read before its key is fetched.
    return builder.queryPlatformBuildSchema(platform);
}

export async function refreshDisplayI18nFields(): Promise<void> {
    const builder = await import('../../core/builder');
    return builder.refreshDisplayI18nFields();
}

export async function createBuildTemplate(nameOrPlatform: string): Promise<void> {
    const builder = await import('../../core/builder');
    return builder.createBuildTemplate(nameOrPlatform);
}

export async function clearCache(options: ClearCacheOptions): Promise<ClearCacheResult> {
    const builder = await import('../../core/builder');
    return builder.clearCache(options);
}

export async function checkBuildOption(platform: string, key: string, value: unknown, options: IBuildTaskOption): Promise<BuildCheckResult> {
    const builder = await import('../../core/builder');
    return builder.checkBuildOption(platform, key, value, options);
}

export async function checkBuildOptions(platform: string, options: IBuildTaskOption): Promise<Record<string, BuildCheckResult>> {
    const builder = await import('../../core/builder');
    return builder.checkBuildOptions(platform, options);
}

// 查询指定 Bundle 中实际会被打包的资源列表
export async function queryAssetsInBundle(uuid: string, bundleFilterConfig?: import('../../core/builder/@types').BundleFilterConfig[]) {
    const builder = await import('../../core/builder');
    return builder.queryAssetsInBundle(uuid, bundleFilterConfig);
}

// 获取注册的平台
export async function getRegisteredPlatforms() {
    const builder = await import('../../core/builder');
    return builder.getRegisteredPlatforms();
}

export async function getPreviewSettings<P extends Platform>(options?: IBuildTaskOption<P>): Promise<IPreviewSettingsResult> {
    const builder = await import('../../core/builder');
    return builder.getPreviewSettings(options);
}

export async function packAutoAtlas(pacUuid: string, option?: Partial<IPackOptions>): Promise<PreviewPackResult | null> {
    const texturePacker = await import('../../core/builder/worker/builder/asset-handler/texture-packer');
    return texturePacker.packAutoAtlas(pacUuid, option);
}

export async function queryAutoAtlasFileCache(pacUuid: string): Promise<PreviewPackResult | null> {
    const texturePacker = await import('../../core/builder/worker/builder/asset-handler/texture-packer');
    return texturePacker.queryAutoAtlasFileCache(pacUuid);
}

export { pluginManager } from '../../core/builder/manager/plugin';
