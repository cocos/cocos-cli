import { randomUUID } from 'node:crypto';
import type { IEditorSyncState, ISceneReclaimBlockers } from '../common';
import { resolveFreshProjectFormatMode, type ProjectFormatMode } from '../../tscene/format-registry';
import { Rpc, type IRpcCallInfo, type IRpcWorkerGate, type SceneWorkerState } from './rpc';
import { sceneWorker, type ISceneWorkerExit } from './scene-worker';
import { getSceneWorkerLifecycle, setSceneWorkerLifecycle } from './lifecycle-registry';

export type SceneWorkerMode = 'eager' | 'lazy';
export type SceneWorkerPolicyMode = 'auto' | SceneWorkerMode;
export type { SceneWorkerState };

/** Idle time before an on-demand worker is stopped. */
export const DEFAULT_SCENE_IDLE_MS = 180_000;
/** How long an authenticated shared-session request keeps the worker after it completes. */
export const SCENE_SESSION_LEASE_MS = 60_000;
/** The longest delay a Node timer waits for (2^31 - 1 ms, about 24.8 days); a longer one fires after 1 ms. */
export const MAX_SCENE_IDLE_MS = 2_147_483_647;

const RECLAIM_QUERY_TIMEOUT_MS = 10_000;
const CRASH_RESTART_DELAY_MS = 2_000;
/** Generations skipped after an exit that could not report its last one; no single run crosses this gap. */
const UNKNOWN_GENERATION_STRIDE = 0x100000;

export interface ISceneWorkerPolicyInput {
    /** `--scene-worker`: auto, eager or lazy. COCOS_SCENE_WORKER applies when absent. */
    mode?: string;
    /** `--scene-idle-ms`. COCOS_SCENE_IDLE_MS applies when absent. */
    idleMs?: number | string;
    /** The backend starts for a shared scene session: a session file, a session origin or allowed origins. */
    sharedSession?: boolean;
}

export interface ISceneWorkerPolicyContext {
    projectFormat: ProjectFormatMode;
    /** The host installed its own scene command provider. */
    customProvider: boolean;
}

export interface ISceneWorkerPolicy {
    /** What was asked for; `auto` when nothing was. */
    requested: SceneWorkerPolicyMode;
    mode: SceneWorkerMode;
    /** Idle time before the worker is stopped; 0 never stops it. */
    idleMs: number;
}

function present(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const text = String(value).trim();
    return text === '' ? undefined : text;
}

/** Validates the two inputs without resolving `auto`, so a typo fails before any project work starts. */
export function parseSceneWorkerPolicyInput(
    input: Pick<ISceneWorkerPolicyInput, 'mode' | 'idleMs'> = {},
    env: NodeJS.ProcessEnv = process.env,
): { requested: SceneWorkerPolicyMode; idleMs: number | undefined } {
    const rawMode = present(input.mode) ?? present(env.COCOS_SCENE_WORKER) ?? 'auto';
    const requested = rawMode.toLowerCase();
    if (requested !== 'auto' && requested !== 'eager' && requested !== 'lazy') {
        throw new Error(`Scene worker mode must be auto, eager or lazy (--scene-worker / COCOS_SCENE_WORKER), got ${JSON.stringify(rawMode)}`);
    }
    const rawIdle = present(input.idleMs) ?? present(env.COCOS_SCENE_IDLE_MS);
    if (rawIdle === undefined) return { requested, idleMs: undefined };
    const idleMs = Number(rawIdle);
    if (!/^\d+$/.test(rawIdle) || !Number.isSafeInteger(idleMs)) {
        throw new Error(`Scene worker idle time must be a non-negative integer in milliseconds (--scene-idle-ms / COCOS_SCENE_IDLE_MS), got ${JSON.stringify(rawIdle)}`);
    }
    if (idleMs > MAX_SCENE_IDLE_MS) {
        throw new Error(`Scene worker idle time must be at most ${MAX_SCENE_IDLE_MS} ms, about 24.8 days; use 0 to never stop the worker (--scene-idle-ms / COCOS_SCENE_IDLE_MS), got ${JSON.stringify(rawIdle)}`);
    }
    return { requested, idleMs };
}

