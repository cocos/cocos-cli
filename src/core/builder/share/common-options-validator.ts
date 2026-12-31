/**
 * 校验构建通用配置参数
 */

import project from '../../project';
import { isPathAllowedByProjectFormat, resolveFreshProjectFormatMode, sceneKindOfAny } from '../../tscene/format-registry';
import { basename, isAbsolute, join } from 'path';
import { BundleCompressionTypes } from './bundle-utils';
import { pluginManager } from '../manager/plugin';
import { IBuildSceneItem, IBuildTaskItemJSON, IBuildTaskOption, IBundleOptions } from '../@types';
import { IInternalBuildSceneItem } from '../@types/options';
import { BuildCheckResult, BundleCompressionType, IInternalBuildOptions, IInternalBundleBuildOptions } from '../@types/protected';
import i18n from '../../base/i18n';
import Utils from '../../base/utils';
import assetManager from '../../assets/manager/asset';
import { Engine } from '../../engine';
import type { IEngineProjectConfig } from '../../engine/@types/config';
import { normalizeIncludeModulesWithGraphics } from '../../engine/graphics-config';
import builderConfig from './builder-config';
import { cloneConfigValue } from './utils';
import { validatorManager } from './validator-manager';
interface ModuleConfig {
    match: (module: string) => boolean;
    default: string | boolean;
}

export const overwriteModuleConfig: Record<string, ModuleConfig> = {
    physics: {
        match: (key: string) => {
            return key.startsWith('physics-') && !key.startsWith('physics-2d');
        },
        default: 'inherit-project-setting',
    },
    'physics-2d': {
        match: (key: string) => {
            return key.startsWith('physics-2d-');
        },
        default: 'inherit-project-setting',
    },
};

function resolveBuilderProjectContext() {
    const projectPath = project.path;
    return { projectPath: projectPath || '', mode: projectPath ? resolveFreshProjectFormatMode(projectPath) : 'json' as const };
}

type SceneAssetLike = {
    url?: string;
    source?: string;
    uuid?: string;
    invalid?: boolean;
    imported?: boolean;
    meta?: { userData?: { bundleFilterConfig?: unknown[] } };
};

function asSceneAsset(asset: unknown): SceneAssetLike | null {
    return asset && typeof asset === 'object' ? asset as SceneAssetLike : null;
}

function isSceneImportFailed(asset: SceneAssetLike | null | undefined): boolean {
    return !!asset && (asset.invalid === true || asset.imported === false);
}

function sceneImportError(url: string): Error {
    return new Error(i18n.t('builder.error.scene_import_failed', { url }));
}

function queryProjectScenes(): SceneAssetLike[] {
    return (assetManager.queryAssets({ ccType: 'cc.SceneAsset', pattern: '!db://internal/default_file_content/**/*' }) || []) as SceneAssetLike[];
}

export function getSceneImportError(uuidOrUrl?: string): Error | null {
    if (!uuidOrUrl) {
        return null;
    }
    const asset = asSceneAsset(assetManager.queryAsset(uuidOrUrl));
    if (!isSceneImportFailed(asset)) {
        return null;
    }
    return sceneImportError(asset?.url || uuidOrUrl);
}

/**
 * 配了过滤规则的 bundle 根目录。里面的场景是否参与构建要看过滤结果，
 * 交给构建时的 BundleManager 在应用过滤之后检查。
 */
function queryFilteredBundleRoots(): string[] {
    const roots: string[] = [];
    for (const dir of (assetManager.queryAssets({ isBundle: true }) || []) as SceneAssetLike[]) {
        const filters = dir.meta?.userData?.bundleFilterConfig;
        if (dir.url && Array.isArray(filters) && filters.length > 0) {
            roots.push(dir.url);
        }
    }
    return roots;
}

