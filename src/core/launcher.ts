import { markStartup, flushStartup } from './assets/distributed/startup-trace';
import { join } from 'path';
import type { IBuildCommandOption, Platform } from './builder/@types/protected';
import utils from './base/utils';
import { getPerfSwitchSnapshot, isPerfSwitchEnabled } from './base/perf-switches';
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

export function getStageOneScriptsBudgetMs(): number {
    return isPerfSwitchEnabled('stageOneScriptsLongWait') ? 20000 : 8000;
}

const loadBuilder = () => importPackModule<typeof import('./builder')>('builder-common', 'core/builder');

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
    private projectOpened = false;
    private serverStarted = false;
    /** 已经开始启动的包，按启动顺序。启动中途失败的也在里面，关闭时一样要停 */
    private startedPacks: string[] = [];

    constructor(projectPath: string, private options: { enginePath?: string } = {}) {
        this.projectPath = projectPath;
    }

    private async init() {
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
        await configurationManager.initialize(this.projectPath);
        const { selectProjectEngine } = await import('./engine/selection');
        const selectedEngine = await selectProjectEngine(this.projectPath, this.options.enginePath);
        const { checkEngineCompatibility } = require('../../workflow/engine-compatibility');
        // 按分包下载的引擎，浏览器用的那份编辑器引擎要到启动预览和场景时才装，这里先不要求
        const { describeEngineParts } = await import('./engine/parts');
        checkEngineCompatibility(selectedEngine, GlobalPaths.workspace, describeEngineParts(selectedEngine.path).managed ? 'runtime' : 'web');
        // 初始化项目信息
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
    async import() {
        if (this.closePromise) throw new Error('Launcher is closed; create a new Launcher');
        return this.importPromise ??= this.importOwned();
    }

    private async importOwned() {
        if (Launcher.active && Launcher.active !== this) throw new ProjectBackendError('PROCESS_PROJECT_CONFLICT', 'Another Launcher already owns this CLI process');
        Launcher.active = this;
        try {
            this.ownership = await ensureProjectOwnership(this.projectPath);
            this.projectPath = this.ownership.descriptor.project;
            this.ownership.onShutdown(() => this.close());
            // Logging also writes project files, so initialize it only after ownership is acquired.
            newConsole.init(join(this.projectPath, 'temp', 'logs', 'cocos.log'), true);
            newConsole.record();
            await this.init();
            if (isPerfSwitchEnabled('earlyWorkerPoolBootstrap')) {
                try {
                    const { startEarlyWorkerPoolCore } = await import('./assets/distributed/manager');
                    startEarlyWorkerPoolCore(this.projectPath);
                } catch (err) {
                    console.warn(`[early-worker-pool] startEarlyWorkerPoolCore failed, fallback to normal pool start: ${(err as Error)?.message || String(err)}`);
                }
            }
            // 引擎、脚本、资源数据库
            await this.startPacks(IMPORT_PACKS);
            this._import = true;
        } catch (error) {
            if (this.ownership) await this.cleanup().catch(cleanupError => console.error('[Backend] Initialization cleanup failed; ownership retained:', cleanupError));
            else if (Launcher.active === this) Launcher.active = undefined;
            throw error;
        }
    }

    /**
     * 启动项目
     */
    async startup(port?: number, options: { allowedOrigins?: string[]; publishReady?: boolean } = {}) {
        if (this.closePromise) throw new Error('Launcher is closed; create a new Launcher');
        return this.startupPromise ??= this.startupOwned(port, options);
    }

    private async startupOwned(port?: number, options: { allowedOrigins?: string[]; publishReady?: boolean } = {}) {
        console.log(`[perf-switches] ${JSON.stringify(getPerfSwitchSnapshot())}`);
        if (isPerfSwitchEnabled('scenePrewarm')) {
            await this.startupWithScenePrewarm(port, options);
            return;
        }
        await this.import();
        try {
            this.serverStarted = true;
            await startServer(port);
            // 构建、场景
            await this.startPacks(SERVICE_PACKS, { scene: { allowedOrigins: options.allowedOrigins } });
            markStartup('services-ready');
            flushStartup();
            if (options.publishReady !== false) await this.ownership!.publish({ state: 'ready' });
        } catch (error) {
            await this.cleanup().catch(cleanupError => console.error('[Backend] Startup cleanup failed; ownership retained:', cleanupError));
            throw error;
        }
    }

    private async startupWithScenePrewarm(port?: number, options: { allowedOrigins?: string[]; publishReady?: boolean } = {}) {
        markStartup('import-start');
        const importP = this.import();
        importP.catch(err => console.error('[Scene prewarm] asset import rejected:', err));
        let released = false;
        let gameRunReleased = false;
        const twoStageGate = isPerfSwitchEnabled('sceneTwoStageGate');
        const { startScenePrewarm, releaseScenePrewarm, init: initScene } = await import('./scene/index');
        const releaseOnce = async (reason: string): Promise<void> => {
            if (released) return;
            released = true;
            await releaseScenePrewarm();
            markStartup('prewarm-release', reason);
        };
        const releaseGameRunOnce = async (reason: string): Promise<void> => {
            if (gameRunReleased) return;
            gameRunReleased = true;
            const { sceneWorker } = await import('./scene/main-process/scene-worker');
            sceneWorker.releaseGameRunGate();
            markStartup('game-run-release', reason);
        };
        try {
            this.serverStarted = true;
            await startServer(port);
            startScenePrewarm(GlobalPaths.enginePath, this.projectPath);

            if (twoStageGate && !isPerfSwitchEnabled('unifyPreImportBatch')) {
                const stageOneStartedAt = Date.now();
                const scriptsBudgetMs = getStageOneScriptsBudgetMs();
                console.log(`[stage-one-gate] scripts budget=${scriptsBudgetMs} ms`);
                void (async () => {
                    const { default: assetDBManager, onEarlyScriptPackSettled } = await import('./assets/manager/asset-db');
                    const { sceneWorker } = await import('./scene/main-process/scene-worker');
                    const scriptsReady = new Promise<'scripts' | 'timeout'>(resolve => {
                        const t = setTimeout(() => resolve('timeout'), scriptsBudgetMs);
                        onEarlyScriptPackSettled(() => {
                            clearTimeout(t);
                            resolve('scripts');
                        });
                    });
                    const internalReady = new Promise<'internal' | 'timeout'>(resolve => {
                        if (assetDBManager.assetDBInfo['internal']?.state === 'startup') {
                            resolve('internal');
                            return;
                        }
                        const t = setTimeout(() => {
                            assetDBManager.off('db-started', onDbStarted);
                            resolve('timeout');
                        }, 8000);
                        const onDbStarted = (db: { options?: { name?: string } }) => {
                            if (db?.options?.name === 'internal') {
                                clearTimeout(t);
                                assetDBManager.off('db-started', onDbStarted);
                                resolve('internal');
                            }
                        };
                        assetDBManager.on('db-started', onDbStarted);
                    });
                    const remainingBudgetMs = Math.max(1, scriptsBudgetMs - (Date.now() - stageOneStartedAt));
                    const gateReady = sceneWorker.waitForPrewarmGateWaiting(remainingBudgetMs);
                    const [s, i, g] = await Promise.all([scriptsReady, internalReady, gateReady]);
                    if (s !== 'scripts' || i !== 'internal' || !g) {
                        console.warn(`[Scene two-stage gate] skip early stage-1 release (scripts=${s}, internal=${i}, sceneAtGate1=${g}); fallback to normal release after importP`);
                        return;
                    }
                    if (released) return;
                    await initScene();
                    if (released) return;
                    console.log(`[Scene two-stage gate] stage-1 gate released after ${Date.now() - stageOneStartedAt}ms (early script pack settled + internal db startup)`);
                    await releaseOnce('early-scripts-internal');
                })().catch(err => {
                    console.warn(`[Scene two-stage gate] early stage-1 release failed, fallback to normal release: ${(err as Error)?.message || String(err)}`);
                });
            }

            await importP;
            markStartup('import-complete');
            if (twoStageGate) {
                await releaseGameRunOnce('import-complete');
            }
            const preScenePacks = resolvePackOrder(SERVICE_PACKS).filter(name => name !== 'scene');
            const gateBeforeBuildCore = isPerfSwitchEnabled('sceneGateBeforeBuildCore') && !twoStageGate;
            if (gateBeforeBuildCore) {
                await initScene();
                await releaseOnce('before-packs');
                console.log('[scene-gate-before-build-core] released prewarm gate before preScenePacks after importP');
                await this.startPacks(preScenePacks, { scene: { allowedOrigins: options.allowedOrigins } });
            } else {
                await this.startPacks(preScenePacks, { scene: { allowedOrigins: options.allowedOrigins } });
                await initScene();

                await releaseOnce('after-packs');
            }
            if (twoStageGate) {
                await releaseGameRunOnce('after-packs');
            }
            await this.startPacks(SERVICE_PACKS, { scene: { allowedOrigins: options.allowedOrigins } });
            markStartup('services-ready');
            flushStartup();
            if (options.publishReady !== false) await this.ownership!.publish({ state: 'ready' });
        } catch (error) {
            await releaseOnce('error').catch(re => console.error('[Scene prewarm] release on error failed:', re));
            await releaseGameRunOnce('error').catch(re => console.error('[Scene prewarm] game-run gate release on error failed:', re));
            await this.cleanup().catch(cleanupError => console.error('[Backend] Startup cleanup failed; ownership retained:', cleanupError));
            throw error;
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
