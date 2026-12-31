import type { IEditorService } from '../common';
import type { ChildProcess } from 'child_process';
import type { IPublicServiceManager } from '../scene-process';
import { ProcessRPC } from '../process-rpc';
import {
    ISceneCommandProvider,
    SceneCommandRequestOptions,
    SceneCommandProviderRegistration,
    WorkerSceneCommandProvider,
} from './scene-command-provider';
import { SceneHostLocalExecutor } from './scene-host-local-executor';
import { SceneSessionCoordinator } from '../session/coordinator';

type HostEditorMethods = Pick<IEditorService, 'querySyncState' | 'setImplicitSaveCheckConflict'>;
type AnySceneMethod = (...args: any[]) => any;
type SceneServiceMethod<
    K extends keyof IPublicServiceManager,
    M extends keyof IPublicServiceManager[K],
> = Extract<IPublicServiceManager[K][M], AnySceneMethod>;

export { ProcessRPC };
export type {
    ISceneCommandProvider,
    SceneCommandProviderRegistration,
    SceneCommandRequestOptions,
} from './scene-command-provider';
export { WorkerSceneCommandProvider } from './scene-command-provider';
export { SceneHostLocalExecutor } from './scene-host-local-executor';
export type { SceneHostModules } from './scene-host-local-executor';

/** Minimal interface exposed to callers by `Rpc.getInstance()`. */
export interface SceneRpcClient {
    request<K extends keyof IPublicServiceManager, M extends keyof IPublicServiceManager[K]>(
        module: K,
        method: M,
        ...rest: Parameters<SceneServiceMethod<K, M>> extends []
            ? [args?: [], options?: SceneCommandRequestOptions]
            : [args: Parameters<SceneServiceMethod<K, M>>, options?: SceneCommandRequestOptions]
    ): Promise<Awaited<ReturnType<SceneServiceMethod<K, M>>>>;

    notify<K extends keyof IPublicServiceManager, M extends keyof IPublicServiceManager[K]>(
        module: K,
        method: M,
        args?: Parameters<SceneServiceMethod<K, M>>,
    ): void;

    executeLocal(module: string, method: string, args?: any[]): Promise<any>;
    isConnect(): boolean | undefined;
}

/** A main-process call addressed to the scene runtime. */
export interface IRpcCallInfo {
    module: string;
    method: string;
    args?: any[];
}

export type SceneWorkerState = 'stopped' | 'starting' | 'ready' | 'stopping';

/**
 * Installed by the scene worker lifecycle to decide when the worker process runs.
 * A host that installs its own command provider is never routed through the gate.
 */
export interface IRpcWorkerGate {
    /** Always-on worker: once started, every call goes straight to the provider. */
    readonly passThrough: boolean;
    readonly state: SceneWorkerState;
    /** Runs one call against the worker, starting it first when necessary. */
    use<T>(send: () => Promise<T>, call?: IRpcCallInfo): Promise<T>;
    /** Resolves when a stop in progress has finished. */
    settled(): Promise<void>;
    /** Answers a call from what a stopped worker is known to hold; `undefined` when the call needs the worker. */
    answerIdle(call: IRpcCallInfo): { value: unknown } | { error: Error } | undefined;
    /** Host-only editor state, answered from remembered state while the worker is stopped. */
    hostEditor<T>(call: IRpcCallInfo, send: () => Promise<T>): Promise<T>;
    /** The host replaced or cleared the worker's provider; its process has no channel left. */
    workerDisplaced(): void;
}

/** AssetDB and script notifications only matter to a running worker; they never start one. */
const WORKER_NOTIFICATIONS: Readonly<Record<string, readonly string[]>> = {
    Asset: ['assetAdded', 'assetChanged', 'assetDeleted'],
    Script: ['investigatePackerDriver', 'loadScript', 'removeScript', 'scriptChange'],
};

export class RpcProxy implements SceneRpcClient {
    private commandProvider: ISceneCommandProvider | null = null;
    private commandProviderRegistration: SceneCommandProviderRegistration | null = null;
    private hostLocalExecutor: SceneHostLocalExecutor | null = null;
    private sharedSession: SceneSessionCoordinator | null = null;
    private gate: IRpcWorkerGate | null = null;
    private explicitWorkerTakeoverDepth = 0;
    /** The provider created by attachWorker(). Any other provider belongs to the host. */
    private workerProvider: WorkerSceneCommandProvider | null = null;
    private readonly gatedProvider: ISceneCommandProvider = {
        request: (module, method, args = [], options) => {
            const gate = this.activeGate();
            if (!gate) {
                return this.commandProvider
                    ? this.commandProvider.request(module, method, args, options)
                    : Promise.reject(new Error('[Node] No Scene command provider is installed'));
            }
            return this.requestThroughGate(gate, { module, method, args },
                () => this.sendToOwnedWorker(module, method, args, options));
        },
    };

