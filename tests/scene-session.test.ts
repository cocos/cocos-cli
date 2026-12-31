jest.mock('../src/core/scene/main-process/scene-worker', () => ({ sceneWorker: {} }));

import { SceneSessionCoordinator } from '../src/core/scene/session/coordinator';
import { createSceneSessionServer, type SceneSessionServer, type SceneSessionServerHooks } from '../src/core/scene/session/server';
import { SceneSessionClient } from '../src/core/scene/session/client';
import { readSaveAsReopenFailure, SceneSessionError } from '../src/core/scene/session/protocol';
import type { ISceneCommandProvider } from '../src/core/scene/main-process/scene-command-provider';
import { isSaveConflictError, SAVE_CONFLICT, TsceneSaveConflictError } from '../src/core/tscene/errors';
import { RpcProxy } from '../src/core/scene/main-process/rpc';
import { SceneWorkerLifecycle } from '../src/core/scene/main-process/lifecycle';
import { FakeWorker, NOTHING_TO_LOSE } from '../src/core/scene/test/helpers/fake-scene-worker';
import { createSceneSync } from '../src/lib/tscene/sync';

function backend() {
    let name = 'saved';
    let saved = name;
    const history: string[] = [];
    const redo: string[] = [];
    const request = jest.fn(async (module: string, method: string, args: any[] = []) => {
        if (module === 'Editor' && method === 'queryCurrent') return { name };
        if (module === 'Editor' && method === 'queryRenderSnapshot') return { serializedScene: JSON.stringify({ name }) };
        if (module === 'Node' && method === 'setProperty') { history.push(name); name = args[0]; redo.length = 0; return true; }
        if (method === 'save') { saved = name; return true; }
        if (method === 'isDirty') return name !== saved;
        if (method === 'canUndo') return history.length > 0;
        if (method === 'canRedo') return redo.length > 0;
        if (method === 'undo') { redo.push(name); name = history.pop()!; return { success: true }; }
        if (method === 'redo') { history.push(name); name = redo.pop()!; return { success: true }; }
        throw new Error(`Unknown method ${module}.${method}`);
    });
    return { request } satisfies ISceneCommandProvider;
}

function deferred() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