/**
 * `auto` starts the worker on demand only where nothing depends on it being there: a text-format project,
 * no shared scene session requested at startup, and no host scene runtime. Everything else keeps the
 * always-on worker.
 */
export function resolveSceneWorkerPolicy(
    input: ISceneWorkerPolicyInput,
    context: ISceneWorkerPolicyContext,
    env: NodeJS.ProcessEnv = process.env,
): ISceneWorkerPolicy {
    const { requested, idleMs } = parseSceneWorkerPolicyInput(input, env);
    const mode: SceneWorkerMode = requested !== 'auto' ? requested
        : context.projectFormat === 'text' && !input.sharedSession && !context.customProvider ? 'lazy' : 'eager';
    // The idle time only tunes an on-demand worker: `auto` never reclaims a worker it decided to keep.
    if (requested === 'auto' && mode === 'eager') return { requested, mode, idleMs: 0 };
    return { requested, mode, idleMs: idleMs ?? (mode === 'lazy' ? DEFAULT_SCENE_IDLE_MS : 0) };
}

export interface ISceneWorkerLifecycleOptions {
    enginePath: string;
    projectPath: string;
    mode: SceneWorkerMode;
    /** Idle time before the worker is stopped; 0 never stops it. */
    idleMs: number;
    /** The policy that produced `mode`. Under `auto`, reclaiming stops once the project leaves the text format. */
    requested?: SceneWorkerPolicyMode;
    /** Shared-session lease; SCENE_SESSION_LEASE_MS unless a test shortens it. */
    leaseMs?: number;
}

export interface ISceneWorkerStatus {
    requested: SceneWorkerPolicyMode;
    mode: SceneWorkerMode;
    state: SceneWorkerState;
    idleMs: number;
    pid: number | null;
    /** Worker starts made by this lifecycle. */
    starts: number;
    /** Idle reclaims so far. */
    reclaims: number;
    /** Duration of the latest start, ms. */
    lastColdStartMs: number | null;
    /** Document reopened for the next call that needs it. */
    reopenOnStart: string | null;
    /** Shared-session polls that block reclaim. */
    holds: number;
}

/** What the lifecycle needs from SceneWorker; replaced in unit tests. */
export interface ISceneWorkerDriver {
    start(enginePath: string, projectPath: string): Promise<boolean>;
    stop(): Promise<boolean>;
    readonly pid: number | null;
    /** A crash restart (autoRestart) is in progress. */
    readonly restarting: boolean;
    autoRestart: boolean;
    exitHook: ((exit: ISceneWorkerExit) => void) | null;
}

/** What the lifecycle needs from the main-process Rpc; replaced in unit tests. */
export interface ISceneRpcDriver {
    runExplicitWorkerStart?<T>(fn: () => Promise<T>): Promise<T>;
    setWorkerGate(gate: IRpcWorkerGate | null): void;
    detachWorker(reason?: string): void;
    requestWorker<T>(module: string, method: string, args: any[], timeout?: number): Promise<T>;
    hasCustomProvider(): boolean;
    ownsAttachedWorker?(): boolean;
}

/** Main-process services used around the worker; replaced in unit tests. */
export interface ISceneLifecycleHost {
    /** Brings the import of a document that may have been edited on disk up to date before it is reopened. */
    refreshBeforeReopen(uuid: string): Promise<void>;
    projectFormat(projectPath: string): ProjectFormatMode;
}

const defaultHost: ISceneLifecycleHost = {
    async refreshBeforeReopen(uuid) {
        const { assetManager } = await import('../../assets');
        const { reconcileStaleTsceneAssets } = await import('../../assets/manager/asset-db');
        await assetManager.refreshAsset(uuid);
        try {
            const { textAssetHost } = await import('./text-asset-host');
            const refreshedDigests = new Map<string, string>();
            // An imported prefab may reveal more dependencies. Re-read the closure after each batch.
            for (let pass = 0; pass < 4; pass++) {
                const deps = textAssetHost.queryTextPrefabDependencies(uuid);
                let updated = false;
                for (const dep of deps) {
                    if (dep.importedDigest === dep.digest || refreshedDigests.get(dep.uuid) === dep.digest) continue;
                    await assetManager.refreshAssetOnly(dep.file || dep.uuid);
                    await textAssetHost.waitForTextAssetImport(dep.uuid);
                    refreshedDigests.set(dep.uuid, dep.digest);
                    updated = true;
                }
                if (!updated) break;
                await assetManager.refreshAssetOnly(uuid);
                await textAssetHost.waitForTextAssetImport(uuid);
            }
        } catch {
            // Non-text assets and missing dependencies fall back to normal reconciliation and open.
        }
        await reconcileStaleTsceneAssets();
    },
    projectFormat: resolveFreshProjectFormatMode,
};

