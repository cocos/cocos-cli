import { TestGlobalEnv } from '../../../tests/global-env';
import type { ICocosConfigurationNode, ICocosConfigurationPropertySchema } from '../script/metadata';

interface IMetadataRuntime {
    getMetadata: typeof import('../../../lib/configuration/configuration').getMetadata;
    i18n: typeof import('../../base/i18n').default;
    project: typeof import('../../project').default;
    Engine: typeof import('../../engine').Engine;
    builderConfig: typeof import('../../builder/share/builder-config').default;
    DefaultBundleConfig: typeof import('../../builder/share/bundle-utils').DefaultBundleConfig;
    pluginManager: typeof import('../../builder/manager/plugin').pluginManager;
    assetConfig: typeof import('../../assets/asset-config').default;
    scriptConfig: typeof import('../../scripting/shared/query-shared-settings').scriptConfig;
    sceneConfigInstance: typeof import('../../scene/scene-configs').sceneConfigInstance;
}

function findNode(nodes: ICocosConfigurationNode[], id: string): ICocosConfigurationNode {
    const node = nodes.find((item) => item.id === id);
    if (!node) {
        throw new Error(`Node not found: ${id}`);
    }
    return node;
}

function findProperty(
    node: ICocosConfigurationNode,
    key: string
): ICocosConfigurationPropertySchema {
    const property = node.properties[key];
    if (!property) {
        throw new Error(`Property not found: ${key}`);
    }
    return property;
}

function tryFindNode(nodes: ICocosConfigurationNode[], id: string): ICocosConfigurationNode | undefined {
    return nodes.find((item) => item.id === id);
}

function countPropertyOccurrences(nodes: ICocosConfigurationNode[], key: string): number {
    return nodes.filter((node) => Object.prototype.hasOwnProperty.call(node.properties, key)).length;
}

async function loadFreshRuntime(): Promise<IMetadataRuntime> {
    jest.resetModules();
    try {
        const { getMetadata } = require('../../../lib/configuration/configuration') as typeof import('../../../lib/configuration/configuration');
        const i18n = (require('../../base/i18n') as typeof import('../../base/i18n')).default;
        const project = (require('../../project') as typeof import('../../project')).default;
        const { Engine } = require('../../engine') as typeof import('../../engine');
        const builderConfig = (require('../../builder/share/builder-config') as typeof import('../../builder/share/builder-config')).default;
        const { DefaultBundleConfig } = require('../../builder/share/bundle-utils') as typeof import('../../builder/share/bundle-utils');
        const { pluginManager } = require('../../builder/manager/plugin') as typeof import('../../builder/manager/plugin');
        const assetConfig = (require('../../assets/asset-config') as typeof import('../../assets/asset-config')).default;
        const { scriptConfig } = require('../../scripting/shared/query-shared-settings') as typeof import('../../scripting/shared/query-shared-settings');
        const { sceneConfigInstance } = require('../../scene/scene-configs') as typeof import('../../scene/scene-configs');

        return {
            getMetadata,
            i18n,
            project,
            Engine,
            builderConfig,
            DefaultBundleConfig,
            pluginManager,
            assetConfig,
            scriptConfig,
            sceneConfigInstance,
        };
    } catch (error) {
        // Keep the thrown object visible in Jest output; otherwise some module-load failures render as blank.
        console.error('loadFreshRuntime failed:', error);
        throw error;
    }
}