function findBuildSceneImportError(scenes?: IBuildSceneItem[], bundleConfigs?: IBundleOptions[]): Error | null {
    // bundleConfigs 决定哪些 bundle 输出、场景归到哪个 bundle，这里不重复推算，交给构建时的 BundleManager 检查
    if (Array.isArray(bundleConfigs) && bundleConfigs.length) {
        return null;
    }
    const { projectPath, mode } = resolveBuilderProjectContext();
    let filteredRoots: string[] | undefined;
    const check = (asset: SceneAssetLike | null, fallback?: string): Error | null => {
        if (!asset || !isSceneImportFailed(asset)) {
            return null;
        }
        const url = asset.url || '';
        if (!isPathAllowedByProjectFormat(mode, projectPath, asset.source || url, url)) {
            return null;
        }
        filteredRoots = filteredRoots || queryFilteredBundleRoots();
        if (filteredRoots.some((root) => url.startsWith(root + '/'))) {
            return null;
        }
        return sceneImportError(url || fallback || '');
    };
    if (Array.isArray(scenes) && scenes.length) {
        for (const scene of scenes) {
            const id = scene?.uuid || scene?.url;
            const error = id ? check(asSceneAsset(assetManager.queryAsset(id)), id) : null;
            if (error) {
                return error;
            }
        }
    } else {
        for (const asset of queryProjectScenes()) {
            const error = check(asset, asset.uuid);
            if (error) {
                return error;
            }
        }
    }
    return null;
}

export function getBuildSceneImportError(scenes?: IBuildSceneItem[]): Error | null {
    return findBuildSceneImportError(scenes);
}

/**
 * 校验场景数据
 * @returns 校验结果
 * @param scenes
 */
export function checkScenes(scenes: IBuildSceneItem[], bundleConfigs?: IBundleOptions[]): boolean | Error {
    const selection = validateSceneSelection(scenes);
    return selection instanceof Error ? selection : findBuildSceneImportError(scenes, bundleConfigs) ?? true;
}

function validateSceneSelection(scenes: IBuildSceneItem[]): boolean | Error {
    if (!Array.isArray(scenes) || !scenes.length) {
        return new Error('Scenes is empty');
    }
    const { projectPath, mode } = resolveBuilderProjectContext();
    let missing: Error | undefined;
    for (const scene of scenes) {
        if (!scene || typeof scene !== 'object') {
            missing ??= new Error('Invalid scene entry');
            continue;
        }
        const liveUrl = scene.uuid && assetManager.queryUrl(scene.uuid);
        // Keep the saved path for diagnostics when the UUID no longer resolves after conversion.
        const url = liveUrl || scene.url;
        if (url && !isPathAllowedByProjectFormat(mode, projectPath, url)) {
            return new Error(`[ASSET_FORMAT_MISMATCH] ${url} is incompatible with sceneFormat=${mode}`);
        }
        if (!liveUrl || sceneKindOfAny(liveUrl) !== 'scene') {
            missing ??= new Error(`Cannot find scene: ${url || scene.uuid || '(missing UUID)'}`);
        }
    }
    return missing || true;
}

function resolveBuildStartSceneSelection(uuidOrUrl: string, scenes?: IBuildSceneItem[]): string | Error {
    const asset = uuidOrUrl ? assetManager.queryAsset(uuidOrUrl) : null;
    const saved = Array.isArray(scenes) ? scenes.find(scene => scene?.uuid === uuidOrUrl) : undefined;
    const url = asset?.url || saved?.url || uuidOrUrl;
    const { projectPath, mode } = resolveBuilderProjectContext();
    if (!isPathAllowedByProjectFormat(mode, projectPath, url)) {
        return new Error(`[ASSET_FORMAT_MISMATCH] ${url} is incompatible with sceneFormat=${mode}`);
    }
    if (!asset || sceneKindOfAny(url) !== 'scene') {
        return new Error(`Cannot find start scene: ${url}`);
    }
    const bundleDirInfos = assetManager.queryAssets({ isBundle: true }) || [];
    if (bundleDirInfos.find((info) => asset.url.startsWith(info.url + '/'))) {
        return new Error(`asset ${url} is in bundle, can not be set as start scene`);
    }
    if (scenes?.length && !scenes.some(scene => scene?.uuid === asset.uuid)) {
        return new Error(`Start scene ${url} is missing from the selected scenes`);
    }
    return asset.uuid;
}