export class SceneWorkerUnavailableError extends Error {
    readonly code = 'SCENE_WORKER_UNAVAILABLE';

    constructor(message = 'Scene worker failed to start') {
        super(message);
        this.name = 'SceneWorkerUnavailableError';
    }
}

/** What a stopped worker with no document to reopen would answer. */
const STOPPED_ANSWERS: Readonly<Record<string, unknown>> = {
    'Editor.queryCurrent': null,
    'Editor.hasOpen': false,
    'Undo.isDirty': false,
    'Undo.canUndo': false,
    'Redo.canRedo': false,
};

/**
 * Owns the scene worker process; the only caller of `sceneWorker.start/stop` once it exists.
 *
 * - eager: started at launch and kept, as before. With no idle time it is a pass-through gate.
 * - lazy: started by the first call that needs it and stopped after `idleMs` without calls, when the worker
 *   reports nothing that would be lost and no shared-session client is attached. The document that was
 *   open is reopened for the next call that needs it, so a reclaim only costs latency.
 */
export class SceneWorkerLifecycle implements IRpcWorkerGate {
    private mode: SceneWorkerMode;
    private idleMs: number;
    private requested: SceneWorkerPolicyMode;
    private readonly leaseMs: number;
    private _state: SceneWorkerState;
    private stoppedRuntimeId: string = randomUUID();
    private displacementEpoch = 0;
    private starting: Promise<void> | null = null;
    private failedStartNeedsStop = false;
    private stopping: Promise<void> | null = null;
    private restoring: Promise<void> | null = null;
    private inflight = 0;
    private lastUse = Date.now();
    private leaseUntil = 0;
    private idleTimer: NodeJS.Timeout | null = null;
    private holders = new Set<symbol>();
    private reopenUuid: string | null = null;
    /** The pending reopen whose import was already refreshed. */
    private refreshedUuid: string | null = null;
    /** The host's last setImplicitSaveCheckConflict; a new worker starts with the protection off. */
    private checkConflict: boolean | undefined;
    /** No later editor session generation may be lower than this. */
    private generationFloor = 0;
    private keptForFormat = false;
    private _starts = 0;
    private _reclaims = 0;
    private _lastColdStartMs: number | null = null;
    private disposed = false;

    constructor(
        readonly options: ISceneWorkerLifecycleOptions,
        private readonly worker: ISceneWorkerDriver = sceneWorker,
        private readonly rpc: ISceneRpcDriver = Rpc,
        private readonly host: ISceneLifecycleHost = defaultHost,
    ) {
        this.mode = options.mode;
        this.idleMs = options.idleMs;
        this.requested = options.requested ?? options.mode;
        this.leaseMs = options.leaseMs ?? SCENE_SESSION_LEASE_MS;
        // A worker that already runs is adopted, never forked a second time.
        this._state = worker.pid !== null ? 'ready' : 'stopped';
        // An on-demand worker is restarted by the next call instead of by itself.
        this.worker.autoRestart = this.mode === 'eager';
        this.worker.exitHook = (exit) => this.onWorkerExit(exit);
        this.rpc.setWorkerGate(this);
        this.armIdle();
    }

    get state(): SceneWorkerState {
        return this._state;
    }

    /** Always-on worker: after startup, calls go straight to the provider and never through `use`. */
    get passThrough(): boolean {
        return this.mode === 'eager' && this.idleMs === 0;
    }

    get reopenOnStart(): string | null {
        return this.reopenUuid;
    }

