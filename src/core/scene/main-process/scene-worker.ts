import { fork, spawnSync, ChildProcess } from 'child_process';
import path from 'path';
import { EventEmitter } from 'events';
import { appendFileSync } from 'fs';
import { SceneProcessEventTag, SceneReadyChannel } from '../common';
import { Rpc } from './rpc';
import type { SceneCommandProviderRegistration } from './rpc';
import { getServerUrl } from '../../../server';
import { disposeModuleMessages, ensureModuleMessages, listenModuleMessages } from './messages';
import { getAvailablePort } from '../../../server/utils';

export interface ISceneWorkerEvents {
    'restart': boolean,
}

export interface ISceneWorkerExit {
    code: number | null;
    signal: NodeJS.Signals | null;
    /** The exit was not requested through stop(). */
    crash: boolean;
    /** SceneWorker restarts the process itself (autoRestart). */
    willRestart: boolean;
}

const STOP_GRACE_MS = 10000;
const KILL_CONFIRM_MS = 5000;

/**
 * One line per fork and exit, on the console and in COCOS_SCENE_WORKER_EVENT_LOG when set.
 * A worker that exits during startup can fall entirely between process samples; these lines still account for it.
 */
function recordWorkerEvent(event: Record<string, unknown>): void {
    const line = `[SceneWorkerEvent] ${JSON.stringify({ ...event, ownerPid: process.pid, at: Date.now() })}`;
    console.log(line);
    const file = process.env.COCOS_SCENE_WORKER_EVENT_LOG;
    if (file) {
        try {
            appendFileSync(file, `${line}\n`, 'utf8');
        } catch (error) {
            console.warn('[SceneWorkerEventLogError]', String(error));
        }
    }
}

function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: any) {
        return error?.code === 'EPERM';
    }
}

/** Force-kills the worker. On Windows this also takes down everything it spawned. */
function killTree(child: ChildProcess): void {
    const pid = child.pid;
    if (!pid) {
        return;
    }
    if (process.platform === 'win32') {
        const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
        if (result.status !== 0 && isPidAlive(pid)) {
            console.warn(`taskkill /T /F ${pid} failed: ${(result.stderr || result.stdout || result.error?.message || '').trim()}`);
        }
        return;
    }
    try {
        child.kill('SIGKILL');
    } catch {
        // The process is already gone.
    }
}

export class SceneWorker {

    static ExitWorkerEvent = 'scene-process:exit';

    private _process: ChildProcess | null = null;
    public get process(): ChildProcess {
        if (!this._process) {
            throw new Error('Scene worker 未初始化, 请使用 sceneWorker.start');
        }
        return this._process;
    }

    private eventEmitter = new EventEmitter();

    // 重启相关属性
    private maxRestartAttempts = 3; // 最大重启次数
    private currentRestartCount = 0; // 当前重启次数
    private enginePath: string = ''; // 引擎路径
    private projectPath: string = ''; // 项目路径
    private isRestarting = false; // 是否正在重启中
    private isManualStop = false; // 是否手动停止
    private commandProviderRegistration: SceneCommandProviderRegistration | null = null;

    /** Restart after a crash. A lifecycle that starts the worker on demand turns this off. */
    public autoRestart = true;
    /** Called after every worker exit, once the restart decision is made. */
    public exitHook: ((exit: ISceneWorkerExit) => void) | null = null;

    public get pid(): number | null {
        return this._process?.pid ?? null;
    }

    /** A crash restart is in progress. */
    public get restarting(): boolean {
        return this.isRestarting;
    }

