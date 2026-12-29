import type { BuildInitializationOptions, BuildRegistration } from './registration';
import { readJSONSync } from 'fs-extra';
import i18n from '../base/i18n';
import { isSinglePlatformUpload } from './share/upload-options';
import { BuildExitCode, BuildStageProgressCallback, IBuildCommandOption, IBuildResultData, IBuildStageOptions, IBuildTaskOption, IBundleBuildOptions, Platform } from './@types/private';
import { pluginManager } from './manager/plugin';
import { holdPlatformAccessToken } from './manager/platform-token';
import { formatMSTime } from './share/utils';
import { newConsole } from '../base/console';
import { basename, extname, isAbsolute, join } from 'path';
import builderConfig from './share/builder-config';
import { BuildConfiguration } from './@types/config-export';
import utils from '../base/utils';
import { middlewareService } from '../../server/middleware/core';
import BuildMiddleware from './build.middleware';
import { BuildGlobalInfo } from './share/global';
import { initBuildCore } from './core';
import { ensureEnginePlatform } from '../engine/parts';
import { takeBuildObserver } from '../base/build-observer';
import type { IBuildStageItem } from './@types/protected';
import type { BuildStageTask } from './worker/builder/stage-task-manager';
export { clearCache } from './cache';
export type { BuildCacheScope, ClearCacheOptions, ClearCacheResult } from './cache';
// 预览也要用的两个接口实现在 core 里，这里照原样导出
export { getPreviewSettings, queryDefaultBuildConfigByPlatform } from './core';

/** 提供 /build/<平台>/<输出名>/… 的访问路由，run 阶段用它打开构建产物 */
export function registerBuildMiddleware() {
    middlewareService.register('Build', BuildMiddleware);
}

export function init(platform?: string[]): Promise<void>;
export function init(platform?: string[] | BuildInitializationOptions): Promise<void>;
export async function init(platform?: string[] | BuildInitializationOptions) {
    if (platform && !Array.isArray(platform) && platform.discovery !== 'external') {
        throw new Error('Unsupported build discovery mode.');
    }
    if (platform && !Array.isArray(platform)) {
        // external: only init config + middleware, no filesystem discovery
        pluginManager.useExternalDiscovery();
        await builderConfig.init();
        registerBuildMiddleware();
        return;
    }
    await initBuildCore(platform);
    registerBuildMiddleware();
}

/** Register one prepared platform or extension; no filesystem discovery is performed. */
export async function register(input: BuildRegistration): Promise<void> {
    await pluginManager.registerContribution(input);
}

function getBuilderLogRoot() {
    const projectTempDir = builderConfig.projectTempDir;
    return basename(projectTempDir) === 'builder' ? projectTempDir : join(projectTempDir, 'builder');
}

