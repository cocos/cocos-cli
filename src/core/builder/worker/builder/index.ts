'use strict';

import { resolveConfiguredBundleRoots, runTsceneBuildGate } from '../../tscene-gate';
import { emptyDirSync, ensureDir, outputFileSync, outputJSONSync } from 'fs-extra';
import { join } from 'path';
import { BuildResult } from './manager/build-result';
import { TaskManager } from './task-config';
import { BuildStageTask } from './stage-task-manager';
import { workerManager } from '../worker-pools/sub-process-manager';
import { BundleManager } from './asset-handler/bundle';
import { BuildTaskCore } from './task-core';
import { getBuildPath, getServerUrl } from '../../share/utils';
import { checkScenes, resolveBuildStartScene } from '../../share/common-options-validator';
import { registerBuildPath } from '../../build.middleware';
import builderConfig from '../../share/builder-config';
import { cloneDeep } from 'lodash';
import { BuildTemplate } from './manager/build-template';
import { newConsole } from '../../../base/console';
import { IInternalBuildOptions, IBuildHooksInfo, IBuildTask, IBuildOptionBase, ISubTaskBuildOutput } from '../../@types/protected';
import { assetDBManager } from '../../../assets';
import { pluginManager } from '../../manager/plugin';
import { checkBuildCommonOptionsByKey } from '../../share/common-options-validator';
import utils from '../../../base/utils';

/**
 * 产出文件的构建任务。整理参数、初始化分包、生成 settings 这些和预览共用的步骤在 BuildTaskCore 里
 */
export class BuildTask extends BuildTaskCore {
    declare public buildTemplate: BuildTemplate;

    // 对外部插件提供的构建结果
    public buildResult?: BuildResult;

    public taskManager: TaskManager;

    // 是否为命令行构建
    static isCommandBuild = false;

    private currentStageTask?: BuildStageTask;
    private currentSubTask?: BuildTask;
    private subTaskBuildOptions: Record<string, IInternalBuildOptions> = {};

    // 执行整个构建流程的顺序流程
    public pipeline: (string | Function | IBuildTask[])[] = [];

    constructor(id: string, options: IBuildOptionBase) {
        super(id, cloneDeep(options));
        this.taskManager = new TaskManager();
        this.taskManager.activeTask('dataTasks');
        this.taskManager.activeTask('settingTasks');
        this.taskManager.activeTask('buildTasks');
        this.taskManager.activeTask('md5Tasks');
        this.taskManager.activeTask('postprocessTasks');

        if (options.preview || options.buildMode === 'bundle') {
            return;
        }
        this.result.addListener('updateProcess', (message: string) => {
            this.updateProcess(message);
        });
        this.taskManager.activeTask('buildTasks');
        this.options.md5Cache && (this.taskManager.activeTask('md5Tasks'));
        this.taskManager.activeTask('postprocessTasks');
        this.buildResult = new BuildResult(this);
        const buildUnitCount = 1 + (this.options.subTaskPlatforms?.length || 0);
        if (this.options.nextStages?.length || buildUnitCount > 1) {
            // 当存在阶段性任务时，构建主流程的权重降级
            this.mainTaskWeight = 1 / (buildUnitCount + (this.options.nextStages?.length || 0));
        }
        this.hookWeight = this.mainTaskWeight * this.taskManager.taskWeight;
        this.buildTemplate = new BuildTemplate(this.options.platform, this.options.taskName, pluginManager.getBuildTemplateConfig(this.options.platform));

        // TODO
        // this.pipeline = [
        //     this.hookMap.onBeforeBuild,
        //     this.lockAssetDB,
        //     this.hookMap.onBeforeInit,
        //     this.init,
        //     this.hookMap.onAfterInit,
        //     this.initBundleManager,
        //     this.dataTasks,
        //     this.buildTasks,
        //     this.hookMap.onAfterBuildAssets,
        //     this.md5Tasks,
        //     this.settingTasks,
        //     this.hookMap.onBeforeCompressSettings,
        //     this.postprocessTasks,
        //     this.hookMap.onAfterCompressSettings,
        //     this.hookMap.onAfterBuild,
        // ];
    }

    public get stage() {
        if (!this.currentStageTask) {
            return 'build';
        }
        return this.currentStageTask.name;
    }