    async start(enginePath: string, projectPath: string): Promise<boolean> {
        if (this._process) {
            console.warn('重复启动场景进程，请 stop 进程在 start');
            return false;
        }

        // 场景和它依赖的包要读的引擎分包在这里装齐：从 Launcher 启动、SDK 直接调 Scene.startupWorker、进程重启，都走这里
        const { packEngineParts } = await import('../../packs');
        const { ensureEngineParts } = await import('../../engine/parts');
        await ensureEngineParts(packEngineParts(['scene']), { enginePath });

        // 保存启动参数以便重启时使用
        this.enginePath = enginePath;
        this.projectPath = projectPath;

        try {
            const args = [
                `--enginePath=${enginePath}`,
                `--projectPath=${projectPath}`,
                `--serverURL=${getServerUrl()}`,
            ];
            const precessPath = path.join(__dirname, '../../../../dist/core/scene/scene-process/main.js');
            const inspectPort = await getAvailablePort(9230);
            if (this._process) return false;
            console.log('--inspect= ' + inspectPort);
            this._process = fork(precessPath, args, {
                detached: false,
                stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
                execArgv: [`--inspect=${inspectPort}`],
            });
        } catch (error) {
            console.error('创建场景进程失败:', error);
            return false;
        }
        const forked = this._process;
        if (forked.pid) {
            recordWorkerEvent({ event: 'fork', pid: forked.pid });
            forked.once('exit', (code, signal) => {
                recordWorkerEvent({ event: 'exit', pid: forked.pid, code, signal });
            });
        }

        return new Promise((resolve) => {
            let settled = false;
            let registration: SceneCommandProviderRegistration | null = null;
            let listenerPromise: Promise<void>;
            const finishStartup = (ready: boolean, terminate = false) => {
                if (settled) return;
                settled = true;
                clearTimeout(startupTimer);
                forked.off('message', onReady);
                forked.off('error', onError);
                forked.off('exit', onEarlyExit);
                if (!ready) {
                    this.releaseCommandProvider(registration);
                    if (this._process === forked) {
                        this._process = null;
                        this.releaseModuleMessages();
                    }
                    if (terminate) killTree(forked);
                }
                resolve(ready);
            };

            const onError = (error: Error) => {
                console.error('场景进程启动失败:', error);
                finishStartup(false);
            };

            const onEarlyExit = (code: number, signal: string | null) => {
                console.error(`场景进程启动时退出 code:${code}, signal:${signal}`);
                finishStartup(false);
            };

            const failStartup = (error: unknown) => {
                if (settled) return;
                console.error('注册场景进程监听器失败:', error);
                finishStartup(false, true);
            };

            const onReady = (msg: unknown) => {
                if (msg === SceneReadyChannel) {
                    console.log('Scene process start.');
                    forked.off('message', onReady);
                    void listenerPromise.then(() => finishStartup(this._process === forked), failStartup);
                }
            };

            const startupTimer = setTimeout(() => {
                console.error('场景进程启动超时');
                finishStartup(false, true);
            }, 30000);

            forked.on('error', onError);
            forked.on('exit', onEarlyExit);
            forked.on('message', onReady);

            try {
                registration = Rpc.attachWorker(forked, this.isRestarting);
                this.commandProviderRegistration = registration;
                listenerPromise = this.registerListener(forked, registration);
                listenerPromise.catch(failStartup);
            } catch (error) {
                failStartup(error);
            }
        });
    }

    /**
     * Stops the worker and resolves true only once its process has exited: the exit message first, then a
     * forced kill after STOP_GRACE_MS, confirmed by the exit event or by the pid being gone.
     */
    async stop(): Promise<boolean> {
        const child = this._process;
        if (!child) {
            this.releaseCommandProvider();
            return true;
        }
        this.isManualStop = true;
        this.releaseModuleMessages();
        const exited = () => child.exitCode != null || child.signalCode != null;
        const waitExit = (ms: number) => new Promise<boolean>((resolve) => {
            if (exited()) {
                resolve(true);
                return;
            }
            const onExit = () => {
                clearTimeout(timer);
                resolve(true);
            };
            const timer = setTimeout(() => {
                child.off('exit', onExit);
                resolve(exited());
            }, ms);
            child.once('exit', onExit);
        });
        // A write to a closing IPC channel (EPIPE) must not become an unhandled error.
        const onError = (error: NodeJS.ErrnoException) => {
            if (error.code === 'EPIPE' || error.message.includes('write EPIPE')) {
                return;
            }
            console.warn('Scene process error while stopping:', error);
        };
        child.on('error', onError);
        try {
            let sent = false;
            try {
                child.send(SceneWorker.ExitWorkerEvent);
                sent = true;
            } catch {
                // The channel is already closed.
            }
            let ok = await waitExit(sent ? STOP_GRACE_MS : 0);
            if (!ok) {
                console.warn(`Scene process ${child.pid} did not exit${sent ? ` in ${STOP_GRACE_MS} ms` : ''}, force killing...`);
                killTree(child);
                ok = await waitExit(KILL_CONFIRM_MS);
            }
            // Sending a signal does not prove the child has stopped writing.
            if (!ok && child.pid && !isPidAlive(child.pid)) {
                ok = true;
            }
            if (ok) {
                console.log('Scene process stopped.');
                if (!this._process || this._process === child) this.resetProcessState();
            } else {
                console.error(`Scene process ${child.pid} is still alive after the kill`);
                if (this._process === child) {
                    this.isManualStop = false;
                    void ensureModuleMessages().catch((error) => console.error('[Scene] Failed to restore module message listeners:', error));
                }
            }
            return ok;
        } finally {
            child.off('error', onError);
        }
    }