// Log filename: {platform}-{action}-{timestamp}.log
// e.g. google-play-build-1234567890.log, google-play-make-1234567890.log, google-play-bundle-build-1234567890.log
function normalizeBuildLogDest(logDest: string | undefined, taskName: string, platform?: string) {
    const sanitize = (s: string) => s.replace(/[\\/:*?"<>|]/g, '_');
    const sanitizedTask = sanitize(taskName);
    const sanitizedPlatform = platform ? sanitize(platform) : undefined;
    const label = platform === taskName ? 'build' : sanitizedTask;
    const parts = sanitizedPlatform ? [sanitizedPlatform, label, `${Date.now()}`] : [sanitizedTask, `${Date.now()}`];
    const fallback = join(getBuilderLogRoot(), 'log', `${parts.join('-')}.log`);
    let resolvedLogDest = logDest ? utils.Path.resolveToRaw(logDest) : fallback;
    if (!isAbsolute(resolvedLogDest)) {
        resolvedLogDest = join(builderConfig.projectRoot, resolvedLogDest);
    }
    return extname(resolvedLogDest).toLowerCase() === '.log' ? resolvedLogDest : `${resolvedLogDest}.log`;
}

function ensureBuildLogSink(options: { logDest?: string; taskName?: string; platform?: string }, fallbackTaskName: string, logDest?: string) {
    const taskName = options.taskName || fallbackTaskName;
    options.taskName = taskName;
    options.logDest = normalizeBuildLogDest(logDest || options.logDest, taskName, options.platform);
    newConsole.record(options.logDest);
    return options.logDest;
}

/** 一个平台的任务跑的时候拿住的东西 */
interface PlatformHold {
    /** 在里面跑任务：任务自己再起的子平台、后续阶段都算在这一次授权里，不再向服务端领密钥 */
    run<T>(task: () => Promise<T>): Promise<T>;
    /** 任务结束时（不论成败）放手 */
    release(): void;
}

/**
 * 一个平台的任务开始跑时拿住两样东西：
 * 加密发布的平台包的密钥（任务跑完之前留在它手里，这期间不再向服务端领），和 openpaas 平台干活用的令牌。
 * 两样出自同一次授权：密钥是用哪个令牌领的，平台干活用的就是哪个令牌。
 * 这个平台有别的任务正在跑时，在这里等它跑完。
 */
async function holdPlatform(platform: string, packageOptions: Record<string, unknown> | undefined): Promise<PlatformHold> {
    const key = await pluginManager.usePlatformKey(platform);
    try {
        const releaseAccessToken = holdPlatformAccessToken(platform, packageOptions, { authorized: key?.signIn });
        return {
            run: (task) => key ? key.run(task) : task(),
            release: () => {
                releaseAccessToken();
                key?.release();
            },
        };
    } catch (error) {
        key?.release();
        throw error;
    }
}

/**
 * 让任务从 run 开始到结束（不论成败）拿住平台的密钥和令牌。给创建任务后自己调 run 的调用方（SDK）。
 * 平台的选项在 run 的时候向任务要（packageOptions）：任务自己留着的那一份才是它的钩子用的。
 * BuildTask 存的是选项的拷贝，调用方之后拿原来那个对象去配下一次构建，改的不是这个任务的选项
 */
function heldWhileRunning<T extends { run(): Promise<unknown> }>(task: T, platform: string, packageOptions: () => Record<string, unknown> | undefined): T {
    const run = task.run.bind(task);
    task.run = (async () => {
        const hold = await holdPlatform(platform, packageOptions());
        try {
            return await hold.run(run);
        } finally {
            hold.release();
        }
    }) as T['run'];
    return task;
}

export async function createBuildTask<P extends Platform>(platform: P, options?: IBuildCommandOption) {
    // 不经过命令入口的调用（比如 MCP 的 builder-build）：按组件下载的 CLI 里这个平台的组件可能还没装、没注册
    await pluginManager.ensurePlatform(platform);
    // 构建这个平台要读的引擎分包还没装的话，先装上。
    // 放在创建任务这一处：build() 和直接拿任务自己跑的调用方（SDK）走的是同一个检查
    await ensureEnginePlatform(platform);
    if (!options) {
        options = await pluginManager.getOptionsByPlatform(platform);
    }
    options.platform = platform;
    options.taskId = options.taskId || String(new Date().getTime());
    options.taskName = options.taskName || platform;
    ensureBuildLogSink(options, platform);

    // 不支持的构建平台不执行构建
    if (!pluginManager.checkPlatform(platform)) {
        throw new Error(`Unsupported platform ${platform} for build command!`);
    }
    // @ts-ignore
    let realOptions: IBuildTaskOption<any> = options;
    if (!options.skipCheck) {
        // 校验插件选项
        // @ts-ignore
        const rightOptions = await pluginManager.checkOptions(options);
        if (!rightOptions) {
            throw new Error(i18n.t('builder.error.check_options_failed'));
        }
        realOptions = rightOptions;
    }

    realOptions.logDest = options.logDest;

    const { BuildTask } = await import('./worker/builder');
    // 这个平台的插件要用的访问令牌（见 platform-token.ts）：任务运行期间拿着，结束时收回。
    // 包在创建任务这一处，理由同上面的引擎分包：build() 和自己拿任务去跑的调用方走的是同一条路
    const task = new BuildTask(options.taskId, realOptions);
    return heldWhileRunning(task, platform, () => task.options.packages?.[platform]);
}

function formatBuildPlatformLabel(platform: string): string {
    const name = pluginManager.platformConfig[platform]?.name;
    return name && name !== platform ? `${name} (${platform})` : platform;
}

export async function build<P extends Platform>(platform: P, options?: IBuildCommandOption): Promise<IBuildResultData> {
    const startTime = Date.now();
    let buildSuccess = true;
    const restoreLogSink = newConsole.createLogSinkRestorer();

    const platformLabel = formatBuildPlatformLabel(platform);
    // 显示构建开始信息
    try {
        const beforeRun = takeBuildObserver(options);
        const builder = await createBuildTask(platform, options);
        // The task owns the validated, merged options. Observe them once, after
        // platform preparation and before any build steps can write output.
        if (beforeRun) {
            const dirname = builder.buildTemplate?.config?.dirname;
            if (dirname) await beforeRun(builder.options, dirname);
            else await beforeRun(builder.options);
        }
        newConsole.buildStart(platformLabel);

        // 监听构建进度
        builder.on('update', (message: string, progress: number) => {
            newConsole.progress(message, Math.round(progress * 100), 100);
        });

        await builder.run();
        buildSuccess = !builder.error;
        const duration = formatMSTime(Date.now() - startTime);
        if (!buildSuccess) {
            restoreLogSink();
        }
        newConsole.buildComplete(platformLabel, duration, buildSuccess);
        builder.buildExitRes.dest = utils.Path.resolveToUrl(builder.buildExitRes.dest, 'project');
        console.debug(JSON.stringify(builder.buildExitRes));
        return buildSuccess ? builder.buildExitRes : { code: BuildExitCode.BUILD_FAILED, reason: 'Build failed!' };
    } catch (error: any) {
        buildSuccess = false;
        const duration = formatMSTime(Date.now() - startTime);
        newConsole.error(error);
        newConsole.buildComplete(platformLabel, duration, false);
        // 如果错误对象包含 code 属性，使用该错误码（如 500）
        let errorCode = error?.code && typeof error.code === 'number' ? error.code as BuildExitCode : BuildExitCode.BUILD_FAILED;
        if (errorCode === BuildExitCode.BUILD_SUCCESS) {
            errorCode = BuildExitCode.BUILD_FAILED;
        }
        return { code: errorCode as Exclude<BuildExitCode, BuildExitCode.BUILD_SUCCESS>, reason: error?.message || String(error) };
    } finally {
        restoreLogSink();
    }
}

export async function createBundleBuildTask(bundleOptions: IBundleBuildOptions) {
    const { BundleManager } = await import('./worker/builder/asset-handler/bundle');
    const options = bundleOptions.buildTaskOptions;
    // 和 createBuildTask 一样：按组件下载的 CLI 里这个平台的组件可能还没装、没注册
    await pluginManager.ensurePlatform(options.platform);
    await ensureEnginePlatform(options.platform);
    // 单独构建 Bundle 也跑平台的钩子：和完整构建一样，从 run 开始到结束拿住平台的密钥和令牌。
    // 包在创建任务这一处：buildBundleOnly() 和自己拿任务去跑的调用方（SDK）走的是同一条路
    const platform = options.platform;
    const task = await BundleManager.create(options);
    return heldWhileRunning(task, platform, () => task.options.packages?.[platform]);
}

export async function buildBundleOnly(bundleOptions: IBundleBuildOptions): Promise<IBuildResultData> {
    const startTime = Date.now();
    const options = bundleOptions.buildTaskOptions;
    const tasksLabel = bundleOptions.taskName || 'bundle-build';
    const taskStartTime = Date.now();
    const restoreLogSink = newConsole.createLogSinkRestorer();

    try {
        bundleOptions.logDest = ensureBuildLogSink({ platform: options.platform }, tasksLabel, bundleOptions.logDest);
        newConsole.stage('BUNDLE', `${tasksLabel} (${options.platform}) starting...`);
        console.debug('Start build task, options:', options);
        newConsole.trackMemoryStart(`builder:build-bundle-total`);

        const builder = await createBundleBuildTask(bundleOptions);
        builder.on('update', (message: string, progress: number) => {
            newConsole.progress(`${options.platform}: ${message}`, Math.round(progress * 100), 100);
        });

        await builder.run();
        newConsole.trackMemoryEnd(`builder:build-bundle-total`);
        const totalDuration = formatMSTime(Date.now() - startTime);
        if (builder.error) {
            const errorMsg = typeof builder.error == 'object' ? (builder.error.stack || builder.error.message) : builder.error;
            newConsole.error(`${tasksLabel} (${options.platform}) failed: ${errorMsg}`);
            newConsole.taskComplete('Bundle Build', false, totalDuration);
            return { code: BuildExitCode.BUILD_FAILED, reason: errorMsg };
        } else {
            const duration = formatMSTime(Date.now() - taskStartTime);
            newConsole.taskComplete('Bundle Build', true, totalDuration);
            newConsole.success(`${tasksLabel} (${options.platform}) completed in ${duration}`);
            return builder.buildExitRes;
        }
    } catch (error: any) {
        const errMsg = `${tasksLabel} (${options.platform}) error: ${String(error)}`;
        newConsole.error(errMsg);
        const totalDuration = formatMSTime(Date.now() - startTime);
        newConsole.taskComplete('Bundle Build', false, totalDuration);
        return { code: BuildExitCode.BUILD_FAILED, reason: errMsg };
    } finally {
        restoreLogSink();
    }
}

export async function createBuildStageTask(taskId: string, stageName: string, options: IBuildStageOptions): Promise<BuildStageTask> {
    const platform = options.platform;
    const task = await createBuildStageTaskWithBuildOptions(taskId, stageName, options);
    return heldWhileRunning(task, platform, () => task.options.packages?.[platform]);
}

async function ensureStagePlatform(platform: string, stageName: string) {
    if (!(await pluginManager.ensurePlatform(platform))) {
        throw new Error(`Unsupported platform ${platform} for the ${stageName} stage: it is not registered, and no CLI component provides it.`);
    }
}

async function createBuildStageTaskWithBuildOptions(taskId: string, stageName: string, options: IBuildStageOptions, buildOptions?: IBuildTaskOption<any>) {
    options.dest = utils.Path.resolveToRaw(options.dest);
    // 阶段是平台插件注册的。按组件下载的 CLI 里这个平台的组件没装的话，下面查不到阶段，任务会被当成“平台没有这个阶段”跳过并报成功。
    // 所以先把平台备好。备不好（没注册，下载源也不提供）就报错：跳过只留给已经注册的平台上没有的阶段。
    await ensureStagePlatform(options.platform, stageName);
    const registered = pluginManager.getBuildStageWithHookTasks(options.platform, stageName);
    const preparedOptions = buildOptions ?? prepareBuildOptionsForStage(options, registered);
    // A stage the platform does not have is skipped when the task runs, and reads nothing from the engine.
    if (registered) {
        await ensureStageEngineParts(stageName, options.platform, preparedOptions);
    }
    const { BuildStageTask } = await import('./worker/builder/stage-task-manager');
    const stageConfig = registered || {
        name: stageName,
        hook: stageName,
    };

    return new BuildStageTask(taskId, {
        hooksInfo: pluginManager.getHooksInfo(options.platform),
        root: options.dest,
        buildTaskOptions: preparedOptions,
        ...stageConfig,
    });
}

function prepareBuildOptionsForStage(options: IBuildStageOptions, stage: IBuildStageItem | null): IBuildTaskOption<any> {
    const buildOptions = stage && stage.requiredBuildOptions !== false
        ? readBuildTaskOptions(options.dest)
        : { platform: options.platform, packages: {} } as IBuildTaskOption<any>;
    if (!buildOptions || typeof buildOptions !== 'object' || Array.isArray(buildOptions)) {
        throw new Error('Build options must be an object.');
    }
    if (stage?.hook === 'upload' && isSinglePlatformUpload(options.platform) && buildOptions.platform !== options.platform) {
        throw new Error('Build output platform does not match upload target ' + options.platform);
    }
    mergeBuildStageRuntimeOptions(buildOptions, options);
    return buildOptions;
}

function mergeBuildStageRuntimeOptions(buildOptions: IBuildTaskOption<any>, options: IBuildStageOptions) {
    buildOptions.platform = options.platform;
    (buildOptions as IBuildTaskOption<any> & { dest?: string }).dest = options.dest;
    if (options.logDest) {
        buildOptions.logDest = options.logDest;
    }

    if (!options.packages) {
        return;
    }
    buildOptions.packages = buildOptions.packages || {};
    for (const [platform, packageOptions] of Object.entries(options.packages)) {
        buildOptions.packages[platform] = {
            ...(buildOptions.packages[platform] || {}),
            ...packageOptions,
        };
    }
}

/**
 * 保存下来的构建配置里记的引擎目录。原生平台的 make 读的是 cocosParams.enginePath，
 * 旧的配置甚至没有 engineInfo（整个文件就是 cocosParams），这时候也要装对应引擎的分包。
 */
function savedBuildEnginePath(buildOptions: IBuildTaskOption<any>): string | undefined {
    const saved = buildOptions as { cocosParams?: { enginePath?: unknown }; cMakeConfig?: unknown; enginePath?: unknown };
    const candidates = [buildOptions.engineInfo?.typescript?.path, saved.cocosParams?.enginePath, saved.cMakeConfig ? saved.enginePath : undefined];
    return candidates.find((value): value is string => typeof value === 'string' && !!value);
}

/** Stages that only serve or ship an existing build do not need engine parts installed first. */
function stageNeedsEngineParts(stageName: string): boolean {
    return stageName !== 'run' && stageName !== 'upload' && stageName !== 'publish';
}

/**
 * Called where a stage task is created, so that executeBuildStageTask, each platform of a cascade, and callers that take
 * the task from createBuildStageTask all pass the same check. make/run stages use the engine path saved in
 * cocos.compile.config.json, which may differ from the current default selection: parts are installed for that engine.
 * Web `run` / `upload` / `publish` only serve or ship an existing build; they must not pull build-tools/source just
 * because the platform's build parts list includes them.
 */
async function ensureStageEngineParts(stageName: string, platform: string, buildOptions?: IBuildTaskOption<any>): Promise<void> {
    if (!stageNeedsEngineParts(stageName)) return;
    const savedEngine = buildOptions && savedBuildEnginePath(buildOptions);
    await ensureEnginePlatform(platform, savedEngine ? { enginePath: savedEngine } : undefined);
}

export async function executeBuildStageTask(taskId: string, stageName: string, options: IBuildStageOptions, onProgress?: BuildStageProgressCallback): Promise<IBuildResultData> {
    if (!options.taskName) {
        options.taskName = stageName;
    }

    const restoreLogSink = newConsole.createLogSinkRestorer();
    ensureBuildLogSink(options, options.taskName, options.logDest);
    let hold: PlatformHold | undefined;

    try {
        options.dest = utils.Path.resolveToRaw(options.dest);
        // Lazy platforms register their stage requirements when first loaded.
        await ensureStagePlatform(options.platform, stageName);
        const stage = pluginManager.getBuildStageWithHookTasks(options.platform, stageName);
        if (stageName === 'upload' && !stage) {
            throw new Error('The installed platform plugin does not support upload.');
        }
        const singleUpload = stageName === 'upload' && isSinglePlatformUpload(options.platform);
        const buildOptions = prepareBuildOptionsForStage(options, stage);
        if (stage?.requiredBuildOptions === false && options.subTaskPlatforms?.length) {
            buildOptions.subTaskPlatforms = options.subTaskPlatforms;
            buildOptions.subTaskBuildOutputs = options.subTaskBuildOutputs;
        }
        if (stageName === 'upload' && (options.platform === 'bytedance-mini-game' || options.platform === 'taobao-mini-game')) {
            const runtime = options.packages?.[options.platform];
            const target = buildOptions.packages?.[options.platform];
            if (target) {
                // Object spread skips runtime credentials. Never reuse credentials from a build.
                const keys = options.platform === 'taobao-mini-game' ? ['accessToken'] : ['email', 'password'];
                for (const key of keys) {
                    delete target[key];
                    if (runtime?.[key] !== undefined) {
                        Object.defineProperty(target, key, { value: runtime[key], enumerable: false });
                    }
                }
            }
        }
        // Held while the stage of this platform, and of the child platforms it cascades to, runs.
        hold = await holdPlatform(options.platform, buildOptions.packages?.[options.platform]);
        const result = await hold.run(() => !singleUpload && shouldCascadeBuildStage(options, buildOptions)
            ? executeBuildStageTaskCascade(taskId, stageName, options, buildOptions, onProgress, restoreLogSink)
            : executeSingleBuildStageTask(taskId, stageName, options, buildOptions, onProgress, restoreLogSink));
        if (result.code !== BuildExitCode.BUILD_SUCCESS) {
            restoreLogSink();
        }
        return result;
    } catch (error: any) {
        console.error(error);
        return { code: BuildExitCode.BUILD_FAILED, reason: error?.message || String(error) };
    } finally {
        hold?.release();
        restoreLogSink();
    }
}

function shouldCascadeBuildStage(options: IBuildStageOptions, buildOptions: IBuildTaskOption<any>) {
    return String(options.platform) === String(buildOptions.platform)
        && !buildOptions.parentTaskId
        && !!buildOptions.subTaskPlatforms?.length;
}

async function executeBuildStageTaskCascade(
    taskId: string,
    stageName: string,
    options: IBuildStageOptions,
    parentBuildOptions: IBuildTaskOption<any>,
    onProgress?: BuildStageProgressCallback,
    restoreLogSink?: () => void,
): Promise<IBuildResultData> {
    const targets = [{
        platform: String(options.platform),
        dest: options.dest,
        required: true,
    }, ...(parentBuildOptions.subTaskPlatforms || []).map((platform) => ({
        platform,
        dest: parentBuildOptions.subTaskBuildOutputs?.[platform]?.dest || '',
        required: false,
    }))];
    const stageResults: Record<string, unknown> = {};
    let parentResult: IBuildResultData | undefined;

    for (const target of targets) {
        if (!target.dest) {
            return failBuildStage(`Missing build output for stage platform ${target.platform}`);
        }
        const targetOptions: IBuildStageOptions = {
            ...options,
            platform: target.platform,
            dest: target.dest,
        };
        // Reuse the parent's options. Each child prepares its own options from its registered stage.
        const buildOptions = target.required ? parentBuildOptions : undefined;
        const result = await executeSingleBuildStageTask(taskId, stageName, targetOptions, buildOptions, onProgress, restoreLogSink);
        if (result.code !== BuildExitCode.BUILD_SUCCESS) {
            return result;
        }
        stageResults[target.platform] = result.custom;
        if (target.required) {
            parentResult = result;
        }
    }

    if (!parentResult || parentResult.code !== BuildExitCode.BUILD_SUCCESS) {
        return failBuildStage(`Build stage task ${stageName} did not run for ${options.platform}`);
    }
    parentResult.custom = {
        ...parentResult.custom,
        stageResults: {
            ...(parentResult.custom.stageResults || {}),
            [stageName]: stageResults,
        },
    };
    return parentResult;
}

function failBuildStage(reason: string): IBuildResultData {
    console.error(reason);
    return {
        code: BuildExitCode.BUILD_FAILED,
        reason,
    };
}

async function executeSingleBuildStageTask(
    taskId: string,
    stageName: string,
    options: IBuildStageOptions,
    buildOptions: IBuildTaskOption<any> | undefined,
    onProgress?: BuildStageProgressCallback,
    restoreLogSink?: () => void,
): Promise<IBuildResultData> {
    let buildStageTask: Awaited<ReturnType<typeof createBuildStageTask>> | undefined;
    try {
        buildStageTask = await createBuildStageTaskWithBuildOptions(taskId, stageName, options, buildOptions);
        if (onProgress) {
            buildStageTask.on('update', onProgress);
        }
        const stageConfig = pluginManager.getBuildStageWithHookTasks(options.platform, stageName);
        const stageLabel = stageConfig?.name || stageName;

        newConsole.trackMemoryStart(`builder:build-stage-total ${stageName}`);
        const buildSuccess = await buildStageTask.run();
        newConsole.trackMemoryEnd(`builder:build-stage-total ${stageName}`);

        if (!buildStageTask.error) {
            console.log(`[task:${stageLabel}]: success!`);
        } else {
            console.error(`${stageLabel} package ${options.dest} failed!`);
            console.log(`[task:${stageLabel}]: failed!`);
        }
        const dest = buildStageTask.buildExitRes.dest;
        buildStageTask.buildExitRes.dest = utils.Path.resolveToUrl(dest, 'project') || dest;
        console.log(JSON.stringify(buildStageTask.buildExitRes));
        return buildSuccess ? buildStageTask.buildExitRes : { code: BuildExitCode.BUILD_FAILED, reason: 'Build stage task failed!' };
    } catch (error: any) {
        console.error(error);
        return { code: BuildExitCode.BUILD_FAILED, reason: error?.message || String(error) };
    } finally {
        if (buildStageTask && onProgress) {
            buildStageTask.off('update', onProgress);
        }
        restoreLogSink?.();
    }
}

function readBuildTaskOptions(root: string): IBuildTaskOption<any> {
    const configFile = join(root, BuildGlobalInfo.buildOptionsFileName);
    return readJSONSync(configFile);
}

export function queryBuildConfig() {
    return builderConfig.getProject<BuildConfiguration>();
}

export function queryBundleConfig() {
    return pluginManager.queryBundleConfig();
}

export function queryTextureCompressConfig() {
    return pluginManager.queryTextureCompressConfig();
}

export function updatePlatformDisplayNames(names: Record<string, string>): void {
    pluginManager.updatePlatformDisplayNames(names);
}

export function queryPlatformConfig() {
    return pluginManager.queryPlatformConfig();
}

/** 一个已经注册的平台的构建配置界面描述。只读本机已经加载的配置，不去备平台；还没备好的平台用 queryPlatformBuildSchema */
export function getPlatformBuildSchema(platform: Platform | string) {
    return pluginManager.getPlatformBuildSchema(platform);
}

/**
 * 一个平台的构建配置界面描述，先把平台备好再读（SDK 的 getPlatformBuildSchema 走这里）。
 * 和查默认构建配置一样：按组件下载的 CLI 里这个平台的组件可能还没装；加密发布的平台包要先领到密钥才读得到配置，
 * 平台列表里标着 locked 的就是这种。备不好时报的是原因（比如领不到密钥），不是“没有这个平台的配置”。
 */
export async function queryPlatformBuildSchema(platform: Platform | string) {
    await pluginManager.ensurePlatform(String(platform));
    return pluginManager.getPlatformBuildSchema(platform);
}

export function refreshDisplayI18nFields() {
    return pluginManager.refreshDisplayI18nFields();
}

export async function createBuildTemplate(nameOrPlatform: string): Promise<void> {
    return pluginManager.createBuildTemplate(nameOrPlatform);
}

export function checkBuildOption(platform: string, key: string, value: unknown, options: IBuildTaskOption) {
    return pluginManager.checkBuildOption(platform, key, value, options);
}

export function checkBuildOptions(platform: string, options: IBuildTaskOption) {
    return pluginManager.checkBuildOptions(platform, options);
}

export async function queryAssetsInBundle(uuid: string, bundleFilterConfig?: import('./@types').BundleFilterConfig[]) {
    const { buildAssetLibrary } = await import('./worker/builder/manager/asset-library');
    return buildAssetLibrary.queryAssetsInBundle(uuid, bundleFilterConfig);
}

export function getRegisteredPlatforms() {
    return pluginManager.getRegisteredPlatforms();
}
