import { withStartupCode } from '../entry/startup-error';
import { join } from 'path';
import type { IBuildCommandOption, Platform } from './builder/@types/protected';
import type { ConvertProgressEvent } from './tscene/convert';
import type { PendingProjectFormatConversionResult } from './tscene/pending-conversion';
import utils from './base/utils';
import { newConsole } from './base/console';
import { startServer } from '../server';
import { GlobalConfig, GlobalPaths } from '../global';
import { ensureProjectOwnership, releaseProjectOwnership, ProjectBackendError, type ProjectBackendLease } from './project-backend/ownership';
import { IMPORT_PACKS } from './project-backend/runtime';
import { importPackModule, loadPack, packEngineParts, resolvePackOrder } from './packs';

/**
 * HTTP 服务启动之后再启动的包。
 * 场景要排在构建之后，因为服务器路由场景还没有做前缀约束匹配范围比较广
 */
const SERVICE_PACKS = ['builder-common', 'scene'];

const loadBuilder = () => importPackModule<typeof import('./builder')>('builder-common', 'core/builder');

/** Per-call hooks override the constructor defaults on the first import or startup. */
export interface LauncherConversionHooks {
    onConversionProgress?: (event: ConvertProgressEvent) => void;
    /** Awaited before Project.open and AssetDB startup. */
    onPendingConversionResult?: (outcome: PendingProjectFormatConversionResult) => void | Promise<void>;
}

/**
 * 启动器，主要用于整合各个模块的初始化和关闭流程
 * 默认支持几种启动方式：单独导入项目、单独启动项目、单独构建项目
 */
export default class Launcher {
    protected projectPath: string;

    private _init = false;
    private _import = false;
    private static active: Launcher | undefined;
    private ownership?: ProjectBackendLease;
    private importPromise?: Promise<void>;
    private startupPromise?: Promise<void>;
    private closePromise?: Promise<void>;
    private lastPendingConversionResult: PendingProjectFormatConversionResult | null = null;
    private projectOpened = false;
    private serverStarted = false;
    /** 已经开始启动的包，按启动顺序。启动中途失败的也在里面，关闭时一样要停 */
    private startedPacks: string[] = [];

    constructor(projectPath: string, private options: LauncherConversionHooks & { enginePath?: string } = {}) {
        this.projectPath = projectPath;
    }

    /** The conversion handled by this launch, or null if startup found no request or recovery artifacts. */
    get pendingConversionResult(): PendingProjectFormatConversionResult | null {
        return this.lastPendingConversionResult;
    }

    private async init(hooks: LauncherConversionHooks, launcherToken: symbol) {
        if (this._init) {
            return;
        }
        /**
         * 初始化一些基础模块信息
         */
        utils.Path.register('project', {
            label: '项目',
            path: this.projectPath,
        });
        const { configurationManager } = await import('./configuration');
        try {
            await configurationManager.initialize(this.projectPath);
        } catch (error) {
            throw withStartupCode(error, 'PROJECT_CONFIG_INVALID');
        }
        const { selectProjectEngine } = await import('./engine/selection');
        const selectedEngine = await selectProjectEngine(this.projectPath, this.options.enginePath);
        const { checkEngineCompatibility } = require('../../workflow/engine-compatibility');
        // 按分包下载的引擎，浏览器用的那份编辑器引擎要到启动预览和场景时才装，这里先不要求
        const { describeEngineParts } = await import('./engine/parts');
        checkEngineCompatibility(selectedEngine, GlobalPaths.workspace, describeEngineParts(selectedEngine.path).managed ? 'runtime' : 'web');

        // Only an explicit request can migrate assets. Project.open and the import packs must see the final format.
        const { consumePendingProjectFormatConversion } =
            await importPackModule<typeof import('../lib/tscene/tscene')>('tscene', 'lib/tscene/tscene');
        const options = {
            launcherToken,
            enginePath: selectedEngine.path,
            onProgress: hooks.onConversionProgress ?? this.options.onConversionProgress,
        };
        const result = await consumePendingProjectFormatConversion(this.projectPath, options);
        this.lastPendingConversionResult = result;
        if (result) {
            const { action, reason, message } = result.startup;
            const report = hooks.onPendingConversionResult ?? this.options.onPendingConversionResult;
            await report?.(result);
            // AssetDB could regenerate missing .meta files and invalidate journal recovery.
            if (action === 'block') {
                if (reason === 'project-converting') {
                    throw new ProjectBackendError('PROJECT_CONVERTING', message ?? 'Another scene format conversion is running on this project');
                }
                throw new ProjectBackendError('CONVERSION_RECOVERY_REQUIRED',
                    message ?? 'Recover the interrupted scene format conversion before opening the project');
            }
        }

        // 初始化项目信息
        this.ownership!.useProject('write', launcherToken);
        const { default: Project } = await import('./project');
        await Project.open(this.projectPath);
        this.projectOpened = true;
        this._init = true;
    }