export function resolveBuildStartScene(uuidOrUrl: string, scenes?: IBuildSceneItem[]): string | Error {
    const resolved = resolveBuildStartSceneSelection(uuidOrUrl, scenes);
    return resolved instanceof Error ? resolved : getSceneImportError(resolved) ?? resolved;
}

export function checkStartScene(uuidOrUrl: string): boolean | Error {
    const resolved = resolveBuildStartScene(uuidOrUrl);
    return resolved instanceof Error ? resolved : true;
}

/**
  * 根据输入的文件夹和目标名称计算不和本地冲突的文件地址
  * @param root
  * @param dirName
  */
export async function calcValidOutputName(root: string, dirName: string, platform: string, id?: string) {
    if (!root || !dirName) {
        return '';
    }
    let dest = join(Utils.Path.resolveToRaw(root), dirName);
    dest = Utils.File.getName(dest);
    return basename(dest);
}

// 创建 taskMap 中 buildPath 字典
function createBuildPathDict(taskMap: Record<string, IBuildTaskItemJSON>) {
    const buildPathDict: Record<string, string[]> = {};
    for (const key in taskMap) {
        const task: IBuildTaskItemJSON = taskMap[key];
        const taskBuildPath = Utils.Path.resolveToRaw(task.options.buildPath);
        if (!buildPathDict[taskBuildPath]) {
            buildPathDict[taskBuildPath] = [];
        }
        buildPathDict[taskBuildPath].push(task.options.outputName);
    }
    return buildPathDict;
}

// 判断输出路径是否与 taskMap 中的路径冲突
export function checkConflict(buildPath: string, outputName: string, buildPathDict: Record<string, string[]>) {
    // 同 buildPath 下 outputName 是否重复
    const outputNames = buildPathDict[buildPath] || [];
    for (const name of outputNames) {
        if (outputName === name) {
            return true;
        }
    }
    return false;
}

// 生成新的输出目录名称
export function generateNewOutputName(buildPath: string, platform: string, buildPathDict: Record<string, string[]>) {
    // 获取同 buildPath 下 platform 输出目录的最高序号
    const outputNames = buildPathDict[buildPath] || [];
    let maxIndex = 0;
    for (const name of outputNames) {
        if (name.startsWith(platform + '-')) {
            const index = parseInt(name.substring(platform.length + 1), 10);
            if (!isNaN(index) && index > maxIndex) {
                maxIndex = index;
            }
        }
    }
    // 生成新的输出目录名
    const newIndex = (maxIndex + 1).toString().padStart(3, '0');
    return `${platform}-${newIndex}`;
}

/**
 * 检查路径是否无效
 * @param path 
 * @returns 
 */
export function checkBuildPathIsInvalid(path: string) {
    if (!path) {
        return true;
    }
    if (path.startsWith('project://')) {
        const matchInfo = path.match(/^([a-zA-z]*):\/\/(.*)$/);
        if (matchInfo) {
            const relPath = matchInfo[2].replace(/\\/g, '/');
            // 超出项目外的相对路径以及 project:// 下为绝对路径的地址无效
            if (isAbsolute(relPath) || relPath.includes('../') || relPath.startsWith('/')) {
                return true;
            }
        }
    } else {
        if (!isAbsolute(path)) {
            return true;
        }
    }
    return false;
}

/**
  * 校验传入的引擎模块信息
  * @param value[]
  * @returns 校验结果
  */
function checkIncludeModules(modules: string[]): boolean | string {
    if (!Array.isArray(modules)) {
        return ` includeModules(${modules}) should be an array!`;
    }
    // TODO 校验是否包含一些引擎的必须模块
    return true;
}

