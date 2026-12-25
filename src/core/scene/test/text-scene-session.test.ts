import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockEditor = {
    runtimeId: 'worker', generation: 0, editRevision: 0, dependencies: [] as { path: string; sourceDigest: string }[],
    uuid: null as string | null, dirty: false, busy: false, digest: '', failClose: false, failReload: false, calls: [] as string[] };
const mockConfig = { data: { root: '' } };
const mockWrites: any[] = [];
const mockRequests = jest.fn();
const mockAfterOpen = jest.fn();
const mockComponentPath = jest.fn();
const mockScene = {
    Component: { insertLOD: jest.fn() }, save: jest.fn(),
    ReflectionProbe: { startBake: jest.fn(), getTaskState: jest.fn(), bakeAll: jest.fn() },
};
jest.mock('../index', () => ({ Scene: mockScene }));
jest.mock('../../../api/decorator/decorator.js', () => jest.requireActual('../../../api/decorator/decorator'), { virtual: true });
const mockReconcile = jest.fn();
jest.mock('../../assets/manager/asset-db', () => ({ reconcileStaleTsceneAssets: () => mockReconcile() }));
const mockFile = () => join(mockConfig.data.root, 'assets/Main.tscene');

jest.mock('../../assets', () => ({
    assetManager: {
        refreshAssetOnly: jest.fn(async () => undefined),
        refreshAsset: jest.fn(async () => undefined),
        queryAsset: jest.fn(() => ({ uuid: 'main', url: 'db://assets/Main.tscene' })),
    },
}));
jest.mock('../../assets/asset-config', () => ({ __esModule: true, default: mockConfig }));
jest.mock('../../assets/asset-handler/assets/scene/tscene', () => ({
    liveProjectFormatMode: () => 'text',
    computeSourceDigest: (text: string) => `digest:${text}`,
    decodeSceneText: jest.fn(),
    beginTextToolWrite: (canvas: object, sourceText: string, scope: object) => {
        const write = { authorization: { ...canvas, token: 'id' }, scope, sourceText, changed: new Set<string>() };
        mockWrites.push(write);
        return write;
    },
    endTextToolWrite: (write: any) => { write.ended = true; },
}));
jest.mock('../main-process/lifecycle-registry', () => ({ getSceneWorkerLifecycle: () => null }));
jest.mock('../main-process/rpc', () => ({
    Rpc: {
        requestHostEditor: async (_method: string, _args: unknown[], timeout: object) => {
            mockRequests('querySyncState', {}, timeout);
            return { ...mockEditor, sourceDigest: mockEditor.digest };
        },
        getInstance: () => ({
            request: async (_module: string, method: string, [options]: any[] = [], timeout: object) => {
                mockRequests(method, options, timeout);
                if (method === 'query') return { component_path: 'Box/cc.LODGroup' };
                if (method === 'getPathByUuid') return mockComponentPath(options);
                mockEditor.calls.push(method === 'close' ? `close save=${options.save}` : method);
                if (method === 'open') {
                    mockEditor.generation++;
                    mockEditor.uuid = options.urlOrUUID;
                    mockEditor.digest = `digest:${jest.requireActual('node:fs').readFileSync(mockFile(), 'utf8')}`;
                    mockAfterOpen();
                }
                if (method === 'reloadFromDisk') {
                    if (mockEditor.failReload) return { ok: false, message: 'busy' };
                    mockEditor.dirty = false;
                    for (const dep of mockEditor.dependencies) dep.sourceDigest = 'digest:' + jest.requireActual('node:fs').readFileSync(dep.path, 'utf8');
                    mockEditor.digest = `digest:${jest.requireActual('node:fs').readFileSync(mockFile(), 'utf8')}`;
                    return { ok: true };
                }
                if (method === 'close') {
                    if (mockEditor.failClose) throw new Error('close timed out');
                    mockEditor.uuid = null;
                }
                return '[]';
            },
        }),
    },
}));

import { assetManager } from '../../assets';
import { TsceneSaveConflictError } from '../../tscene/errors';
import { cancelLoadingTextSceneTool, isTextSceneToolRunning, runTextSceneTool, startTextSceneTask } from '../main-process/text-scene-session';

