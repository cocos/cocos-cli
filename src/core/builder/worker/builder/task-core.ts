'use strict';

import { ResolutionPolicy } from 'cc';
import { BuilderAssetCache } from './manager/asset';
import { InternalBuildResult } from './manager/build-result';
import { BundleManager } from './asset-handler/bundle';
import { BuildTaskBase } from './manager/task-base';
import { formatMSTime } from '../../share/utils';
import { newConsole } from '../../../base/console';
import type { ITaskResultMap } from '../../@types/builder';
import { IBuilder, IInternalBuildOptions, IBuildHooksInfo, IBuildTask, IBuildTemplate, IPluginHookName, IBuildOptionBase, IBuildUtils } from '../../@types/protected';
import { pluginManager } from '../../manager/plugin';
import i18n from '../../../base/i18n';
import { checkProjectSetting } from '../../share/common-options-validator';
import { I18nKeys } from '../../../../i18n/types/generated';
import * as buildUtils from './utils';
import utils from '../../../base/utils';

/**
 * 构建任务里预览和构建共用的部分：整理构建参数、查询资源、初始化分包、执行任务列表。
 * 预览用 PreviewSettingsTask 只走到生成 settings 为止；BuildTask 在这之上加产出文件的流程。
 */
export abstract class BuildTaskCore extends BuildTaskBase implements IBuilder {
    public cache: BuilderAssetCache;

    public result: InternalBuildResult;

    // 只有产出文件的构建任务才会赋值
    public buildTemplate!: IBuildTemplate;

    public options: IInternalBuildOptions;

    public hooksInfo: IBuildHooksInfo;

    // 构建主流程任务权重，随着其他阶段性任务的加入可能会有变化
    protected mainTaskWeight = 1;

    public bundleManager!: BundleManager;

    public hookMap: Record<IPluginHookName, IPluginHookName> = {
        onBeforeBuild: 'onBeforeBuild',
        onBeforeInit: 'onBeforeInit',
        onAfterInit: 'onAfterInit',
        onBeforeBuildAssets: 'onBeforeBuildAssets',
        onAfterBuildAssets: 'onAfterBuildAssets',
        onBeforeCompressSettings: 'onBeforeCompressSettings',
        onAfterCompressSettings: 'onAfterCompressSettings',
        onAfterBuild: 'onAfterBuild',
        onBeforeCopyBuildTemplate: 'onBeforeCopyBuildTemplate',
        onAfterCopyBuildTemplate: 'onAfterCopyBuildTemplate',
        onError: 'onError',
    };

    /**
     * 构建任务的结果缓存，只允许接口访问
     */
    private taskResMap: ITaskResultMap = {};

    static utils: IBuildUtils = {
        isInstallNodeJs: buildUtils.isInstallNodeJs,
        relativeUrl: buildUtils.relativeUrl,
        transformCode: buildUtils.transformCode,
        resolveToRaw: utils.Path.resolveToRaw,
    };

    get utils() {
        return BuildTaskCore.utils;
    }

    constructor(id: string, options: IBuildOptionBase) {
        super(id, 'build');
        this.hooksInfo = pluginManager.getHooksInfo(options.platform);
        // TODO 补全 options 为 IInternalBuildOptions
        this.options = options as IInternalBuildOptions;

        this.cache = new BuilderAssetCache(this);
        this.result = new InternalBuildResult(this, !!options.preview);
    }

    /**
     * 获取某个任务结果
     * @param name
     */
    public getTaskResult(name: keyof ITaskResultMap) {
        return this.taskResMap[name];
    }

    /**
     * 开始整理构建需要的参数
     */
    public async init() {
        // TODO 所有类似的新流程，都应该走统一的 runBuildTask 处理，否则可能无法中断
        if (this.error) {
            return;
        }
        console.debug('Query all assets info in project');
        await this.initOptions();

        // 清空所有资源缓存
        cc.assetManager.releaseAll();
        await this.cache.init();
    }

    protected async initBundleManager() {
        // TODO 所有类似的新流程，都应该走统一的 runBuildTask 处理，否则可能无法中断
        if (this.error) {
            await this.onError(this.error);
            return;
        }
        this.bundleManager = await BundleManager.create(this.options, this);
        this.bundleManager.options.dest = this.result.paths.assets;
        this.bundleManager.destDir = this.result.paths.assets;
        if (this.options.preview) {
            await this.bundleManager.initOptions();
        } else {
            this.bundleManager.updateProcess = (message: string, progress: number) => {
                this.updateProcess(message, progress - this.bundleManager.progress);
            };
        }
        await this.bundleManager.runPluginTask(this.bundleManager.hookMap.onBeforeBundleInit);
        await this.bundleManager.initBundle();
        await this.bundleManager.runPluginTask(this.bundleManager.hookMap.onAfterBundleInit);

    }