    status(): ISceneWorkerStatus {
        return {
            requested: this.requested,
            mode: this.mode,
            state: this._state,
            idleMs: this.idleMs,
            pid: this._state === 'ready' ? this.worker.pid : null,
            starts: this._starts,
            reclaims: this._reclaims,
            lastColdStartMs: this._lastColdStartMs,
            reopenOnStart: this.reopenUuid,
            holds: this.holders.size,
        };
    }

    /** AssetDB and script notifications reach a running or starting worker, or the host's own scene runtime. */
    acceptsNotifications(): boolean {
        return this._state === 'ready' || this._state === 'starting' || this.rpc.hasCustomProvider();
    }

    /** No scene runtime holds a document, so a tool that needs one can say so without starting the worker. */
    holdsNoDocument(): boolean {
        return this._state === 'stopped' && !this.reopenUuid && !this.passThrough && !this.disposed
            && !this.rpc.hasCustomProvider();
    }

    private assertWorkerOwned(expectedEpoch: number): void {
        if (this.displacementEpoch !== expectedEpoch || this.rpc.hasCustomProvider()) {
            throw new SceneWorkerUnavailableError('A host scene command provider took over the scene runtime');
        }
    }

    /** Entry for every gated call: starts the worker on demand and counts the call as in flight. */
    async use<T>(send: () => Promise<T>, call?: IRpcCallInfo): Promise<T> {
        const epoch = this.displacementEpoch;
        this.inflight++;
        try {
            await this.ensure(call);
            this.assertWorkerOwned(epoch);
            while (this.restoring) await this.restoring;
            this.assertWorkerOwned(epoch);
            if (this.reopenUuid && this.documentIntent(call) === 'replace') {
                // Serialize other calls behind the replacement, but leave the previous document pending on failure.
                const replacing = send().then(result => {
                    this.assertWorkerOwned(epoch);
                    this.clearReopenOnStart();
                    return result;
                });
                const settled = replacing.then(() => undefined, () => undefined);
                this.restoring = settled;
                try {
                    return await replacing;
                } finally {
                    if (this.restoring === settled) this.restoring = null;
                }
            }
            await this.restoreDocument(call);
            this.assertWorkerOwned(epoch);
            return await send();
        } finally {
            this.inflight--;
            this.touch();
        }
    }

    /** Starts the worker if it is not running. Concurrent callers share one start. */
    ensure(call?: IRpcCallInfo): Promise<void> {
        return this.ensureStarted(call, false);
    }

    /**
     * An explicit start: the eager launch and `Scene.startupWorker()`. It replaces a host provider, exactly
     * as starting the worker always did; a start on demand never does.
     */
    async launch(): Promise<void> {
        const run = () => this.ensureStarted(undefined, true);
        await (this.rpc.runExplicitWorkerStart ? this.rpc.runExplicitWorkerStart(run) : run());
        await this.restoreDocument();
    }

    /**
     * Runs in the shared-session read queue before capturing the revision, so the reopen's own events
     * cannot invalidate the snapshot.
     */
    async restorePending(): Promise<void> {
        if (!this.reopenUuid && !this.restoring) return;
        if (this.passThrough || this.disposed || this.rpc.hasCustomProvider()) return;
        await this.use(async () => undefined);
    }

    /** Blocks reclaim until the returned function is called. Holding never starts the worker. */
    hold(): () => void {
        const token = Symbol('scene-worker-hold');
        this.holders.add(token);
        return () => {
            if (this.holders.delete(token)) this.touch();
        };
    }

    /** Keeps a running worker for one more lease. Never starts it. */
    renewLease(): void {
        this.leaseUntil = Date.now() + this.leaseMs;
        this.armIdle();
    }

    settled(): Promise<void> {
        return this.stopping ?? Promise.resolve();
    }