const options = { scenePath: 'db://assets/Main.tscene', tool: 'bake', write: { fields: ['LODGroup'] } };

describe('text scene tool session', () => {
    beforeEach(() => {
        mockConfig.data.root = mkdtempSync(join(tmpdir(), 'text-scene-session-'));
        mkdirSync(join(mockConfig.data.root, 'assets'));
        writeFileSync(mockFile(), 'format: tscene\n');
        jest.clearAllMocks();
        Object.assign(mockEditor, { runtimeId: 'worker', generation: 0, editRevision: 0, dependencies: [], uuid: null, dirty: false, busy: false, digest: '', failClose: false, failReload: false, calls: [] });
        mockWrites.length = 0;
    });
    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(mockConfig.data.root, { recursive: true, force: true });
    });

    it('opens the file, reports the written fields and closes without saving', async () => {
        const result = await runTextSceneTool(options, async () => {
            mockWrites[0].changed.add('Box/LODGroup/LODs');
            return 42;
        });
        expect(result).toEqual({ data: 42, change: { scenePath: 'db://assets/Main.tscene', changedFields: ['Box/LODGroup/LODs'], changedFieldCount: 1 } });
        expect(mockEditor.calls).toEqual(['open', 'querySaveData', 'close save=false']);
        expect(mockWrites[0].ended).toBe(true);
        expect(isTextSceneToolRunning()).toBe(false);
    });

    it('closes the scene when the tool fails', async () => {
        await expect(runTextSceneTool(options, async () => { throw new Error('no probe'); })).rejects.toThrow('no probe');
        expect(mockEditor.uuid).toBeNull();
        expect(isTextSceneToolRunning()).toBe(false);
    });

    it('rejects the whole batch and identifies every unresolved component UUID before writing', async () => {
        mockComponentPath.mockReturnValueOnce('').mockReturnValueOnce('Box/cc.ReflectionProbe').mockReturnValueOnce('');
        const bake = jest.fn();
        const run = runTextSceneTool({ ...options, componentUuids: ['missing-a', ' probe ', 'missing-b'] }, bake);
        await expect(run).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('missing-a, missing-b') });
        expect(mockComponentPath).toHaveBeenCalledWith('probe');
        expect(bake).not.toHaveBeenCalled();
        expect(mockWrites).toHaveLength(0);
        expect(mockEditor.calls).toEqual(['open', 'close save=false']);
    });

    it('keeps all resolved component paths in request order', async () => {
        const paths = ['Box/cc.ReflectionProbe_001', 'Box/cc.ReflectionProbe'];
        mockComponentPath.mockReturnValueOnce(paths[0]).mockReturnValueOnce(paths[1]);
        await runTextSceneTool({ ...options, componentUuids: ['second', 'first'] }, async () => undefined);
        expect(mockWrites[0].scope.componentPaths).toEqual(paths);
    });

    it('reports a refused save as a conflict even when the tool wrapped or swallowed it', async () => {
        for (const swallow of [true, false]) {
            const run = runTextSceneTool(options, async () => {
                mockWrites.at(-1).failure = new TsceneSaveConflictError('db://assets/Main.tscene', 'saving');
                if (!swallow) throw new Error('wrapped');
            });
            await expect(run).rejects.toMatchObject({ code: 'SAVE_CONFLICT', message: expect.stringContaining('Call "bake" again') });
        }
    });

    it('never touches a document the user has open', async () => {
        const tool = jest.fn();
        mockEditor.uuid = 'other';
        await expect(runTextSceneTool(options, tool)).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        Object.assign(mockEditor, { uuid: 'main', dirty: true });
        await expect(runTextSceneTool(options, tool)).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        expect(tool).not.toHaveBeenCalled();
        expect(mockEditor.calls).toEqual([]);
    });

    it('works in place on the same scene when it is open and saved, and leaves it open', async () => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:format: tscene\n' });
        await runTextSceneTool(options, async () => undefined);
        expect(mockEditor.calls).toEqual(['querySaveData']);
        expect(mockEditor.uuid).toBe('main');
    });

    it('reloads a clean open scene that is older than the file, and says so when it cannot', async () => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:older' });
        await expect(runTextSceneTool(options, async () => 1)).resolves.toMatchObject({ data: 1 });
        expect(mockEditor.calls).toEqual(['reloadFromDisk', 'querySaveData']);
        Object.assign(mockEditor, { digest: 'digest:older', failReload: true });
        await expect(runTextSceneTool(options, async () => 1)).rejects.toMatchObject({ code: 'SCENE_IN_USE', message: expect.stringContaining('older version') });
    });

    it('tells an editor user to reload after a conflict', async () => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:format: tscene\n' });
        await expect(runTextSceneTool(options, async () => {
            mockWrites.at(-1).failure = new TsceneSaveConflictError('db://assets/Main.tscene', 'saving');
        })).rejects.toMatchObject({ code: 'SAVE_CONFLICT', message: expect.stringContaining('reload the scene in the editor') });
    });

    it('cancels a tool that is still loading its scene, before it does anything', async () => {
        const tool = jest.fn();
        const run = runTextSceneTool(options, tool);
        await Promise.resolve();
        expect(cancelLoadingTextSceneTool(['other'])).toBeUndefined();
        expect(cancelLoadingTextSceneTool(['bake'])).toBe('bake');
        await expect(run).rejects.toThrow('was cancelled');
        expect(tool).not.toHaveBeenCalled();
        expect(mockEditor.uuid).toBeNull();
    });

    it('does not report success when a result that must change the file never reached it', async () => {
        await expect(runTextSceneTool({ ...options, mustChange: true }, async () => 1)).rejects.toThrow('did not reach');
    });

    it('queues short tools, and refuses others while a long one runs', async () => {
        let finish!: () => void;
        const long = runTextSceneTool({ ...options, long: true }, () => new Promise<void>(resolve => { finish = resolve; }));
        await expect(runTextSceneTool({ ...options, tool: 'lod' }, async () => 1)).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY', message: expect.stringContaining('"bake" is still running') });
        while (!finish) await new Promise(resolve => setTimeout(resolve, 1));
        finish();
        await long;
        const order: number[] = [];
        await Promise.all([1, 2].map(id => runTextSceneTool(options, async () => { order.push(id); })));
        expect(order).toEqual([1, 2]);
    });

    it('revokes the write of a scene it could not close and lets the next tool replace it', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockEditor.failClose = true;
        await runTextSceneTool(options, async () => undefined);
        expect(mockWrites[0].ended).toBe(true);
        mockEditor.failClose = false;
        await runTextSceneTool(options, async () => undefined);
        expect(mockEditor.uuid).toBeNull();
    });

    it.each(['open', 'query'])('cleans up when the %s reply times out after opening', async step => {
        const timeout = () => { throw new Error('reply timed out'); };
        mockAfterOpen.mockImplementationOnce(() => {
            if (step === 'open') timeout();
            mockRequests.mockImplementationOnce(timeout);
        });
        await expect(runTextSceneTool(options, jest.fn())).rejects.toThrow('reply timed out');
        expect(mockEditor.calls).toEqual(['open', 'close save=false']);
        expect(isTextSceneToolRunning()).toBe(false);
    });

    it('does not adopt a competing open of the same UUID when requireEmpty is refused', async () => {
        mockAfterOpen.mockImplementationOnce(() => {
            throw Object.assign(new Error('another caller opened the scene'), { code: 'STALE_SNAPSHOT' });
        });
        await expect(runTextSceneTool(options, jest.fn())).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
        expect(mockEditor.calls).toEqual(['open']);
        expect(mockEditor.uuid).toBe('main');
    });

    it('does not edit or close a replacement opened before the initial snapshot', async () => {
        mockAfterOpen.mockImplementationOnce(() => { mockEditor.generation++; });
        const operation = jest.fn();
        await expect(runTextSceneTool(options, operation)).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        expect(operation).not.toHaveBeenCalled();
        expect(mockEditor.calls).toEqual(['open']);
    });

    it('recovers a temporary scene when the initial query and cleanup query both time out', async () => {
        const timeout = () => { throw new Error('query timed out'); };
        mockAfterOpen.mockImplementationOnce(() => mockRequests.mockImplementationOnce(timeout).mockImplementationOnce(timeout));
        await expect(runTextSceneTool(options, jest.fn())).rejects.toThrow('query timed out');
        expect(mockEditor.calls).toEqual(['open']);
        await runTextSceneTool({ ...options, long: true }, async () => undefined);
        expect(mockEditor.calls).toEqual(['open', 'close save=false', 'open', 'querySaveData', 'close save=false']);
    });

    it('retains a busy temporary scene after post-open validation fails until it can be closed', async () => {
        mockAfterOpen.mockImplementationOnce(() => { mockEditor.busy = true; });
        await expect(runTextSceneTool(options, jest.fn())).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        await expect(runTextSceneTool(options, jest.fn())).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY' });
        expect(mockEditor.calls).toEqual(['open']);
        mockEditor.busy = false;
        await runTextSceneTool({ ...options, long: true }, async () => undefined);
        expect(mockEditor.uuid).toBeNull();
    });

    it('remembers the recorded tool revision across a cleanup query timeout and a busy retry', async () => {
        await runTextSceneTool(options, async () => {
            mockEditor.editRevision = mockWrites[0].editedRevision = 3;
            mockRequests.mockImplementationOnce(() => { throw new Error('query timed out'); });
        });
        mockEditor.busy = true;
        await expect(runTextSceneTool(options, jest.fn())).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY' });
        expect(mockEditor.calls).toEqual(['open', 'querySaveData']);
        mockEditor.busy = false;
        await runTextSceneTool({ ...options, long: true }, async () => undefined);
        expect(mockRequests).toHaveBeenCalledWith('close', expect.objectContaining({
            expectedCanvas: { runtimeId: 'worker', uuid: 'main', generation: 1, editRevision: 3 },
        }), expect.anything());
        expect(mockEditor.uuid).toBeNull();
    });

    it('never adopts a later user revision for a temporary canvas, even on the next attempt', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        await runTextSceneTool(options, async () => {
            mockWrites[0].editedRevision = 3;
            Object.assign(mockEditor, { dirty: true, editRevision: 4 });
        });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not restore or close'), expect.any(Error));
        await expect(runTextSceneTool(options, jest.fn())).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        expect(mockEditor.calls).toEqual(['open', 'querySaveData']);
        expect(mockEditor.uuid).toBe('main');
    });

    it.each(['generation', 'runtimeId'])('never discards a reopened dirty canvas after a failed close (%s)', async key => {
        mockEditor.failClose = true;
        await runTextSceneTool(options, async () => undefined);
        Object.assign(mockEditor, { failClose: false, dirty: true, [key]: key === 'generation' ? 2 : 'other' });
        await expect(runTextSceneTool(options, async () => undefined)).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        expect(mockEditor.uuid).toBe('main');
        expect(mockEditor.calls.filter(c => c.startsWith('close'))).toHaveLength(1);
    });

    it('does not close a different generation and binds the operation to its loaded canvas', async () => {
        await runTextSceneTool({ ...options, write: { ...options.write, componentPath: 'id' } }, async session => {
            expect(session.writeOptions.textToolWrite).toMatchObject({ uuid: 'main', runtimeId: 'worker', generation: 1, token: 'id' });
            expect(mockWrites[0].scope.componentPath).toBe('Box/cc.LODGroup');
            mockEditor.generation++;
        });
        expect(mockEditor.uuid).toBe('main');
        expect(mockEditor.calls).not.toContain('close save=false');
    });

    it('checks every loaded dependency, reloads with a revision guard and refuses long tools', async () => {
        const path = join(mockConfig.data.root, 'assets/Child.tprefab');
        writeFileSync(path, 'edited');
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:format: tscene\n', dependencies: [{ path, sourceDigest: 'digest:old' }] });
        await runTextSceneTool(options, async () => 1);
        expect(mockRequests).toHaveBeenCalledWith('reloadFromDisk', {
            expectedUuid: 'main', expectedCanvas: { uuid: 'main', runtimeId: 'worker', generation: 0, editRevision: 0 },
        }, { timeout: expect.any(Number) });
        await expect(runTextSceneTool({ ...options, long: true }, async () => 1))
            .rejects.toMatchObject({ code: 'SCENE_IN_USE', message: expect.stringContaining('Close') });
    });

    it.each(['SAVE_CONFLICT', 'TEXT_PATCH_UNSUPPORTED', 'failure', 'cancelled'])('restores just the failed tool edit (%s)', async code => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:format: tscene\n' });
        const run = runTextSceneTool(options, async session => {
            mockEditor.editRevision = mockWrites[0].editedRevision = 3;
            mockEditor.dirty = true;
            expect(session.expectedCanvas.editRevision).toBe(3);
            if (code === 'cancelled') return { status: code };
            if (code === 'failure') throw new Error(code);
            mockWrites[0].failure = Object.assign(new Error(code), { code });
        });
        if (code === 'cancelled') await run;
        else await expect(run).rejects.toThrow();
        expect(mockEditor.dirty).toBe(false);
        expect(mockRequests).toHaveBeenCalledWith('reloadFromDisk', expect.objectContaining({
            discardDirty: true, expectedCanvas: expect.objectContaining({ editRevision: 3 }),
        }), { timeout: expect.any(Number) });
        await runTextSceneTool(options, async () => 1);
    });

    it('retains a later user edit when the tool fails', async () => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:format: tscene\n' });
        await expect(runTextSceneTool(options, async () => {
            mockWrites[0].editedRevision = 3;
            Object.assign(mockEditor, { dirty: true, editRevision: 4 });
            throw new Error('failed');
        })).rejects.toThrow('failed');
        expect(mockEditor.dirty).toBe(true);
        expect(mockEditor.calls).toEqual(['querySaveData']);
    });

    it('uses targeted refresh, reconciles dependencies, bounds requests and guards close', async () => {
        await runTextSceneTool(options, async () => 1);
        expect(assetManager.refreshAssetOnly).toHaveBeenCalledWith(mockFile());
        expect(assetManager.refreshAsset).not.toHaveBeenCalled();
        expect(mockReconcile).toHaveBeenCalledTimes(1);
        expect(mockRequests).toHaveBeenCalledWith('close', expect.objectContaining({
            expectedCanvas: { uuid: 'main', runtimeId: 'worker', generation: 1, editRevision: 0 },
        }), { timeout: expect.any(Number) });
        for (const [, , request] of mockRequests.mock.calls) expect(request.timeout).toBeGreaterThan(0);
        jest.mocked(assetManager.queryAsset).mockReturnValueOnce(null);
        await runTextSceneTool(options, async () => 2);
        expect(assetManager.refreshAsset).toHaveBeenCalledWith('db://assets');
    });

    it('passes the same operation token through the component call and its revision-guarded save', async () => {
        const { ComponentApi } = await import('../../../api/scene/component');
        mockScene.Component.insertLOD.mockImplementationOnce(async () => {
            mockEditor.editRevision = mockWrites[0].editedRevision = 3;
            return { lodCount: 2, screenUsagePercentages: [1, 0.5] };
        });
        mockScene.save.mockImplementationOnce(async () => { mockWrites[0].changed.add('Box/LODGroup/LODs'); });
        await expect(new ComponentApi().insertLOD({ scenePath: options.scenePath, path: 'Box/cc.LODGroup', index: 1 }))
            .resolves.toMatchObject({ code: 200, data: { sourceChange: { changedFieldCount: 1 } } });
        const textToolWrite = mockWrites[0].authorization;
        expect(mockScene.Component.insertLOD).toHaveBeenCalledWith({ textToolWrite, path: 'Box/cc.LODGroup', index: 1 });
        expect(mockScene.save).toHaveBeenCalledWith({ textToolWrite, expectedCanvas: expect.objectContaining({ editRevision: 3 }) });
    });

    it('keeps cancelled task results in their original project and targets only the selected probes', async () => {
        const { ReflectionProbeApi } = await import('../../../api/scene/reflection-probe');
        const api = new ReflectionProbeApi();
        const request = { scenePath: options.scenePath, saveScene: true, timeoutMs: 1000, nodePaths: ['Box'] as [string] };
        const cancelled = { status: 'cancelled', taskId: 'task-a' };
        mockScene.ReflectionProbe.startBake.mockResolvedValueOnce(cancelled);
        await expect(api.startBake(request)).resolves.toMatchObject({ code: 200, data: cancelled });
        expect(mockScene.ReflectionProbe.startBake).toHaveBeenCalledWith(expect.objectContaining({ textToolWrite: mockWrites[0].authorization }));
        expect(mockWrites[0].scope.targetNodePaths).toEqual(['Box']);
        await expect(api.getTaskState({})).resolves.toMatchObject({ code: 200, data: cancelled });
        const original = mockConfig.data.root;
        try {
            mockConfig.data.root = join(original, 'other');
            await expect(api.getTaskState({})).resolves.toMatchObject({ code: 200, data: { status: 'idle', taskId: null } });
        } finally {
            mockConfig.data.root = original;
        }
        mockScene.ReflectionProbe.bakeAll.mockResolvedValueOnce({ status: 'cancelled', bakedCount: 1 });
        await expect(api.bakeAll(request)).resolves.toMatchObject({ code: 200, data: { status: 'cancelled', bakedCount: 1 } });
        expect(mockScene.ReflectionProbe.bakeAll).toHaveBeenCalledWith(expect.objectContaining({ textToolWrite: mockWrites[1].authorization }));
    });

    it('preserves cancelled status in both the text and JSON result schemas', async () => {
        await import('../../../api/scene/reflection-probe');
        const { toolRegistry } = await import('../../../api/decorator/decorator');
        const { meta } = toolRegistry.get('scene-bake-reflection-probes')!;
        const result = { code: 200, data: {
            status: 'cancelled', sceneUrl: options.scenePath, totalCount: 2, bakedCount: 1,
            failedCount: 0, results: [], failures: [], durationMs: 1,
        } };
        expect((meta.textReturnSchema ?? meta.returnSchema)!.parse(result).data.status).toBe('cancelled');
        expect(meta.returnSchema!.parse(result).data.status).toBe('cancelled');
    });

    it('stops polling an unresponsive task and releases its canvas and turn', async () => {
        const handle = await startTextSceneTask<{ status: string }>(options, {
            start: async () => ({ status: 'baking' }), query: () => new Promise(() => {}),
            isFinished: () => false, fail: () => ({ status: 'failed' }), pollMs: 1, timeoutMs: 30,
        });
        await handle.finished;
        expect(await handle.query()).toEqual({ status: 'failed' });
        expect(mockEditor.uuid).toBeNull();
        expect(isTextSceneToolRunning()).toBe(false);
    });

    it.each(['', '/etc/passwd', '../Main.tscene', 'db://assets/../x.tscene', 'db://assets/Main.scene', 'db://assets/None.tscene', 'db://assets/A.tprefab'])(
        'rejects %p before loading anything', async scenePath => {
            await expect(runTextSceneTool({ ...options, scenePath }, async () => 1)).rejects.toMatchObject({ code: 'INVALID_SCENE_PATH' });
            expect(mockEditor.calls).toEqual([]);
        });

    it('keeps the scene loaded for a background task and turns a refused save into its failure', async () => {
        let status = 'baking';
        const handle = await startTextSceneTask<{ status: string; error?: string }>(options, {
            start: async () => ({ status }), query: async () => ({ status }), pollMs: 1,
            isFinished: state => state.status !== 'baking',
            fail: (state, error) => ({ ...state, status: 'failed', error: (error as { code: string }).code }),
        });
        expect(await handle.query()).toEqual({ status: 'baking' });
        expect(mockEditor.uuid).toBe('main');
        mockWrites[0].failure = new TsceneSaveConflictError('db://assets/Main.tscene', 'saving');
        status = 'completed';
        expect(await handle.query()).toEqual({ status: 'failed', error: 'SAVE_CONFLICT' });
        expect(mockEditor.uuid).toBeNull();
        expect(isTextSceneToolRunning()).toBe(false);
    });
});