// export async function getCommonOptions(platform: Platform, useDefault = false) {
//     const commonConfig = await builderConfig.getProject<IBuildCommonOptions>('common', useDefault ? 'default' : 'project');
//     const result: IBuildTaskOption<Platform> = JSON.parse(JSON.stringify(commonConfig));
//     if (!useDefault) {
//         const platformCustomCommonOptions = await builderConfig.getProject<IBuildCommonOptions>(`platforms.${platform}`);
//         if (platformCustomCommonOptions) {
//             Object.keys(platformCustomCommonOptions).forEach((key) => {
//                 if (platformCustomCommonOptions[key as keyof IBuildCommonOptions] !== undefined) {
//                     // @ts-ignore
//                     result[key] = platformCustomCommonOptions[key as keyof IBuildCommonOptions];
//                 }
//             });
//         }
//     }
//     // 场景信息不使用用户修改过的数据，这部分信息和资源相关联数据经常会变化，不存储使用
//     result.scenes = await getDefaultScenes();
//     if (!(await checkStartScene(result.startScene))) {
//         result.startScene = await getDefaultStartScene();
//     }
//     if (!result.startScene) {
//         console.error(i18n.t('builder.error.invalidStartScene'));
//     }
//     result.platform = platform;
//     return result;
// }

export function getDefaultScenes(): IInternalBuildSceneItem[] {
    const scenes = queryProjectScenes();
    const directory = assetManager.queryAssets({ isBundle: true }) || [];
    const { projectPath, mode } = resolveBuilderProjectContext();
    return scenes.filter(asset => isPathAllowedByProjectFormat(mode, projectPath, asset.source || asset.url, asset.url)).map((asset) => {
        const url = asset.url || '';
        return {
            url,
            uuid: asset.uuid || '',
            bundle: directory.find((dir) => url.startsWith((dir.url || '') + '/'))?.url || '',
        };
    });
}

export function getDefaultStartScene() {
    const candidates = getDefaultScenes().filter(scene => !scene.bundle);
    return candidates[0] && candidates[0].uuid;
}

function defaultLaunchForSelection(selected?: IBuildSceneItem[]) {
    if (!selected?.length) return getDefaultStartScene();
    const eligible = new Set(getDefaultScenes().filter(scene => !scene.bundle).map(scene => scene.uuid));
    return selected.find(scene => eligible.has(scene?.uuid))?.uuid;
}

function translateCheckMessage(message: string): string {
    return i18n.transI18nName(message) || message;
}

function createValidCheckResult(fixedValue?: unknown): BuildCheckResult {
    const result: BuildCheckResult = {
        valid: true,
    };
    if (arguments.length > 0) {
        result.fixedValue = fixedValue;
    }
    return result;
}

function createInvalidCheckResult(message: string, fixedValue?: unknown, level: BuildCheckResult['level'] = 'error'): BuildCheckResult {
    const result: BuildCheckResult = {
        valid: false,
        level,
        message: translateCheckMessage(message),
    };
    if (arguments.length > 1) {
        result.fixedValue = fixedValue;
    }
    return result;
}