    answerIdle(call: IRpcCallInfo): { value: unknown } | { error: Error } | undefined {
        if (this._state !== 'stopped') return undefined;
        const key = `${call.module}.${call.method}`;
        if (key === 'Editor.close') {
            const options = call.args?.[0];
            if (options && typeof options === 'object' && options.expectedCanvas !== undefined) {
                return { error: Object.assign(new Error('Stale canvas snapshot: canvas changed before close'), { code: 'STALE_SNAPSHOT' }) };
            }
            // Closing the document that waits to be reopened needs no worker: forget it. With none waiting,
            // every close finds nothing open.
            if (this.reopenUuid && !this.closesReopen(call)) return undefined;
            this.clearReopenOnStart();
            return { value: true };
        }
        // Reclaimed clean and without history, so these hold whether or not a document waits to be reopened.
        if (key === 'Undo.isDirty' || key === 'Undo.canUndo' || key === 'Redo.canRedo') return { value: false };
        if (this.reopenUuid) return key === 'Editor.hasOpen' ? { value: true } : undefined;
        return Object.hasOwn(STOPPED_ANSWERS, key) ? { value: STOPPED_ANSWERS[key] } : undefined;
    }

    async hostEditor<T>(call: IRpcCallInfo, send: () => Promise<T>): Promise<T> {
        const epoch = this.displacementEpoch;
        const setting = call.method === 'setImplicitSaveCheckConflict';
        // Remembered first: the next worker starts with what the host asked for.
        if (setting) this.checkConflict = Boolean(call.args?.[0]);
        while (this.stopping) await this.stopping;
        this.assertWorkerOwned(epoch);
        if (this._state === 'stopped' && (setting || !this.reopenUuid)) {
            return (setting ? undefined : this.stoppedSyncState()) as T;
        }
        const result = await this.use(send, call);
        if (!setting) this.observeGeneration((result as Partial<IEditorSyncState> | undefined)?.generation);
        return result;
    }

    workerDisplaced(): void {
        this.displacementEpoch++;
        this.reopenUuid = null;
        this.refreshedUuid = null;
        this.restoring = null;
        if ((this._state === 'stopped' || this._state === 'stopping') && !this.starting) return;
        void this.stopDisplaced().catch((error) => console.warn('[SceneWorker] could not stop the displaced worker:', error));
    }

    /** An explicit start asks for an always-on worker: the running one is kept and no longer reclaimed. */
    promoteToEager(): void {
        this.requested = 'eager';
        this.mode = 'eager';
        this.idleMs = 0;
        this.worker.autoRestart = true;
        this.clearIdle();
    }

    /** The document that waited to be reopened is no longer wanted. */
    clearReopenOnStart(): void {
        if (!this.reopenUuid) return;
        this.reopenUuid = null;
        this.refreshedUuid = null;
        // While stopped the lifecycle answers for the editor: its session changed.
        if (this._state === 'stopped') this.generationFloor++;
    }

    /** Stops the worker when it is idle and nothing would be lost. Also driven by the idle timer. */
    async maybeReclaim(): Promise<boolean> {
        const checkedAt = Date.now();
        if (!this.isIdle(checkedAt)) {
            this.armIdle();
            return false;
        }
        if (this.requested === 'auto' && this.host.projectFormat(this.options.projectPath) !== 'text') {
            // `auto` would not have picked an on-demand worker for this project as it is now.
            if (!this.keptForFormat) console.log('[SceneWorker] the project no longer uses the text scene format; the worker is kept');
            this.keptForFormat = true;
            this.armIdle();
            return false;
        }
        this.keptForFormat = false;
        let blockers: ISceneReclaimBlockers;
        try {
            blockers = await this.rpc.requestWorker<ISceneReclaimBlockers>('Editor', 'queryReclaimBlockers', [], RECLAIM_QUERY_TIMEOUT_MS);
        } catch (error) {
            console.warn('[SceneWorker] queryReclaimBlockers failed; keeping the worker:', error);
            this.armIdle();
            return false;
        }
        // A call may have started or finished while the worker answered.
        if (!this.isIdle(checkedAt)) {
            this.armIdle();
            return false;
        }
        const reasons = reclaimBlockReasons(blockers);
        if (reasons.length) {
            console.log(`[SceneWorker] idle but not reclaimed: ${reasons.join(', ')}`);
            this.armIdle();
            return false;
        }
        const reopen = typeof blockers.current === 'string' && blockers.current ? blockers.current : this.reopenUuid;
        console.log(`[SceneWorker] reclaiming idle worker (pid ${this.worker.pid}${reopen ? `, ${reopen} reopens on demand` : ''})`);
        const epoch = this.displacementEpoch;
        await this.stopWorker(() => {
            // Set before waiting callers resume, so the start they trigger sees it.
            if (epoch === this.displacementEpoch) this.reopenUuid = reopen;
            this.observeGeneration(blockers.generation);
            this._reclaims++;
        });
        return true;
    }

