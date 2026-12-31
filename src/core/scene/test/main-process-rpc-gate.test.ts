jest.mock('../../assets', () => ({ assetManager: {} }));
jest.mock('../../scripting', () => ({ __esModule: true, default: {} }));
jest.mock('../scene-configs', () => ({ sceneConfigInstance: {} }));
jest.mock('../../base/i18n', () => ({ __esModule: true, default: {} }));
jest.mock('../main-process/scene-worker', () => ({ sceneWorker: {} }));

import { RpcProxy, WorkerSceneCommandProvider } from '../main-process/rpc';
import type { IRpcWorkerGate } from '../main-process/rpc';
import { SceneWorkerLifecycle, SceneWorkerUnavailableError } from '../main-process/lifecycle';
import type { ISceneWorkerLifecycleOptions } from '../main-process/lifecycle';
import { lightFXBakeHost } from '../main-process/lightfx-bake-host';
import { reflectionProbeBakeHost } from '../main-process/reflection-probe-bake-host';
import { FakeProcess, FakeWorker, NOTHING_TO_LOSE, reclaimAfterIdle } from './helpers/fake-scene-worker';

/** Every lifecycle a test creates; disposed afterwards whatever the test's outcome. */
const created: SceneWorkerLifecycle[] = [];

function setup(mode: 'eager' | 'lazy', idleMs = 0, extra: Partial<ISceneWorkerLifecycleOptions> = {}) {
    const rpc = new RpcProxy();
    rpc.startHost();
    const worker = new FakeWorker(rpc);
    const host = { refreshBeforeReopen: jest.fn(async () => undefined), projectFormat: () => 'text' as const };
    const lifecycle = new SceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode, idleMs, ...extra }, worker, rpc, host);
    created.push(lifecycle);
    return { rpc, worker, lifecycle, host };
}