    /** Forgets the stopped process. Event subscribers stay registered for the next start. */
    private resetProcessState(): void {
        this.releaseCommandProvider();
        this.releaseModuleMessages();
        this.currentRestartCount = 0;
        this.isRestarting = false;
        this.isManualStop = false;
        this._process = null;
    }

    /**
     * 判断是否崩溃
     * @private
     */
    private isCrashExit(code: number): boolean {
        // 如果是手动停止，不算崩溃
        if (this.isManualStop) {
            return false;
        }
        
        // 其他非零退出码且非手动终止信号的情况，认为是崩溃
        return code !== 0;
    }

    /**
     * 重启场景进程
     * @private
     */
    private async restart(): Promise<void> {
        if (this.isRestarting) {
            console.log('场景进程正在重启中，跳过重复重启');
            return;
        }

        if (this.currentRestartCount >= this.maxRestartAttempts) {
            console.error(`场景进程重启次数已达上限 (${this.maxRestartAttempts})，停止重启`);
            this.emit<ISceneWorkerEvents>('restart', false);
            return;
        }

        this.isRestarting = true;
        this.currentRestartCount++;

        console.log(`开始重启场景进程 (第 ${this.currentRestartCount}/${this.maxRestartAttempts} 次)`);

        try {
            // 清理当前进程
            this._process = null;

            // 固定重启间隔
            const delay = 2000; // 固定2秒间隔
            console.log(`等待 ${delay}ms 后重启...`);
            await new Promise(resolve => setTimeout(resolve, delay));

            // 重新启动进程
            const success = await this.start(this.enginePath, this.projectPath);

            if (success) {
                console.log('场景进程重启成功');
                
                // 重启成功后重置重启计数
                this.currentRestartCount = 0;
                this.emit<ISceneWorkerEvents>('restart', true);
            } else {
                console.error(`场景进程重启失败 (第 ${this.currentRestartCount}/${this.maxRestartAttempts} 次)`);

                // 如果达到最大重试次数，发出事件通知
                if (this.currentRestartCount >= this.maxRestartAttempts) {
                    console.error('已达到最大重启次数，场景进程无法恢复');
                    this.emit<ISceneWorkerEvents>('restart', false);
                }
            }
        } catch (error) {
            console.error('场景进程重启过程中发生错误:', error);

            // 发出重启错误事件
            this.emit<ISceneWorkerEvents>('restart', false);

            // 如果达到最大重试次数，停止重启
            if (this.currentRestartCount >= this.maxRestartAttempts) {
                console.error('重启过程中发生错误且已达到最大重试次数，停止重启');
            }
        } finally {
            this.isRestarting = false;
        }
    }

    registerListener(): Promise<void>;
    registerListener(child?: ChildProcess, registration?: SceneCommandProviderRegistration | null): Promise<void>;
    async registerListener(
        child: ChildProcess | undefined = this._process ?? undefined,
        registration: SceneCommandProviderRegistration | null = this.commandProviderRegistration,
    ) {
        if (!child) throw new Error('Scene worker 未初始化, 请使用 sceneWorker.start');

        child.on('message', (msg: { type: string, event: string, args: any[] }) => {
            if (this._process === child && msg && msg.type === SceneProcessEventTag) {
                // The shared session forwards invalidation names, not non-serializable engine objects.
                if (/^(editor:|node:|component:|undo:|dirty:|scene:)/.test(msg.event)) {
                    Rpc.publishSceneEvent(msg.event);
                }
                this.emit(msg.event, ...msg.args);
            }
        });

        child.stdout?.on('data', (chunk) => {
            console.log(chunk.toString());
        });

        child.stderr?.on('data', (chunk) => {
            const str = chunk.toString();
            if (str.startsWith('[Scene]')) {
                console.log(chunk.toString());
            } else {
                console.log('[Scene]', chunk.toString());
            }
        });

        child.on('error', (err) => {
            if (err.message.startsWith('[Scene]')) {
                console.error(err);
            } else {
                console.error(`[Scene] `, err);
            }
        });

        child.on('exit', (code: number, signal) => {
            this.releaseCommandProvider(registration);
            // A timed-out child can exit after its replacement has already started.
            if (this._process !== child) return;
            this.releaseModuleMessages();
            const isManualStop = this.isManualStop;
            let willRestart = false;
            if (code !== 0) {
                console.error(`场景进程退出异常 code:${code}, signal:${signal}`);
                
                // 判断是否为真正的崩溃（排除手动 kill 的情况）
                const isCrash = this.isCrashExit(code);
                
                if (isCrash && this.autoRestart && !this.isManualStop && !this.isRestarting && this.enginePath && this.projectPath) {
                    console.log('检测到场景进程崩溃，准备重启...');
                    // restart() gives up once the attempts are used up.
                    willRestart = this.currentRestartCount < this.maxRestartAttempts;
                    this.restart().catch(error => {
                        console.error('重启场景进程失败:', error);
                    });
                } else if (this.isManualStop) {
                    console.log('场景进程手动停止，不进行重启');
                } else if (!isCrash) {
                    console.log('场景进程被外部终止，不进行重启');
                }
            } else {
                console.log('场景进程正常退出');
            }

            // 重置手动停止标志
            this.isManualStop = false;
            if (!willRestart && this._process === child) {
                // Not restarting: forget the dead process so the next start() can fork again.
                this._process = null;
            }
            try {
                this.exitHook?.({ code, signal, crash: !isManualStop && code !== 0, willRestart });
            } catch (error) {
                console.error('[Scene] exit hook failed:', error);
            }
        });
        // 监听主进程模块的事件
        await (Rpc.hasCustomProvider() ? ensureModuleMessages() : listenModuleMessages());
    }