    private sendToOwnedWorker(module: string, method: string, args: any[], options?: SceneCommandRequestOptions): Promise<any> {
        const provider = this.workerProvider;
        if (!provider || this.commandProvider !== provider) {
            return Promise.reject(new Error('[Node] Scene runtime ownership changed before the worker command could run'));
        }
        return provider.request(module, method, args, options);
    }

    /** Only an explicit launch can replace a host provider during worker startup. */
    public async runExplicitWorkerStart<T>(fn: () => Promise<T>): Promise<T> {
        this.explicitWorkerTakeoverDepth++;
        try {
            return await fn();
        } finally {
            this.explicitWorkerTakeoverDepth--;
        }
    }

    /** Enable shared ownership without changing standalone provider registration. */
    public getSharedSession(): SceneSessionCoordinator {
        return this.sharedSession ??= new SceneSessionCoordinator(() => this.routedProvider(), () => this.isWorkerIdle(), {
            stopping: () => this.workerStopping(),
            // Through the gate a probe would count as use of the worker, and could start one.
            probeProvider: () => this.commandProvider,
        });
    }

    /** Lets a lifecycle start and stop the worker on demand; `null` restores direct dispatch. */
    public setWorkerGate(gate: IRpcWorkerGate | null): void {
        this.gate = gate;
    }

    /** True when the host installed its own provider, including its own WorkerSceneCommandProvider instance. */
    public hasCustomProvider(): boolean {
        return this.commandProvider !== null && this.commandProvider !== this.workerProvider;
    }

    /**
     * True only while the provider installed by attachWorker() is active.
     * @internal
     */
    public ownsAttachedWorker(): boolean {
        return this.workerProvider !== null && this.commandProvider === this.workerProvider;
    }

    /** True when a call can start the worker even though none is attached now. */
    public canStartWorker(): boolean {
        return this.activeGate() !== null;
    }

    /** True while an on-demand worker is not running: it holds no document state a probe could miss. */
    public isWorkerIdle(): boolean {
        const gate = this.activeGate();
        return gate !== null && gate.state !== 'ready';
    }

    /** Makes the host modules (POST /rpc) available without attaching a worker. */
    public startHost(): void {
        this.ensureHostLocalExecutor();
    }

    /**
     * Connects the scene worker started by this process. Unlike startup(), the host executor is kept and
     * a shared session keeps its epoch, so a worker started on demand continues the session it serves.
     * `restarted` marks a worker that restarted itself after a crash. Calls were refused while it was away,
     * so the session starts over: a client whose resynchronization failed meanwhile is told to try again.
     */
    public attachWorker(prc: ChildProcess | NodeJS.Process, restarted = false): SceneCommandProviderRegistration {
        const provider = new WorkerSceneCommandProvider(prc);
        if (this.gate && !this.gate.passThrough && this.hasCustomProvider() && !this.explicitWorkerTakeoverDepth) {
            // The host took over while the on-demand fork was pending. Leave its session intact.
            provider.detach('Displaced by host scene command provider');
            provider.dispose();
            return { dispose: () => {} };
        }
        // A previous worker's unfinished host operations have no owner left.
        this.hostLocalExecutor?.releaseAbandonedOperations();
        this.workerProvider = provider;
        // Taking over from another provider is a different backend; attaching to an empty slot is not.
        const registration = this.installCommandProvider(provider, restarted || this.commandProvider !== null);
        console.log('[Node] Scene Process RPC ready (Attached)');
        return registration;
    }

    /** Disconnects the attached worker and rejects its pending requests with `reason`. Host providers are left alone. */
    public detachWorker(reason = 'Scene worker stopped'): void {
        const provider = this.workerProvider;
        this.workerProvider = null;
        if (!provider) return;
        provider.detach(reason);
        // A stale worker must never clear the provider that replaced it.
        if (this.commandProvider === provider) this.clearCommandProvider();
    }

    /** Lifecycle calls addressed to the attached worker itself, never to a host provider. */
    public requestWorker<T>(module: string, method: string, args: any[], timeout?: number): Promise<T> {
        const provider = this.workerProvider;
        if (!provider || provider !== this.commandProvider) {
            return Promise.reject(new Error('[Node] The scene worker is not attached'));
        }
        return provider.request(module, method, args, timeout ? { timeout } : undefined);
    }

    public publishSceneEvent(event: string): void {
        this.sharedSession?.invalidate(event);
    }

    public getInstance(): SceneRpcClient {
        if (!this.hostLocalExecutor) {
            throw new Error('[Node] Rpc instance is not started!');
        }
        return this;
    }