describe('configuration metadata', () => {
    it('should return no metadata before any module has registered metadata', async () => {
        const { getMetadata } = await loadFreshRuntime();

        await expect(getMetadata()).resolves.toEqual([]);
    });

    it('should expose engine module metadata using config profile defaults', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);

        const nodes = await runtime.getMetadata();
        const projectDataNode = findNode(nodes, 'engine.designResolution');
        const engineJointTextureLayoutNode = findNode(nodes, 'engine.jointTextureLayout');
        const engineModuleNode = findNode(nodes, 'engine.moduleConfig');
        const engineMacroNode = findNode(nodes, 'engine.macroConfig');
        const jointTextureLayoutsProperty = findProperty(engineJointTextureLayoutNode, 'engine.customJointTextureLayouts');
        const globalConfigKeyProperty = findProperty(engineModuleNode, 'engine.globalConfigKey');
        const configsProperty = findProperty(engineModuleNode, 'engine.configs');
        const macroProperty = findProperty(engineMacroNode, 'engine.macroConfig.ENABLE_TILEDMAP_CULLING');
        const configItemSchema = configsProperty.additionalProperties as ICocosConfigurationPropertySchema | undefined;
        const jointTextureLayoutItemSchema = Array.isArray(jointTextureLayoutsProperty.items)
            ? jointTextureLayoutsProperty.items[0]
            : jointTextureLayoutsProperty.items;
        const jointTextureContentSchema = jointTextureLayoutItemSchema?.properties?.contents;
        const jointTextureContentItemSchema = Array.isArray(jointTextureContentSchema?.items)
            ? jointTextureContentSchema.items[0]
            : jointTextureContentSchema?.items;

        expect(projectDataNode.properties['engine.customJointTextureLayouts']).toBeUndefined();
        expect(jointTextureLayoutsProperty.type).toBe('array');
        expect(jointTextureLayoutItemSchema?.type).toBe('object');
        expect(jointTextureLayoutItemSchema?.properties?.textureLength?.type).toBe('number');
        expect(jointTextureContentSchema?.type).toBe('array');
        expect(jointTextureContentItemSchema?.type).toBe('object');
        expect(jointTextureContentItemSchema?.properties?.skeleton?.type).toBe('string');
        expect(jointTextureContentItemSchema?.properties?.clips?.type).toBe('array');
        expect(engineModuleNode.properties['engine.includeModules']).toBeUndefined();
        expect(engineModuleNode.properties['engine.flags.LOAD_PHYSX_MANUALLY']).toBeUndefined();
        expect(engineModuleNode.properties['engine.noDeprecatedFeatures']).toBeUndefined();
        expect(globalConfigKeyProperty.type).toBe('string');
        expect(globalConfigKeyProperty.default).toBe('defaultConfig');
        expect(globalConfigKeyProperty).not.toHaveProperty('scope');
        expect(configsProperty.type).toBe('object');
        expect(configsProperty.default).toEqual({
            defaultConfig: {
                name: '默认配置',
                includeModules: runtime.Engine.getConfig(true).includeModules,
                flags: runtime.Engine.getConfig(true).flags,
                noDeprecatedFeatures: {
                    value: false,
                    version: '',
                },
            },
        });
        expect(configsProperty).not.toHaveProperty('scope');
        expect(configItemSchema?.properties?.name?.type).toBe('string');
        expect(configItemSchema?.properties?.includeModules?.type).toBe('array');
        expect(configItemSchema?.properties?.flags?.type).toBe('object');
        expect(configItemSchema?.properties?.noDeprecatedFeatures?.type).toBe('object');
        expect(macroProperty.type).toBe('boolean');
        expect(macroProperty).not.toHaveProperty('scope');
        expect(engineMacroNode.properties['engine.macroConfig']).toBeUndefined();
    });

    it('should describe engine.macroCustom using the customMacroList item structure', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);

        const nodes = await runtime.getMetadata();
        const engineMacroNode = findNode(nodes, 'engine.macroConfig');
        const macroCustomProperty = findProperty(engineMacroNode, 'engine.macroCustom');
        const macroCustomItemSchema = Array.isArray(macroCustomProperty.items)
            ? macroCustomProperty.items[0]
            : macroCustomProperty.items;

        expect(macroCustomProperty.type).toBe('array');
        expect(macroCustomProperty.default).toEqual(runtime.Engine.getConfig(true).macroCustom);
        expect(macroCustomItemSchema?.type).toBe('object');
        expect(macroCustomItemSchema?.properties?.key?.type).toBe('string');
        expect(macroCustomItemSchema?.properties?.value?.type).toBe('boolean');
    });

    it('should group Graphics and Project Data settings without duplicating configuration keys', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);

        const nodes = await runtime.getMetadata();
        const engineGraphicsNode = findNode(nodes, 'engine.graphics');
        const projectDataNode = findNode(nodes, 'engine.designResolution');
        const engineMacroNode = findNode(nodes, 'engine.macroConfig');
        const pipelineProperty = findProperty(engineGraphicsNode, 'engine.graphics.pipeline');
        const pipelineNameProperty = findProperty(engineGraphicsNode, 'engine.macroConfig.CUSTOM_PIPELINE_NAME');
        const postProcessProperty = findProperty(engineGraphicsNode, 'engine.graphics.custom-pipeline-post-process');
        const renderPipelineProperty = findProperty(engineGraphicsNode, 'engine.renderPipeline');
        const highQualityProperty = findProperty(projectDataNode, 'engine.highQuality');
        const downloadMaxConcurrencyProperty = findProperty(projectDataNode, 'engine.downloadMaxConcurrency');

        expect(pipelineProperty.type).toBe('string');
        expect(pipelineProperty.enum).toEqual(['custom-pipeline', 'legacy-pipeline']);
        expect(pipelineProperty.default).toBe(runtime.Engine.getConfig(true).graphics?.pipeline);
        expect(pipelineNameProperty.type).toBe('string');
        expect(pipelineNameProperty.default).toBe(runtime.Engine.getConfig(true).macroConfig?.CUSTOM_PIPELINE_NAME);
        expect(postProcessProperty.type).toBe('boolean');
        expect(postProcessProperty.default).toBe(runtime.Engine.getConfig(true).graphics?.['custom-pipeline-post-process']);
        expect(renderPipelineProperty.type).toBe('string');
        expect(renderPipelineProperty.default).toBe(runtime.Engine.getConfig(true).renderPipeline);
        expect(highQualityProperty.type).toBe('boolean');
        expect(highQualityProperty.default).toBe(runtime.Engine.getConfig(true).highQuality);
        expect(downloadMaxConcurrencyProperty.type).toBe('number');
        expect(downloadMaxConcurrencyProperty.default).toBe(runtime.Engine.getConfig(true).downloadMaxConcurrency);
        expect(downloadMaxConcurrencyProperty.minimum).toBe(1);
        expect(engineMacroNode.properties['engine.macroConfig.CUSTOM_PIPELINE_NAME']).toBeUndefined();
        expect(tryFindNode(nodes, 'engine.rendering')).toBeUndefined();
        expect(countPropertyOccurrences(nodes, 'engine.macroConfig.CUSTOM_PIPELINE_NAME')).toBe(1);
        expect(countPropertyOccurrences(nodes, 'engine.renderPipeline')).toBe(1);
        expect(countPropertyOccurrences(nodes, 'engine.highQuality')).toBe(1);
        expect(countPropertyOccurrences(nodes, 'engine.downloadMaxConcurrency')).toBe(1);
    });

    it('should only expose builder platform metadata after the corresponding platform plugin has registered', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.builderConfig.init();
        await runtime.pluginManager.init();

        const beforePlatformRegister = await runtime.getMetadata();
        const textureCompressNode = findNode(beforePlatformRegister, 'builder.textureCompressConfig');
        const bundleConfigNode = findNode(beforePlatformRegister, 'builder.bundleConfig');
        const textureCompressProperty = findProperty(textureCompressNode, 'builder.textureCompressConfig');
        const bundleConfigProperty = findProperty(bundleConfigNode, 'builder.bundleConfig.custom');

        expect(findNode(beforePlatformRegister, 'builder.common')).toBeDefined();
        expect(findNode(beforePlatformRegister, 'builder.useCacheConfig')).toBeDefined();
        expect(textureCompressProperty.type).toBe('object');
        expect(textureCompressProperty.default).toEqual(runtime.builderConfig.getDefaultConfig().textureCompressConfig);
        expect(textureCompressProperty.properties).toBeUndefined();
        expect(bundleConfigNode.properties['builder.bundleConfig']).toBeUndefined();
        expect(bundleConfigProperty.type).toBe('object');
        expect(bundleConfigProperty.default).toEqual({
            default: runtime.DefaultBundleConfig,
            ...runtime.builderConfig.getDefaultConfig().bundleConfig.custom,
        });
        expect(bundleConfigProperty.properties).toBeUndefined();
        expect(tryFindNode(beforePlatformRegister, 'builder.platforms.web-mobile')).toBeUndefined();

        await runtime.pluginManager.register('web-mobile');

        const afterPlatformRegister = await runtime.getMetadata();
        const webMobileNode = findNode(afterPlatformRegister, 'builder.platforms.web-mobile');
        const packageProperty = findProperty(webMobileNode, 'builder.platforms.web-mobile.packages.web-mobile');

        expect(webMobileNode).toBeDefined();
        expect(packageProperty.properties?.useWebGPU).toBeDefined();
        expect(packageProperty.properties?.orientation).toBeDefined();
        expect(packageProperty.properties?.embedWebDebugger).toBeDefined();
        expect(packageProperty.properties?.platform).toBeUndefined();
        expect(packageProperty.properties?.name).toBeUndefined();
        expect(packageProperty.properties?.startScene).toBeUndefined();
        expect(packageProperty.properties?.mainBundleCompressionType).toBeUndefined();
        expect(packageProperty.properties?.polyfills).toBeUndefined();
        expect(packageProperty.properties?.nativeCodeBundleMode).toBeUndefined();
        expect(packageProperty.properties?.overwriteProjectSettings).toBeUndefined();
    });

    it('should expose import and script metadata only after those modules register themselves', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);

        const beforeRegister = await runtime.getMetadata();
        expect(tryFindNode(beforeRegister, 'import')).toBeUndefined();
        expect(tryFindNode(beforeRegister, 'script')).toBeUndefined();

        await runtime.assetConfig.init();
        await runtime.scriptConfig.init();

        const afterRegister = await runtime.getMetadata();
        const importNode = findNode(afterRegister, 'import');
        const scriptNode = findNode(afterRegister, 'script');
        const sortingPluginProperty = findProperty(scriptNode, 'script.sortingPlugin');
        const sortingPluginItemSchema = Array.isArray(sortingPluginProperty.items)
            ? sortingPluginProperty.items[0]
            : sortingPluginProperty.items;

        expect(findProperty(importNode, 'import.restoreAssetDBFromCache').type).toBe('boolean');
        expect(findProperty(importNode, 'import.fbx.material.smart').type).toBe('boolean');
        expect(importNode.properties['import.fbx']).toBeUndefined();
        expect(findProperty(scriptNode, 'script.useDefineForClassFields').type).toBe('boolean');
        expect(sortingPluginProperty.type).toBe('array');
        expect(sortingPluginProperty.default).toEqual([]);
        expect(sortingPluginItemSchema).toMatchObject({
            type: 'string',
            ui: 'asset-picker',
            assetType: 'cc.Script',
            valueField: 'uuid',
            displayFields: ['url', 'name'],
            query: {
                userData: {
                    isPlugin: true,
                },
            },
        });
    });

    it('should expose scene metadata only after the scene module registers itself', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);

        const beforeRegister = await runtime.getMetadata();
        expect(tryFindNode(beforeRegister, 'scene.tick')).toBeUndefined();

        await runtime.sceneConfigInstance.init();

        const afterRegister = await runtime.getMetadata();
        const tickNode = findNode(afterRegister, 'scene.tick');

        expect(tryFindNode(afterRegister, 'scene.camera')).toBeUndefined();
        expect(tryFindNode(afterRegister, 'scene.gizmo')).toBeUndefined();
        expect(tryFindNode(afterRegister, 'scene.sceneView')).toBeUndefined();
        expect(tickNode.group).toBe('scene');
        expect(findProperty(tickNode, 'scene.tick').type).toBe('boolean');
        expect(findProperty(tickNode, 'scene.tick').default).toBe(false);
        expect(findProperty(tickNode, 'scene.tick').description).toBe('Keep the scene main loop running');
    });

    it('should keep import defaults aligned with metadata defaults', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);
        await runtime.assetConfig.init();

        const nodes = await runtime.getMetadata();
        const importNode = findNode(nodes, 'import');

        await expect(runtime.assetConfig.getProject<string[]>('globList', 'default')).resolves.toEqual([]);
        await expect(runtime.assetConfig.getProject<string>('createTemplateRoot', 'default')).resolves.toEqual('.creator/templates');
        await expect(runtime.assetConfig.getProject<boolean>('fbx.material.smart', 'default')).resolves.toEqual(false);
        expect(findProperty(importNode, 'import.createTemplateRoot').default).toBe('.creator/templates');
        expect(findProperty(importNode, 'import.fbx.material.smart').default).toBe(false);
    });

    it('should preserve readable localized titles and descriptions in registered metadata', async () => {
        const runtime = await loadFreshRuntime();
        runtime.i18n.setLanguage('zh');
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);
        await runtime.builderConfig.init();
        await runtime.pluginManager.init();
        await runtime.assetConfig.init();
        await runtime.scriptConfig.init();
        await runtime.sceneConfigInstance.init();

        const nodes = await runtime.getMetadata();
        const projectDataNode = findNode(nodes, 'engine.designResolution');
        const enginePhysicsNode = findNode(nodes, 'engine.physicsConfig');
        const builderCommonNode = findNode(nodes, 'builder.common');
        const builderCacheNode = findNode(nodes, 'builder.useCacheConfig');
        const importNode = findNode(nodes, 'import');
        const scriptNode = findNode(nodes, 'script');
        const sceneTickNode = findNode(nodes, 'scene.tick');

        expect(projectDataNode.title).toBe('项目数据');
        expect(findProperty(projectDataNode, 'engine.highQuality').title).toBe('3D 高质量模式');
        expect(findProperty(projectDataNode, 'engine.downloadMaxConcurrency').title).toBe('资源下载并发数');
        const graphicsNode = findNode(nodes, 'engine.graphics');
        const pipelineProperty = findProperty(graphicsNode, 'engine.graphics.pipeline');
        expect(pipelineProperty.description).toBeUndefined();
        expect(pipelineProperty.enumDescriptions).toEqual(['新渲染管线', '原渲染管线']);
        expect(findProperty(graphicsNode, 'engine.macroConfig.CUSTOM_PIPELINE_NAME').title).toBe('管线名称');
        expect(findProperty(graphicsNode, 'engine.macroConfig.CUSTOM_PIPELINE_NAME').description).toBeUndefined();
        expect(findProperty(graphicsNode, 'engine.graphics.custom-pipeline-post-process').title).toBe('后处理模块（已废弃）');
        expect(findProperty(graphicsNode, 'engine.graphics.custom-pipeline-post-process').description).toBeUndefined();
        expect(findProperty(graphicsNode, 'engine.renderPipeline').title).toBe('渲染管线');
        expect(findProperty(graphicsNode, 'engine.renderPipeline').description).toBeUndefined();
        expect(enginePhysicsNode.title).toBe('物理配置');
        expect(findProperty(enginePhysicsNode, 'engine.physicsConfig.gravity').title).toBe('重力');
        expect(findProperty(enginePhysicsNode, 'engine.physicsConfig.gravity').description).toBe('物理世界重力向量');
        expect(builderCommonNode.title).toBe('构建通用配置');
        expect(builderCacheNode.title).toBe('缓存配置');
        expect(findProperty(builderCacheNode, 'builder.useCacheConfig.textureCompress').title).toBe('纹理压缩缓存');
        expect(importNode.title).toBe('资源导入');
        expect(findProperty(importNode, 'import.globList').title).toBe('Glob 列表');
        expect(findProperty(importNode, 'import.globList').description).toBe('资源导入 glob 匹配规则');
        expect(scriptNode.title).toBe('脚本');
        expect(findProperty(scriptNode, 'script.useDefineForClassFields').title).toBe('使用 defineProperty 定义类字段');
        expect(findProperty(scriptNode, 'script.sortingPlugin').title).toBe('插件脚本排序配置');
        expect(findProperty(scriptNode, 'script.sortingPlugin').description).toBe('插件脚本加载顺序配置，使用资源选择器选择插件脚本，配置文件中保存插件脚本 UUID。');
        expect(sceneTickNode.title).toBe('启用 Tick');
        expect(findProperty(sceneTickNode, 'scene.tick').title).toBe('启用 Tick');
        expect(findProperty(sceneTickNode, 'scene.tick').description).toBe('保持场景主循环运行');
    });

    it('should localize metadata titles after switching the global language', async () => {
        const runtime = await loadFreshRuntime();
        runtime.i18n.setLanguage('zh');
        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);
        await runtime.builderConfig.init();
        await runtime.pluginManager.init();
        await runtime.assetConfig.init();
        await runtime.scriptConfig.init();
        await runtime.sceneConfigInstance.init();

        const zhNodes = await runtime.getMetadata();
        await runtime.i18n.setLanguage('en');
        runtime.pluginManager.refreshDisplayI18nFields();
        const enNodes = await runtime.getMetadata();

        expect(findNode(zhNodes, 'script').title).toBe('脚本');
        expect(findNode(enNodes, 'script').title).toBe('Script');
        expect(findNode(zhNodes, 'engine.designResolution').title).toBe('项目数据');
        expect(findNode(enNodes, 'engine.designResolution').title).toBe('Project Data');
        expect(findProperty(findNode(zhNodes, 'script'), 'script.sortingPlugin').title).toBe('插件脚本排序配置');
        expect(findProperty(findNode(enNodes, 'script'), 'script.sortingPlugin').title).toBe('Plugin Scripts Sorting Config');
        expect(findProperty(findNode(zhNodes, 'builder.common'), 'builder.common.platform').title).toBe('发布平台');
        expect(findProperty(findNode(enNodes, 'builder.common'), 'builder.common.platform').title).toBe('Platform');
        expect(findProperty(findNode(zhNodes, 'import'), 'import.globList').description).toBe('资源导入 glob 匹配规则');
        expect(findProperty(findNode(enNodes, 'import'), 'import.globList').description).toBe('Asset import glob matching rules');
        expect(findProperty(findNode(zhNodes, 'scene.tick'), 'scene.tick').title).toBe('启用 Tick');
        expect(findProperty(findNode(enNodes, 'scene.tick'), 'scene.tick').title).toBe('Enable Tick');
        expect(findProperty(findNode(zhNodes, 'scene.tick'), 'scene.tick').description).toBe('保持场景主循环运行');
        expect(findProperty(findNode(enNodes, 'scene.tick'), 'scene.tick').description).toBe('Keep the scene main loop running');
    });

    it('should localize dynamic engine feature metadata only after Engine.init registers engine i18n', async () => {
        const runtime = await loadFreshRuntime();
        await runtime.i18n.setLanguage('en');
        const { getEngineDynamicConfigMetadata } = jest.requireActual('../../engine/dynamic-metadata') as typeof import('../../engine/dynamic-metadata');
        const { translateEngineDisplayText } = jest.requireActual<typeof import('../../engine/i18n')>('../../engine/i18n');
        const getIncludeModuleDescriptions = () => {
            const { includeModules } = getEngineDynamicConfigMetadata({
                engineRoot: TestGlobalEnv.engineRoot,
                fallbackConfig: {
                    includeModules: ['2d'],
                    flags: { LOAD_SPINE_MANUALLY: false },
                    macroConfig: { ENABLE_TILEDMAP_CULLING: true },
                },
            }, value => translateEngineDisplayText(runtime.i18n, value), runtime.i18n._lang);
            const items = includeModules.items;
            if (!items || Array.isArray(items)) throw new Error('Expected module options');
            return items.enumDescriptions ?? [];
        };

        expect(getIncludeModuleDescriptions()).not.toContain('Core - Cocos Creator core functionalities.');

        await runtime.project.open(TestGlobalEnv.projectRoot);
        await runtime.Engine.init(TestGlobalEnv.engineRoot);

        expect(getIncludeModuleDescriptions()).toContain('Core - Cocos Creator core functionalities.');
    });
});