describe('shared scene ownership', () => {
    let server: SceneSessionServer | undefined;
    afterEach(async () => { await server?.close(); server = undefined; });

    it('shares unsaved changes, dirty/save and one undo history across two remote clients and local MCP dispatch', async () => {
        const provider = backend();
        const owner = new SceneSessionCoordinator(() => provider);
        server = await createSceneSessionServer(owner, { project: 'project-A' });
        const a = new SceneSessionClient(server.descriptor);
        const b = new SceneSessionClient(server.descriptor);
        const before = await a.snapshot();
        const command = { module: 'Node', method: 'setProperty', args: ['editor edit'], source: 'editor', operationId: '1', expected: before.version };
        const first = await a.command(command);
        expect(await a.command(command)).toEqual(first);
        expect(provider.request.mock.calls.filter(call => call[1] === 'setProperty')).toHaveLength(1);
        expect(await b.snapshot()).toMatchObject({ current: { name: 'editor edit' }, dirty: true, canUndo: true });
        await owner.request('Node', 'setProperty', ['MCP edit']);
        await expect(a.command({ ...command, operationId: '2' })).rejects.toMatchObject({ code: 'CONFLICT' });
        const current = await b.snapshot();
        await b.command({ module: 'Undo', method: 'undo', source: 'editor', operationId: '3', expected: current.version });
        expect(await a.snapshot()).toMatchObject({ current: { name: 'editor edit' }, dirty: true, canRedo: true });
        await owner.request('Editor', 'save', []);
        expect(await a.snapshot()).toMatchObject({ current: { name: 'editor edit' }, dirty: false });
        const events = await b.events(before.version, before.sequence);
        expect(events.events[0]).toMatchObject({ source: 'editor', operationId: '1' });
    });

    it('rejects unauthenticated callers and prototype/internal methods', async () => {
        const owner = new SceneSessionCoordinator(() => backend());
        server = await createSceneSessionServer(owner, { project: 'project-A' });
        expect((await fetch(`${server.descriptor.url}/snapshot`)).status).toBe(401);
        const client = new SceneSessionClient(server.descriptor);
        for (const [module, method] of [['__proto__', 'toString'], ['Editor', 'constructor'], ['Editor', 'queryRenderSnapshot'],
            ['Editor', 'querySyncState'], ['Editor', 'setImplicitSaveCheckConflict'], ['Asset', 'assetChanged'],
            ['Editor', 'queryReclaimBlockers'], ['Editor', 'seedSessionGeneration']]) {
            await expect(client.command({ module, method, source: 'x', operationId: '1', expected: owner.version }))
                .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' });
        }
    });

    it('dispatches host editor methods without advancing a shared revision', async () => {
        const { Rpc } = await import('../src/core/scene/main-process/rpc');
        const { EditorProxy } = await import('../src/core/scene/main-process/proxy/editor-proxy');
        const request = jest.fn(async (_module: string, method: string) => method === 'querySyncState' ? { dirty: false } : undefined);
        const registration = Rpc.setCommandProvider({ request });
        try {
            const owner = Rpc.getSharedSession();
            const original = owner.version;
            await EditorProxy.setImplicitSaveCheckConflict(true);
            expect(await EditorProxy.querySyncState()).toMatchObject({ dirty: false });
            expect(request).toHaveBeenCalledWith('Editor', 'setImplicitSaveCheckConflict', [true]);
            expect(owner.version).toEqual(original);
        } finally {
            registration.dispose();
            Rpc.dispose();
        }
    });

    it('serializes writes, survives failures and does not block bake cancellation', async () => {
        let release!: () => void;
        const calls: string[] = [];
        const provider = { request: jest.fn(async (_module: string, method: string) => {
            calls.push(method);
            if (method === 'bake') await new Promise<void>(resolve => { release = resolve; });
            if (method === 'fail') throw new Error('partially mutated');
        }) };
        const owner = new SceneSessionCoordinator(() => provider);
        const bake = owner.request('LightmapBake', 'bake', []);
        await Promise.resolve();
        const write = owner.request('Node', 'setProperty', []);
        await owner.request('LightmapBake', 'cancel', []);
        expect(calls).toEqual(['bake', 'cancel']);
        release();
        await Promise.all([bake, write]);
        await expect(owner.request('Node', 'fail', [])).rejects.toThrow('partially mutated');
        await owner.request('Editor', 'queryCurrent', []);
        expect(owner.version.revision).toBe(3);
    });

    it.each(['assetAdded', 'assetChanged', 'assetDeleted'])('waits for an in-flight %s before snapshots and subsequent commands', async method => {
        const resource = deferred();
        let state = 'updating';
        const calls: string[] = [];
        const provider = { request: jest.fn(async (module: string, method: string) => {
            calls.push(`${module}.${method}`);
            if (module === 'Asset') { await resource.promise; state = 'ready'; }
            return state;
        }) };
        const owner = new SceneSessionCoordinator(() => provider);
        const notification = owner.request('Asset', method, ['prefab'], { timeout: 1234 });
        const read = jest.fn(async () => state);
        const snapshot = owner.read(read);
        const command = owner.request('Editor', 'queryCurrent', []);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(read).not.toHaveBeenCalled();
        expect(calls).toEqual([`Asset.${method}`]);
        expect(provider.request).toHaveBeenCalledWith('Asset', method, ['prefab'], { timeout: 1234 });

        resource.resolve();
        await notification;
        await expect(snapshot).resolves.toBe('ready');
        await expect(command).resolves.toBe('ready');
        expect(owner.version.revision).toBe(1);
    });

    it('rejects a snapshot overlapped by a resource update instead of returning mixed state', async () => {
        const reading = deferred();
        const resource = deferred();
        const finishRead = deferred();
        const owner = new SceneSessionCoordinator(() => ({ request: async () => resource.promise }));
        const snapshot = owner.read(async () => {
            reading.resolve();
            await finishRead.promise;
            return 'partially updated snapshot';
        });
        const result = expect(snapshot).rejects.toMatchObject({ code: 'CONFLICT' });
        await reading.promise;
        const notification = owner.request('Asset', 'assetChanged', ['prefab']);
        finishRead.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        resource.resolve();
        await notification;
        await result;
    });

    it('drains resource work before completing a command even when that command fails', async () => {
        const resource = deferred();
        const notified = deferred();
        let notification!: Promise<any>;
        const provider = { request: async (module: string) => {
            if (module === 'Asset') { notified.resolve(); await resource.promise; return; }
            notification = owner.request('Asset', 'assetChanged', ['prefab']);
            throw new Error('command failed after save');
        } };
        const owner = new SceneSessionCoordinator(() => provider);
        const command = owner.request('Prefab', 'applyPrefabChanges', []);
        const failure = expect(command).rejects.toThrow('command failed after save');
        await notified.promise;
        const read = jest.fn(async () => 'ready');
        const snapshot = owner.read(read);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(read).not.toHaveBeenCalled();
        expect(owner.cursor).toBe(0);
        resource.resolve();
        await notification;
        await failure;
        await expect(snapshot).resolves.toBe('ready');
        expect(owner.version.revision).toBe(1);
        expect(owner.events(owner.version.epoch, 0).events[0].events)
            .toEqual(['Asset:assetChanged', 'Prefab:applyPrefabChanges']);
    });

    it('propagates notification failures, invalidates partial updates and keeps the queue usable', async () => {
        const resource = deferred();
        const owner = new SceneSessionCoordinator(() => ({ request: async () => resource.promise }));
        const notification = owner.request('Asset', 'assetChanged', ['prefab']);
        const failure = expect(notification).rejects.toThrow('resource failed');
        const snapshot = owner.read(async () => 'fresh snapshot');
        resource.reject(new Error('resource failed'));
        await failure;
        await expect(snapshot).resolves.toBe('fresh snapshot');
        expect(owner.version.revision).toBe(1);
    });

    it('rejects old resource completions after replacement without invalidating the new session', async () => {
        const resource = deferred();
        const owner = new SceneSessionCoordinator(() => ({ request: async () => resource.promise }));
        const notification = owner.request('Asset', 'assetChanged', ['prefab']);
        const failure = expect(notification).rejects.toMatchObject({ code: 'SESSION_REPLACED' });
        owner.reset();
        const version = owner.version;
        await expect(owner.read(async () => 'new session')).resolves.toBe('new session');
        resource.resolve();
        await failure;
        expect(owner.version).toEqual(version);
        expect(owner.events(version.epoch, 0).events.map(event => event.events)).toEqual([['session:reset']]);
    });

    it('resynchronizes after worker replacement or an event log gap and rejects queued stale operations', async () => {
        const provider = backend();
        const owner = new SceneSessionCoordinator(() => provider);
        const previous = owner.version;
        const queued = owner.command({ module: 'Node', method: 'setProperty', args: ['stale'], source: 'x', operationId: '1', expected: previous });
        owner.reset();
        await expect(queued).rejects.toMatchObject({ code: 'SESSION_REPLACED' });
        expect(owner.events(previous.epoch, 0).resync).toBe(true);
        for (let i = 0; i < 300; i++) owner.invalidate('node:change');
        expect(owner.events(owner.version.epoch, 0).resync).toBe(true);
        expect(provider.request).not.toHaveBeenCalled();
    });

    it('waits for a worker stop in progress instead of running a command for the session the stop ends', async () => {
        const provider = backend();
        let stopping: Promise<void> | null = null;
        const owner = new SceneSessionCoordinator(() => provider, () => false, { stopping: () => stopping });
        const writes = () => provider.request.mock.calls.filter(([, method]) => method === 'setProperty').map(([, , args]) => args?.[0]);

        // A snapshot and a write are already queued behind an active read when the worker begins to stop.
        const entered = deferred();
        const reading = deferred();
        const read = owner.read(async () => { entered.resolve(); await reading.promise; return 'read'; });
        await entered.promise;
        const prepare = jest.fn(async () => undefined);
        const queuedRead = owner.read(async () => 'stale', { prepare });
        const queued = owner.request('Node', 'setProperty', ['queued']);
        const stop = deferred();
        stopping = stop.promise;
        const arriving = owner.request('Node', 'setProperty', ['arriving']);
        const snapshot = owner.read(async item => item.request('Editor', 'queryCurrent', []));
        reading.resolve();
        await expect(read).resolves.toBe('read');
        await new Promise(resolve => setImmediate(resolve));
        expect(prepare).not.toHaveBeenCalled();
        expect(writes()).toEqual([]);

        // The stop replaces the session.
        const ended = owner.version.epoch;
        owner.reset();
        stopping = null;
        stop.resolve();
        // Queued in the session that ended: refused before it reached the backend, so a retry cannot run it twice.
        await expect(queuedRead).rejects.toMatchObject({ code: 'SESSION_REPLACED' });
        expect(prepare).not.toHaveBeenCalled();
        await expect(queued).rejects.toMatchObject({ code: 'SESSION_REPLACED' });
        // Arrived during the stop: runs once, in the session that follows.
        await expect(arriving).resolves.toBe(true);
        await expect(snapshot).resolves.toEqual({ name: 'arriving' });
        expect(writes()).toEqual(['arriving']);
        expect(owner.version.epoch).not.toBe(ended);
    });

    it('rejects a snapshot when the worker begins to stop during preparation', async () => {
        let stopping: Promise<void> | null = null;
        const owner = new SceneSessionCoordinator(() => backend(), undefined, { stopping: () => stopping });
        const stop = deferred();
        const read = jest.fn(async () => 'stale');
        const snapshot = owner.read(read, { prepare: async () => { stopping = stop.promise; } });
        await new Promise(resolve => setImmediate(resolve));
        owner.reset();
        stopping = null;
        stop.resolve();
        await expect(snapshot).rejects.toMatchObject({ code: 'SESSION_REPLACED' });
        expect(read).not.toHaveBeenCalled();
    });

    it('wakes event polling on mutation and closes pending polls on shutdown', async () => {
        const owner = new SceneSessionCoordinator(() => backend());
        server = await createSceneSessionServer(owner, { project: 'project-A' });
        const client = new SceneSessionClient(server.descriptor);
        const snapshot = await client.snapshot();
        const events = client.events(snapshot.version, snapshot.sequence);
        await owner.request('Node', 'setProperty', ['change']);
        expect((await events).events).toHaveLength(1);
        const abort = new AbortController();
        const pending = client.events(owner.version, owner.cursor, abort.signal);
        abort.abort();
        await expect(pending).rejects.toThrow();
    });

    it('forwards the written target and refusal through HTTP 400 and the session client', async () => {
        const details = {
            code: 'SAVE_AS_REOPEN_REFUSED', targetUuid: 'dest', targetUrl: 'db://assets/B.tscene',
            sourceUuid: 'src', sourceBound: true, causeCode: 'SAVE_CONFLICT',
        };
        const provider = { request: async () => {
            throw Object.assign(new Error('B was written but reopen refused'), { code: details.code, errorDetails: details });
        } };
        const owner = new SceneSessionCoordinator(() => provider);
        server = await createSceneSessionServer(owner, { project: 'project-A' });
        const command = { module: 'Editor', method: 'saveAs', source: 'editor', operationId: 'http', expected: owner.version };
        const response = await fetch(`${server.descriptor.url}/command`, {
            method: 'POST',
            headers: { authorization: `Bearer ${server.descriptor.token}`, 'content-type': 'application/json' },
            body: JSON.stringify(command),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: 'COMMAND_FAILED', errorCode: details.code, errorDetails: details });
        const client = new SceneSessionClient(server.descriptor);
        const error = await client.command({ ...command, operationId: 'client', expected: owner.version }).catch(err => err);
        expect(error).toBeInstanceOf(SceneSessionError);
        expect(error).toMatchObject({ code: 'COMMAND_FAILED', errorCode: details.code, errorDetails: details });
        expect(readSaveAsReopenFailure(error)).toStrictEqual(details);
        expect(isSaveConflictError(error)).toBe(false);
    });

    it('reads only consistent recovery details and returns a fresh object with the documented fields', () => {
        const code = 'SAVE_AS_REOPEN_FAILED';
        const details = { code, targetUuid: 'dest', targetUrl: 'db://assets/B.tscene', sourceUuid: 'src', sourceBound: false };
        const raw = { ...details, extra: true, causeCode: undefined };
        const result = readSaveAsReopenFailure({ code, errorDetails: raw });
        expect(result).toStrictEqual(details);
        expect(result).not.toBe(raw);
        for (const invalid of [null, 'bad', {}, { code }, { errorDetails: details },
            { code: 'SAVE_AS_REOPEN_REFUSED', errorCode: code, errorDetails: details },
            ...[{ sourceBound: true }, { sourceBound: 0 }, { targetUuid: '' }, { targetUrl: null },
                { sourceUuid: 12 }, { causeCode: false }].map(overrides => ({ code, errorDetails: { ...details, ...overrides } }))]) {
            expect(readSaveAsReopenFailure(invalid)).toBeNull();
        }
    });

    it.each([true, false])('maps save conflicts to HTTP 409 (structured code present: %s)', async structured => {
        const provider: ISceneCommandProvider = {
            request: jest.fn(async (module: string, method: string) => {
                if (module === 'Editor' && method === 'save') {
                    const conflict = new TsceneSaveConflictError('db://assets/Main.tscene', 'opened');
                    throw structured ? conflict : new Error(conflict.message);
                }
                if (module === 'Editor' && method === 'queryCurrent') return { name: 'Main' };
                if (module === 'Editor' && method === 'queryRenderSnapshot') return { serializedScene: '[]' };
                return false;
            }),
        };
        const owner = new SceneSessionCoordinator(() => provider);
        server = await createSceneSessionServer(owner, { project: 'project-A' });
        const client = new SceneSessionClient(server.descriptor);
        const snap = await client.snapshot();

        // Raw HTTP check verifies 409 status + errorCode JSON payload
        const rawRes = await fetch(`${server.descriptor.url}/command`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${server.descriptor.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                module: 'Editor',
                method: 'save',
                args: [],
                source: 'editor',
                operationId: 'save-conflict-http',
                expected: snap.version,
            }),
        });
        expect(rawRes.status).toBe(409);
        const payload = await rawRes.json() as any;
        expect(payload.code).toBe('COMMAND_FAILED');
        expect(payload.errorCode).toBe(SAVE_CONFLICT);

        // SceneSessionClient preserves errorCode on SceneSessionError and matches isSaveConflictError
        const snap2 = await client.snapshot();
        try {
            await client.command({
                module: 'Editor',
                method: 'save',
                args: [],
                source: 'editor',
                operationId: 'save-conflict-client',
                expected: snap2.version,
            });
            throw new Error('Expected SceneSessionError');
        } catch (err) {
            expect(err).toBeInstanceOf(SceneSessionError);
            expect((err as SceneSessionError).code).toBe('COMMAND_FAILED');
            expect((err as SceneSessionError).errorCode).toBe(SAVE_CONFLICT);
            expect(isSaveConflictError(err)).toBe(true);
            // Also verify errorCode alone (without message prefix) satisfies isSaveConflictError
            expect(isSaveConflictError(new SceneSessionError('COMMAND_FAILED', 'custom message', SAVE_CONFLICT))).toBe(true);
        }
    });
});