    /**
     * 整理预览和构建都要用的参数。只有构建才用的参数由 BuildTask 接着补
     */
    protected async initOptions() {
        this.options.platformType = pluginManager.platformConfig[this.options.platform].platformType;
        const defaultMd5CacheOptions = {
            excludes: [],
            includes: [],
            replaceOnly: [],
            handleTemplateMd5Link: false,
        };
        this.options.md5CacheOptions = Object.assign(defaultMd5CacheOptions, this.options.md5CacheOptions || {});
        await checkProjectSetting(this.options);

        // TODO 支持传参直接传递 resolution
        this.options.resolution = {
            width: this.options.designResolution.width,
            height: this.options.designResolution.height,
            policy: ResolutionPolicy.SHOW_ALL,
        };

        const resolution = this.options.resolution;
        if (this.options.designResolution.fitHeight) {
            if (this.options.designResolution.fitWidth) {
                resolution.policy = ResolutionPolicy.SHOW_ALL;
            } else {
                resolution.policy = ResolutionPolicy.FIXED_HEIGHT;
            }
        } else {
            if (this.options.designResolution.fitWidth) {
                resolution.policy = ResolutionPolicy.FIXED_WIDTH;
            } else {
                resolution.policy = ResolutionPolicy.NO_BORDER;
            }
        }

        // 处理自定义管线的相关逻辑，项目设置交互已处理过的主要是为了场景环境，构建需要再次确认，避免模块有出入
        const CUSTOM_PIPELINE_NAME = this.options.macroConfig.CUSTOM_PIPELINE_NAME;
        if (this.options.customPipeline) {
            const legacyPipelineIndex = this.options.includeModules.findIndex((module: string) => module === 'legacy-pipeline');
            if (legacyPipelineIndex !== -1) {
                this.options.includeModules.splice(legacyPipelineIndex, 1);
            }
            !this.options.includeModules.includes('custom-pipeline') && this.options.includeModules.push('custom-pipeline');
            // 使用了内置管线的情况下, 添加 custom-pipeline-builtin-scripts 模块方能打包对应的脚本
            if (CUSTOM_PIPELINE_NAME === 'Builtin' || !CUSTOM_PIPELINE_NAME) {
                if (!this.options.includeModules.includes('custom-pipeline-builtin-scripts')) {
                    this.options.includeModules.push('custom-pipeline-builtin-scripts');
                }
            }
        } else {
            // 切换到传统管线时同时移除自定义管线及其内置脚本，防止旧构建配置残留。
            this.options.includeModules = this.options.includeModules.filter((module: string) =>
                module !== 'custom-pipeline' && module !== 'custom-pipeline-builtin-scripts');
            !this.options.includeModules.includes('legacy-pipeline') && this.options.includeModules.push('legacy-pipeline');
        }
    }

    /**
     * 执行某个任务列表
     * @param buildTasks 任务列表数组
     * @param weight 全部任务列表所占权重
     * @param args 需要传递给任务的其他参数
     */
    protected async runBuildTask(buildTasks: IBuildTask[], weight: number, ...args: any) {
        weight = this.mainTaskWeight * weight / buildTasks.length;
        // 开始执行预制任务
        for (let i = 0; i < buildTasks.length; i++) {
            if (this.error) {
                this.onError(this.error);
                return;
            }
            const task = buildTasks[i];
            const taskTitle = await transTitle(task.title);
            const trickTimeLabel = `// ---- build task ${taskTitle} ----`;
            newConsole.trackTimeStart(trickTimeLabel);
            this.startProgressStep(taskTitle + ' start', weight);
            console.debug(trickTimeLabel);
            newConsole.trackMemoryStart(taskTitle);
            try {
                const result = await task.handle.call(this, this.options, this.result, this.cache, ...args);
                // @ts-ignore
                task.name && result && (this.taskResMap[task.name] = result);
                const time = await newConsole.trackTimeEnd(trickTimeLabel, { output: true });
                this.updateProcess(`run build task ${taskTitle} success in ${formatMSTime(time)}√`, weight, 'log');
            } catch (error: any) {
                newConsole.trackMemoryEnd(taskTitle);
                this.updateProcess(`run build task ${taskTitle} failed!`, weight, 'error');
                await this.onError(error, true);
                return;
            }
            newConsole.trackMemoryEnd(taskTitle);
        }
    }

    onError(error: Error, throwError = true) {
        this.error = error;
        this.stopProgressHeartbeat();
        this.bundleManager && (this.bundleManager.error = error);
        if (throwError) {
            throw error;
        }
    }
}

/**
 * 翻译 title
 * @param title 原始 title 或者带有 i18n 开头的 title
 */
function transTitle(title: string): string {
    if (typeof title !== 'string') {
        return '';
    }
    if (title.startsWith('i18n:')) {
        title = title.replace('i18n:', '');
        const res = i18n.t(title as I18nKeys);
        if (res === title) {
            console.debug(`${title} is not defined in i18n`);
        }
        return res || title;
    }
    return title;
}