    /** 按依赖顺序启动这些包，以及它们依赖的、还没启动的包 */
    private async startPacks(names: readonly string[], options: Record<string, Record<string, unknown>> = {}) {
        // 先把这些包要读的引擎分包装齐
        const { ensureEngineParts } = await import('./engine/parts');
        await ensureEngineParts(packEngineParts(names));
        for (const name of resolvePackOrder(names)) {
            if (this.startedPacks.includes(name)) continue;
            const pack = await loadPack(name);
            if (!pack?.start) continue;
            this.startedPacks.push(name);
            await pack.start({ projectPath: this.projectPath, options: options[name] ?? {} });
        }
    }

    /**
     * 导入资源
     */
    async import(options: LauncherConversionHooks = {}) {
        if (this.closePromise) throw new Error('Launcher is closed; create a new Launcher');
        return this.importPromise ??= this.importOwned(options);
    }

    private async importOwned(options: LauncherConversionHooks) {
        if (Launcher.active && Launcher.active !== this) throw new ProjectBackendError('PROCESS_PROJECT_CONFLICT', 'Another Launcher already owns this CLI process');
        Launcher.active = this;
        try {
            const launcherToken = Symbol('Launcher.init');
            this.ownership = await ensureProjectOwnership(this.projectPath, 'initialize', launcherToken);
            this.projectPath = this.ownership.descriptor.project;
            this.ownership.onShutdown(() => this.close());
            // Logging also writes project files, so initialize it only after ownership is acquired.
            newConsole.init(join(this.projectPath, 'temp', 'logs', 'cocos.log'), true);
            newConsole.record();
            await this.init(options, launcherToken);
            // 引擎、脚本、资源数据库
            await this.startPacks(IMPORT_PACKS);
            this._import = true;
        } catch (error) {
            if (this.ownership) await this.cleanup().catch(cleanupError => console.error('[Backend] Initialization cleanup failed; ownership retained:', cleanupError));
            else if (Launcher.active === this) Launcher.active = undefined;
            throw withStartupCode(error, 'PROJECT_IMPORT_FAILED');
        }
    }

    /**
     * 启动项目
     */
    async startup(port?: number, options: LauncherConversionHooks & {
        allowedOrigins?: string[];
        publishReady?: boolean;
        /** Scene worker policy: auto (default), eager or lazy. */
        sceneWorker?: string;
        /** Idle time in milliseconds before an on-demand scene worker is stopped. */
        sceneIdleMs?: number | string;
        /** The backend serves a shared scene session from the start. Implied by `allowedOrigins`. */
        sharedSession?: boolean;
    } = {}) {
        if (this.closePromise) throw new Error('Launcher is closed; create a new Launcher');
        return this.startupPromise ??= this.startupOwned(port, options);
    }

