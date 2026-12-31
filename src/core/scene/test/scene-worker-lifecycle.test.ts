jest.mock('../main-process/scene-worker', () => ({ sceneWorker: {} }));
jest.mock('../main-process/rpc', () => ({ Rpc: {} }));
jest.mock('../../assets', () => ({ assetManager: { refreshAsset: jest.fn(), refreshAssetOnly: jest.fn() } }));
jest.mock('../../assets/manager/asset-db', () => ({ reconcileStaleTsceneAssets: jest.fn() }));
jest.mock('../main-process/text-asset-host', () => ({
    textAssetHost: { queryTextPrefabDependencies: jest.fn(), waitForTextAssetImport: jest.fn() },
}));

import type { ISceneReclaimBlockers } from '../common';
import type { ISceneWorkerExit } from '../main-process/scene-worker';
import type { IRpcCallInfo } from '../main-process/rpc';
import {
    ISceneLifecycleHost,
    ISceneRpcDriver,
    ISceneWorkerDriver,
    ISceneWorkerLifecycleOptions,
    SceneWorkerLifecycle,
    SceneWorkerUnavailableError,
    ensureSceneWorkerLifecycle,
    reclaimBlockReasons,
} from '../main-process/lifecycle';
import { disposeSceneWorkerLifecycle, getSceneWorkerLifecycle } from '../main-process/lifecycle-registry';
import { reclaimAfterIdle } from './helpers/fake-scene-worker';

const CLEAN: ISceneReclaimBlockers = {
    dirty: false, history: false, busy: false, inPreview: false, particlesPlaying: false,
    animationSession: false, bakeRunning: false, current: null, generation: 0,
};

class FakeWorker implements ISceneWorkerDriver {
    pid: number | null = null;
    restarting = false;
    autoRestart = true;
    exitHook: ((exit: ISceneWorkerExit) => void) | null = null;
    startCalls = 0;
    stopCalls = 0;
    startResult = true;
    startDelay = 0;
    private nextPid = 1000;

    constructor(private readonly log: string[] = []) {}

    async start(): Promise<boolean> {
        this.startCalls++;
        this.log.push('fork');
        if (this.startDelay) await new Promise(resolve => setTimeout(resolve, this.startDelay));
        if (!this.startResult) return false;
        this.pid = this.nextPid++;
        return true;
    }

    async stop(): Promise<boolean> {
        this.stopCalls++;
        this.pid = null;
        return true;
    }

    crash(code = 1): void {
        this.pid = null;
        this.exitHook?.({ code, signal: null, crash: true, willRestart: false });
    }
}

class FakeRpc implements ISceneRpcDriver {
    gate: unknown = null;
    detached: string[] = [];
    custom = false;
    blockers: ISceneReclaimBlockers = { ...CLEAN };
    blockersError: Error | null = null;
    calls: { module: string; method: string; args: any[] }[] = [];

    constructor(private readonly log: string[] = []) {}

    setWorkerGate(gate: unknown): void { this.gate = gate; }
    detachWorker(reason = ''): void { this.detached.push(reason); }
    hasCustomProvider(): boolean { return this.custom; }
    async requestWorker<T>(module: string, method: string, args: any[]): Promise<T> {
        this.calls.push({ module, method, args });
        this.log.push(`${module}.${method}`);
        if (module === 'Editor' && method === 'queryReclaimBlockers') {
            if (this.blockersError) throw this.blockersError;
            return { ...this.blockers } as unknown as T;
        }
        return undefined as unknown as T;
    }
    methods(): string[] { return this.calls.map(call => `${call.module}.${call.method}`); }
}

class FakeHost implements ISceneLifecycleHost {
    format: 'text' | 'json' = 'text';
    refreshed: string[] = [];
    refreshError: Error | null = null;

    constructor(private readonly log: string[] = []) {}

    async refreshBeforeReopen(uuid: string): Promise<void> {
        this.refreshed.push(uuid);
        this.log.push(`refresh:${uuid}`);
        if (this.refreshError) throw this.refreshError;
    }
    projectFormat(): 'text' | 'json' { return this.format; }
}

/** Every lifecycle a test creates; disposed afterwards so that no idle timer outlives its test. */
const created: SceneWorkerLifecycle[] = [];

function create(mode: 'eager' | 'lazy', idleMs = 1000, extra: Partial<ISceneWorkerLifecycleOptions> = {}) {
    const log: string[] = [];
    const worker = new FakeWorker(log);
    const rpc = new FakeRpc(log);
    const host = new FakeHost(log);
    const lifecycle = new SceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode, idleMs, ...extra }, worker, rpc, host);
    created.push(lifecycle);
    return { worker, rpc, host, lifecycle, log };
}

const call = (module: string, method: string, ...args: any[]): IRpcCallInfo => ({ module, method, args });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Opens `uuid`, lets the worker be reclaimed, and leaves the lifecycle stopped with the reopen pending. */
async function reclaimWith(context: ReturnType<typeof create>, uuid: string | null, generation = 0) {
    await context.lifecycle.use(async () => undefined);
    context.rpc.blockers = { ...CLEAN, current: uuid, generation };
    await expect(reclaimAfterIdle(context.lifecycle)).resolves.toBe(true);
    context.rpc.calls = [];
    context.log.length = 0;
}