    /**
     * 执行具体的构建任务
     */
    public async run() {
        const options = this.options;
        const bundleOnly = options.buildMode === 'bundle' || options.buildBundleOnly;
        // A saved task may bypass plugin option validation (skipCheck).
        if (!options.preview && !bundleOnly) {
            if (options.scenes?.length) {
                const checked = checkScenes(options.scenes, options.bundleConfigs);
                if (checked instanceof Error) throw checked;
            }
            if (options.startScene) {
                const start = resolveBuildStartScene(options.startScene, options.scenes);
                if (start instanceof Error) throw start;
                if (start !== options.startScene) options.startScene = start;
            }
        }
        const gate = options.preview || options.parentTaskId ? undefined : await runTsceneBuildGate(
            bundleOnly
                ? { bundleOnly: true, bundleRoots: resolveConfiguredBundleRoots(options.bundleConfigs) }
                : { startScene: options.startScene, scenes: options.scenes },
        );
        try {
            return await this.withHookLifecycle(() => this.runTask());
        } finally {
            gate?.releaseOverlay();
        }
    }

    private async runTask() {
        const restoreLogSink = newConsole.createLogSinkRestorer();
        let failed = false;
        const { dir } = this.result.paths;
        if (!dir) {
            console.error('No output path can be built.');
            return false;
        }

        try {
            if (this.options.buildMode === 'bundle') {
                await this.buildBundleOnly();
                return true;
            }
            await ensureDir(this.result.paths.dir);
            // 允许插件在 onBeforeBuild 内修改 useCache
            await this.runPluginTask(TaskManager.pluginTasks.onBeforeBuild);
            if (!this.options.useCache) {
                // 固定清理工程的时机，请勿改动以免造成不必要的插件兼容问题
                emptyDirSync(this.result.paths.dir);
            }
            await this.lockAssetDB();
            await this.runPluginTask(TaskManager.pluginTasks.onBeforeInit);
            await this.init();
            await this.runPluginTask(TaskManager.pluginTasks.onAfterInit);

            await this.initBundleManager();

            await this.bundleManager.runPluginTask(this.bundleManager.hookMap.onBeforeBundleDataTask);
            // 开始执行预制任务
            await this.runBuildTask(TaskManager.getBuildTask('dataTasks'), this.taskManager.taskWeight);
            await this.bundleManager.runPluginTask(this.bundleManager.hookMap.onAfterBundleDataTask);

            await this.runPluginTask(TaskManager.pluginTasks.onBeforeBuildAssets);
            await this.bundleManager.runPluginTask(this.bundleManager.hookMap.onBeforeBundleBuildTask);
            // 开始执行构建任务
            await this.runBuildTask(TaskManager.getBuildTask('buildTasks'), this.taskManager.taskWeight);
            await this.bundleManager.runPluginTask(this.bundleManager.hookMap.onAfterBundleBuildTask);
            await this.runPluginTask(TaskManager.pluginTasks.onAfterBuildAssets);

            await this.runBuildTask(TaskManager.getBuildTask('settingTasks'), this.taskManager.taskWeight);
            await this.runPluginTask(TaskManager.pluginTasks.onBeforeCompressSettings);
            await this.runBuildTask(TaskManager.getBuildTask('postprocessTasks'), this.taskManager.taskWeight);
            await this.runPluginTask(TaskManager.pluginTasks.onAfterCompressSettings);
            await this.runPluginTask(TaskManager.pluginTasks.onBeforeCopyBuildTemplate);
            // 拷贝自定义模板
            await this.buildTemplate!.copyTo(this.result.paths.output);
            await this.runPluginTask(TaskManager.pluginTasks.onAfterCopyBuildTemplate);
            // MD5 处理
            this.options.md5Cache && (await this.runBuildTask(TaskManager.getBuildTask('md5Tasks'), this.taskManager.taskWeight));
            // 构建进程结束之前
            await this.runPluginTask(TaskManager.pluginTasks.onAfterBuild);
            await this.postBuild();
            if(this.options.subTaskPlatforms) await this.runSubTaskBuilds();
            if (this.error) {
                failed = true;
                return false;
            }
            this.options.nextStages && (await this.handleBuildStageTask(this.options.nextStages));
            if (this.error) {
                failed = true;
                return false;
            }
            return true;
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            this.stopProgressHeartbeat();
            if (failed || this.error) {
                newConsole.stopRecord();
            } else {
                restoreLogSink();
            }
        }
    }