    /** Stops the worker for good (process shutdown). */
    async dispose(): Promise<void> {
        this.disposed = true;
        this.clearIdle();
        try {
            if (this.starting) await this.starting.catch(() => undefined);
            while (this.stopping) await this.stopping;
            if (this._state === 'ready') await this.stopWorker();
            else if (this.failedStartNeedsStop) await this.finishFailedStart();
        } finally {
            // The worker object outlives this lifecycle: hand it back as it was.
            this.worker.exitHook = null;
            this.worker.autoRestart = true;
            this.rpc.setWorkerGate(null);
            if (getSceneWorkerLifecycle() === this) setSceneWorkerLifecycle(null);
        }
    }

    private enterStopped(): void {
        this._state = 'stopped';
        this.stoppedRuntimeId = randomUUID();
    }

    /** A failed restore can leave a detached process if the first stop could not confirm its exit. */
    private async finishFailedStart(): Promise<void> {
        if (this.worker.pid !== null && !await this.worker.stop()) {
            throw new SceneWorkerUnavailableError('Scene worker stop could not confirm exit');
        }
        this.failedStartNeedsStop = false;
    }

    private async ensureStarted(call: IRpcCallInfo | undefined, explicit: boolean): Promise<void> {
        if (this.disposed) throw new SceneWorkerUnavailableError('Scene worker lifecycle is disposed');
        while (this.stopping) await this.stopping;
        if (this.disposed) throw new SceneWorkerUnavailableError('Scene worker lifecycle is disposed');
        if (this._state === 'ready' && this.worker.pid === null && !this.worker.restarting) {
            // The worker's own crash restart gave up: start it again.
            this.enterStopped();
        }
        if (this._state === 'ready') return;
        if (!explicit && !this.starting && this.rpc.hasCustomProvider()) {
            throw new SceneWorkerUnavailableError('A host scene command provider is installed; the scene worker is not started on demand');
        }
        return this.starting ??= this.start(call).finally(() => {
            this.starting = null;
        });
    }

    private async start(call?: IRpcCallInfo): Promise<void> {
        this._state = 'starting';
        const begin = Date.now();
        let started = false;
        try {
            if (this.failedStartNeedsStop) await this.finishFailedStart();
            // Before the fork, while no worker listens: the refresh must not reach it as change notifications.
            if (this.reopenUuid && this.documentIntent(call) === 'restore') await this.refreshReopen(this.reopenUuid);
            // start() also attaches the Rpc and installs the AssetDB/script listeners (scene-worker.ts).
            started = await this.worker.start(this.options.enginePath, this.options.projectPath);
            if (!started) {
                throw new SceneWorkerUnavailableError();
            }
            this._starts++;
            this._lastColdStartMs = Date.now() - begin;
            await this.restoreHostState();
            if (this.worker.pid === null && !this.worker.restarting) {
                throw new SceneWorkerUnavailableError('Scene worker exited during startup');
            }
        } catch (error) {
            const exited = started && this.worker.pid === null && !this.worker.restarting;
            if (started) {
                // A host can take over while the protection RPC is pending. Its rejection must still
                // stop the child, since stopDisplaced will see a stopped lifecycle when start settles.
                this.failedStartNeedsStop = !await this.worker.stop().catch(() => false);
                if (!this.rpc.hasCustomProvider()) this.rpc.detachWorker('Scene worker failed to restore host editor state');
            }
            this.enterStopped();
            console.error('[SceneWorker] start failed; the next scene call retries');
            if (exited) throw new SceneWorkerUnavailableError('Scene worker exited during startup');
            throw error instanceof SceneWorkerUnavailableError
                ? error : new SceneWorkerUnavailableError(error instanceof Error ? error.message : String(error));
        }
        this._state = 'ready';
        console.log(`[SceneWorker] ready (${this.mode}, start #${this._starts}, ${this._lastColdStartMs} ms, pid ${this.worker.pid})`);
        this.touch();
    }