describe('SceneWorkerLifecycle', () => {
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(async () => {
        jest.useRealTimers();
        await disposeSceneWorkerLifecycle();
        for (const lifecycle of created.splice(0)) await lifecycle.dispose().catch(() => undefined);
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
    });

    describe('starting on demand', () => {
        it('lazy does not start the worker until a call needs it', async () => {
            const { worker, lifecycle, rpc } = create('lazy');
            expect(lifecycle.state).toBe('stopped');
            expect(lifecycle.passThrough).toBe(false);
            expect(worker.startCalls).toBe(0);
            expect(rpc.gate).toBe(lifecycle);
            expect(worker.autoRestart).toBe(false);

            await expect(lifecycle.use(async () => 'ok')).resolves.toBe('ok');
            expect(worker.startCalls).toBe(1);
            expect(lifecycle.state).toBe('ready');
            expect(lifecycle.status()).toMatchObject({ requested: 'lazy', mode: 'lazy', state: 'ready', starts: 1, pid: 1000 });
            expect(lifecycle.status().lastColdStartMs).not.toBeNull();
            // The first start has no host state to restore: the worker sees exactly the caller's request.
            expect(rpc.calls).toEqual([]);
            await lifecycle.dispose();
        });

        it('eager keeps crash auto-restart, is a pass-through gate and never reclaims with idleMs 0', async () => {
            jest.useFakeTimers();
            const { worker, rpc, lifecycle } = create('eager', 0);
            expect(worker.autoRestart).toBe(true);
            expect(lifecycle.passThrough).toBe(true);
            await lifecycle.launch();
            expect(rpc.calls).toEqual([]);
            await jest.advanceTimersByTimeAsync(10 * 60_000);
            expect(worker.stopCalls).toBe(0);
            expect(lifecycle.state).toBe('ready');
            // The worker restarts itself: the lifecycle does not react to that exit.
            worker.exitHook?.({ code: 1, signal: null, crash: true, willRestart: true });
            expect(lifecycle.state).toBe('ready');
            expect(rpc.detached).toEqual([]);
        });

        it('eager with an idle time is started at launch, reclaimed when idle and started again on demand', async () => {
            jest.useFakeTimers();
            const { worker, lifecycle } = create('eager', 50);
            expect(lifecycle.passThrough).toBe(false);
            await lifecycle.launch();
            await jest.advanceTimersByTimeAsync(60);
            expect(worker.stopCalls).toBe(1);
            expect(lifecycle.state).toBe('stopped');
            await lifecycle.use(async () => undefined);
            expect(worker.startCalls).toBe(2);
        });

        it('concurrent calls fork the worker once', async () => {
            const { worker, lifecycle } = create('lazy');
            worker.startDelay = 20;
            const results = await Promise.all([1, 2, 3].map(n => lifecycle.use(async () => n)));
            expect(results).toEqual([1, 2, 3]);
            expect(worker.startCalls).toBe(1);
        });

        it('a failed start rejects the call and the next call retries', async () => {
            const { worker, lifecycle } = create('lazy');
            worker.startResult = false;
            await expect(lifecycle.use(async () => 1)).rejects.toBeInstanceOf(SceneWorkerUnavailableError);
            expect(lifecycle.state).toBe('stopped');
            worker.startResult = true;
            await expect(lifecycle.use(async () => 2)).resolves.toBe(2);
            expect(worker.startCalls).toBe(2);
        });

        it('fails the start when the worker exits before its host state is restored', async () => {
            const { worker, rpc, lifecycle } = create('lazy');
            await lifecycle.hostEditor(call('Editor', 'setImplicitSaveCheckConflict', true), async () => undefined);
            rpc.requestWorker = async () => {
                worker.pid = null;
                throw new Error('RPC connection disposed');
            };
            await expect(lifecycle.use(async () => 1)).rejects.toThrow('exited during startup');
            expect(lifecycle.state).toBe('stopped');
        });

        it('adopts a worker that already runs instead of forking another', async () => {
            const log: string[] = [];
            const worker = new FakeWorker(log);
            worker.pid = 77;
            const lifecycle = new SceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode: 'eager', idleMs: 0 }, worker, new FakeRpc(log), new FakeHost(log));
            created.push(lifecycle);
            expect(lifecycle.state).toBe('ready');
            await lifecycle.launch();
            expect(worker.startCalls).toBe(0);
        });

        it('starts again on demand after the worker gave up restarting itself', async () => {
            const { worker, lifecycle } = create('eager', 50);
            await lifecycle.launch();
            worker.pid = null;
            await lifecycle.use(async () => undefined);
            expect(worker.startCalls).toBe(2);
        });
    });

    describe('reclaiming', () => {
        it('keeps a lazy worker with idle time zero even on a direct reclaim attempt', async () => {
            jest.useFakeTimers();
            const { worker, rpc, lifecycle } = create('lazy', 0);
            await lifecycle.use(async () => undefined);
            await jest.advanceTimersByTimeAsync(60_000);
            await expect(lifecycle.maybeReclaim()).resolves.toBe(false);
            expect(rpc.calls).toEqual([]);
            expect(worker.stopCalls).toBe(0);
            expect(lifecycle.state).toBe('ready');
        });

        it('reclaims after the idle timeout when nothing blocks', async () => {
            jest.useFakeTimers();
            const { worker, rpc, lifecycle } = create('lazy', 30);
            await lifecycle.use(async () => undefined);
            await jest.advanceTimersByTimeAsync(29);
            expect(worker.stopCalls).toBe(0);
            await jest.advanceTimersByTimeAsync(2);
            expect(worker.stopCalls).toBe(1);
            expect(lifecycle.state).toBe('stopped');
            expect(lifecycle.status().reclaims).toBe(1);
            expect(rpc.detached).toEqual(['Scene worker stopped']);
        });

        it.each(['dirty', 'history', 'busy', 'inPreview', 'particlesPlaying', 'animationSession', 'bakeRunning'] as const)(
            'does not reclaim while %s is reported', async (key) => {
                const { worker, rpc, lifecycle } = create('lazy');
                await lifecycle.use(async () => undefined);
                rpc.blockers = { ...CLEAN, [key]: true };
                await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
                expect(worker.stopCalls).toBe(0);
                expect(lifecycle.state).toBe('ready');
            });

        it('treats an unknown, missing or failing answer as a blocker', async () => {
            const { worker, rpc, lifecycle } = create('lazy');
            await lifecycle.use(async () => undefined);
            rpc.blockers = { ...CLEAN, dirty: undefined as unknown as boolean };
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            rpc.blockers = null as unknown as ISceneReclaimBlockers;
            jest.spyOn(rpc, 'requestWorker').mockResolvedValueOnce(undefined);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            rpc.blockersError = new Error('RPC request timeout: Editor.queryReclaimBlockers');
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            expect(worker.stopCalls).toBe(0);
            expect(lifecycle.state).toBe('ready');
        });

        it('does not reclaim while a call is in flight', async () => {
            const { worker, lifecycle } = create('lazy');
            let finish!: () => void;
            const pending = lifecycle.use(() => new Promise<void>(resolve => { finish = resolve; }));
            await wait(5);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            expect(worker.stopCalls).toBe(0);
            finish();
            await pending;
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
        });

        it('does not reclaim when a call arrives while the worker reports its blockers', async () => {
            const { worker, rpc, lifecycle } = create('lazy');
            await lifecycle.use(async () => undefined);
            const request = rpc.requestWorker.bind(rpc);
            let late: Promise<unknown> | undefined;
            rpc.requestWorker = async (module: string, method: string, args: any[]) => {
                if (method === 'queryReclaimBlockers') late = lifecycle.use(() => wait(20));
                return request(module, method, args) as any;
            };
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            expect(worker.stopCalls).toBe(0);
            await late;
        });

        it('does not reclaim while a holder is attached, and holding never starts the worker', async () => {
            jest.useFakeTimers();
            const { worker, lifecycle } = create('lazy', 10);
            const early = lifecycle.hold();
            expect(worker.startCalls).toBe(0);
            early();
            await lifecycle.use(async () => undefined);
            const release = lifecycle.hold();
            expect(lifecycle.status().holds).toBe(1);
            await jest.advanceTimersByTimeAsync(100);
            expect(worker.stopCalls).toBe(0);
            release();
            release();
            await jest.advanceTimersByTimeAsync(9);
            expect(worker.stopCalls).toBe(0);
            await jest.advanceTimersByTimeAsync(2);
            expect(worker.stopCalls).toBe(1);
        });

        it('keeps the worker for one lease after a shared-session request, without starting it', async () => {
            jest.useFakeTimers();
            const { worker, lifecycle } = create('lazy', 10, { leaseMs: 100 });
            lifecycle.renewLease();
            expect(worker.startCalls).toBe(0);
            await lifecycle.use(async () => undefined);
            lifecycle.renewLease();
            await jest.advanceTimersByTimeAsync(60);
            expect(worker.stopCalls).toBe(0);
            // Sliding: each request starts a new lease.
            lifecycle.renewLease();
            await jest.advanceTimersByTimeAsync(99);
            expect(worker.stopCalls).toBe(0);
            await jest.advanceTimersByTimeAsync(2);
            expect(worker.stopCalls).toBe(1);
            expect(lifecycle.state).toBe('stopped');
        });

        it('retains a worker after an unconfirmed stop and never forks a second writer', async () => {
            const { worker, rpc, lifecycle } = create('lazy');
            await lifecycle.ensure();
            rpc.blockers = { ...CLEAN, current: 'scene-uuid' };
            const stop = jest.spyOn(worker, 'stop').mockResolvedValue(false);
            await expect(reclaimAfterIdle(lifecycle)).rejects.toThrow('confirm exit');
            expect(lifecycle.state).toBe('ready');
            expect(rpc.detached).toEqual([]);
            // The document is still open in that worker: nothing is queued to be opened again.
            expect(lifecycle.reopenOnStart).toBeNull();
            await lifecycle.use(async () => undefined);
            expect(worker.startCalls).toBe(1);
            stop.mockRestore();
        });

        it('under auto, stops reclaiming once the project leaves the text format', async () => {
            const { worker, host, lifecycle } = create('lazy', 1000, { requested: 'auto' });
            await lifecycle.use(async () => undefined);
            host.format = 'json';
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            expect(worker.stopCalls).toBe(0);
            expect(logSpy.mock.calls.filter(([line]) => /no longer uses the text scene format/.test(String(line)))).toHaveLength(1);
            host.format = 'text';
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
        });

        it('an explicit lazy request reclaims whatever the project format is', async () => {
            const { host, lifecycle } = create('lazy', 1000, { requested: 'lazy' });
            await lifecycle.use(async () => undefined);
            host.format = 'json';
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
        });
    });

    describe('the document open at reclaim', () => {
        it('is refreshed from disk before the fork and reopened before the call that needs it', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            const { lifecycle, worker, host, log } = context;
            expect(lifecycle.state).toBe('stopped');
            expect(lifecycle.status().reopenOnStart).toBe('scene-uuid');

            await lifecycle.use(async () => { log.push('Node.query'); }, call('Node', 'query'));
            expect(worker.startCalls).toBe(2);
            expect(log).toEqual(['refresh:scene-uuid', 'fork', 'Editor.open', 'Node.query']);
            expect(context.rpc.calls[0]).toEqual({ module: 'Editor', method: 'open', args: [{ urlOrUUID: 'scene-uuid' }] });
            expect(host.refreshed).toEqual(['scene-uuid']);
            expect(lifecycle.status().reopenOnStart).toBeNull();
        });

        it('is still reopened when the refresh fails, and a failed reopen does not fail the call', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            context.host.refreshError = new Error('asset database is busy');
            context.rpc.requestWorker = async (module: string, method: string, args: any[]) => {
                context.rpc.calls.push({ module, method, args });
                if (method === 'open') throw new Error('asset was deleted');
                return undefined as any;
            };
            await expect(context.lifecycle.use(async () => 'answer', call('Node', 'query'))).resolves.toBe('answer');
            expect(context.rpc.methods()).toEqual(['Editor.open']);
            // Not retried forever.
            expect(context.lifecycle.reopenOnStart).toBeNull();
        });

        it('refreshes changed transitive text prefabs and reimports the root before reopening', async () => {
            const { assetManager } = await import('../../assets');
            const { reconcileStaleTsceneAssets } = await import('../../assets/manager/asset-db');
            const { textAssetHost } = await import('../main-process/text-asset-host');
            const events: string[] = [];
            jest.mocked(assetManager.refreshAsset).mockImplementation(async uuid => { events.push('refresh:' + uuid); return 1; });
            jest.mocked(assetManager.refreshAssetOnly).mockImplementation(async file => { events.push('import:' + file); return 1; });
            jest.mocked(textAssetHost.waitForTextAssetImport).mockImplementation(async uuid => { events.push('wait:' + uuid); });
            jest.mocked(reconcileStaleTsceneAssets).mockImplementation(async () => { events.push('reconcile'); });
            const leaf = { uuid: 'leaf', file: 'Leaf.tprefab', digest: 'new', importedDigest: 'old' };
            const deps = jest.mocked(textAssetHost.queryTextPrefabDependencies)
                .mockReturnValueOnce([{ uuid: 'parent', file: 'Parent.tprefab', digest: 'same', importedDigest: 'same' }, leaf])
                .mockReturnValue([leaf]);
            const worker = new FakeWorker(events);
            const rpc = new FakeRpc(events);
            const lifecycle = new SceneWorkerLifecycle({ mode: 'lazy', idleMs: 1000, enginePath: '/engine', projectPath: '/project' }, worker, rpc);
            created.push(lifecycle);
            await lifecycle.ensure();
            rpc.blockers.current = 'scene-A';
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            events.length = 0;
            await lifecycle.use(async () => undefined, call('Node', 'query'));
            expect(deps).toHaveBeenCalledWith('scene-A');
            expect(deps).toHaveBeenCalledTimes(2);
            expect(events).toEqual(['refresh:scene-A', 'import:Leaf.tprefab', 'wait:leaf', 'import:scene-A', 'wait:scene-A',
                'reconcile', 'fork', 'Editor.open']);
        });

        it('keeps the pending document when opening its replacement fails', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-A');
            const { lifecycle, rpc } = context;
            await expect(lifecycle.use(async () => { throw new Error('missing B'); }, call('Editor', 'open', { urlOrUUID: 'scene-B' })))
                .rejects.toThrow('missing B');
            expect(lifecycle.reopenOnStart).toBe('scene-A');
            expect(rpc.calls).toEqual([]);
            await lifecycle.use(async () => undefined, call('Node', 'query'));
            expect(rpc.calls).toEqual([call('Editor', 'open', { urlOrUUID: 'scene-A' })]);
            expect(lifecycle.reopenOnStart).toBeNull();
        });

        it('is not restored for a call that opens a document itself', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            await context.lifecycle.use(async () => undefined, call('Editor', 'open', { urlOrUUID: 'other' }));
            expect(context.rpc.methods()).toEqual([]);
            expect(context.host.refreshed).toEqual([]);
            expect(context.lifecycle.reopenOnStart).toBeNull();
        });

        it('stays pending across calls that do not depend on it, and is restored by the next one that does', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            const { lifecycle, rpc, log } = context;
            await lifecycle.use(async () => undefined, call('Editor', 'create', { type: 'scene' }));
            await lifecycle.use(async () => undefined, call('Asset', 'assetChanged', 'uuid'));
            await lifecycle.use(async () => undefined, call('Script', 'loadScript'));
            expect(rpc.methods()).toEqual([]);
            expect(lifecycle.reopenOnStart).toBe('scene-uuid');
            // Reclaiming again keeps it: the worker has nothing open to report.
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            expect(lifecycle.reopenOnStart).toBe('scene-uuid');

            log.length = 0;
            await lifecycle.use(async () => undefined, call('Editor', 'create', { type: 'scene' }));
            await lifecycle.use(async () => { log.push('Node.query'); }, call('Node', 'query'));
            // The worker was already running, so the refresh could not precede its fork; it still precedes the open.
            expect(log).toEqual(['fork', 'refresh:scene-uuid', 'Editor.open', 'Node.query']);
        });

        it('is dropped by a close that targets it, and restored first for a close that targets something else', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            const { lifecycle, rpc, worker } = context;
            // Another target may or may not be the same asset: only the worker can tell, with the document back.
            expect(lifecycle.answerIdle(call('Editor', 'close', { urlOrUUID: 'db://assets/Other.scene' }))).toBeUndefined();
            await lifecycle.use(async () => undefined, call('Editor', 'close', { urlOrUUID: 'db://assets/Other.scene' }));
            expect(rpc.methods()).toEqual(['Editor.open']);
            expect(lifecycle.reopenOnStart).toBeNull();

            // The worker has it open again and reports it at the next reclaim.
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            expect(lifecycle.reopenOnStart).toBe('scene-uuid');
            const starts = worker.startCalls;
            expect(lifecycle.answerIdle(call('Editor', 'close', { urlOrUUID: 'scene-uuid' }))).toEqual({ value: true });
            expect(lifecycle.reopenOnStart).toBeNull();
            expect(worker.startCalls).toBe(starts);
        });

        it('is reopened once for concurrent calls, and a later open waits for that reopen', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            const { lifecycle, rpc, log } = context;
            let finishOpen!: () => void;
            rpc.requestWorker = async (module: string, method: string, args: any[]) => {
                rpc.calls.push({ module, method, args });
                log.push(`${module}.${method}`);
                if (method === 'open') await new Promise<void>(resolve => { finishOpen = resolve; });
                return undefined as any;
            };
            const first = lifecycle.use(async () => { log.push('first'); }, call('Node', 'query'));
            const second = lifecycle.use(async () => { log.push('second'); }, call('Node', 'queryNodeTree'));
            const open = lifecycle.use(async () => { log.push('open other'); }, call('Editor', 'open', { urlOrUUID: 'other' }));
            await wait(5);
            expect(log).toEqual(['refresh:scene-uuid', 'fork', 'Editor.open']);
            finishOpen();
            await Promise.all([first, second, open]);
            expect(log).toEqual(['refresh:scene-uuid', 'fork', 'Editor.open', 'first', 'second', 'open other']);
        });

        it('a call during stopping waits for the stop, starts a new worker and sees the document to reopen', async () => {
            const context = create('lazy');
            const { worker, rpc, lifecycle } = context;
            await lifecycle.use(async () => undefined);
            rpc.blockers = { ...CLEAN, current: 'scene-uuid' };
            let finishStop!: () => void;
            const stop = worker.stop.bind(worker);
            worker.stop = async () => {
                worker.stop = stop;
                await new Promise<void>(resolve => { finishStop = resolve; });
                return stop();
            };
            const reclaim = reclaimAfterIdle(lifecycle);
            await wait(5);
            expect(lifecycle.state).toBe('stopping');
            rpc.calls = [];
            const pending = lifecycle.use(async () => 'after', call('Node', 'query'));
            await wait(5);
            expect(worker.startCalls).toBe(1);
            finishStop();
            await reclaim;
            await expect(pending).resolves.toBe('after');
            expect(worker.startCalls).toBe(2);
            expect(rpc.methods()).toEqual(['Editor.open']);
        });

        it('restorePending reopens ahead of a shared-session read and is a no-op otherwise', async () => {
            const context = create('lazy');
            const { lifecycle, worker, rpc } = context;
            await lifecycle.restorePending();
            expect(worker.startCalls).toBe(0);
            await reclaimWith(context, 'scene-uuid');
            await lifecycle.restorePending();
            expect(worker.startCalls).toBe(2);
            expect(rpc.methods()).toEqual(['Editor.open']);
            await lifecycle.restorePending();
            expect(rpc.methods()).toEqual(['Editor.open']);
        });
    });

    describe('answers without a worker', () => {
        it('answers what a stopped worker with nothing to reopen would', async () => {
            const { lifecycle, worker } = create('lazy', 0);
            expect(lifecycle.holdsNoDocument()).toBe(true);
            expect(lifecycle.answerIdle(call('Editor', 'queryCurrent'))).toEqual({ value: null });
            expect(lifecycle.answerIdle(call('Editor', 'hasOpen'))).toEqual({ value: false });
            expect(lifecycle.answerIdle(call('Editor', 'close', {}))).toEqual({ value: true });
            expect(lifecycle.answerIdle(call('Editor', 'close', { urlOrUUID: 'db://assets/Any.scene' }))).toEqual({ value: true });
            expect(lifecycle.answerIdle(call('Undo', 'isDirty'))).toEqual({ value: false });
            expect(lifecycle.answerIdle(call('Undo', 'canUndo'))).toEqual({ value: false });
            expect(lifecycle.answerIdle(call('Redo', 'canRedo'))).toEqual({ value: false });
            // Everything else needs the worker.
            expect(lifecycle.answerIdle(call('Editor', 'open', { urlOrUUID: 'x' }))).toBeUndefined();
            expect(lifecycle.answerIdle(call('Editor', 'save', {}))).toBeUndefined();
            expect(lifecycle.answerIdle(call('Node', 'queryNodeTree'))).toBeUndefined();
            expect(lifecycle.answerIdle(call('Component', 'queryAll'))).toBeUndefined();
            expect(worker.startCalls).toBe(0);
        });

        it('with a document to reopen, only its content needs the worker', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            const { lifecycle } = context;
            expect(lifecycle.holdsNoDocument()).toBe(false);
            expect(lifecycle.answerIdle(call('Editor', 'queryCurrent'))).toBeUndefined();
            expect(lifecycle.answerIdle(call('Editor', 'hasOpen'))).toEqual({ value: true });
            expect(lifecycle.answerIdle(call('Undo', 'isDirty'))).toEqual({ value: false });
            expect(lifecycle.answerIdle(call('Undo', 'canUndo'))).toEqual({ value: false });
            expect(lifecycle.answerIdle(call('Redo', 'canRedo'))).toEqual({ value: false });
            expect(lifecycle.answerIdle(call('Editor', 'close', {}))).toEqual({ value: true });
            expect(lifecycle.holdsNoDocument()).toBe(true);
        });

        it('never answers for a running worker', async () => {
            const { lifecycle } = create('lazy', 0);
            await lifecycle.use(async () => undefined);
            expect(lifecycle.holdsNoDocument()).toBe(false);
            for (const [module, method] of [['Editor', 'queryCurrent'], ['Editor', 'hasOpen'], ['Editor', 'close'], ['Undo', 'isDirty']]) {
                expect(lifecycle.answerIdle(call(module, method))).toBeUndefined();
            }
        });

        it('delivers notifications to a starting or running worker and to a host runtime, never to a stopped one', async () => {
            const { lifecycle, worker, rpc } = create('lazy');
            expect(lifecycle.acceptsNotifications()).toBe(false);
            worker.startDelay = 10;
            const starting = lifecycle.ensure();
            expect(lifecycle.state).toBe('starting');
            expect(lifecycle.acceptsNotifications()).toBe(true);
            await starting;
            expect(lifecycle.acceptsNotifications()).toBe(true);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            expect(lifecycle.acceptsNotifications()).toBe(false);
            rpc.custom = true;
            expect(lifecycle.acceptsNotifications()).toBe(true);
        });
    });

    it.each([null, 'scene-A'])('refuses a stopped close guarded by an old canvas (pending %s)', async uuid => {
        const context = create('lazy');
        if (uuid) await reclaimWith(context, uuid);
        const { lifecycle, worker } = context;
        const starts = worker.startCalls;
        const expectedCanvas = { runtimeId: 'old', uuid: 'scene-A', generation: 1, editRevision: 0 };
        expect(lifecycle.answerIdle(call('Editor', 'close', { save: false, expectedCanvas })))
            .toMatchObject({ error: { code: 'STALE_SNAPSHOT' } });
        expect(worker.startCalls).toBe(starts);
        expect(lifecycle.reopenOnStart).toBe(uuid);
    });

    describe('host editor state', () => {
        const sync = (lifecycle: SceneWorkerLifecycle, answer?: object) =>
            lifecycle.hostEditor<any>(call('Editor', 'querySyncState'), async () => answer);
        const protect = (lifecycle: SceneWorkerLifecycle, on: boolean, send = jest.fn(async () => undefined)) =>
            lifecycle.hostEditor(call('Editor', 'setImplicitSaveCheckConflict', on), send).then(() => send);

        it('rotates stopped runtime IDs on reclaim and keeps them stable between reclaims', async () => {
            const context = create('lazy');
            const { lifecycle, worker } = context;
            const ids = [(await sync(lifecycle)).runtimeId];
            for (let i = 0; i < 2; ++i) {
                await reclaimWith(context, null);
                const state = await sync(lifecycle);
                expect(state.runtimeId).toEqual(expect.any(String));
                expect(state.runtimeId).not.toBe('');
                expect((await sync(lifecycle)).runtimeId).toBe(state.runtimeId);
                ids.push(state.runtimeId);
            }
            expect(new Set(ids).size).toBe(3);
            expect(worker.startCalls).toBe(2);
        });

        it('stops and detaches a worker that could not restore implicit save protection', async () => {
            const { lifecycle, worker, rpc } = create('lazy');
            await protect(lifecycle, true);
            const restore = jest.spyOn(rpc, 'requestWorker').mockRejectedValueOnce(new Error('cannot set protection'));
            const send = jest.fn();
            await expect(lifecycle.use(send)).rejects.toBeInstanceOf(SceneWorkerUnavailableError);
            expect(restore).toHaveBeenCalledWith('Editor', 'setImplicitSaveCheckConflict', [true]);
            expect(send).not.toHaveBeenCalled();
            expect(worker.stopCalls).toBe(1);
            expect(rpc.detached).toHaveLength(1);
            expect(lifecycle.state).toBe('stopped');
        });

        it('confirms the exit of a failed restore before retrying the start', async () => {
            const { lifecycle, worker, rpc } = create('lazy');
            await protect(lifecycle, true);
            jest.spyOn(rpc, 'requestWorker').mockRejectedValueOnce(new Error('cannot set protection'));
            const stop = jest.spyOn(worker, 'stop').mockResolvedValueOnce(false).mockResolvedValueOnce(false);
            const send = jest.fn(async () => 'ok');
            await expect(lifecycle.use(send)).rejects.toThrow('cannot set protection');
            await expect(lifecycle.use(send)).rejects.toThrow('confirm exit');
            expect(send).not.toHaveBeenCalled();
            expect(worker.startCalls).toBe(1);
            expect(lifecycle.state).toBe('stopped');
            await expect(lifecycle.use(send)).resolves.toBe('ok');
            expect(stop).toHaveBeenCalledTimes(3);
            expect(worker.startCalls).toBe(2);
            expect(rpc.methods()).toEqual(['Editor.setImplicitSaveCheckConflict']);
        });

        it('answers while stopped, remembers the save protection and applies it to every worker it starts', async () => {
            const context = create('lazy');
            const { lifecycle, worker, rpc } = context;
            await expect(sync(lifecycle)).resolves.toEqual({
                uuid: null, path: null, runtimeId: expect.any(String), editRevision: 0, busy: false,
                generation: 0, dirty: false, implicitSaveCheckConflict: false, inPreview: false, dependencies: [],
            });
            const send = await protect(lifecycle, true);
            expect(send).not.toHaveBeenCalled();
            await expect(sync(lifecycle)).resolves.toMatchObject({ uuid: null, implicitSaveCheckConflict: true });
            expect(worker.startCalls).toBe(0);

            await lifecycle.use(async () => undefined);
            expect(rpc.calls).toEqual([{ module: 'Editor', method: 'setImplicitSaveCheckConflict', args: [true] }]);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            rpc.calls = [];
            await lifecycle.use(async () => undefined);
            expect(rpc.calls).toEqual([{ module: 'Editor', method: 'setImplicitSaveCheckConflict', args: [true] }]);

            // Turned off again while running: forwarded now, and not re-applied to the next worker.
            const off = await protect(lifecycle, false);
            expect(off).toHaveBeenCalledTimes(1);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            rpc.calls = [];
            await lifecycle.use(async () => undefined);
            expect(rpc.calls).toEqual([]);
        });

        it('keeps the generation increasing across a reclaim, an idle close and a restart', async () => {
            const context = create('lazy');
            const { lifecycle, rpc } = context;
            await lifecycle.use(async () => undefined);
            await expect(sync(lifecycle, { uuid: 'scene-uuid', generation: 3 })).resolves.toMatchObject({ generation: 3 });
            rpc.blockers = { ...CLEAN, current: 'scene-uuid', generation: 5 };
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);

            // The document is closed without a worker: the editor session changed.
            expect(lifecycle.answerIdle(call('Editor', 'close', {}))).toEqual({ value: true });
            await expect(sync(lifecycle)).resolves.toMatchObject({ uuid: null, generation: 6 });

            rpc.calls = [];
            await lifecycle.use(async () => undefined);
            expect(rpc.calls).toEqual([{ module: 'Editor', method: 'seedSessionGeneration', args: [6] }]);
        });

        it('wakes the worker for a sync state while a document waits to be reopened', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid', 4);
            const { lifecycle, rpc, worker } = context;
            await expect(sync(lifecycle, { uuid: 'scene-uuid', generation: 5 })).resolves.toEqual({ uuid: 'scene-uuid', generation: 5 });
            expect(worker.startCalls).toBe(2);
            expect(rpc.methods()).toEqual(['Editor.seedSessionGeneration', 'Editor.open']);
        });

        it('leaves a gap after an exit whose last generation is unknown', async () => {
            const { lifecycle, worker } = create('lazy', 0);
            await lifecycle.use(async () => undefined);
            await sync(lifecycle, { uuid: 'scene-uuid', generation: 9 });
            worker.crash();
            const stopped = await sync(lifecycle);
            expect(stopped.uuid).toBeNull();
            expect(stopped.generation).toBeGreaterThan(9 + 1000);
        });
    });

    describe('crashes, host runtimes and shutdown', () => {
        it('an idle crash leaves the worker stopped until the next call', async () => {
            jest.useFakeTimers();
            const { worker, rpc, lifecycle } = create('lazy', 0);
            await lifecycle.use(async () => undefined);
            worker.crash();
            expect(lifecycle.state).toBe('stopped');
            expect(rpc.detached).toHaveLength(1);
            await jest.advanceTimersByTimeAsync(5000);
            expect(worker.startCalls).toBe(1);
            await lifecycle.use(async () => undefined);
            expect(worker.startCalls).toBe(2);
        });

        it('a crash with a call in flight restarts the worker', async () => {
            jest.useFakeTimers();
            const { worker, lifecycle } = create('lazy', 0);
            let finish!: () => void;
            await lifecycle.ensure();
            const pending = lifecycle.use(() => new Promise<void>(resolve => { finish = resolve; }));
            await jest.advanceTimersByTimeAsync(0);
            worker.crash();
            finish();
            await pending;
            expect(worker.startCalls).toBe(1);
            await jest.advanceTimersByTimeAsync(2500);
            expect(worker.startCalls).toBe(2);
            expect(lifecycle.state).toBe('ready');
        });

        it('follows a worker that somebody else stopped', async () => {
            const { worker, rpc, lifecycle } = create('eager', 0);
            await lifecycle.launch();
            worker.pid = null;
            worker.exitHook?.({ code: 0, signal: null, crash: false, willRestart: false });
            expect(lifecycle.state).toBe('stopped');
            expect(rpc.detached).toHaveLength(1);
            await lifecycle.dispose();
            expect(worker.stopCalls).toBe(0);
        });

        it('never starts on demand while a host runtime is installed, but an explicit start still takes over', async () => {
            const { worker, rpc, lifecycle } = create('lazy', 0);
            rpc.custom = true;
            await expect(lifecycle.use(async () => 1)).rejects.toThrow('host scene command provider');
            await lifecycle.restorePending();
            expect(lifecycle.holdsNoDocument()).toBe(false);
            expect(worker.startCalls).toBe(0);
            await lifecycle.launch();
            expect(worker.startCalls).toBe(1);
        });

        it('stops a worker displaced by a host runtime and forgets its document', async () => {
            const context = create('lazy');
            const { worker, rpc, lifecycle } = context;
            await reclaimWith(context, 'scene-uuid');
            await lifecycle.ensure(call('Editor', 'create'));
            expect(lifecycle.reopenOnStart).toBe('scene-uuid');
            rpc.custom = true;
            lifecycle.workerDisplaced();
            await wait(5);
            expect(worker.stopCalls).toBe(2);
            expect(lifecycle.state).toBe('stopped');
            expect(lifecycle.reopenOnStart).toBeNull();
            // Nothing to stop the second time.
            lifecycle.workerDisplaced();
            await wait(5);
            expect(worker.stopCalls).toBe(2);
        });

        it('waits for a start in progress before stopping a displaced worker', async () => {
            const { worker, rpc, lifecycle } = create('lazy', 0);
            worker.startDelay = 10;
            const starting = lifecycle.ensure();
            rpc.custom = true;
            lifecycle.workerDisplaced();
            await starting;
            await wait(5);
            expect(worker.stopCalls).toBe(1);
            expect(lifecycle.state).toBe('stopped');
        });

        it('promoteToEager keeps the running worker, stops reclaiming it and restores crash auto-restart', async () => {
            jest.useFakeTimers();
            const { worker, lifecycle } = create('lazy', 20, { requested: 'auto' });
            await lifecycle.use(async () => undefined);
            lifecycle.promoteToEager();
            expect(lifecycle.passThrough).toBe(true);
            expect(worker.autoRestart).toBe(true);
            expect(lifecycle.status()).toMatchObject({ requested: 'eager', mode: 'eager', idleMs: 0, state: 'ready' });
            await jest.advanceTimersByTimeAsync(1000);
            expect(worker.stopCalls).toBe(0);
            expect(worker.startCalls).toBe(1);
        });

        it('promoteToEager while an idle reclaim asks the worker for blockers keeps the promoted worker', async () => {
            jest.useFakeTimers();
            const { worker, rpc, lifecycle } = create('lazy', 20);
            await lifecycle.use(async () => undefined);
            const request = rpc.requestWorker.bind(rpc);
            let launched: Promise<void> | undefined;
            rpc.requestWorker = async (module: string, method: string, args: any[]) => {
                if (method === 'queryReclaimBlockers') {
                    // An explicit start arrives while the worker answers that it has nothing to lose.
                    lifecycle.promoteToEager();
                    launched = lifecycle.launch();
                }
                return request(module, method, args) as any;
            };
            // The idle timer fires and begins the reclaim.
            await jest.advanceTimersByTimeAsync(25);
            expect(rpc.methods()).toEqual(['Editor.queryReclaimBlockers']);
            await launched;
            // The worker that the explicit start was told is running is still there, and stays.
            expect(worker.stopCalls).toBe(0);
            expect(rpc.detached).toEqual([]);
            expect(lifecycle.status()).toMatchObject({ requested: 'eager', mode: 'eager', idleMs: 0, state: 'ready', reclaims: 0 });
            await expect(lifecycle.maybeReclaim()).resolves.toBe(false);
            await jest.advanceTimersByTimeAsync(1000);
            expect(worker.stopCalls).toBe(0);
            expect(worker.startCalls).toBe(1);
        });

        it('an explicit start after promotion brings back a reclaimed document', async () => {
            const context = create('lazy');
            await reclaimWith(context, 'scene-uuid');
            context.lifecycle.promoteToEager();
            await context.lifecycle.launch();
            expect(context.log).toEqual(['refresh:scene-uuid', 'fork', 'Editor.open']);
        });

        it('dispose stops a running worker, removes the gate and refuses later calls', async () => {
            const { worker, rpc, lifecycle } = create('lazy');
            await lifecycle.ensure();
            await lifecycle.dispose();
            expect(worker.stopCalls).toBe(1);
            expect(rpc.gate).toBeNull();
            expect(worker.exitHook).toBeNull();
            await expect(lifecycle.ensure()).rejects.toBeInstanceOf(SceneWorkerUnavailableError);
        });

        it('dispose waits for a start in progress and still releases the gate when the stop cannot be confirmed', async () => {
            const { worker, rpc, lifecycle } = create('lazy');
            worker.startDelay = 10;
            const starting = lifecycle.ensure();
            jest.spyOn(worker, 'stop').mockResolvedValue(false);
            await expect(lifecycle.dispose()).rejects.toThrow('confirm exit');
            await starting;
            expect(rpc.gate).toBeNull();
        });
    });

    describe('the process-wide lifecycle', () => {
        it('is created once; asking for an always-on worker promotes it instead of replacing it', async () => {
            const { sceneWorker } = jest.requireMock('../main-process/scene-worker');
            const { Rpc } = jest.requireMock('../main-process/rpc');
            const worker = new FakeWorker();
            Object.assign(sceneWorker, {
                start: () => worker.start(), stop: () => worker.stop(), autoRestart: true, exitHook: null,
            });
            Object.defineProperty(sceneWorker, 'pid', { configurable: true, get: () => worker.pid });
            Object.defineProperty(sceneWorker, 'restarting', { configurable: true, get: () => false });
            const rpc = new FakeRpc();
            Object.assign(Rpc, {
                setWorkerGate: (gate: unknown) => rpc.setWorkerGate(gate), detachWorker: () => rpc.detachWorker(),
                requestWorker: (module: string, method: string, args: any[]) => rpc.requestWorker(module, method, args),
                hasCustomProvider: () => false,
            });

            const lazy = ensureSceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode: 'lazy', idleMs: 180000, requested: 'auto' });
            expect(getSceneWorkerLifecycle()).toBe(lazy);
            await lazy.use(async () => undefined);
            const pid = worker.pid;

            // A second on-demand request changes nothing.
            expect(ensureSceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode: 'lazy', idleMs: 5 })).toBe(lazy);
            expect(lazy.status()).toMatchObject({ mode: 'lazy', idleMs: 180000 });

            const eager = ensureSceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode: 'eager', idleMs: 0 });
            expect(eager).toBe(lazy);
            expect(eager.passThrough).toBe(true);
            await eager.launch();
            expect(worker.pid).toBe(pid);
            expect(worker.stopCalls).toBe(0);
            expect(worker.startCalls).toBe(1);

            await disposeSceneWorkerLifecycle();
            expect(getSceneWorkerLifecycle()).toBeNull();
            expect(worker.stopCalls).toBe(1);
        });
    });
});

describe('reclaimBlockReasons', () => {
    it('names each blocker and allows a stop only for explicit false answers', () => {
        expect(reclaimBlockReasons(CLEAN)).toEqual([]);
        expect(reclaimBlockReasons({ ...CLEAN, dirty: true, particlesPlaying: true })).toEqual(['unsaved changes', 'particles playing']);
        expect(reclaimBlockReasons({
            ...CLEAN, history: true, busy: true, inPreview: true, animationSession: true, bakeRunning: true,
        })).toEqual(['undo/redo history', 'editor busy', 'preview running', 'animation session', 'bake running']);
        expect(reclaimBlockReasons({} as ISceneReclaimBlockers)).toHaveLength(7);
        expect(reclaimBlockReasons(undefined as unknown as ISceneReclaimBlockers)).toEqual(['unknown editor state']);
    });
});