    /**
     * 仅构建 Bundle 流程
     */
    public async buildBundleOnly() {
        const settingTasks = this.taskManager.activeCustomTask('settingTasks', [
            'setting-task/cache',
            'setting-task/asset',
            'setting-task/script',
        ]);
        await this.lockAssetDB();
        // 走构建任务的仅 Bundle 构建模式也需要执行 init 前后钩子，因为此时需要保障包完整
        // 不执行一些选项的修改可能没有同步到
        await this.runPluginTask(TaskManager.pluginTasks.onBeforeInit);
        await this.init();
        await this.runPluginTask(TaskManager.pluginTasks.onAfterInit);
        this.bundleManager = await BundleManager.create(this.options, this);
        this.bundleManager.options.dest = this.result.paths.assets;
        this.bundleManager.destDir = this.result.paths.assets;
        this.bundleManager.updateProcess = (message, progress: number) => {
            this.updateProcess(message, progress - this.bundleManager.progress);
        };
        await this.bundleManager.run();
        await this.runBuildTask(settingTasks, this.taskManager.taskWeight);
        const bundles = this.bundleManager.bundles.filter((bundle) => bundle.output).sort((a, b) => a.name.localeCompare(b.name));
        if (this.options.md5Cache) {
            for (const bundle of bundles) {
                this.result.settings.assets.bundleVers[bundle.name] = bundle.version;
            }
        }
        // 生成 settings.json
        const content = JSON.stringify(this.result.settings, null, this.options.debug ? 4 : 0);
        outputFileSync(this.result.paths.settings, content, 'utf8');
        await this.unLockAssetDB();
    }

    private async postBuild() {

        this.unLockAssetDB();

        if (this.options.generateCompileConfig || this.options.subTaskPlatforms?.length) {
            // 保存当前的 options 到实际包内，作为后续编译参数也为将来制作仅构建引擎等等处理做备份
            outputJSONSync(this.result.paths.compileConfig, this.getCompileConfigOptions());
        }
        // 统计流程放在最后，避免出错时干扰其他流程
        // 追踪构建时长，统计构建错误，发送统计消息
        const totalTime = await newConsole.trackTimeEnd('builder:build-project-total', { output: true });
        console.debug(`build task(${this.options.taskName}) in ${totalTime}!`);
    }

    private async runSubTaskBuilds() {
        const subTaskPlatforms = this.options.subTaskPlatforms || [];
        if (!subTaskPlatforms.length || this.options.parentTaskId) {
            return;
        }

        this.options.childTaskIds = [];
        this.options.subTaskBuildOutputs = {};
        this.buildExitRes.custom.subTasks = {
            platforms: subTaskPlatforms,
            outputs: {},
        };

        for (const platform of subTaskPlatforms) {
            const childOptions = await this.createSubTaskOptions(platform);
            this.options.childTaskIds.push(childOptions.taskId!);
            const childTask = new BuildTask(childOptions.taskId!, childOptions);
            this.currentSubTask = childTask;
            let lastProgress = 0;
            childTask.on('update', (message: string, progress: number) => {
                const increment = Math.max(progress - lastProgress, 0) * this.mainTaskWeight;
                lastProgress = Math.max(lastProgress, progress);
                this.updateProcess(`[sub-build:${platform}] ${message}`, increment);
            });

            console.log(`[sub-build:${platform}] start`);
            const success = await childTask.run();
            if (!success || childTask.error) {
                this.error = childTask.error || new Error(`Sub platform ${platform} build failed`);
                this.currentSubTask = undefined;
                return;
            }
            if (lastProgress < 1) {
                this.updateProcess(`[sub-build:${platform}] complete`, (1 - lastProgress) * this.mainTaskWeight, 'success');
            }

            const output: ISubTaskBuildOutput = {
                platform,
                dest: childTask.result.paths.dir,
                buildPath: childOptions.buildPath,
                outputName: childOptions.outputName,
                taskId: childOptions.taskId,
                parentTaskId: this.options.taskId,
                logDest: childOptions.logDest,
            };
            this.options.subTaskBuildOutputs[platform] = output;
            this.syncSubTaskPackageOptions(platform, childTask);
            this.subTaskBuildOptions[platform] = childTask.options;
            this.buildExitRes.custom.subTasks.outputs[platform] = {
                ...output,
                custom: childTask.buildExitRes.custom,
            };
            console.log(`[sub-build:${platform}] success`);
        }
        this.currentSubTask = undefined;
        outputJSONSync(this.result.paths.compileConfig, this.getCompileConfigOptions());
    }

