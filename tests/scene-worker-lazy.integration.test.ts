import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The API classes are used directly; their MCP registration decorators are not needed here.
jest.mock('../src/api/decorator/decorator.js', () => ({
    description: () => jest.fn(),
    param: () => jest.fn(),
    result: () => jest.fn(),
    title: () => jest.fn(),
    tool: () => jest.fn(),
}), { virtual: true });

// Runs with a real asset database and a real scene worker process: COCOS_TEST_SHARED_SCENE=1.
const integration = process.env.COCOS_TEST_SHARED_SCENE === '1' ? describe : describe.skip;
const pathKey = (p: string | null) => process.platform === 'win32' && p !== null ? p.toLowerCase() : p;

integration('on-demand scene worker with a real worker process', () => {
    const IDLE_MS = 1500;
    const ENV = ['COCOS_SCENE_WORKER', 'COCOS_SCENE_IDLE_MS', 'COCOS_SCENE_WORKER_EVENT_LOG'] as const;
    const previousEnv = Object.fromEntries(ENV.map(name => [name, process.env[name]]));
    const sceneText = 'format: tscene\n\n.:\n  name: Main\n\nFirst:\n  position: [1, 2, 3]\n';
    const editedText = sceneText + '\nSecond:\n  position: [4, 5, 6]\n';

    let project: string;
    let scene: string;
    let eventLog: string;
    let original: Record<string, unknown>;

    const events = (name: 'fork' | 'exit') => (existsSync(eventLog) ? readFileSync(eventLog, 'utf8') : '')
        .split('\n').filter(Boolean)
        .map(line => JSON.parse(line.slice('[SceneWorkerEvent] '.length)))
        .filter(event => event.event === name && event.ownerPid === process.pid);
    const lifecycle = async () => (await import('../src/core/scene/main-process/lifecycle-registry')).getSceneWorkerLifecycle()!;
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    async function waitForState(state: string, timeoutMs = 30000): Promise<void> {
        const owned = await lifecycle();
        const deadline = Date.now() + timeoutMs;
        while (owned.state !== state) {
            if (Date.now() > deadline) throw new Error(`The scene worker is ${owned.state}, expected ${state}: ${JSON.stringify(owned.status())}`);
            await sleep(100);
        }
    }

    beforeAll(async () => {
        const { TestGlobalEnv } = await import('../src/tests/global-env');
        original = { ...TestGlobalEnv };
        project = realpathSync(mkdtempSync(join(tmpdir(), 'cocos-scene-lazy-')));
        const assets = join(project, 'assets');
        scene = join(assets, 'Main.tscene');
        eventLog = join(project, 'scene-worker-events.log');
        mkdirSync(assets);
        mkdirSync(join(project, 'settings'));
        copyFileSync(join(original.projectRoot as string, 'package.json'), join(project, 'package.json'));
        const config = JSON.parse(readFileSync(join(original.projectRoot as string, 'settings/cocos.config.json'), 'utf8'));
        writeFileSync(join(project, 'settings/cocos.config.json'), JSON.stringify({ ...config, sceneFormat: 'text' }));
        Object.assign(TestGlobalEnv, { projectRoot: project, libraryPath: join(project, 'library'), testRoot: join(assets, '__test__') });

        // The default policy (auto) with a short idle time; nothing else is configured.
        delete process.env.COCOS_SCENE_WORKER;
        process.env.COCOS_SCENE_IDLE_MS = String(IDLE_MS);
        process.env.COCOS_SCENE_WORKER_EVENT_LOG = eventLog;

        const { globalSetup } = await import('../src/core/test/global-setup');
        const server = await import('../src/server');
        const { getAvailablePort } = await import('../src/server/utils');
        const port = await getAvailablePort(19937);
        const startServer = server.startServer;
        const start = jest.spyOn(server, 'startServer').mockImplementationOnce(() => startServer(port, '127.0.0.1'));
        try {
            await globalSetup();
        } finally {
            start.mockRestore();
        }
        const { loadSceneI18n } = await import('../src/core/scene');
        await loadSceneI18n();
    }, 240000);

    afterAll(async () => {
        try {
            const { projectManager } = await import('../src/core/project-manager');
            await projectManager.close();
        } finally {
            const { TestGlobalEnv } = await import('../src/tests/global-env');
            Object.assign(TestGlobalEnv, original);
            for (const name of ENV) {
                if (previousEnv[name] === undefined) delete process.env[name]; else process.env[name] = previousEnv[name];
            }
            rmSync(project, { recursive: true, force: true });
        }
    }, 120000);

    it('starts no worker for the launch, asset work, state queries and tools that need an open scene', async () => {
        const { assetManager } = await import('../src/core/assets');
        const { EditorProxy } = await import('../src/core/scene/main-process/proxy/editor-proxy');
        const { Rpc } = await import('../src/core/scene/main-process/rpc');
        const { sceneWorker } = await import('../src/core/scene/main-process/scene-worker');
        const { ComponentApi } = await import('../src/api/scene/component');
        const { SceneApi } = await import('../src/api/scene/scene');

        expect((await lifecycle()).status()).toMatchObject({ requested: 'auto', mode: 'lazy', state: 'stopped', idleMs: IDLE_MS, starts: 0 });
        await assetManager.createAsset({ target: 'db://assets/Main.tscene', content: sceneText });
        await assetManager.refreshAsset('db://assets');

        expect(await EditorProxy.queryCurrent()).toBeNull();
        expect(await EditorProxy.hasOpen()).toBe(false);
        expect(await EditorProxy.close({})).toBe(true);
        expect(await Rpc.getInstance().request('Undo', 'isDirty')).toBe(false);
        expect(await EditorProxy.querySyncState()).toMatchObject({ uuid: null, dirty: false, implicitSaveCheckConflict: false, dependencies: [] });
        expect(await new SceneApi().queryCurrent()).toEqual({ code: 200, reason: 'No scene is currently open.' });
        expect(await new ComponentApi().insertLOD({ path: 'Root/LOD/cc.LODGroup', index: 0 }))
            .toEqual({ code: 500, reason: 'No scene is currently open.' });

        expect(events('fork')).toHaveLength(0);
        expect(sceneWorker.pid).toBeNull();
        expect(Rpc.isConnect()).toBeFalsy();
    }, 120000);

    it('forks once for the first call that needs the scene, with the save protection the host asked for earlier', async () => {
        const { EditorProxy } = await import('../src/core/scene/main-process/proxy/editor-proxy');
        const { computeSourceDigest } = await import('../src/core/assets/asset-handler/assets/scene/tscene');
        await EditorProxy.setImplicitSaveCheckConflict(true);
        expect(events('fork')).toHaveLength(0);

        const [opened, hasOpen] = await Promise.all([EditorProxy.open({ urlOrUUID: 'db://assets/Main.tscene' }), EditorProxy.hasOpen()]);
        expect(opened).toBeTruthy();
        expect(typeof hasOpen).toBe('boolean');
        expect(events('fork')).toHaveLength(1);
        expect((await lifecycle()).status()).toMatchObject({ state: 'ready', starts: 1, reclaims: 0 });
        const state = await EditorProxy.querySyncState();
        expect(pathKey(state.path)).toBe(pathKey(scene));
        expect(state).toMatchObject({
            dirty: false, implicitSaveCheckConflict: true, sourceDigest: computeSourceDigest(sceneText),
        });
    }, 120000);

    it('reclaims the idle worker, then reopens the document as it is on disk for the next call', async () => {
        const { EditorProxy } = await import('../src/core/scene/main-process/proxy/editor-proxy');
        const { Rpc } = await import('../src/core/scene/main-process/rpc');
        const { sceneWorker } = await import('../src/core/scene/main-process/scene-worker');
        const { computeSourceDigest } = await import('../src/core/assets/asset-handler/assets/scene/tscene');
        const before = await EditorProxy.querySyncState();
        const forkedPid = events('fork')[0].pid;

        await waitForState('stopped');
        expect(events('exit')).toEqual([expect.objectContaining({ pid: forkedPid, code: 0 })]);
        expect(sceneWorker.pid).toBeNull();
        expect((await lifecycle()).status()).toMatchObject({ starts: 1, reclaims: 1, reopenOnStart: before.uuid });
        // Still open as far as callers can tell, and answered without the worker.
        expect(await EditorProxy.hasOpen()).toBe(true);
        expect(await Rpc.getInstance().request('Undo', 'isDirty')).toBe(false);
        expect(events('fork')).toHaveLength(1);

        // Edited on disk while no worker watched it.
        writeFileSync(scene, editedText);

        const current = await EditorProxy.queryCurrent();
        expect(current).toBeTruthy();
        expect(events('fork')).toHaveLength(2);
        expect(events('fork')[1].pid).not.toBe(forkedPid);
        expect(await Rpc.getInstance().request('Node', 'queryNodeTree', [{ path: 'Second' }] as any)).toBeTruthy();
        const after = await EditorProxy.querySyncState();
        expect(pathKey(after.path)).toBe(pathKey(scene));
        expect(after).toMatchObject({
            uuid: before.uuid, dirty: false,
            // Re-applied to the new worker, which would otherwise start unprotected.
            implicitSaveCheckConflict: true,
            sourceDigest: computeSourceDigest(readFileSync(scene, 'utf8')),
        });
        expect(after.sourceDigest).toBe(computeSourceDigest(editedText));
        expect(after.generation).toBeGreaterThan(before.generation);
    }, 180000);

    it('keeps a worker with unsaved changes or undo history, and saves against the refreshed file without a conflict', async () => {
        const { EditorProxy } = await import('../src/core/scene/main-process/proxy/editor-proxy');
        const { NodeProxy } = await import('../src/core/scene/main-process/proxy/node-proxy');
        const { Rpc } = await import('../src/core/scene/main-process/rpc');
        const { sceneWorker } = await import('../src/core/scene/main-process/scene-worker');
        const { NodeType } = await import('../src/core/scene/common');
        const pid = sceneWorker.pid;

        await NodeProxy.createByType({ path: 'Third', nodeType: NodeType.EMPTY });
        expect((await EditorProxy.querySyncState()).dirty).toBe(true);
        await sleep(IDLE_MS * 3);
        expect(sceneWorker.pid).toBe(pid);

        // The digest the worker holds is the one on disk, so the protected save goes through.
        await EditorProxy.save({});
        expect(readFileSync(scene, 'utf8')).toContain('Third');
        expect((await EditorProxy.querySyncState()).dirty).toBe(false);
        // Saved, but the edit can still be undone: the worker is kept.
        await sleep(IDLE_MS * 3);
        expect(sceneWorker.pid).toBe(pid);
        expect((await lifecycle()).status().reclaims).toBe(1);

        await Rpc.getInstance().request('Undo', 'clearHistory', []);
        await waitForState('stopped');
        expect((await lifecycle()).status()).toMatchObject({ reclaims: 2 });
        expect(events('fork')).toHaveLength(2);
    }, 180000);

    it('answers a shared-session probe without the worker and keeps the worker while a client polls', async () => {
        const { startSessionServer } = await import('../src/lib/scene/scene');
        const { SceneSessionClient } = await import('../src/core/scene/session/client');
        const { sceneWorker } = await import('../src/core/scene/main-process/scene-worker');
        const server = await startSessionServer({ project });
        const client = new SceneSessionClient(server.descriptor);

        const probe = await client.snapshot(undefined, { ifRunning: true });
        expect(probe).toMatchObject({ idle: true, dirty: false, current: null });
        expect(events('fork')).toHaveLength(2);

        // An editor view asks for the real snapshot: one start, with the document back.
        const [snapshot, second] = await Promise.all([client.snapshot(), client.snapshot()]);
        expect(snapshot.current).toBeTruthy();
        expect(second.current).toBeTruthy();
        expect(snapshot.serializedScene).toContain('Third');
        expect(events('fork')).toHaveLength(3);
        const pid = sceneWorker.pid;

        const abort = new AbortController();
        const polling = client.events(snapshot.version, snapshot.sequence, abort.signal).catch(() => undefined);
        await sleep(IDLE_MS * 3);
        expect(sceneWorker.pid).toBe(pid);
        expect((await lifecycle()).status().holds).toBe(1);
        abort.abort();
        await polling;
    }, 180000);

    it('Scene.startupWorker keeps the running worker and makes it always-on', async () => {
        const { startupWorker } = await import('../src/lib/scene/scene');
        const { sceneWorker } = await import('../src/core/scene/main-process/scene-worker');
        const { EditorProxy } = await import('../src/core/scene/main-process/proxy/editor-proxy');
        const pid = sceneWorker.pid;
        expect(pid).not.toBeNull();

        await startupWorker(project);
        expect(sceneWorker.pid).toBe(pid);
        expect((await lifecycle()).status()).toMatchObject({ requested: 'eager', mode: 'eager', idleMs: 0, state: 'ready' });
        expect(await EditorProxy.hasOpen()).toBe(true);
        expect(events('fork')).toHaveLength(3);
        expect(events('exit')).toHaveLength(2);
    }, 120000);
});