function gate(overrides: Partial<IRpcWorkerGate> = {}): IRpcWorkerGate {
    return {
        passThrough: false,
        state: 'ready',
        use: async send => send(),
        settled: async () => undefined,
        answerIdle: () => undefined,
        hostEditor: async (_call, send) => send(),
        workerDisplaced: () => undefined,
        ...overrides,
    };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

describe('main-process Rpc host / worker split', () => {
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(async () => {
        for (const lifecycle of created.splice(0)) await lifecycle.dispose().catch(() => undefined);
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
    });

    describe('with a gate', () => {
        it('cold-starts a shared-session command without replacing its epoch', async () => {
            const rpc = new RpcProxy();
            rpc.startHost();
            const child = new FakeProcess(() => false);
            const session = rpc.getSharedSession();
            const epoch = session.version.epoch;
            rpc.setWorkerGate(gate({
                state: 'stopped',
                use: async (send) => {
                    rpc.attachWorker(child as any);
                    return send();
                },
            }));
            const result = await session.command({ source: 'editor', operationId: 'first', expected: session.version,
                module: 'Editor', method: 'hasOpen', args: [] });
            expect(result).toMatchObject({ value: false, version: { epoch } });
            expect(session.version.epoch).toBe(epoch);
            rpc.dispose();
        });

        it('keeps an external provider authoritative, including stale worker detach', async () => {
            const rpc = new RpcProxy();
            const use = jest.fn();
            rpc.setWorkerGate(gate({ state: 'stopped', use }));
            const worker = rpc.attachWorker(new FakeProcess() as any);
            const request = jest.fn(async () => 'editor');
            rpc.setCommandProvider({ request });
            worker.dispose();
            rpc.detachWorker();
            await expect(rpc.getInstance().request('Editor', 'hasOpen')).resolves.toBe('editor');
            expect(use).not.toHaveBeenCalled();
            rpc.dispose();
        });

        it('serves host modules (POST /rpc) without a worker', async () => {
            const rpc = new RpcProxy();
            rpc.startHost();
            expect(rpc.isConnect()).toBeFalsy();
            await expect(rpc.getInstance().executeLocal('assetManager' as any, 'missing' as any, [])).rejects.toThrow(/Method not found/);
        });

        it('drops notify while no worker is attached and sends it once attached', () => {
            const rpc = new RpcProxy();
            rpc.startHost();
            // Without a gate nothing can start a worker later: the missing provider is an error, as before.
            expect(() => rpc.getInstance().notify('Editor' as any, 'hasOpen' as any)).toThrow('No Scene command provider is installed');
            rpc.setWorkerGate(gate({ state: 'stopped' }));
            expect(() => rpc.getInstance().notify('Editor' as any, 'hasOpen' as any)).not.toThrow();
            const child = new FakeProcess();
            rpc.attachWorker(child as any);
            rpc.getInstance().notify('Editor' as any, 'hasOpen' as any);
            expect(child.sent).toEqual([{ type: 'notify', module: 'Editor', method: 'hasOpen', args: [] }]);
        });

        it('routes a request through the worker gate with its module, method and arguments', async () => {
            const rpc = new RpcProxy();
            rpc.startHost();
            const child = new FakeProcess(() => true);
            const calls: any[] = [];
            rpc.setWorkerGate(gate({
                state: 'stopped',
                use: async (send, call) => {
                    calls.push(call);
                    rpc.attachWorker(child as any);
                    return send();
                },
            }));
            await expect(rpc.getInstance().request('Editor', 'open', [{ urlOrUUID: 'db://assets/Main.scene' }], { timeout: 4321 })).resolves.toBe(true);
            expect(calls).toEqual([{ module: 'Editor', method: 'open', args: [{ urlOrUUID: 'db://assets/Main.scene' }] }]);
            expect(child.requests()).toEqual(['Editor.open']);
        });

        it('rejects requests still waiting when the worker is detached, and new ones at once', async () => {
            const rpc = new RpcProxy();
            const child = new FakeProcess(null);
            rpc.attachWorker(child as any);
            const pending = rpc.getInstance().request('Editor', 'hasOpen');
            rpc.detachWorker('Scene worker stopped');
            await expect(pending).rejects.toThrow('Scene worker stopped');
            await expect(rpc.getInstance().request('Editor', 'hasOpen')).rejects.toThrow('No Scene command provider is installed');
            await expect(rpc.requestWorker('Editor', 'hasOpen', [])).rejects.toThrow('not attached');
        });

        it('answers from the gate without a worker, skips notifications, and waits out a stop in progress', async () => {
            const rpc = new RpcProxy();
            rpc.startHost();
            const use = jest.fn();
            let state: IRpcWorkerGate['state'] = 'stopped';
            let settle!: () => void;
            const settled = new Promise<void>(resolve => { settle = resolve; });
            const answerIdle = jest.fn((call: { method: string }) => call.method === 'queryCurrent' ? { value: null } : undefined);
            const stoppable = gate({ use, answerIdle, settled: () => settled });
            Object.defineProperty(stoppable, 'state', { get: () => state });
            rpc.setWorkerGate(stoppable);

            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).resolves.toBeNull();
            for (const [module, method] of [['Asset', 'assetAdded'], ['Asset', 'assetChanged'], ['Asset', 'assetDeleted'], ['Script', 'scriptChange'],
                ['Script', 'loadScript'], ['Script', 'removeScript'], ['Script', 'investigatePackerDriver']] as const) {
                await expect((rpc.getInstance() as any).request(module, method, ['uuid'])).resolves.toBeUndefined();
            }
            expect(use).not.toHaveBeenCalled();
            // A notification is never answered by the gate, only skipped.
            expect(answerIdle.mock.calls.map(([call]) => call.method)).toEqual(['queryCurrent']);

            state = 'stopping';
            await expect((rpc.getInstance() as any).request('Asset', 'assetChanged', ['uuid'])).resolves.toBeUndefined();
            let answered = false;
            const waiting = rpc.getInstance().request('Editor', 'queryCurrent').then(value => { answered = true; return value; });
            await flush();
            expect(answered).toBe(false);
            state = 'stopped';
            settle();
            await expect(waiting).resolves.toBeNull();
            expect(use).not.toHaveBeenCalled();

            // A script query is not a notification: it needs the worker.
            use.mockResolvedValueOnce('cid');
            await expect(rpc.getInstance().request('Script', 'queryScriptCid', ['uuid'])).resolves.toBe('cid');
            expect(use).toHaveBeenCalledTimes(1);
        });
    });

    it.each<['eager' | 'lazy', 'setCommandProvider' | 'resetCommandProvider']>([
        ['eager', 'setCommandProvider'],
        ['eager', 'resetCommandProvider'],
        ['lazy', 'setCommandProvider'],
    ])('%s launch keeps its worker when the host calls %s before attachment', async (mode, action) => {
        const { rpc, worker, lifecycle } = setup(mode);
        const start = worker.start.bind(worker);
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        worker.start = async () => { await pending; return start(); };

        const launching = lifecycle.launch();
        try {
            expect(lifecycle.state).toBe('starting');
            expect(worker.process).toBeNull();
            if (action === 'setCommandProvider') {
                rpc.setCommandProvider({ request: async () => 'host' });
            } else {
                rpc.resetCommandProvider();
            }
        } finally {
            release();
        }
        await launching;
        await flush();

        expect(lifecycle.state).toBe('ready');
        expect(worker.stopCalls).toBe(0);
        expect(rpc.hasCustomProvider()).toBe(false);
        expect(rpc.isConnect()).toBe(true);
        worker.handler = () => 'worker';
        await expect(rpc.request('Editor', 'queryCurrent')).resolves.toBe('worker');
        expect(worker.startCalls).toBe(1);
    });

    describe('with an on-demand lifecycle', () => {
        it('answers state queries of a stopped worker without starting it, also through the shared session', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            expect(rpc.canStartWorker()).toBe(true);
            expect(rpc.isWorkerIdle()).toBe(true);
            const facade = rpc.getInstance();
            await expect(facade.request('Editor', 'queryCurrent')).resolves.toBeNull();
            await expect(facade.request('Editor', 'hasOpen')).resolves.toBe(false);
            await expect(facade.request('Editor', 'close', [{}])).resolves.toBe(true);
            await expect(facade.request('Undo', 'isDirty')).resolves.toBe(false);
            await expect(facade.request('Undo', 'canUndo', [])).resolves.toBe(false);
            await expect(facade.request('Redo', 'canRedo', [])).resolves.toBe(false);

            const session = rpc.getSharedSession();
            const before = session.version;
            await expect(facade.request('Editor', 'queryCurrent')).resolves.toBeNull();
            await expect(session.read(async provider => provider.request('Editor', 'queryCurrent', []))).resolves.toBeNull();
            expect(session.version).toEqual(before);
            expect(session.isWorkerIdle()).toBe(true);

            expect(worker.startCalls).toBe(0);
            expect(lifecycle.state).toBe('stopped');
            await lifecycle.dispose();
        });

        it('starts the worker once for the first call that needs it and reports it running', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            worker.handler = (module, method) => `${module}.${method}`;
            const [tree, all] = await Promise.all([
                rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any),
                rpc.getInstance().request('Component', 'queryAll'),
            ]);
            expect([tree, all]).toEqual(['Node.queryNodeTree', 'Component.queryAll']);
            expect(worker.startCalls).toBe(1);
            expect(rpc.isWorkerIdle()).toBe(false);
            expect(rpc.isConnect()).toBe(true);
            // Running: the worker answers for itself.
            worker.handler = (_module, method) => method === 'hasOpen';
            await expect(rpc.getInstance().request('Editor', 'hasOpen')).resolves.toBe(true);
            await lifecycle.dispose();
            expect(rpc.isConnect()).toBeFalsy();
        });

        it('delivers a notification that arrives while the worker starts, and never starts one for it', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            await expect(rpc.getInstance().request('Asset', 'assetChanged', ['a'])).resolves.toBeUndefined();
            expect(worker.startCalls).toBe(0);

            let release!: () => void;
            const hold = new Promise<void>(resolve => { release = resolve; });
            const start = worker.start.bind(worker);
            worker.start = async () => { await hold; return start(); };
            const first = rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any);
            await flush();
            expect(lifecycle.state).toBe('starting');
            const notification = rpc.getInstance().request('Asset', 'assetChanged', ['b']);
            release();
            await Promise.all([first, notification]);
            expect(worker.startCalls).toBe(1);
            expect(worker.process!.requests()).toEqual(['Node.queryNodeTree', 'Asset.assetChanged']);
            await lifecycle.dispose();
        });

        it('answers host editor calls while stopped and applies the remembered protection before the first request', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            await expect(rpc.requestHostEditor('querySyncState', [])).resolves.toEqual({
                uuid: null, path: null, runtimeId: expect.any(String), editRevision: 0, busy: false,
                generation: 0, dirty: false, implicitSaveCheckConflict: false, inPreview: false, dependencies: [],
            });
            await expect(rpc.requestHostEditor('setImplicitSaveCheckConflict', [true])).resolves.toBeUndefined();
            await expect(rpc.requestHostEditor('querySyncState', [])).resolves.toMatchObject({ implicitSaveCheckConflict: true });
            expect(worker.startCalls).toBe(0);

            worker.handler = (_module, method) => method === 'querySyncState' ? { uuid: 'scene', generation: 2 } : undefined;
            await rpc.getInstance().request('Editor', 'open', [{ urlOrUUID: 'scene' }]);
            expect(worker.process!.sent.filter(message => message.type === 'request').map(message => [message.method, message.args]))
                .toEqual([['setImplicitSaveCheckConflict', [true]], ['open', [{ urlOrUUID: 'scene' }]]]);
            await expect(rpc.requestHostEditor('querySyncState', [])).resolves.toEqual({ uuid: 'scene', generation: 2 });
            await lifecycle.dispose();
        });

        it('reopens the reclaimed document for the next call and keeps the shared session epoch across the restart', async () => {
            const { rpc, worker, lifecycle, host } = setup('lazy', 1000);
            const session = rpc.getSharedSession();
            worker.handler = (_module, method) => method === 'queryReclaimBlockers'
                ? { ...NOTHING_TO_LOSE, current: 'scene', generation: 1 }
                : method;
            await rpc.getInstance().request('Editor', 'open', [{ urlOrUUID: 'scene' }]);
            const running = session.version.epoch;
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            // Detaching ends the session a client was following.
            const stopped = session.version.epoch;
            expect(stopped).not.toBe(running);
            await expect(rpc.getInstance().request('Editor', 'hasOpen')).resolves.toBe(true);
            expect(worker.startCalls).toBe(1);

            await expect(rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any)).resolves.toBe('queryNodeTree');
            expect(worker.startCalls).toBe(2);
            expect(host.refreshBeforeReopen).toHaveBeenCalledWith('scene');
            expect(worker.process!.sent.filter(message => message.type === 'request').map(message => message.method))
                .toEqual(['seedSessionGeneration', 'open', 'queryNodeTree']);
            // Attaching the new worker does not start another session.
            expect(session.version.epoch).toBe(stopped);
            await lifecycle.dispose();
        });

        it('runs a call that arrives while an idle reclaim stops the worker once, on the next worker and in its session', async () => {
            const { rpc, worker, lifecycle } = setup('lazy', 1000);
            const session = rpc.getSharedSession();
            worker.handler = (module, method) => method === 'queryReclaimBlockers' ? NOTHING_TO_LOSE : `${module}.${method}`;
            await rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any);
            const reclaimed = worker.process!;
            const running = session.version.epoch;

            // The worker takes a while to exit.
            let exit!: () => void;
            const exiting = new Promise<void>(resolve => { exit = resolve; });
            const stop = worker.stop.bind(worker);
            worker.stop = async () => { await exiting; return stop(); };
            const reclaim = reclaimAfterIdle(lifecycle);
            await flush();
            expect(lifecycle.state).toBe('stopping');

            const created = rpc.getInstance().request('Node', 'createByType', [{ nodeType: 'Empty' }] as any);
            await flush();
            expect(worker.startCalls).toBe(1);
            exit();
            await expect(reclaim).resolves.toBe(true);

            // Not run on the new worker and then rejected for the session the stop ended: a retry would create twice.
            await expect(created).resolves.toBe('Node.createByType');
            expect(worker.startCalls).toBe(2);
            expect(reclaimed.requests()).not.toContain('Node.createByType');
            expect(worker.process!.requests().filter(name => name === 'Node.createByType')).toHaveLength(1);
            expect(session.version.epoch).not.toBe(running);
            await lifecycle.dispose();
        });

        it('reads a state probe from the running worker itself: no start and no use of the worker', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            const session = rpc.getSharedSession();
            const use = jest.spyOn(lifecycle, 'use');
            const probe = () => session.read(provider => provider.request('Undo', 'isDirty', []), { probe: true });

            // Where a plain read would start the worker, a probe finds no backend.
            await expect(probe()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
            expect(worker.startCalls).toBe(0);
            expect(use).not.toHaveBeenCalled();

            worker.handler = (_module, method) => method === 'isDirty';
            await rpc.getInstance().request('Editor', 'open', [{ urlOrUUID: 'scene' }]);
            use.mockClear();
            await expect(probe()).resolves.toBe(true);
            expect(use).not.toHaveBeenCalled();
            expect(worker.process!.requests()).toEqual(['Editor.open', 'Undo.isDirty']);
            // The same read without `probe` is a use of the worker, which moves its idle time.
            await expect(session.read(provider => provider.request('Undo', 'isDirty', []))).resolves.toBe(true);
            expect(use).toHaveBeenCalledTimes(1);
            await lifecycle.dispose();
        });

        it('keeps a worker that an explicit start makes always-on while its idle reclaim asks it for blockers', async () => {
            const { rpc, worker, lifecycle } = setup('lazy', 1000);
            worker.handler = (_module, method) => {
                if (method !== 'queryReclaimBlockers') return method;
                // Scene.startupWorker() arrives while the worker answers: the lifecycle is promoted, the worker kept.
                lifecycle.promoteToEager();
                return NOTHING_TO_LOSE;
            };
            await rpc.getInstance().request('Editor', 'open', [{ urlOrUUID: 'scene' }]);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(false);
            expect(worker.stopCalls).toBe(0);
            expect(lifecycle.state).toBe('ready');
            expect(lifecycle.passThrough).toBe(true);
            // Always-on means no gate: without its worker every call would fail until somebody started one.
            await expect(rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any)).resolves.toBe('queryNodeTree');
            expect(worker.startCalls).toBe(1);
            await lifecycle.dispose();
        });

        it.each(['before', 'after'])('rejects an old write when the host takes over %s worker attachment', async phase => {
            const { rpc, worker, lifecycle } = setup('lazy');
            let release!: () => void;
            const pending = new Promise<void>(resolve => { release = resolve; });
            const start = worker.start.bind(worker);
            worker.start = async () => {
                if (phase === 'before') await pending;
                const started = await start();
                if (phase === 'after') await pending;
                return started;
            };
            const write = rpc.request('Editor', 'open', [{ urlOrUUID: 'old-document' }]);
            const query = rpc.requestHostEditor('querySyncState', []);
            await flush();
            expect(lifecycle.state).toBe('starting');
            expect(worker.startCalls).toBe(phase === 'before' ? 0 : 1);
            const host = { request: jest.fn(async () => 'host'), dispose: jest.fn() };
            const registration = rpc.setCommandProvider(host);
            const session = rpc.getSharedSession();
            const epoch = session.version.epoch;
            release();
            await Promise.all([write, query].map(result => expect(result).rejects.toBeInstanceOf(SceneWorkerUnavailableError)));
            await flush();
            expect(worker.stopCalls).toBe(1);
            expect(worker.pid).toBeNull();
            expect(worker.process!.requests()).toEqual([]);
            expect(lifecycle.state).toBe('stopped');
            expect(rpc.hasCustomProvider()).toBe(true);
            expect(session.version.epoch).toBe(epoch);
            expect(host.dispose).not.toHaveBeenCalled();
            expect(host.request).not.toHaveBeenCalled();
            await expect(rpc.request('Editor', 'hasOpen')).resolves.toBe('host');
            registration.dispose();
        });

        it('stops a displaced child even when takeover interrupts the protection RPC', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            await rpc.requestHostEditor('setImplicitSaveCheckConflict', [true]);
            const host = { request: jest.fn(), dispose: jest.fn() };
            let registration!: ReturnType<typeof rpc.setCommandProvider>;
            worker.handler = (_module, method) => {
                if (method === 'setImplicitSaveCheckConflict') registration = rpc.setCommandProvider(host);
            };
            await expect(rpc.request('Editor', 'open', [{ urlOrUUID: 'old-document' }]))
                .rejects.toBeInstanceOf(SceneWorkerUnavailableError);
            expect(worker.process!.requests()).toEqual(['Editor.setImplicitSaveCheckConflict']);
            expect(worker.stopCalls).toBe(1);
            expect(worker.pid).toBeNull();
            expect(lifecycle.state).toBe('stopped');
            expect(rpc.hasCustomProvider()).toBe(true);
            expect(host.request).not.toHaveBeenCalled();
            expect(host.dispose).not.toHaveBeenCalled();
            registration.dispose();
        });

        it('forgets a reclaimed document after a host takes over and releases its registration', async () => {
            const { rpc, worker, lifecycle } = setup('lazy', 1000);
            worker.handler = (_module, method) => method === 'queryReclaimBlockers'
                ? { ...NOTHING_TO_LOSE, current: 'scene-A' } : method;
            await rpc.request('Editor', 'open', [{ urlOrUUID: 'scene-A' }]);
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            expect(lifecycle.reopenOnStart).toBe('scene-A');
            const registration = rpc.setCommandProvider({ request: async () => undefined });
            registration.dispose();
            expect(lifecycle.reopenOnStart).toBeNull();
            await rpc.request('Component', 'queryAll');
            expect(worker.process!.requests()).toEqual(['Component.queryAll']);
        });

        it('isolates a pending refresh from the next runtime after host takeover', async () => {
            const { rpc, worker, lifecycle, host } = setup('lazy', 1000);
            worker.handler = (_module, method) => method === 'queryReclaimBlockers'
                ? { ...NOTHING_TO_LOSE, current: 'scene-A' } : method;
            await lifecycle.ensure();
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            await rpc.request('Script', 'queryScriptCid', ['uuid']);
            let finish!: () => void;
            host.refreshBeforeReopen.mockImplementationOnce(() => new Promise<undefined>(resolve => { finish = () => resolve(undefined); }));
            const old = rpc.request('Editor', 'queryCurrent');
            await flush();
            expect(host.refreshBeforeReopen).toHaveBeenCalledWith('scene-A');
            const registration = rpc.setCommandProvider({ request: jest.fn() });
            await lifecycle.settled();
            registration.dispose();
            const fresh = rpc.request('Component', 'queryAll');
            await flush();
            finish();
            await expect(old).rejects.toBeInstanceOf(SceneWorkerUnavailableError);
            await expect(fresh).resolves.toBe('queryAll');
            expect(worker.process!.requests()).toEqual(['Component.queryAll']);
        });

        it('allows an explicit launch to replace a host even with a lazy gate', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            const dispose = jest.fn();
            rpc.setCommandProvider({ request: async () => 'host', dispose });
            await lifecycle.launch();
            expect(dispose).toHaveBeenCalledTimes(1);
            expect(rpc.hasCustomProvider()).toBe(false);
            expect(worker.startCalls).toBe(1);
        });

        it('rejects guarded closes through the stopped gate without consuming a pending reopen', async () => {
            const { rpc, worker, lifecycle } = setup('lazy', 1000);
            const expectedCanvas = { runtimeId: 'old', uuid: 'scene-A', generation: 1, editRevision: 0 };
            const close = () => rpc.request('Editor', 'close', [{ save: false, expectedCanvas }]);
            await expect(close()).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
            expect(worker.startCalls).toBe(0);
            worker.handler = () => ({ ...NOTHING_TO_LOSE, current: 'scene-A' });
            await lifecycle.ensure();
            await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
            await expect(close()).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
            expect(worker.startCalls).toBe(1);
            expect(lifecycle.reopenOnStart).toBe('scene-A');
        });

        it('bypasses the gate for a host provider and never starts a worker next to it', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            const use = jest.spyOn(lifecycle, 'use');
            const hostEditor = jest.spyOn(lifecycle, 'hostEditor');
            const request = jest.fn(async (_module: string, method: string) => `host:${method}`);
            const registration = rpc.setCommandProvider({ request, isConnect: () => true });
            expect(rpc.hasCustomProvider()).toBe(true);
            expect(rpc.canStartWorker()).toBe(false);
            expect(rpc.isWorkerIdle()).toBe(false);
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).resolves.toBe('host:queryCurrent');
            await expect(rpc.getInstance().request('Asset', 'assetChanged', ['a'])).resolves.toBe('host:assetChanged');
            await expect(rpc.requestHostEditor('querySyncState', [])).resolves.toBe('host:querySyncState');
            await expect(rpc.getSharedSession().request('Node', 'query', [])).resolves.toBe('host:query');
            expect(use).not.toHaveBeenCalled();
            expect(hostEditor).not.toHaveBeenCalled();
            expect(worker.startCalls).toBe(0);
            expect(lifecycle.holdsNoDocument()).toBe(false);

            // Once the host removes its provider, the worker is available on demand again.
            registration.dispose();
            expect(rpc.canStartWorker()).toBe(true);
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).resolves.toBeNull();
            await lifecycle.dispose();
        });

        it('does not take over a WorkerSceneCommandProvider the host created itself', async () => {
            const { rpc, worker, lifecycle } = setup('lazy');
            const hostProcess = new FakeProcess(() => 'host worker');
            rpc.setCommandProvider(new WorkerSceneCommandProvider(hostProcess as any));
            expect(rpc.hasCustomProvider()).toBe(true);
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).resolves.toBe('host worker');
            await expect(rpc.requestWorker('Editor', 'queryReclaimBlockers', [])).rejects.toThrow('not attached');
            // The lifecycle's detach is for its own worker only.
            rpc.detachWorker('Scene worker stopped');
            await expect(rpc.getInstance().request('Editor', 'hasOpen')).resolves.toBe('host worker');
            expect(worker.startCalls).toBe(0);
            expect(hostProcess.listenerCount('message')).toBe(1);
            await lifecycle.dispose();
        });

        it.each<[string, (rpc: RpcProxy) => void, boolean]>([
            ['installs its own provider', rpc => { rpc.setCommandProvider({ request: async () => 'host' }); }, true],
            ['clears the provider', rpc => { rpc.resetCommandProvider(); }, false],
            ['calls startup() for a webview runtime', rpc => { rpc.startup(); }, false],
        ])('stops the attached worker when the host %s', async (_name, displace, hostRuntime) => {
            const { rpc, worker, lifecycle } = setup('lazy');
            await rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any);
            const process = worker.process!;
            // What the stopping worker asks to decide whether its AssetDB and script listeners still have a recipient.
            let hostRuntimeAtStop: boolean | undefined;
            const stop = worker.stop.bind(worker);
            worker.stop = async () => { hostRuntimeAtStop = rpc.hasCustomProvider(); return stop(); };
            displace(rpc);
            await flush();
            await flush();
            expect(worker.stopCalls).toBe(1);
            expect(hostRuntimeAtStop).toBe(hostRuntime);
            expect(lifecycle.state).toBe('stopped');
            expect(process.listenerCount('message')).toBe(0);
            await lifecycle.dispose();
            expect(worker.stopCalls).toBe(1);
        });

        it('keeps the host executor and releases the previous worker\'s unfinished bake transactions on attach', async () => {
            const lightfx = jest.spyOn(lightFXBakeHost, 'dispose').mockResolvedValue(undefined);
            const probe = jest.spyOn(reflectionProbeBakeHost, 'dispose').mockResolvedValue(undefined);
            try {
                const { rpc, worker, lifecycle } = setup('lazy');
                const facade = rpc.getInstance();
                await facade.request('Node', 'queryNodeTree', [{ path: '' }] as any);
                expect(lightfx).toHaveBeenCalledTimes(1);
                worker.exit(1, true);
                expect(lifecycle.state).toBe('stopped');
                await facade.request('Node', 'queryNodeTree', [{ path: '' }] as any);
                expect(worker.startCalls).toBe(2);
                expect(lightfx).toHaveBeenCalledTimes(2);
                expect(probe).toHaveBeenCalledTimes(2);
                // Still the same started Rpc: host modules never went away.
                expect(rpc.getInstance()).toBe(facade);
                await lifecycle.dispose();
            } finally {
                lightfx.mockRestore();
                probe.mockRestore();
            }
        });
    });

    describe('with an always-on lifecycle', () => {
        it('is a pass-through: no provider is an error, and a running worker is called directly', async () => {
            const { rpc, worker, lifecycle } = setup('eager');
            const use = jest.spyOn(lifecycle, 'use');
            const answerIdle = jest.spyOn(lifecycle, 'answerIdle');
            const hostEditor = jest.spyOn(lifecycle, 'hostEditor');
            expect(lifecycle.passThrough).toBe(true);
            expect(rpc.canStartWorker()).toBe(false);
            expect(rpc.isWorkerIdle()).toBe(false);
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).rejects.toThrow('No Scene command provider is installed');
            await expect(rpc.requestHostEditor('querySyncState', [])).rejects.toThrow('No Scene command provider is installed');
            expect(() => rpc.getInstance().notify('Editor' as any, 'hasOpen' as any)).toThrow('No Scene command provider is installed');
            await expect(rpc.getSharedSession().request('Editor', 'queryCurrent', [])).rejects.toMatchObject({ code: 'UNAVAILABLE' });

            await lifecycle.launch();
            worker.handler = (_module, method) => method;
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).resolves.toBe('queryCurrent');
            await expect(rpc.getInstance().request('Asset', 'assetChanged', ['a'])).resolves.toBe('assetChanged');
            await expect(rpc.requestHostEditor('setImplicitSaveCheckConflict', [true])).resolves.toBe('setImplicitSaveCheckConflict');
            expect(worker.process!.requests()).toEqual(['Editor.queryCurrent', 'Asset.assetChanged', 'Editor.setImplicitSaveCheckConflict']);

            // A dead always-on worker is not started again by a call.
            worker.exit(0, false);
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).rejects.toThrow('No Scene command provider is installed');
            expect(worker.startCalls).toBe(1);
            expect(use).not.toHaveBeenCalled();
            expect(answerIdle).not.toHaveBeenCalled();
            expect(hostEditor).not.toHaveBeenCalled();
            await lifecycle.dispose();
        });

        it('starts the shared session over when a crashed worker that restarted itself re-attaches, not when one starts on demand', async () => {
            const { rpc, worker, lifecycle } = setup('eager');
            await lifecycle.launch();
            const session = rpc.getSharedSession();
            const running = session.version.epoch;

            // The crash ends the session. While the worker restarts there is no backend: a client that
            // resynchronizes now is refused, and has nothing left to wait for in the session it was told about.
            worker.crashForRestart();
            const away = session.version.epoch;
            expect(away).not.toBe(running);
            expect(lifecycle.state).toBe('ready');
            await expect(session.read(provider => provider.request('Editor', 'queryCurrent', []))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
            const woken = jest.fn();
            const unsubscribe = session.subscribe(woken);
            const cursor = session.cursor;

            worker.finishRestart();
            // The restarted worker begins another session, which tells that client to resynchronize again.
            expect(session.version.epoch).not.toBe(away);
            expect(woken).toHaveBeenCalledTimes(1);
            expect(session.events(away, cursor).resync).toBe(true);
            expect(session.events(session.version.epoch, cursor).events.map(event => event.events)).toEqual([['session:reset']]);
            unsubscribe();
            worker.handler = () => 'restarted';
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).resolves.toBe('restarted');
            await lifecycle.dispose();

            // An on-demand worker: calls are held or answered while it is away, so the session it left continues.
            const lazy = setup('lazy');
            const held = lazy.rpc.getSharedSession();
            await lazy.rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any);
            lazy.worker.exit(1, true);
            const stopped = held.version.epoch;
            const again = jest.fn();
            held.subscribe(again);
            await lazy.rpc.getInstance().request('Node', 'queryNodeTree', [{ path: '' }] as any);
            expect(lazy.worker.startCalls).toBe(2);
            expect(held.version.epoch).toBe(stopped);
            expect(held.events(stopped, held.cursor).resync).toBe(false);
            await lazy.lifecycle.dispose();
        });

        it('an explicit start replaces a host provider and starts a new shared session, as starting the worker always did', async () => {
            const { rpc, worker, lifecycle } = setup('eager');
            const dispose = jest.fn();
            rpc.setCommandProvider({ request: async () => 'host', dispose });
            const session = rpc.getSharedSession();
            const epoch = session.version.epoch;
            await lifecycle.launch();
            expect(worker.startCalls).toBe(1);
            expect(dispose).toHaveBeenCalledTimes(1);
            expect(rpc.hasCustomProvider()).toBe(false);
            expect(session.version.epoch).not.toBe(epoch);
            worker.handler = () => 'worker';
            await expect(rpc.getInstance().request('Editor', 'queryCurrent')).resolves.toBe('worker');
            await lifecycle.dispose();
        });
    });
});