describe('always-on scene worker behind a shared session', () => {
    let server: SceneSessionServer | undefined;
    let lifecycle: SceneWorkerLifecycle | undefined;
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await server?.close();
        server = undefined;
        await lifecycle?.dispose();
        lifecycle = undefined;
        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('tells a client whose resync was refused during a crash restart to resynchronize again once the worker is back', async () => {
        const rpc = new RpcProxy();
        rpc.startHost();
        const worker = new FakeWorker(rpc);
        worker.handler = (_module, method) => method === 'queryCurrent' ? { name: 'scene' }
            : method === 'queryRenderSnapshot' ? { serializedScene: '[]' } : false;
        const owned = new SceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode: 'eager', idleMs: 0 }, worker, rpc,
            { refreshBeforeReopen: async () => undefined, projectFormat: () => 'json' });
        lifecycle = owned;
        await owned.launch();
        const session = rpc.getSharedSession();
        const hold = jest.fn(() => jest.fn());
        server = await createSceneSessionServer(session, { project: 'project-A' }, { hold });
        const client = new SceneSessionClient(server.descriptor);
        const before = await client.snapshot();
        expect(before).toMatchObject({ current: { name: 'scene' } });

        // The worker crashes and restarts itself. Its session ended: the client is told to resynchronize,
        // but the snapshot it asks for is refused while no worker is attached.
        worker.crashForRestart();
        expect((await client.events(before.version, before.sequence)).resync).toBe(true);
        await expect(client.snapshot()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
        // All it can do is wait for the next event of the session it was just told about.
        const waiting = client.events(session.version, session.cursor);
        await until(() => hold.mock.calls.length === 1);

        worker.finishRestart();
        const woken = await Promise.race([waiting, new Promise<'silent'>(resolve => setTimeout(() => resolve('silent'), 2000))]);
        expect(woken).toMatchObject({ resync: true });
        expect(await client.snapshot()).toMatchObject({ current: { name: 'scene' }, version: session.version });
    });
});