export async function checkBuildCommonOptionsByKey(key: string, value: any, options: IBuildTaskOption): Promise<BuildCheckResult | null> {
    let res = createValidCheckResult();
    switch (key) {
        case 'scenes':
            {
                const selection = validateSceneSelection(value);
                if (selection instanceof Error && value != null && (!Array.isArray(value) || value.length)) {
                    return createInvalidCheckResult(selection.message, undefined);
                }
                const importError = findBuildSceneImportError(value, options?.bundleConfigs);
                if (importError) {
                    return createInvalidCheckResult(importError.message, null);
                }
                if (!(selection instanceof Error)) return res;
                const defaults = getDefaultScenes();
                return createInvalidCheckResult(selection.message, defaults.length ? defaults : undefined);
            }
        case 'startScene':
            {
                const resolved = resolveBuildStartSceneSelection(value, options.scenes);
                const startScene = resolved instanceof Error
                    ? (value ? undefined : defaultLaunchForSelection(options.scenes))
                    : resolved;
                const importError = getSceneImportError(startScene);
                if (importError) {
                    return createInvalidCheckResult(importError.message, null);
                }
                if (resolved instanceof Error) {
                    return createInvalidCheckResult(resolved.message, startScene);
                }
                return resolved === value ? res : createValidCheckResult(resolved);
            }
        case 'mainBundleIsRemote':
            if (value && options.mainBundleCompressionType === BundleCompressionTypes.SUBPACKAGE) {
                res = createInvalidCheckResult(' bundle can not be remote when compression type is subpackage!', false);
            } else if (!value && options.mainBundleCompressionType === BundleCompressionTypes.ZIP) {
                res = createInvalidCheckResult(' bundle must be remote when compression type is zip!', true);
            }
            return res;
        case 'outputName':
            if (!value) {
                res = createInvalidCheckResult(' outputName can not be empty', await calcValidOutputName(options.buildPath, options.platform, options.platform));
            } else {
                // HACK 原生平台不支持中文和特殊符号
                if (pluginManager.platformConfig[options.platform]?.type === 'native' && checkIncludeChineseAndSymbol(value)) {
                    res = createInvalidCheckResult('i18n:builder.error.buildPathContainsChineseAndSymbol');
                }
            }
            break;
        case 'taskName':
            if (!value) {
                res = createInvalidCheckResult(' taskName can not be empty', options.outputName);
            }
            break;
        case 'buildPath':
            if (!value || value === 'project://') {
                res = createInvalidCheckResult(' buildPath can not be empty', 'project://build');
            } else if (checkBuildPathIsInvalid(value)) {
                res = createInvalidCheckResult('buildPath is invalid!', 'project://build');
            } else {
                // 添加对旧版本相对路径的转换支持
                if (typeof value === 'string' && value.startsWith('.')) {
                    value = 'project://' + value;
                }
                if (!value || !isAbsolute(Utils.Path.resolveToRaw(value))) {
                    res = createInvalidCheckResult(`buildPath(${value}) is invalid!`, 'project://build');
                }
                // hack 原生平台不支持中文和特殊符号
                if (pluginManager.platformConfig[options.platform]?.type === 'native' && checkIncludeChineseAndSymbol(value)) {
                    res = Object.prototype.hasOwnProperty.call(res, 'fixedValue')
                        ? createInvalidCheckResult('i18n:builder.error.buildPathContainsChineseAndSymbol', res.fixedValue)
                        : createInvalidCheckResult('i18n:builder.error.buildPathContainsChineseAndSymbol');
                }
            }
            break;
        case 'useBuiltinServer':
            if (value === undefined || value === 'false') {
                res = createValidCheckResult(false);
            } else if (value === 'true') {
                res = createValidCheckResult(true);
            } else if (typeof value !== 'boolean') {
                res = createInvalidCheckResult('useBuiltinServer must be a boolean');
            }
            break;
        case 'md5Cache':
        case 'debug':
        case 'useSplashScreen':
        case 'mergeStartScene':
        case 'experimentalEraseModules':
        case 'sourceMaps':
            if (value === 'true') {
                res = createValidCheckResult(true);
            } else if (value === 'false') {
                res = createValidCheckResult(false);
            }
            break;
        case 'server':
            {
                if (options.useBuiltinServer === true || (options.useBuiltinServer as unknown) === 'true') {
                    break;
                }
                const message = await validatorManager.check(
                    value,
                    builderConfig.commonOptionConfigs.server.verifyRules || [],
                    options,
                    options.platform + options.platform,
                );
                if (message) {
                    res = createInvalidCheckResult(message);
                }
            }
            break;
        default:
            return null;
    }
    return res;
}