    public isConnect(): boolean | undefined {
        return this.commandProvider?.isConnect?.();
    }

    /**
     * Preserves the existing startup behavior:
     * - When a process is provided, `WorkerSceneCommandProvider` connects to the Scene Worker.
     * - Otherwise, only `SceneHostLocalExecutor` is initialized for the Scene Webview runtime.
     */
    startup(prc: ChildProcess | NodeJS.Process): SceneCommandProviderRegistration;
    startup(prc?: undefined): undefined;
    startup(prc?: ChildProcess | NodeJS.Process): SceneCommandProviderRegistration | undefined {
        // 在创建新实例前，先清理旧实例，防止内存泄漏
        this.dispose();
        this.ensureHostLocalExecutor();
        if (prc) {
            const registration = this.setCommandProvider(
                new WorkerSceneCommandProvider(prc),
            );
            console.log('[Node] Scene Process RPC ready (Attached)');
            return registration;
        }
        console.log('[Node] Scene Process RPC ready (Detached - Web Mode)');
        return undefined;
    }

    /**
     * Installs the host-provided `ISceneCommandProvider`.
     * Switches to the new provider before disposing the previous one. Errors from the new provider
     * propagate directly without falling back to another provider or retrying the request.
     */
    public setCommandProvider(provider: ISceneCommandProvider): SceneCommandProviderRegistration {
        if (!provider || typeof provider.request !== 'function') {
            throw new TypeError('[Node] Scene command provider must implement request()');
        }
        if (provider === this.commandProvider && this.commandProviderRegistration) {
            return this.commandProviderRegistration;
        }

        this.takeDisplacedWorker();
        const registration = this.installCommandProvider(provider, true);
        this.gate?.workerDisplaced();
        if (this.gate && this.hasCustomProvider()) {
            void import('./messages').then(m => {
                if (this.commandProviderRegistration === registration) return m.ensureModuleMessages();
            }).catch(error => console.error('[Scene] Failed to attach module message listeners for host provider:', error));
        }
        return registration;
    }

    private installCommandProvider(provider: ISceneCommandProvider, resetSession: boolean): SceneCommandProviderRegistration {
        this.ensureHostLocalExecutor();
        const previousProvider = this.commandProvider;
        let disposed = false;
        const registration: SceneCommandProviderRegistration = {
            dispose: () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                // A stale registration must not clear a newer provider, even when both use the same object.
                if (this.commandProviderRegistration !== registration) {
                    return;
                }
                const custom = this.hasCustomProvider();
                this.commandProvider = null;
                this.commandProviderRegistration = null;
                if (this.workerProvider === provider) this.workerProvider = null;
                this.sharedSession?.reset();
                this.disposeCommandProvider(provider);
                if (custom) this.releaseIdleModuleMessages();
            },
        };

