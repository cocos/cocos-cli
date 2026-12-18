/**
 * 构建器里预览和构建共用的部分的入口：构建配置、平台注册、预览 settings。
 * 这里不能引用产出文件的那一层（./index、BuildTask、各平台的钩子），预览只装这一层也要能工作。
 */
import type { IBuildTaskOption, IPreviewSettingsResult, Platform } from './@types/private';
import { pluginManager } from './manager/plugin';
import { cloneConfigValue } from './share/utils';
import assetManager from '../assets/manager/asset';
import { removeDbHeader } from './worker/builder/utils';
import builderConfig from './share/builder-config';

/** 读入构建配置并注册平台。不给 platform 时注册本机能找到的所有平台 */
export async function initBuildCore(platform?: string[]) {
    await builderConfig.init();
    await pluginManager.init();
    if (platform?.length) {
        for (const platformName of platform) {
            await pluginManager.register(platformName);
        }
    } else {
        await pluginManager.registerAllPlatform();
    }
}

export async function getPreviewSettings<P extends Platform>(options?: IBuildTaskOption<P>): Promise<IPreviewSettingsResult> {
    const temp = options || (await pluginManager.getOptionsByPlatform('web-desktop'));
    const buildOptions = JSON.parse(JSON.stringify(temp));
    buildOptions.preview = true;
    // TODO 预览 settings 的排队之类的
    const { PreviewSettingsTask } = await import('./worker/builder/preview-settings-task');
    const buildTask = new PreviewSettingsTask(buildOptions.taskId || 'v', buildOptions as unknown as IBuildTaskOption<Platform>);
    const previewSettingsStart = Date.now();

    // 拿出 settings 信息
    const settings = await buildTask.getPreviewSettings();

    // 拼接脚本对应文件的 map
    const script2library: { [index: string]: string } = {};
    for (const uuid of buildTask.cache.scriptUuids) {
        const asset = assetManager.queryAsset(uuid);
        if (!asset) {
            console.error('unknown script uuid: ' + uuid);
            continue;
        }
        script2library[removeDbHeader(asset.url).replace(/.ts$/, '.js')] = asset.library + '.js';
    }
    console.log(`Get settings.js in preview: ${Date.now() - previewSettingsStart}ms`);
    // 返回数据
    return {
        settings,
        script2library,
        bundleConfigs: buildTask.bundleManager.bundles.map((x) => x.config),
    };
}

/**
 * 一个平台的默认构建配置（MCP 的 builder-query-default-build-config、SDK）。
 * 平台的配置是平台插件注册的：按组件下载的 CLI 里这个平台的组件可能还没装、没注册，所以先把平台备好，
 * 不然第一次构建或手动安装之前查到的是“没有这个平台的配置”。本机确实没有这个平台时照旧往下走，由读配置的那一步报。
 */
export async function queryDefaultBuildConfigByPlatform(platform: Platform) {
    await pluginManager.ensurePlatform(platform);
    return queryRegisteredBuildConfigByPlatform(platform);
}

/** 已经在本机的平台的默认构建配置，只读本机。预览用它读 web-desktop 的配置，不为此下载构建用的组件 */
export async function queryRegisteredBuildConfigByPlatform(platform: Platform) {
    return cloneConfigValue(await pluginManager.getOptionsByPlatform(platform));
}