    private syncSubTaskPackageOptions(platform: string, childTask: BuildTask) {
        const childCompileOptions = childTask.result.compileOptions || childTask.options;
        const childPackageOptions = childCompileOptions.packages?.[platform];
        if (!childPackageOptions) {
            return;
        }
        const clonedPackageOptions = JSON.parse(JSON.stringify(childPackageOptions));
        this.options.packages = this.options.packages || {};
        this.options.packages[platform] = clonedPackageOptions;

        if (this.result.compileOptions) {
            this.result.compileOptions.packages = this.result.compileOptions.packages || {};
            this.result.compileOptions.packages[platform] = JSON.parse(JSON.stringify(childPackageOptions));
        }
    }

    private async createSubTaskOptions(platform: string): Promise<IInternalBuildOptions> {
        const childOptions = JSON.parse(JSON.stringify(this.options));
        childOptions.platform = platform;
        childOptions.outputName = platform;
        childOptions.buildPath = this.result.paths.dir;
        childOptions.taskName = `${this.options.taskName || this.options.platform}-${platform}`;
        childOptions.taskId = `${this.options.taskId}:${platform}`;
        childOptions.parentTaskId = this.options.taskId;
        childOptions.generateCompileConfig = true;
        childOptions.subTaskPlatforms = undefined;
        childOptions.subTaskBuildOutputs = undefined;
        childOptions.childTaskIds = undefined;
        childOptions.nextStages = undefined;
        childOptions.buildStageGroup = undefined;
        childOptions.packages = {
            [platform]: this.options.packages?.[platform] || {},
        };
        const checkedOptions = await pluginManager.checkOptions(childOptions as any);
        if (!checkedOptions) {
            throw new Error(`Check sub platform ${platform} build options failed`);
        }
        checkedOptions.taskId = childOptions.taskId;
        checkedOptions.taskName = childOptions.taskName;
        checkedOptions.logDest = childOptions.logDest;
        checkedOptions.parentTaskId = this.options.taskId;
        (checkedOptions as IInternalBuildOptions).generateCompileConfig = true;
        checkedOptions.subTaskPlatforms = undefined;
        checkedOptions.subTaskBuildOutputs = undefined;
        checkedOptions.childTaskIds = undefined;
        checkedOptions.nextStages = undefined;
        (checkedOptions as any).buildStageGroup = undefined;
        return checkedOptions as IInternalBuildOptions;
    }

    private getCompileConfigOptions() {
        const compileOptions = this.result.compileOptions || this.options;
        if (this.options.parentTaskId) {
            compileOptions.parentTaskId = this.options.parentTaskId;
        }
        if (this.options.childTaskIds) {
            compileOptions.childTaskIds = this.options.childTaskIds;
        }
        if (this.options.subTaskPlatforms) {
            compileOptions.subTaskPlatforms = this.options.subTaskPlatforms;
        }
        if (this.options.subTaskBuildOutputs) {
            compileOptions.subTaskBuildOutputs = this.options.subTaskBuildOutputs;
        }
        return compileOptions;
    }

    private async handleBuildStageTask(stages: string[]) {
        const stageWeight = 1 - this.mainTaskWeight;
        const stagePlatforms = this.getStagePlatforms();
        if (stagePlatforms.length > 1) {
            const unitStageWeight = stageWeight / (stages.length * stagePlatforms.length);
            for (const taskName of stages) {
                for (const stagePlatform of stagePlatforms) {
                    await this.runStageForPlatform(taskName, stagePlatform, unitStageWeight);
                    if (this.error) {
                        return;
                    }
                }
            }
            return;
        }
        for (const taskName of stages) {
            const stageConfig = pluginManager.getBuildStageWithHookTasks(this.options.platform, taskName);
            if (!stageConfig) {
                this.updateProcess(`No stage task: ${taskName} in platform ${this.options.platform}, please check your build options`, stageWeight);
                continue;
            }
            // HACK 目前原生平台钩子函数修改了 result.paths.dir 因而构建路径需要自行重新拼接
            const root = getBuildPath(this.options);
            const buildStageTask = new BuildStageTask(this.id, {
                ...stageConfig,
                hooksInfo: this.hooksInfo,
                root,
                buildTaskOptions: this.options,
                progressHeartbeat: false,
            });
            buildStageTask.buildExitRes.custom = {
                ...this.buildExitRes.custom,
            };
            this.currentStageTask = buildStageTask;
            buildStageTask.on('update', (message: string, increment: number) => {
                this.updateProcess(message, increment * stageWeight);
            });
            await buildStageTask.run();
            if (this.error) {
                await this.onError(this.error);
                return;
            } else if (buildStageTask.error) {
                this.error = buildStageTask.error;
                return;
            }
            this.buildExitRes.custom = {
                ...this.buildExitRes.custom,
                ...buildStageTask.buildExitRes.custom,
            };
        }
    }