    private async startupOwned(port?: number, options: Parameters<Launcher['startup']>[1] = {}) {
        await this.import(options);
        try {
            this.serverStarted = true;
            await startServer(port);
            // 构建、场景
            await this.startPacks(SERVICE_PACKS, { scene: {
                allowedOrigins: options.allowedOrigins,
                mode: options.sceneWorker,
                idleMs: options.sceneIdleMs,
                sharedSession: options.sharedSession,
            } });
            if (options.publishReady !== false) await this.ownership!.publish({ state: 'ready' });
        } catch (error) {
            await this.cleanup().catch(cleanupError => console.error('[Backend] Startup cleanup failed; ownership retained:', cleanupError));
            throw withStartupCode(error, 'SERVER_START_FAILED');
        }
    }

    /**
     * 构建，主要是作为命令行构建的入口
     * @param platform
     * @param options
     */
    async build(platform: Platform, options: Partial<IBuildCommandOption>) {
        GlobalConfig.mode = 'simple';
        // 先导入项目
        await this.import();
        // 执行构建流程
        const { init, build } = await loadBuilder();
        await init([platform]);
        return await build(platform, options);
    }

    static async make(platform: Platform, dest: string) {
        GlobalConfig.mode = 'simple';
        const { init, executeBuildStageTask } = await loadBuilder();
        await init([platform]);
        return await executeBuildStageTask('command make', 'make', {
            platform,
            dest,
        });
    }

    static async run(platform: Platform, dest: string) {
        GlobalConfig.mode = 'simple';
        const { init, executeBuildStageTask } = await loadBuilder();
        if (platform.startsWith('web')) {
            await startServer();
        }
        await init([platform]);
        return await executeBuildStageTask('command run', 'run', {
            platform,
            dest,
        });
    }

    static async upload(platform: Platform, dest: string, accessToken?: string) {
        GlobalConfig.mode = 'simple';
        const { init, executeBuildStageTask } = await loadBuilder();
        await init([platform]);
        return await executeBuildStageTask('command upload', 'upload', {
            platform,
            dest,
            packages: accessToken ? {
                [platform]: {
                    accessToken,
                },
            } : undefined,
        });
    }

    static async publish(platform: Platform, dest: string) {
        GlobalConfig.mode = 'simple';
        const { init, executeBuildStageTask } = await loadBuilder();
        await init([platform]);
        return await executeBuildStageTask('command publish', 'publish', {
            platform,
            dest,
        });
    }

    async close() {
        return this.closePromise ??= (async () => {
            await (this.startupPromise ?? this.importPromise)?.catch(() => undefined);
            await this.cleanup();
        })();
    }

    private async cleanup() {
        if (!this.ownership) return; // A losing Launcher must never stop another owner's singletons.
        const errors: unknown[] = [];
        const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { errors.push(error); } };
        await attempt(() => this.ownership!.publish({ state: 'stopping' }));
        // 关闭顺序与启动相反：HTTP 服务之后启动的包先停，再停 HTTP 服务，最后是导入工程时启动的包
        const stopPacks = async (names: string[]) => {
            for (const name of names.reverse()) {
                await attempt(async () => { await (await loadPack(name))?.stop?.(); this.startedPacks = this.startedPacks.filter(started => started !== name); });
            }
        };
        const importPacks = resolvePackOrder(IMPORT_PACKS);
        await stopPacks(this.startedPacks.filter(name => !importPacks.includes(name)));
        if (this.serverStarted) await attempt(async () => { const { stopServer } = await import('../server'); await stopServer(); this.serverStarted = false; });
        await stopPacks(this.startedPacks.filter(name => importPacks.includes(name)));
        if (this.projectOpened) await attempt(async () => { const { default: Project } = await import('./project'); await Project.close(); this.projectOpened = false; });
        if (errors.length) {
            await this.ownership.publish({ state: 'failed' }).catch(() => undefined);
            throw new AggregateError(errors, `Project shutdown failed; backend ownership was not released: ${errors.map(error => error instanceof Error ? error.message : String(error)).join('; ')}`);
        }
        await releaseProjectOwnership(this.ownership);
        this.ownership = undefined;
        this._init = this._import = false;
        if (Launcher.active === this) Launcher.active = undefined;
    }
}