    /**
     * Stops forwarding AssetDB and script notifications when the worker goes away. A host scene runtime that
     * took over from the worker keeps receiving them: the listeners serve whichever provider is installed.
     */
    private releaseModuleMessages(): void {
        if (!Rpc.hasCustomProvider()) {
            disposeModuleMessages();
        }
    }

    /** Releases only the provider registration acquired by the current Scene Worker. */
    private releaseCommandProvider(
        registration: SceneCommandProviderRegistration | null = this.commandProviderRegistration,
    ): void {
        if (this.commandProviderRegistration === registration) {
            this.commandProviderRegistration = null;
        }
        registration?.dispose();
    }

    /**
     * 监听指定类型的事件（类型安全版本）
     * @param event 事件名称
     * @param listener 事件监听器
     */
    on<TEvents extends Record<string, any>>(
        event: keyof TEvents,
        listener: TEvents[keyof TEvents] extends void
            ? () => void
            : (payload: TEvents[keyof TEvents]) => void
    ): void;
    /**
     * 监听指定类型的事件（通用版本）
     * @param event 事件名称
     * @param listener 事件监听器
     */
    on(event: string, listener: (...args: any[]) => void): void;
    on(event: any, listener: any): void {
        this.eventEmitter.on(event as string, listener);
    }

    /**
     * 监听指定类型的事件（一次性，类型安全版本）
     * @param event 事件名称
     * @param listener 事件监听器
     */
    once<TEvents extends Record<string, any>>(
        event: keyof TEvents,
        listener: TEvents[keyof TEvents] extends void
            ? () => void
            : (payload: TEvents[keyof TEvents]) => void
    ): void;
    /**
     * 监听指定类型的事件（一次性，通用版本）
     * @param event 事件名称
     * @param listener 事件监听器
     */
    once(event: string, listener: (...args: any[]) => void): void;
    once(event: any, listener: any): void {
        this.eventEmitter.once(event as string, listener);
    }

    /**
     * 移除指定类型的事件监听器（类型安全版本）
     * @param event 事件名称
     * @param listener 事件监听器
     */
    off<TEvents extends Record<string, any>>(
        event: keyof TEvents,
        listener: TEvents[keyof TEvents] extends void
            ? () => void
            : (payload: TEvents[keyof TEvents]) => void
    ): void;
    off(event: string, listener: (...args: any[]) => void): void;
    off(event: any, listener: any): void {
        this.eventEmitter.off(event as string, listener);
    }

    /**
     * 发射指定类型的事件（类型安全版本）
     * @param event 事件名称
     * @param args 事件参数
     */
    emit<TEvents extends Record<string, any>>(
        event: keyof TEvents,
        ...args: TEvents[keyof TEvents] extends void ? [] : [TEvents[keyof TEvents]]
    ): void;
    /**
     * 触发事件（通用版本）
     * @param event 事件名称
     * @param args 事件参数
     */
    emit(event: string, ...args: any[]): void;
    emit(event: any, ...args: any[]): void {
        this.eventEmitter.emit(event, ...args);
    }

    /**
     * 清除事件监听器
     * @param event 事件名称，如果不提供则清除所有
     */
    clear(event?: string): void {
        if (event) {
            this.eventEmitter.removeAllListeners(event);
        } else {
            disposeModuleMessages();
            this.releaseCommandProvider();
            this.eventEmitter.removeAllListeners();
            // 重置重启相关状态
            this.currentRestartCount = 0;
            this.isRestarting = false;
            this.isManualStop = false;
            this.enginePath = '';
            this.projectPath = '';
            this._process = null;
        }
    }
}

export const sceneWorker = new SceneWorker();