function checkIncludeChineseAndSymbol(value: string) {
    return /[`~!#$%^&*+=<>?'{}|,;'·~！#￥%……&*（）+={}|《》？：“”【】、；‘'，。、@\u4e00-\u9fa5]/im.test(value);
}

export async function checkBuildCommonOptions(options: any) {
    const commonOptions = builderConfig.getBuildCommonOptions();
    const checkResMap: Record<string, BuildCheckResult> = {};
    // const checkKeys = Array.from(new Set(Object.keys(commonOptions).concat(Object.keys(options))))
    // 正常来说应该检查默认值和 options 整合的 key
    for (const key of Object.keys(commonOptions)) {
        checkResMap[key] = await checkBuildCommonOptionsByKey(key, options[key], options) || createValidCheckResult();
    }
    return checkResMap;
}

export function checkBundleCompressionSetting(value: BundleCompressionType, supportedCompressionTypes: BundleCompressionType[]): BuildCheckResult {
    if (supportedCompressionTypes && -1 === supportedCompressionTypes.indexOf(value)) {
        return createInvalidCheckResult(` compression type(${value}) is invalid for this platform!`, BundleCompressionTypes.MERGE_DEP);
    }
    return createValidCheckResult();
}
/**
 * 整合构建配置的引擎模块配置
 * 规则：
 *   字段值为布尔值，则当前值作为此模块的开关
 *   字段值为字符串，则根据 overwriteModuleConfig 配置值进行剔除替换
 * @param options 
 */
export function handleOverwriteProjectSettings(options: IBuildTaskOption) {
    const overwriteModules = options.overwriteProjectSettings?.includeModules;
    let includeModules = options.includeModules ? [...options.includeModules] : options.includeModules;
    if (includeModules && overwriteModules && includeModules.length) {
        for (const module in overwriteModules) {
            if (overwriteModules[module] !== 'inherit-project-setting') {
                switch (overwriteModules[module]) {
                    case 'on':
                        includeModules.push(module);
                        break;
                    case 'off':
                        includeModules = includeModules.filter((engineModule) => engineModule !== module);
                        break;
                    default:
                        if (overwriteModuleConfig[module]) {
                            const overwriteModuleIndex = includeModules.findIndex(overwriteModuleConfig[module].match);
                            if (overwriteModuleIndex === -1) {
                                // 未开启模块时，替换无效
                                return;
                            }
                            includeModules.splice(overwriteModuleIndex, 1, overwriteModules[module] as string);
                        } else {
                            console.warn('Invalid overwrite config of engine');
                        }
                }
            }
        }
        options.includeModules = Array.from(new Set(includeModules));
    }
}

function resolveIncludeModulesFromEngineConfig(
    engineConfig: ReturnType<typeof Engine.getConfig> & {
        configs?: Record<string, { includeModules?: string[] }>;
        globalConfigKey?: string;
    },
    engineModulesConfigKey?: string,
) {
    if (engineModulesConfigKey) {
        const includeModules = engineConfig.configs?.[engineModulesConfigKey]?.includeModules;
        if (!includeModules?.length) {
            throw new Error(`Invalid engineModulesConfigKey: ${engineModulesConfigKey}`);
        }
        // 配置组保存的是原始模块列表，需要聚合项目的图形管线与后处理配置。
        return engineConfig.graphics
            ? normalizeIncludeModulesWithGraphics(includeModules, engineConfig.graphics)
            : [...includeModules];
    }

    if (engineConfig.includeModules?.length) {
        return [...engineConfig.includeModules];
    }

    const selectedConfigKey = engineConfig.globalConfigKey || Object.keys(engineConfig.configs || {})[0];
    const includeModules = selectedConfigKey ? engineConfig.configs?.[selectedConfigKey]?.includeModules : undefined;
    // 回退到默认配置组时也应用 graphics，保持与显式选择配置组的行为一致。
    return engineConfig.graphics
        ? normalizeIncludeModulesWithGraphics(includeModules || [], engineConfig.graphics)
        : [...(includeModules || [])];
}

/**
 * Fill `options.includeModules` from the project engine config (settings/cocos.config.json) when it is empty,
 * so the preview path produces the same `includeModules` as a formal build (checkProjectSetting).
 * Does not override an already non-empty `includeModules`.
 */
export async function fillIncludeModulesFromProjectConfig(
    options: { includeModules?: string[]; engineModulesConfigKey?: string },
): Promise<void> {
    if (!options.includeModules || !options.includeModules.length) {
        options.includeModules = resolveIncludeModulesFromEngineConfig(Engine.getConfig(), options.engineModulesConfigKey);
    }
}

export async function checkProjectSetting(options: IInternalBuildOptions | IInternalBundleBuildOptions) {
    options.engineInfo = options.engineInfo || cloneConfigValue(Engine.getInfo());

    const engineConfig = Engine.getConfig() as ReturnType<typeof Engine.getConfig> & IEngineProjectConfig;
    const { designResolution, renderPipeline, physicsConfig, customLayers, sortingLayers, macroConfig } = engineConfig;
    // 默认 Canvas 设置
    if (!options.designResolution) {
        options.designResolution = cloneConfigValue(designResolution);
    }

    // renderPipeline
    if (!options.renderPipeline) {
        if (renderPipeline) {
            options.renderPipeline = cloneConfigValue(renderPipeline);
        }
    }

    // physicsConfig
    if (!options.physicsConfig) {
        options.physicsConfig = cloneConfigValue(physicsConfig);
        if (!options.physicsConfig.defaultMaterial) {
            options.physicsConfig.defaultMaterial = 'ba21476f-2866-4f81-9c4d-6e359316e448';
        }
    }

    // customLayers
    if (!options.customLayers) {
        options.customLayers = cloneConfigValue(customLayers);
    }

    // sortingLayers
    if (!options.sortingLayers) {
        if (sortingLayers) {
            options.sortingLayers = cloneConfigValue(sortingLayers);
        }
    }

    // macro 配置
    if (!options.macroConfig) {
        if (macroConfig) {
            options.macroConfig = cloneConfigValue(macroConfig);
        }
    }

    if (options.engineModulesConfigKey) {
        // 指定配置组时，每次根据当前项目配置重新解析。
        options.includeModules = resolveIncludeModulesFromEngineConfig(engineConfig, options.engineModulesConfigKey);
    } else if (!options.includeModules?.length) {
        // 未指定配置组且没有显式模块列表时，使用项目配置。
        options.includeModules = resolveIncludeModulesFromEngineConfig(engineConfig);
    }

    // 与 Editor 一致：先按构建模式和平台过滤基础模块，环境查询不传入构建 flags。
    // 配置组解析出的模块和显式传入的模块均经过此步骤，面板覆盖在过滤之后应用。
    const filtered = await Engine.filterEngineModules(options.includeModules, {
        mode: options.preview ? 'PREVIEW' : 'BUILD',
        platform: options.platformType,
        flags: {},
    });
    options.includeModules = filtered.includeModules;
    // 告知用户基础模块发生回退或移除，便于定位平台差异。
    for (const [moduleId, fallback] of Object.entries(filtered.moduleToFallBack)) {
        console.warn(`[builder] Module "${moduleId}" is unavailable on ${options.platformType}; ${fallback ? `using "${fallback}"` : 'removed'}.`);
    }

    // 显式配置组优先；未指定时使用 Engine 已解析的全局 flags。
    const selectedConfigKey = options.engineModulesConfigKey || engineConfig.globalConfigKey
        || Object.keys(engineConfig.configs || {})[0];
    const selectedConfig = selectedConfigKey ? engineConfig.configs?.[selectedConfigKey] : undefined;
    // 优先级：显式构建 flags > 配置 flags > 加载宏缺省值，避免修改项目配置对象。
    options.flags = {
        LOAD_BULLET_MANUALLY: false,
        LOAD_SPINE_MANUALLY: false,
        ...cloneConfigValue(options.engineModulesConfigKey ? selectedConfig?.flags : engineConfig.flags ?? selectedConfig?.flags),
        ...options.flags,
    };

    // 仅 on/off 覆盖图片缓存宏；继承项目设置时保留原值，且不修改原宏对象。
    const cleanupImageCache = options.overwriteProjectSettings?.macroConfig?.cleanupImageCache;
    if (cleanupImageCache === 'on' || cleanupImageCache === 'off') {
        options.macroConfig = { ...options.macroConfig, CLEANUP_IMAGE_CACHE: cleanupImageCache === 'on' };
    }

    // 与 Editor 一致，在基础模块过滤和宏处理后应用面板覆盖，不再重复过滤覆盖结果。
    // 不强制追加 debug-renderer，保留项目选择以及面板关闭该模块的结果。
    handleOverwriteProjectSettings(options);

    // 最终模块列表决定管线状态，不能用旧的 true 把已关闭的自定义管线重新启用。
    options.customPipeline = options.includeModules.includes('custom-pipeline');

    if (!options.splashScreen) {
        options.splashScreen = cloneConfigValue(engineConfig.splashScreen);
    }

}