        this.commandProvider = provider;
        this.commandProviderRegistration = registration;
        if (resetSession) this.sharedSession?.reset();
        this.disposeCommandProvider(previousProvider);
        console.log('[Node] Scene command provider installed');
        return registration;
    }

    /** Clears and disposes the active Scene command provider. */
    public resetCommandProvider(): void {
        this.takeDisplacedWorker();
        this.clearCommandProvider();
        this.gate?.workerDisplaced();
        this.releaseIdleModuleMessages();
    }

    private releaseIdleModuleMessages(): void {
        if (!this.gate || this.commandProvider || this.workerProvider) return;
        void import('./messages').then(m => {
            if (!this.commandProvider && !this.workerProvider && this.gate?.state !== 'ready' && this.gate?.state !== 'starting') {
                m.disposeModuleMessages();
            }
        }).catch(error => console.error('[Scene] Failed to release module message listeners:', error));
    }

    private clearCommandProvider(): void {
        const provider = this.commandProvider;
        this.commandProvider = null;
        this.commandProviderRegistration = null;
        this.sharedSession?.reset();
        this.disposeCommandProvider(provider);
    }

    /** Host-only state access, outside the command queue and its revision sequence. */
    public requestHostEditor<M extends keyof HostEditorMethods>(
        method: M, args: Parameters<HostEditorMethods[M]>, options?: SceneCommandRequestOptions,
    ): Promise<Awaited<ReturnType<HostEditorMethods[M]>>> {
        const gate = this.activeGate();
        if (gate) {
            return gate.hostEditor({ module: 'Editor', method, args }, () => this.sendToOwnedWorker('Editor', method, args, options));
        }
        return this.commandProvider
            ? this.commandProvider.request('Editor', method, args, ...(options ? [options] : []))
            : Promise.reject(new Error('[Node] No Scene command provider is installed'));
    }

    public request<K extends keyof IPublicServiceManager, M extends keyof IPublicServiceManager[K]>(
        module: K,
        method: M,
        ...rest: Parameters<SceneServiceMethod<K, M>> extends []
            ? [args?: [], options?: SceneCommandRequestOptions]
            : [args: Parameters<SceneServiceMethod<K, M>>, options?: SceneCommandRequestOptions]
    ): Promise<Awaited<ReturnType<SceneServiceMethod<K, M>>>> {
        const provider = this.routedProvider();
        if (!provider) {
            return Promise.reject(new Error('[Node] No Scene command provider is installed'));
        }

        const [args, options] = rest;
        return (this.sharedSession ?? provider).request(
            String(module),
            String(method),
            (args ?? []) as any[],
            options,
        ) as Promise<Awaited<ReturnType<SceneServiceMethod<K, M>>>>;
    }

    public notify<K extends keyof IPublicServiceManager, M extends keyof IPublicServiceManager[K]>(
        module: K,
        method: M,
        args?: Parameters<SceneServiceMethod<K, M>>,
    ): void {
        const provider = this.commandProvider;
        if (!provider) {
            // A notification never starts a worker that is waiting to be started on demand.
            if (this.activeGate()) return;
            throw new Error('[Node] No Scene command provider is installed');
        }
        if (!provider.notify) {
            throw new Error('[Node] Scene command provider does not support notify()');
        }
        if (this.sharedSession) {
            void this.sharedSession.request(String(module), String(method), (args ?? []) as any[])
                .catch(error => console.error('[Scene session] Notification failed:', error));
        } else {
            provider.notify(String(module), String(method), (args ?? []) as any[]);
        }
    }

    public executeLocal(module: string, method: string, args: any[] = []): Promise<any> {
        const executor = this.hostLocalExecutor;
        if (!executor) {
            return Promise.reject(new Error('[Node] Scene host local executor is not started!'));
        }
        return executor.executeLocal(module, method, args);
    }

    /**
     * 清理 RPC 实例
     */
    dispose(): void {
        // startup() also clears a stopped gate's pending document, even without an attached provider.
        if (!this.commandProvider && !this.hostLocalExecutor && !this.gate) {
            return;
        }

        console.log('[Node] Disposing RPC instance');
        this.resetCommandProvider();
        this.workerProvider = null;
        try {
            this.hostLocalExecutor?.dispose();
        } catch (error) {
            console.warn('[Node] Error disposing Scene host local executor:', error);
        } finally {
            this.hostLocalExecutor = null;
        }
    }

    /** The gate, unless the host provides the runtime or the worker is always on. */
    private activeGate(): IRpcWorkerGate | null {
        const gate = this.gate;
        return gate && !gate.passThrough && !this.hasCustomProvider() ? gate : null;
    }

    /** The stop of an on-demand worker, while it is in progress. */
    private workerStopping(): Promise<void> | null {
        const gate = this.activeGate();
        return gate?.state === 'stopping' ? gate.settled() : null;
    }

    /** Where commands go: through the gate for an on-demand worker, otherwise straight to the provider. */
    private routedProvider(): ISceneCommandProvider | null {
        return this.activeGate() ? this.gatedProvider : this.commandProvider;
    }

    private requestThroughGate<T>(gate: IRpcWorkerGate, call: IRpcCallInfo, send: () => Promise<T>): Promise<T> {
        if (gate.state === 'stopped' || gate.state === 'stopping') {
            if (WORKER_NOTIFICATIONS[call.module]?.includes(call.method)) return Promise.resolve(undefined as T);
            // A stop in progress ends in a stopped worker, or keeps it when the exit cannot be confirmed.
            if (gate.state === 'stopping') return gate.settled().then(() => this.requestThroughGate(gate, call, send));
            const answer = gate.answerIdle(call);
            if (answer) return 'error' in answer ? Promise.reject(answer.error) : Promise.resolve(answer.value as T);
        }
        return gate.use(send, call);
    }

    /** Forgets the attached worker when the host replaces or clears its provider. */
    private takeDisplacedWorker(): void {
        if (this.workerProvider === this.commandProvider) this.workerProvider = null;
    }

    private ensureHostLocalExecutor(): SceneHostLocalExecutor {
        this.hostLocalExecutor ??= new SceneHostLocalExecutor();
        return this.hostLocalExecutor;
    }

    private disposeCommandProvider(provider: ISceneCommandProvider | null): void {
        if (!provider?.dispose) {
            return;
        }
        try {
            provider.dispose();
        } catch (error) {
            console.warn('[Node] Error disposing Scene command provider:', error);
        }
    }
}

export const Rpc = new RpcProxy();