    private getStagePlatforms() {
        return [
            {
                platform: String(this.options.platform),
                root: getBuildPath(this.options),
                buildTaskOptions: this.options,
                hooksInfo: this.hooksInfo,
                required: true,
            },
            ...(this.options.subTaskPlatforms || []).map((platform) => {
                const output = this.options.subTaskBuildOutputs?.[platform];
                return {
                    platform,
                    root: output?.dest || '',
                    buildTaskOptions: this.createChildStageOptions(platform, output),
                    hooksInfo: pluginManager.getHooksInfo(platform),
                    required: false,
                };
            }),
        ];
    }

    private createChildStageOptions(platform: string, output?: ISubTaskBuildOutput): IInternalBuildOptions {
        if (this.subTaskBuildOptions[platform]) {
            return JSON.parse(JSON.stringify(this.subTaskBuildOptions[platform]));
        }
        const options = JSON.parse(JSON.stringify(this.options));
        options.platform = platform;
        options.outputName = output?.outputName || platform;
        options.buildPath = output?.buildPath || this.result.paths.dir;
        options.taskId = output?.taskId || `${this.options.taskId}:${platform}`;
        options.parentTaskId = this.options.taskId;
        options.subTaskPlatforms = undefined;
        options.subTaskBuildOutputs = undefined;
        options.childTaskIds = undefined;
        options.nextStages = undefined;
        options.buildStageGroup = undefined;
        options.packages = {
            [platform]: this.options.packages?.[platform] || {},
        };
        return options;
    }

    private async runStageForPlatform(taskName: string, stagePlatform: {
        platform: string;
        root: string;
        buildTaskOptions: IInternalBuildOptions;
        hooksInfo: IBuildHooksInfo;
        required: boolean;
    }, stageWeight: number) {
        const stageConfig = pluginManager.getBuildStageWithHookTasks(stagePlatform.platform, taskName);
        if (!stageConfig) {
            this.updateProcess(`No stage task: ${taskName} in platform ${stagePlatform.platform}, skip`, 0);
            return;
        }
        if (!stagePlatform.root) {
            this.error = new Error(`Missing build output for stage platform ${stagePlatform.platform}`);
            return;
        }
        const buildStageTask = new BuildStageTask(this.id, {
            ...stageConfig,
            hooksInfo: stagePlatform.hooksInfo,
            root: stagePlatform.root,
            buildTaskOptions: stagePlatform.buildTaskOptions,
            progressHeartbeat: false,
        });
        buildStageTask.buildExitRes.custom = {
            ...this.buildExitRes.custom,
        };
        this.currentStageTask = buildStageTask;
        buildStageTask.on('update', (message: string, increment: number) => {
            this.updateProcess(`[${stagePlatform.platform}] ${message}`, increment * stageWeight);
        });
        await buildStageTask.run();
        if (this.error) {
            await this.onError(this.error);
            return;
        } else if (buildStageTask.error) {
            this.error = buildStageTask.error;
            return;
        }
        this.buildExitRes.custom = {
            ...this.buildExitRes.custom,
            ...buildStageTask.buildExitRes.custom,
        };
    }

    public break(reason: string) {
        workerManager.killRunningChilds();
        this.unLockAssetDB();
        this.bundleManager && this.bundleManager.break(reason);
        if (this.currentStageTask) {
            // 这里不需要等待，break 触发一下即可，后续有抛异常会被正常捕获
            this.currentStageTask.break(reason);
        }
        if (this.currentSubTask) {
            this.currentSubTask.break(reason);
        }

        this.onError(new Error(`Build task ${this.options.taskName || this.options.outputName} is break!`), false);
    }