    /** A replacement worker continues where the previous one left off, as far as the host can tell. */
    private async restoreHostState(): Promise<void> {
        if (this.rpc.hasCustomProvider()) return;
        if (this.generationFloor > 0) {
            await this.rpc.requestWorker('Editor', 'seedSessionGeneration', [this.generationFloor]);
        }
        if (this.checkConflict) {
            await this.rpc.requestWorker('Editor', 'setImplicitSaveCheckConflict', [true]);
        }
    }

    /** Whether a call needs the reclaimed document back, replaces it, or does not depend on it. */
    private documentIntent(call?: IRpcCallInfo): 'restore' | 'replace' | 'ignore' {
        if (!call) return 'restore';
        if (call.module === 'Editor') {
            if (call.method === 'open') return 'replace';
            if (call.method === 'close') return this.closesReopen(call) ? 'replace' : 'restore';
            return call.method === 'create' || call.method === 'setImplicitSaveCheckConflict' ? 'ignore' : 'restore';
        }
        return call.module === 'Asset' || call.module === 'Script' || call.module === 'Engine' ? 'ignore' : 'restore';
    }

    /** `Editor.close` without a target, or aimed at the document waiting to be reopened. */
    private closesReopen(call: IRpcCallInfo): boolean {
        const target = call.args?.[0]?.urlOrUUID;
        return target === undefined || target === null || target === this.reopenUuid;
    }

    private async restoreDocument(call?: IRpcCallInfo): Promise<void> {
        // The worker edits one document: nothing may interleave with a reopen in progress.
        if (this.restoring) await this.restoring;
        if (!this.reopenUuid) return;
        if (this.documentIntent(call) !== 'restore') return;
        const restoring = this.reopen().finally(() => {
            if (this.restoring === restoring) this.restoring = null;
        });
        this.restoring = restoring;
        await restoring;
    }

    private async reopen(): Promise<void> {
        const epoch = this.displacementEpoch;
        const uuid = this.reopenUuid;
        if (!uuid) return;
        this.reopenUuid = null;
        if (this.refreshedUuid !== uuid) await this.refreshReopen(uuid);
        this.assertWorkerOwned(epoch);
        this.refreshedUuid = null;
        try {
            await this.rpc.requestWorker('Editor', 'open', [{ urlOrUUID: uuid }]);
            console.log(`[SceneWorker] reopened ${uuid}`);
        } catch (error) {
            console.warn(`[SceneWorker] could not reopen ${uuid}:`, error);
        }
    }

    /** The file may have changed on disk while no worker watched it; a stale import would fail the next save. */
    private async refreshReopen(uuid: string): Promise<void> {
        const epoch = this.displacementEpoch;
        try {
            await this.host.refreshBeforeReopen(uuid);
        } catch (error) {
            console.warn(`[SceneWorker] could not refresh ${uuid} before reopening it:`, error);
        }
        if (this.displacementEpoch === epoch) this.refreshedUuid = uuid;
    }

    private stoppedSyncState(): IEditorSyncState {
        return {
            uuid: null,
            path: null,
            runtimeId: this.stoppedRuntimeId,
            editRevision: 0,
            busy: false,
            generation: this.generationFloor,
            dirty: false,
            implicitSaveCheckConflict: this.checkConflict ?? false,
            inPreview: false,
            dependencies: [],
        } as IEditorSyncState;
    }