/** Waits for something another process step does, without assuming how fast the machine is. */
async function until(condition: () => boolean, timeoutMs = 10000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('The expected state was not reached in time');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('snapshot probe (/snapshot?ifRunning=1)', () => {
    let server: SceneSessionServer | undefined;
    afterEach(async () => { await server?.close(); server = undefined; });

    function hooks() {
        return {
            renewLease: jest.fn(),
            hold: jest.fn(() => jest.fn()),
            prepareSnapshot: jest.fn(async () => undefined),
        } satisfies SceneSessionServerHooks;
    }

    it('answers for a worker that is not running without starting it or extending its lease', async () => {
        // Any provider request would start the on-demand worker: the probe must never make one.
        const request = jest.fn(async () => { throw new Error('worker start'); });
        const owner = new SceneSessionCoordinator(() => ({ request }), () => true);
        const owned = hooks();
        server = await createSceneSessionServer(owner, { project: 'project-A' }, owned);
        const client = new SceneSessionClient(server.descriptor);

        const probe = await client.snapshot(undefined, { ifRunning: true });
        expect(probe).toEqual({
            project: 'project-A', version: owner.version, sequence: owner.cursor, current: null,
            serializedScene: null, render: null, dirty: false, canUndo: false, canRedo: false, idle: true,
        });
        expect(request).not.toHaveBeenCalled();
        expect(owned.renewLease).not.toHaveBeenCalled();
        expect(owned.prepareSnapshot).not.toHaveBeenCalled();

        // A plain snapshot, as an editor view asks for, still reaches the worker and counts as a client.
        await expect(client.snapshot()).rejects.toBeTruthy();
        expect(request).toHaveBeenCalled();
        expect(owned.renewLease).toHaveBeenCalledTimes(1);
        expect(owned.prepareSnapshot).toHaveBeenCalledTimes(1);
    });

    it('reads the live editor state when the worker runs, still without extending the lease', async () => {
        const provider = backend();
        const owner = new SceneSessionCoordinator(() => provider, () => false);
        const owned = hooks();
        server = await createSceneSessionServer(owner, { project: 'project-A' }, owned);
        const client = new SceneSessionClient(server.descriptor);
        await owner.request('Node', 'setProperty', ['unsaved']);

        const probe = await client.snapshot(undefined, { ifRunning: true });
        expect(probe).toMatchObject({ current: { name: 'unsaved' }, dirty: true });
        expect(probe.idle).toBeUndefined();
        expect(owned.renewLease).not.toHaveBeenCalled();

        await client.snapshot();
        expect(owned.renewLease).toHaveBeenCalledTimes(1);
    });

    it('needs the session token like every other request, and is a probe only with ifRunning=1', async () => {
        const provider = backend();
        const owner = new SceneSessionCoordinator(() => provider, () => true);
        const owned = hooks();
        server = await createSceneSessionServer(owner, { project: 'project-A' }, owned);
        expect((await fetch(`${server.descriptor.url}/snapshot?ifRunning=1`)).status).toBe(401);
        expect(owned.renewLease).not.toHaveBeenCalled();

        const authorized = { headers: { authorization: `Bearer ${server.descriptor.token}` } };
        const plain = await (await fetch(`${server.descriptor.url}/snapshot?ifRunning=0`, authorized)).json() as any;
        expect(plain.idle).toBeUndefined();
        expect(plain.current).toEqual({ name: 'saved' });
        expect(owned.renewLease).toHaveBeenCalledTimes(1);
    });

    it('keeps the one-argument client call and the coordinator default unchanged', async () => {
        const provider = backend();
        const owner = new SceneSessionCoordinator(() => provider);
        expect(owner.isWorkerIdle()).toBe(false);
        server = await createSceneSessionServer(owner, { project: 'project-A' });
        const client = new SceneSessionClient(server.descriptor);
        expect((await client.snapshot(AbortSignal.timeout(5000))).idle).toBeUndefined();
        expect((await client.snapshot(undefined, { ifRunning: true })).idle).toBeUndefined();
    });
});

describe('shared session lease', () => {
    let server: SceneSessionServer | undefined;
    afterEach(async () => { await server?.close(); server = undefined; });

    it('renews the lease on every authenticated request and holds the worker only while an events poll waits', async () => {
        const provider = backend();
        const owner = new SceneSessionCoordinator(() => provider);
        const release = jest.fn();
        const owned = { renewLease: jest.fn(), hold: jest.fn(() => release) };
        server = await createSceneSessionServer(owner, { project: 'project-A' }, owned);
        const client = new SceneSessionClient(server.descriptor);

        expect((await fetch(`${server.descriptor.url}/events?epoch=x&after=0`)).status).toBe(401);
        expect((await fetch(`${server.descriptor.url}/snapshot`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
        expect(owned.renewLease).not.toHaveBeenCalled();

        const snapshot = await client.snapshot();
        expect(owned.renewLease).toHaveBeenCalledTimes(1);
        await client.command({ module: 'Node', method: 'setProperty', args: ['edit'], source: 'editor', operationId: '1', expected: snapshot.version });
        expect(owned.renewLease).toHaveBeenCalledTimes(2);

        // Events are already waiting: answered at once, nothing to hold.
        await client.events(snapshot.version, snapshot.sequence);
        expect(owned.renewLease).toHaveBeenCalledTimes(3);
        expect(owned.hold).not.toHaveBeenCalled();

        const abort = new AbortController();
        const waiting = client.events(owner.version, owner.cursor, abort.signal);
        await until(() => owned.hold.mock.calls.length === 1);
        expect(release).not.toHaveBeenCalled();
        abort.abort();
        await expect(waiting).rejects.toThrow();
        await until(() => release.mock.calls.length === 1);
        // The lease starts again when the poll ends, bridging the gap until the client polls again.
        expect(owned.renewLease).toHaveBeenCalledTimes(5);

        // A poll ended by an event releases as well.
        const woken = client.events(owner.version, owner.cursor);
        await until(() => owned.hold.mock.calls.length === 2);
        await owner.request('Node', 'setProperty', ['again']);
        expect((await woken).events).toHaveLength(1);
        expect(release).toHaveBeenCalledTimes(2);
    });
});

describe('on-demand scene worker behind a shared session', () => {
    const IDLE_MS = 30;
    const LEASE_MS = 120;
    /** Comfortably longer than the lease and the idle time together. */
    const QUIET_MS = LEASE_MS * 3;
    let server: SceneSessionServer | undefined;
    let lifecycle: SceneWorkerLifecycle | undefined;
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await server?.close();
        server = undefined;
        await lifecycle?.dispose();
        lifecycle = undefined;
        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    /** A lazy lifecycle with a fake worker that holds one document, served over a real session endpoint. */
    async function start(idleMs = IDLE_MS) {
        const rpc = new RpcProxy();
        rpc.startHost();
        const worker = new FakeWorker(rpc);
        let open: string | null = null;
        worker.handler = (module, method, args) => {
            if (module === 'Editor' && method === 'open') { open = args[0].urlOrUUID; rpc.publishSceneEvent('editor:open'); return { name: open }; }
            if (module === 'Editor' && method === 'queryCurrent') return open ? { name: open } : null;
            if (module === 'Editor' && method === 'queryRenderSnapshot') return { serializedScene: '[]', assetUuid: open };
            if (module === 'Editor' && method === 'queryReclaimBlockers') return { ...NOTHING_TO_LOSE, current: open, generation: 1 };
            if (method === 'isDirty' || method === 'canUndo' || method === 'canRedo') return false;
            return undefined;
        };
        const exit = worker.exit.bind(worker);
        worker.exit = (code, crash) => { open = null; exit(code, crash); };
        const owned = new SceneWorkerLifecycle(
            { enginePath: '/engine', projectPath: '/project', mode: 'lazy', idleMs, leaseMs: LEASE_MS },
            worker, rpc, { refreshBeforeReopen: async () => undefined, projectFormat: () => 'text' },
        );
        lifecycle = owned;
        server = await createSceneSessionServer(rpc.getSharedSession(), { project: 'project-A' }, {
            renewLease: () => owned.renewLease(),
            hold: () => owned.hold(),
            prepareSnapshot: () => owned.restorePending(),
        });
        return { rpc, worker, lifecycle: owned, client: new SceneSessionClient(server.descriptor), session: rpc.getSharedSession() };
    }
    const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const openScene = (client: SceneSessionClient, expected: { epoch: string; revision: number }, operationId = 'open', urlOrUUID = 'scene') =>
        client.command({ module: 'Editor', method: 'open', args: [{ urlOrUUID }], source: 'editor', operationId, expected });

    it('serves snapshots, probes and event polls of a never-started worker without starting it', async () => {
        const { worker, client, session } = await start();
        const [events, snapshot, probe] = await Promise.all([
            client.events(session.version, session.cursor, AbortSignal.timeout(200)).catch(() => 'aborted'),
            client.snapshot(),
            client.snapshot(undefined, { ifRunning: true }),
        ]);
        expect(events).toBe('aborted');
        expect(snapshot).toMatchObject({ current: null, dirty: false, canUndo: false, canRedo: false });
        expect(snapshot.idle).toBeUndefined();
        expect(probe).toMatchObject({ current: null, dirty: false, idle: true });
        expect(worker.startCalls).toBe(0);
    });

    it('starts the worker once for concurrent events, snapshots and commands, and keeps it while a client polls', async () => {
        const { worker, lifecycle: owned, client, session } = await start();
        const before = await client.snapshot();
        const poll = client.events(before.version, before.sequence);
        const [opened, snapshot] = await Promise.all([openScene(client, before.version), client.snapshot().catch(error => error)]);
        expect(opened.value).toEqual({ name: 'scene' });
        expect(worker.startCalls).toBe(1);
        // The snapshot raced the command: it saw the state before the open, after it, or was told to retry.
        // Whichever it was, it did not start a second worker.
        expect([null, 'scene', 'CONFLICT']).toContain(snapshot.code ?? snapshot.current?.name ?? null);
        expect((await poll).events.length).toBeGreaterThan(0);

        // A waiting poll is an attached editor: far past the idle time and the lease, the worker stays.
        const abort = new AbortController();
        const waiting = client.events(session.version, session.cursor, abort.signal).catch(() => undefined);
        await until(() => owned.status().holds === 1);
        await settle(QUIET_MS);
        expect(owned.state).toBe('ready');
        expect(owned.status().holds).toBe(1);
        expect(worker.stopCalls).toBe(0);
        abort.abort();
        await waiting;
    });

    it('rejects a stale host conflict decision after reclaim without starting another worker', async () => {
        const { rpc, worker, lifecycle: owned } = await start();
        await owned.ensure();
        await until(() => owned.state === 'stopped');
        const sync = createSceneSync({ editor: {
            querySyncState: () => rpc.requestHostEditor('querySyncState', []),
            setImplicitSaveCheckConflict: on => rpc.requestHostEditor('setImplicitSaveCheckConflict', [on]),
            save: jest.fn(), reloadFromDisk: jest.fn(),
        } });
        await expect(sync.resolve('stale-id', 'keep-local')).resolves.toMatchObject({ status: 'no_editor', code: 'STALE_SNAPSHOT' });
        expect(worker.startCalls).toBe(1);
    });

    it('prepares a snapshot after a queued editor open replaces the reclaimed document', async () => {
        const { worker, lifecycle: owned, client, session } = await start();
        await openScene(client, session.version, 'initial', 'scene-A');
        await until(() => owned.state === 'stopped');
        expect(owned.reopenOnStart).toBe('scene-A');

        const opening = deferred();
        const finishOpen = deferred();
        const handler = worker.handler;
        const targets: string[] = [];
        worker.handler = async (module, method, args) => {
            if (module === 'Editor' && method === 'open') {
                targets.push(args[0].urlOrUUID);
                opening.resolve();
                await finishOpen.promise;
            }
            return handler(module, method, args);
        };
        const command = openScene(client, session.version, 'replace', 'scene-B');
        await opening.promise;
        const prepare = jest.spyOn(owned, 'restorePending');
        const renewed = jest.spyOn(owned, 'renewLease');
        const snapshot = client.snapshot();
        // The server has received the GET while the POST still owns the queue.
        await until(() => renewed.mock.calls.length > 0);
        const preparedEarly = prepare.mock.calls.length;
        finishOpen.resolve();
        const [opened, result] = await Promise.all([command, snapshot]);
        expect(preparedEarly).toBe(0);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(targets).toEqual(['scene-B']);
        expect(result).toMatchObject({ current: { name: 'scene-B' }, version: opened.version });
    });

    it('returns HTTP 503 when the worker cannot start to restore a snapshot', async () => {
        const { worker, lifecycle: owned, client, session } = await start();
        await openScene(client, session.version);
        await until(() => owned.state === 'stopped');
        const failedStart = jest.spyOn(worker, 'start').mockResolvedValueOnce(false);
        const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const { url, token } = client.descriptor;
            const response = await fetch(`${url}/snapshot`, { headers: { authorization: `Bearer ${token}` } });
            expect(failedStart).toHaveBeenCalledTimes(1);
            expect(response.status).toBe(503);
            expect(await response.json()).toMatchObject({ code: 'UNAVAILABLE', errorCode: 'SCENE_WORKER_UNAVAILABLE' });
        } finally {
            error.mockRestore();
        }
    });

    it('reclaims after the client is gone, then restarts once per returning client instead of looping', async () => {
        const { worker, lifecycle: owned, client, session } = await start();
        const before = await client.snapshot();
        await openScene(client, before.version);
        const running = session.version;

        const abort = new AbortController();
        const waiting = client.events(running, session.cursor, abort.signal).catch(() => undefined);
        await until(() => owned.status().holds === 1);
        abort.abort();
        await waiting;

        // Disconnect, then the lease and the idle time run out: one clean reclaim, and nothing starts it again.
        await until(() => owned.state === 'stopped');
        expect(owned.status()).toMatchObject({ starts: 1, reclaims: 1, reopenOnStart: 'scene', holds: 0 });
        await settle(QUIET_MS);
        expect(worker.startCalls).toBe(1);
        expect(owned.status().reclaims).toBe(1);

        // The returning client learns that its session ended, without waking the worker.
        const stale = await client.events(running, 0);
        expect(stale.resync).toBe(true);
        expect((await client.snapshot(undefined, { ifRunning: true })).idle).toBe(true);
        expect(worker.startCalls).toBe(1);

        // Its resync runs concurrently with its next poll: one start, with the document back and no conflict.
        const stopped = session.version;
        const [snapshot] = await Promise.all([
            client.snapshot(),
            client.events(stopped, session.cursor, AbortSignal.timeout(100)).catch(() => undefined),
            client.snapshot(),
        ]);
        expect(snapshot).toMatchObject({ current: { name: 'scene' }, dirty: false });
        expect(worker.startCalls).toBe(2);
        // Attaching the new worker kept the session the client had just resynchronised with.
        expect(session.version.epoch).toBe(stopped.epoch);

        // While that client keeps polling there is no further reclaim, so no further resync.
        const again = new AbortController();
        const polling = client.events(session.version, session.cursor, again.signal).catch(() => undefined);
        await until(() => owned.status().holds === 1);
        await settle(QUIET_MS);
        expect(owned.status()).toMatchObject({ state: 'ready', starts: 2, reclaims: 1 });
        expect(session.version.epoch).toBe(stopped.epoch);
        again.abort();
        await polling;
        await until(() => owned.status().reclaims === 2);
        expect(owned.status()).toMatchObject({ state: 'stopped', starts: 2, reclaims: 2 });
    });

    it('a probe never keeps or wakes the worker, while plain requests renew its lease', async () => {
        const { worker, lifecycle: owned, client } = await start();
        const before = await client.snapshot();
        await openScene(client, before.version);
        const use = jest.spyOn(owned, 'use');
        // Probes arrive several times per idle period, for as long as the worker runs: it is reclaimed all the same.
        const deadline = Date.now() + 10000;
        const probes: (boolean | undefined)[] = [];
        while (Date.now() < deadline && owned.state !== 'stopped') {
            const probe = await client.snapshot(undefined, { ifRunning: true });
            probes.push(probe.idle);
            if (!probe.idle) expect(probe).toMatchObject({ current: { name: 'scene' }, dirty: false });
            await settle(IDLE_MS / 4);
        }
        // The probes that found the worker running were answered from the live editor, without using the worker.
        expect(probes[0]).toBeUndefined();
        expect(probes.filter(idle => idle === undefined).length).toBeGreaterThan(1);
        expect(use).not.toHaveBeenCalled();
        expect(owned.state).toBe('stopped');
        expect(owned.status()).toMatchObject({ starts: 1, reclaims: 1 });
        expect((await client.snapshot(undefined, { ifRunning: true })).idle).toBe(true);
        expect(worker.startCalls).toBe(1);
    });

    it('a probe leaves a reclaimed document where it is, also when a later call already brought the worker back', async () => {
        const { worker, lifecycle: owned, client, rpc } = await start();
        const before = await client.snapshot();
        await openScene(client, before.version);
        await until(() => owned.state === 'stopped');
        expect(owned.reopenOnStart).toBe('scene');
        // Prevent the 30ms idle timer from reclaiming the worker between the RPC and HTTP probe under CI load.
        const release = owned.hold();
        try {
            // A call that does not depend on the document starts the worker; the document still waits to be reopened.
            await rpc.getInstance().request('Script', 'queryScriptCid', ['uuid']);
            expect(owned.state).toBe('ready');
            expect(owned.reopenOnStart).toBe('scene');
            const restarted = worker.process!;

            const probe = await client.snapshot(undefined, { ifRunning: true });
            expect(probe).toMatchObject({ current: null, dirty: false });
            expect(probe.idle).toBeUndefined();
            expect(owned.reopenOnStart).toBe('scene');
            expect(restarted.requests()).not.toContain('Editor.open');
        } finally {
            release();
        }
        // A plain snapshot is a client that wants the document: it comes back first.
        expect(await client.snapshot()).toMatchObject({ current: { name: 'scene' } });
        expect(owned.reopenOnStart).toBeNull();
    });

    it('refuses a command that arrives while an idle reclaim stops the worker, and runs a local call once on the next worker', async () => {
        const { worker, lifecycle: owned, client, session, rpc } = await start();
        const before = await client.snapshot();
        await openScene(client, before.version);
        const running = session.version;
        // The worker takes a while to exit.
        const exiting = deferred();
        const stop = worker.stop.bind(worker);
        worker.stop = async () => { await exiting.promise; return stop(); };
        await until(() => owned.state === 'stopping');

        // An editor client names the session it knows, which the stop is about to end; a local call names none.
        const remote = client.command({ module: 'Node', method: 'createByType', args: [{ nodeType: 'Empty' }], source: 'editor', operationId: 'create', expected: running })
            .then(() => 'ran', error => error.code);
        const local = rpc.getInstance().request('Node', 'createByType', [{ nodeType: 'Empty' }] as any).then(() => 'ran', error => error.code);
        await settle(IDLE_MS);
        expect(worker.startCalls).toBe(1);
        exiting.resolve();

        // Neither ran on the next worker and was then rejected for the ended session: that retry would create twice.
        expect(await remote).toBe('CONFLICT');
        expect(await local).toBe('ran');
        expect(worker.startCalls).toBe(2);
        expect(worker.process!.requests().filter(name => name === 'Node.createByType')).toHaveLength(1);
        expect(session.version.epoch).not.toBe(running.epoch);

        // The client refreshes and submits again: this time it runs, once.
        const refreshed = await client.snapshot();
        expect(refreshed).toMatchObject({ current: { name: 'scene' } });
        await client.command({ module: 'Node', method: 'createByType', args: [{ nodeType: 'Empty' }], source: 'editor', operationId: 'create-again', expected: refreshed.version });
        expect(worker.process!.requests().filter(name => name === 'Node.createByType')).toHaveLength(2);
    });
});