    public async lockAssetDB() {
        // TODO 所有类似的新流程，都应该走统一的 runBuildTask 处理，否则可能无法中断
        this.updateProcess('Start lock asset db...');
        await assetDBManager.pause('build');
    }

    public unLockAssetDB() {
        assetDBManager.resume();
    }

    /**
     * 在共用参数之后，补上只有构建才用的参数
     */
    protected async initOptions() {
        await super.initOptions();
        if (this.options.preview) {
            return;
        }
        if (this.options.useBuiltinServer) {
            const rawPath = utils.Path.resolveToRaw(this.result.paths.dir);
            const outputName = this.options.outputName;
            if (!outputName || /[/\\]/.test(outputName) || outputName === '.' || outputName === '..'
                || rawPath !== join(builderConfig.projectRoot, 'build', outputName)) {
                throw new Error('useBuiltinServer requires the output directory <project>/build/<outputName>');
            }
            const { serverService } = await import('../../../../server/server');
            if (!serverService.isRunning) {
                throw new Error('useBuiltinServer requires a persistent host started with Launcher.startup(); one-shot builds cannot serve resources');
            }
            // Bundle-only builds do not create the output before initOptions.
            await ensureDir(rawPath);
            registerBuildPath(this.options.platform, outputName, rawPath);
            const server = await getServerUrl(rawPath);
            const checked = await checkBuildCommonOptionsByKey('server', server, { ...this.options, useBuiltinServer: false });
            if (checked && !checked.valid) throw new Error(checked.message || 'Invalid built-in resource URL');
            this.options.server = server;
        }
        const resolution = this.options.resolution;
        this.options.appTemplateData = {
            debugMode: this.options.debug,
            renderMode: false, // !!options.renderMode,
            showFPS: this.options.debug,
            resolution,
            md5Cache: this.options.md5Cache,
            cocosTemplate: '',
        };
        this.options.buildEngineParam = {
            entry: this.options.engineInfo.typescript.path,
            debug: this.options.debug,
            mangleProperties: this.options.mangleProperties,
            inlineEnum: this.options.inlineEnum,
            sourceMaps: this.options.sourceMaps,
            includeModules: this.options.includeModules,
            engineVersion: this.options.engineInfo.version,
            // 参与影响引擎复用规则的参数 key
            md5Map: [],
            engineName: 'cocos-js',
            output: join(this.result.paths.dir, 'cocos-js'),
            platformType: this.options.platformType,
            useCache: this.options.useCacheConfig?.engine === false ? false : true,
            nativeCodeBundleMode: this.options.nativeCodeBundleMode,
            wasmCompressionMode: this.options.wasmCompressionMode,
        };

        this.options.buildScriptParam = {
            experimentalEraseModules: this.options.experimentalEraseModules,
            outputName: 'project',
            flags: {
                DEBUG: !!this.options.debug,
                ...this.options.flags,
            },
            polyfills: this.options.polyfills,
            hotModuleReload: false,
            platform: this.options.platformType,
            commonDir: '',
            bundleCommonChunk: this.options.bundleCommonChunk ?? false,
            targets: this.options.buildScriptTargets,
        };

        if (this.options.polyfills) {
            this.options.polyfills.targets = this.options.buildScriptTargets;
        } else {
            this.options.polyfills = {
                targets: this.options.buildScriptTargets,
            };
        }

        this.options.assetSerializeOptions = {
            'cc.EffectAsset': {
                glsl1: this.options.includeModules.includes('gfx-webgl'),
                glsl3: this.options.includeModules.includes('gfx-webgl2'),
                glsl4: false,
            },
        };

        this.buildExitRes.dest = this.result.paths.dir;
    }

    async handleHook(func: Function, internal: boolean, ...args: any[]) {
        if (internal) {
            await func.call(this, this.options, this.result, this.cache, ...args);
        } else {
            await func(this.result.rawOptions, this.buildResult, ...args);
        }
    }

    /** Keep the base once-guard for plugin onError; run build cleanup only once. */
    protected async afterErrorHook(): Promise<void> {
        try {
            await this.postBuild();
        } catch (error) {
            console.debug(error);
        }
    }
}