    private observeGeneration(generation: unknown): void {
        if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation > this.generationFloor) {
            this.generationFloor = generation;
        }
    }

    private touch(): void {
        this.lastUse = Date.now();
        this.armIdle();
    }

    private armIdle(): void {
        this.clearIdle();
        if (!this.idleMs || this.disposed || this._state !== 'ready') return;
        // Wake when both the idle time and the lease have run out; otherwise look again one idle period later.
        const wait = Math.max(this.lastUse + this.idleMs, this.leaseUntil) - Date.now();
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            void this.maybeReclaim().catch((error) => console.warn('[SceneWorker] reclaim failed:', error));
        }, wait > 0 ? wait : this.idleMs);
        this.idleTimer.unref?.();
    }

    private clearIdle(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private isIdle(since: number): boolean {
        const now = Date.now();
        // An always-on worker is never idle, also when it became one while a reclaim was asking the worker.
        return !this.passThrough && this.idleMs > 0
            && this._state === 'ready' && this.inflight === 0 && this.holders.size === 0 && !this.restoring
            && this.lastUse <= since && now - this.lastUse >= this.idleMs && now >= this.leaseUntil;
    }

    private async stopWorker(onStopped?: () => void): Promise<void> {
        this.clearIdle();
        this._state = 'stopping';
        let release!: () => void;
        this.stopping = new Promise<void>((resolve) => {
            release = resolve;
        });
        try {
            if (!await this.worker.stop()) {
                throw new SceneWorkerUnavailableError('Scene worker stop could not confirm exit');
            }
            this.rpc.detachWorker('Scene worker stopped');
            this.enterStopped();
            this.refreshedUuid = null;
            onStopped?.();
        } catch (error) {
            // The process may still be alive: keep it rather than fork a second writer.
            if (this._state === 'stopping') {
                this._state = 'ready';
                this.armIdle();
            }
            throw error;
        } finally {
            this.stopping = null;
            release();
        }
    }

    /** Stop a displaced worker only if it still lacks a command channel. */
    private async stopDisplaced(): Promise<void> {
        if (this.starting) await this.starting.catch(() => undefined);
        while (this.stopping) await this.stopping;
        // An eager or explicit launch may have attached after the host changed the provider.
        if (this._state !== 'ready' || this.rpc.ownsAttachedWorker?.() === true) return;
        this.reopenUuid = null;
        await this.stopWorker();
    }

    private onWorkerExit(exit: ISceneWorkerExit): void {
        if (exit.willRestart || this._state !== 'ready') return;
        // Not asked for by this lifecycle: a crash, an external kill, or a direct sceneWorker.stop().
        console.warn(`[SceneWorker] worker exited (code ${exit.code}, signal ${exit.signal}); state -> stopped`);
        const hadInflight = this.inflight > 0;
        this.clearIdle();
        this.rpc.detachWorker(`Scene worker exited (code ${exit.code}, signal ${exit.signal})`);
        this.enterStopped();
        this.refreshedUuid = null;
        this.generationFloor += UNKNOWN_GENERATION_STRIDE;
        if (this.mode === 'lazy' && exit.crash && hadInflight && !this.disposed) {
            setTimeout(() => {
                if (this._state === 'stopped' && !this.disposed) {
                    void this.ensure().catch((error) => console.error('[SceneWorker] restart after crash failed:', error));
                }
            }, CRASH_RESTART_DELAY_MS).unref?.();
        }
    }
}

/** Names what keeps an idle worker alive. Only an explicit `false` allows the stop. */
export function reclaimBlockReasons(blockers: ISceneReclaimBlockers): string[] {
    if (!blockers || typeof blockers !== 'object') return ['unknown editor state'];
    const reasons: string[] = [];
    if (blockers.dirty !== false) reasons.push('unsaved changes');
    if (blockers.history !== false) reasons.push('undo/redo history');
    if (blockers.busy !== false) reasons.push('editor busy');
    if (blockers.inPreview !== false) reasons.push('preview running');
    if (blockers.particlesPlaying !== false) reasons.push('particles playing');
    if (blockers.animationSession !== false) reasons.push('animation session');
    if (blockers.bakeRunning !== false) reasons.push('bake running');
    return reasons;
}

export { getSceneWorkerLifecycle };

/**
 * Returns the process-wide lifecycle, creating it on first use. An existing one is never torn down, since
 * its worker may hold unsaved edits; asking for an always-on worker promotes it instead.
 */
export function ensureSceneWorkerLifecycle(options: ISceneWorkerLifecycleOptions): SceneWorkerLifecycle {
    const existing = getSceneWorkerLifecycle();
    if (existing) {
        if (options.mode === 'eager' && options.idleMs === 0) existing.promoteToEager();
        return existing;
    }
    const lifecycle = new SceneWorkerLifecycle(options);
    setSceneWorkerLifecycle(lifecycle);
    return lifecycle;
}
