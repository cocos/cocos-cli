const mockRequest = jest.fn();
const mockLoad = jest.fn();
const mockRun = jest.fn((asset: any) => asset.scene);
const mockRemove = jest.fn();
const mockModes = { hasSession: false, isBaking: false, isActive: false, reloadPending: false };
const mockSuppress = jest.fn((active: boolean) => { mockModes.reloadPending = active; });
jest.mock('../scene-process/service/baking/lightfx/scene-operation', () => ({ lightFXSceneOperation: mockModes }));
const mockUndo = {
    isDirty: jest.fn(() => false), hasActiveRecording: jest.fn(() => false), isGroupActive: jest.fn(() => false),
    createCheckpoint: jest.fn(() => ({ commandId: null as string | null, generation: 1 })),
    clearHistory: jest.fn(), markSaved: jest.fn(),
};
jest.mock('../scene-process/rpc', () => ({ Rpc: { getInstance: () => ({ request: mockRequest }) } }));
jest.mock('../scene-process/service/core', () => ({
    register: () => () => undefined,
    BaseService: class { emit = jest.fn(); emitInternal = jest.fn(); broadcast = jest.fn(); },
    Service: { Undo: mockUndo },
    queryRegisteredService: (name: string) => {
        if (name === 'Prefab') return { setDiskReloadActive: mockSuppress, reloadPending: mockModes.reloadPending };
        if (name === 'Animation' || name === 'ReflectionProbe') return mockModes;
    },
}));
jest.mock('cc', () => ({
    __esModule: true,
    default: { director: { getScene: jest.fn() }, assetManager: { assets: { remove: mockRemove, get: jest.fn() } } },
    Scene: class {}, Node: class {}, Component: class {}, js: {},
}));
jest.mock('../scene-process/service/scene/utils', () => ({
    sceneUtils: {
        loadAny: mockLoad, runScene: (asset: any) => mockRun(asset), serialize: () => '[]',
        generateNodeDump: (scene: any) => ({ isScene: true, name: scene.name }),
    },
}));
jest.mock('../scene-process/service/prefab/prefab-editor-utils', () => ({ editorPrefabUtils: { storePrefabUUID: () => new Map() } }));
jest.mock('../scene-process/service/baking/lightfx/deleted-lightmap-assets', () => ({ deletedLightmapAssets: { transfer: jest.fn() } }));
jest.mock('../scene-process/service/dump', () => ({}));
jest.mock('../scene-process/service/undo/commands/command-utils-shared', () => ({}));
import { EditorService } from '../scene-process/service/editor';
import {
    canvasRevision,
    resetCanvasRevisionForTesting,
    STALE_SNAPSHOT,
    STALE_SNAPSHOT_PREFIX,
    type IGuardedSyncState,
} from '../scene-process/service/core/canvas-revision';
import type { ICloseOptions, IReloadFromDiskOptions } from '../common';

function deferred<T = void>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

const file = (uuid: string) => '/assets/' + uuid + (uuid === 'root' ? '.tscene' : uuid === 'legacy' ? '.prefab' : '.tprefab');
const extras = (sourceDigest: string) => ({ __editorExtras__: { tscene: { sourceDigest } } });
const instance = (uuid: string) => ({ _prefab: { instance: {}, asset: { _uuid: uuid, data: extras('old') } } });
const dep = (uuid: string) => ({ uuid, file: file(uuid), digest: 'new', importedDigest: 'old' });

describe('reload from the newly imported root', () => {
    let editor: EditorService;
    let old: any;
    let dependencies: ReturnType<typeof dep>[];
    let invalid: string;
    let onRefresh: () => void;
    let onQueryAssetInfo: (uuid: string) => void;
    let onQueryPath: () => void;
    let missingPaths: Set<string>;
    const refreshes = () => mockRequest.mock.calls.filter(([, m]) => m === 'refreshAssetOnly').map(([, , args]) => args[0]);

    beforeEach(async () => {
        jest.clearAllMocks();
        resetCanvasRevisionForTesting();
        Object.assign(mockModes, { hasSession: false, isBaking: false, isActive: false, reloadPending: false });
        mockRun.mockImplementation((asset: any) => asset.scene);
        mockUndo.isDirty.mockReturnValue(false);
        mockUndo.hasActiveRecording.mockReturnValue(false);
        mockUndo.isGroupActive.mockReturnValue(false);
        mockUndo.createCheckpoint.mockReturnValue({ generation: 1, commandId: null });
        editor = new EditorService();
        editor.setImplicitSaveCheckConflict(true);
        dependencies = [dep('a')];
        invalid = '';
        onRefresh = () => {};
        onQueryAssetInfo = () => {};
        onQueryPath = () => {};
        missingPaths = new Set();
        old = { name: 'old', children: [instance('a')], ...extras('root-digest') };
        mockLoad.mockResolvedValueOnce({ scene: old }).mockResolvedValue({ scene: { name: 'fresh', ...extras('new-root') } });
        mockRequest.mockImplementation(async (_, method, [uuid]) => {
            if (method === 'queryPath') {
                onQueryPath();
                return missingPaths.has(uuid) ? '' : file(uuid);
            }
            if (method === 'queryAssetInfo') {
                onQueryAssetInfo(uuid);
                return { uuid, file: file(uuid), url: 'db:/' + file(uuid), type: 'cc.SceneAsset', imported: true, invalid: invalid === uuid };
            }
            if (method === 'refreshAssetOnly' || method === 'refreshAsset') { onRefresh(); return 0; }
            if (method === 'queryTextPrefabDependencies') return dependencies;
            if (method === 'saveAsset') throw new Error('reload must not write');
        });
        await editor.open({ urlOrUUID: 'root' });
        mockRequest.mockClear();
        mockRemove.mockClear();
        mockSuppress.mockClear();
        mockUndo.clearHistory.mockClear();
        mockUndo.markSaved.mockClear();
    });

    afterEach(() => {
        resetCanvasRevisionForTesting();
    });

    it('reports the setting of this worker and never carries it into a different worker', async () => {
        expect((await editor.querySyncState()).implicitSaveCheckConflict).toBe(true);
        expect((await new EditorService().querySyncState()).implicitSaveCheckConflict).toBe(false);
        editor.setImplicitSaveCheckConflict(false);
        expect((await editor.querySyncState()).implicitSaveCheckConflict).toBe(false);
    });

    it('keeps the current canvas when the next dependency is broken or an edit arrives during import', async () => {
        const session = editor.getEditorSession();
        invalid = 'a';
        await expect(editor.open({ urlOrUUID: 'new' })).rejects.toThrow(/导入失败/);
        expect(editor.getRootNode()).toBe(old);
        invalid = '';
        onRefresh = () => mockUndo.isDirty.mockReturnValue(true);
        await expect(editor.open({ urlOrUUID: 'new' })).rejects.toMatchObject({ code: 'DIRTY' });
        expect(editor.getEditorSession()).toEqual(session);
        expect(editor.getRootNode()).toBe(old);
    });

    it('reopens the same UUID, evicts changed dependencies and never writes the parent', async () => {
        dependencies.push({ ...dep('unchanged'), importedDigest: 'new' });
        await expect(editor.open({ urlOrUUID: 'root' })).resolves.toMatchObject({ name: 'fresh' });
        expect(refreshes()).toEqual(['root', 'a', 'root'].map(file));
        expect(mockRemove).toHaveBeenCalledWith('a');
        expect(mockRemove.mock.invocationCallOrder[0]).toBeLessThan(mockLoad.mock.invocationCallOrder[1]);
        expect(mockRequest.mock.calls.some(([, m]) => m === 'saveAsset')).toBe(false);
        expect(mockSuppress.mock.calls).toEqual([[true], [false]]);
    });

    it('ignores the broken old dependency when a new root references a different subtree', async () => {
        invalid = 'a';
        dependencies = [dep('b'), dep('nested')];
        await expect(editor.reloadFromDisk()).resolves.toMatchObject({ ok: true, sourceDigest: 'new-root' });
        expect(refreshes()).toEqual(['root', 'b', 'nested', 'root'].map(file));
    });

    it('keeps the old canvas and digest when a child import fails', async () => {
        invalid = 'a';
        const before = await editor.querySyncState();
        await expect(editor.reloadFromDisk()).resolves.toMatchObject({ code: 'IMPORT_FAILED' });
        expect(editor.getRootNode()).toBe(old);
        expect(await editor.querySyncState()).toEqual(before);
        expect(mockSuppress).toHaveBeenLastCalledWith(false);
    });

    it('checks the cursor again even if the edit made during import has been marked saved', async () => {
        onRefresh = () => mockUndo.createCheckpoint.mockReturnValue({ generation: 1, commandId: 'new' });
        await expect(editor.reloadFromDisk()).resolves.toMatchObject({ code: 'DIRTY' });
        expect(editor.getRootNode()).toBe(old);
        // Retrying is explicit. A failed reload must not overwrite the edit on a later tick.
        await expect(editor.reloadFromDisk()).resolves.toMatchObject({ ok: true, sourceDigest: 'new-root' });
    });

    it('blocks active recording unless explicitly discarded', async () => {
        mockUndo.hasActiveRecording.mockReturnValue(true);
        expect((await editor.querySyncState()).dirty).toBe(true);
        await expect(editor.open({ urlOrUUID: 'root' })).rejects.toMatchObject({ code: 'DIRTY' });
        expect(refreshes()).toEqual([]);
        await expect(editor.reloadFromDisk({ discardDirty: true })).resolves.toMatchObject({ ok: true });
    });

    it('derives dependencies from live instances after removal, unpack and undo, without reading files', async () => {
        mockRequest.mockClear();
        const children = [instance('root'), instance('sub@x'), instance('legacy'), instance('a'), instance('a')];
        old.children = children;
        const expected = [{ uuid: 'a', path: file('a'), sourceDigest: 'old' }];
        expect((await editor.querySyncState()).dependencies).toEqual(expected);
        children.pop();
        old.children[3]._prefab.instance = null;
        expect((await editor.querySyncState()).dependencies).toEqual([]);
        children.push(instance('a'));
        expect((await editor.querySyncState()).dependencies).toEqual(expected);
        expect(mockRequest.mock.calls.every(([, m]) => m === 'queryPath')).toBe(true);
    });

    it('remembers nested text paths from open before the first sync query, excluding deleted JSON prefabs', async () => {
        const legacy = { _prefab: { instance: {}, asset: { _uuid: 'legacy', data: {} } } };
        old.children = [{ children: [instance('a'), legacy] }];
        missingPaths.add('a');
        missingPaths.add('legacy');
        expect((await editor.querySyncState()).dependencies).toEqual([
            { uuid: 'a', path: file('a'), sourceDigest: 'old', missing: true },
        ]);
        await editor.close({ save: false });
        expect((await editor.querySyncState()).dependencies).toEqual([]);
        dependencies = [];
        mockLoad.mockResolvedValueOnce({ scene: old });
        await editor.open({ urlOrUUID: 'root' });
        expect((await editor.querySyncState()).dependencies).toEqual([
            { uuid: 'a', path: '', sourceDigest: 'old', missing: true },
        ]);
    });

    it('remembers a newly observed text prefab and drops its path on canvas switch', async () => {
        old.children = [instance('b')];
        expect((await editor.querySyncState()).dependencies).toEqual([{ uuid: 'b', path: file('b'), sourceDigest: 'old' }]);
        missingPaths.add('b');
        expect((await editor.querySyncState()).dependencies).toEqual([
            { uuid: 'b', path: file('b'), sourceDigest: 'old', missing: true },
        ]);
        mockLoad.mockResolvedValueOnce({ scene: old });
        await editor.open({ urlOrUUID: 'other' });
        expect((await editor.querySyncState()).dependencies).toEqual([
            { uuid: 'b', path: '', sourceDigest: 'old', missing: true },
        ]);
    });

    describe('canvas revision guards and swap gate', () => {
        const expectedFrom = (state: IGuardedSyncState) => ({
            runtimeId: state.runtimeId,
            uuid: state.uuid!,
            generation: state.generation,
            editRevision: state.editRevision,
        });

        it.each(['hasSession', 'isBaking', 'isActive', 'reloadPending'] as const)(
            'observes %s even when it starts during asynchronous path lookup', async flag => {
                expect(await editor.querySyncState()).toMatchObject({ busy: false, dirty: false });
                onQueryPath = () => { mockModes[flag] = true; };
                expect(await editor.querySyncState()).toMatchObject({ busy: true, dirty: false });
                onQueryPath = () => { mockModes[flag] = false; };
                expect((await editor.querySyncState()).busy).toBe(true);
                onQueryPath = () => {};
                expect((await editor.querySyncState()).busy).toBe(false);
            },
        );

        it.each(['save', 'saveAs', 'close'] as const)('blocks guarded %s when animation starts', async action => {
            const expectedCanvas = expectedFrom(await editor.querySyncState() as IGuardedSyncState);
            mockModes.hasSession = true;
            const params = { expectedCanvas, urlOrUUID: action === 'saveAs' ? 'other' : 'root', save: false };
            await expect(editor[action](params)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
            expect(editor.getRootNode()).toBe(old);
            expect(mockRequest.mock.calls.some(([, method]) => method === 'saveAsset')).toBe(false);
        });

        it('reports a pending lifecycle operation to observers', async () => {
            const finish = deferred();
            const operation = (editor as any).runLifecycle(() => finish.promise);
            try {
                expect((await editor.querySyncState()).busy).toBe(true);
            } finally {
                finish.resolve();
                await operation;
            }
            expect((await editor.querySyncState()).busy).toBe(false);
        });

        it('keeps an animation session that starts while the protected candidate loads', async () => {
            const expectedCanvas = expectedFrom(await editor.querySyncState() as IGuardedSyncState);
            mockLoad.mockImplementationOnce(async () => {
                mockModes.hasSession = true;
                return { scene: { name: 'fresh', ...extras('new-root') } };
            });
            await expect(editor.reloadFromDisk({ expectedUuid: 'root', expectedCanvas } as IReloadFromDiskOptions))
                .resolves.toMatchObject({ ok: false, code: 'DIRTY', reason: STALE_SNAPSHOT });
            expect(mockModes.hasSession).toBe(true);
            expect(editor.getRootNode()).toBe(old);
            expect(mockUndo.clearHistory).not.toHaveBeenCalled();
        });

        it('reports runtimeId, editRevision and busy on querySyncState and distinguishes runtimes', async () => {
            const state = await editor.querySyncState() as IGuardedSyncState;
            expect(typeof state.runtimeId).toBe('string');
            expect(state.runtimeId.length).toBeGreaterThan(0);
            expect(typeof state.editRevision).toBe('number');
            expect(typeof state.busy).toBe('boolean');

            const other = new EditorService();
            other.setImplicitSaveCheckConflict(true);
            mockLoad.mockResolvedValueOnce({ scene: { name: 'other', ...extras('other-root') } });
            await other.open({ urlOrUUID: 'root' });
            const otherState = await other.querySyncState() as IGuardedSyncState;
            expect(otherState.runtimeId).not.toBe(state.runtimeId);
            expect(otherState.generation).toBe(state.generation);
        });

        it('rejects discardDirty reload when an edit arrives during import and succeeds on clean retry', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            const session = editor.getEditorSession();
            onRefresh = () => { canvasRevision.bump(); };
            const rejected = await editor.reloadFromDisk({ discardDirty: true }) as any;
            expect(rejected).toMatchObject({ ok: false, code: 'DIRTY' });
            expect(rejected.reason).toBeUndefined();
            expect(editor.getRootNode()).toBe(old);
            expect(mockUndo.clearHistory).not.toHaveBeenCalled();
            expect(mockUndo.markSaved).not.toHaveBeenCalled();
            expect(editor.getEditorSession()).toEqual(session);
            expect(mockSuppress).toHaveBeenLastCalledWith(false);

            onRefresh = () => {};
            await expect(editor.reloadFromDisk({ discardDirty: true })).resolves.toMatchObject({ ok: true, sourceDigest: 'new-root' });
        });

        it('rejects reload with expectedCanvas before refreshing when edited prior to the call', async () => {
            const state = await editor.querySyncState() as IGuardedSyncState;
            canvasRevision.bump();
            const res = await editor.reloadFromDisk({
                expectedUuid: 'root',
                discardDirty: true,
                expectedCanvas: expectedFrom(state),
            } as IReloadFromDiskOptions) as any;
            expect(res).toMatchObject({ ok: false, code: 'DIRTY', reason: STALE_SNAPSHOT });
            expect(res.message.startsWith(STALE_SNAPSHOT_PREFIX)).toBe(true);
            expect(refreshes()).toEqual([]);
            expect(editor.getRootNode()).toBe(old);
        });

        it('rejects reload with expectedCanvas when edited during candidate loading', async () => {
            const state = await editor.querySyncState() as IGuardedSyncState;
            mockLoad.mockImplementationOnce(async () => {
                canvasRevision.bump();
                return { scene: { name: 'fresh', ...extras('new-root') } };
            });
            const res = await editor.reloadFromDisk({
                expectedUuid: 'root',
                discardDirty: true,
                expectedCanvas: expectedFrom(state),
            } as IReloadFromDiskOptions) as any;
            expect(res).toMatchObject({ ok: false, code: 'DIRTY', reason: STALE_SNAPSHOT });
            expect(editor.getRootNode()).toBe(old);
            expect(mockUndo.clearHistory).not.toHaveBeenCalled();
        });

        it('rejects reload with expectedCanvas before swap when a tracked write is in flight', async () => {
            const endWrite = canvasRevision.beginWrite();
            try {
                const state = await editor.querySyncState() as IGuardedSyncState;
                expect(state.busy).toBe(true);
                const res = await editor.reloadFromDisk({
                    expectedUuid: 'root',
                    discardDirty: true,
                    expectedCanvas: expectedFrom(state),
                } as IReloadFromDiskOptions) as any;
                expect(refreshes().length).toBeGreaterThan(0);
                expect(res).toMatchObject({ ok: false, code: 'DIRTY', reason: STALE_SNAPSHOT });
                expect(editor.getRootNode()).toBe(old);
            } finally {
                endWrite();
            }
        });

        it('invalidates old expectedCanvas after reopening the same UUID', async () => {
            const state = await editor.querySyncState() as IGuardedSyncState;
            await expect(editor.open({ urlOrUUID: 'root' })).resolves.toMatchObject({ name: 'fresh' });
            const loadsBefore = mockLoad.mock.calls.length;
            const res = await editor.reloadFromDisk({
                expectedUuid: 'root',
                discardDirty: true,
                expectedCanvas: expectedFrom(state),
            } as IReloadFromDiskOptions) as any;
            expect(res).toMatchObject({ ok: false, code: 'DIRTY', reason: STALE_SNAPSHOT });
            expect(mockLoad.mock.calls.length).toBe(loadsBefore);
        });

        it('invalidates old expectedCanvas on a replacement EditorService runtime', async () => {
            const state = await editor.querySyncState() as IGuardedSyncState;
            const replacement = new EditorService();
            replacement.setImplicitSaveCheckConflict(true);
            mockLoad.mockResolvedValueOnce({ scene: { name: 'replacement', ...extras('root-digest') } });
            await replacement.open({ urlOrUUID: 'root' });
            const res = await replacement.reloadFromDisk({
                expectedUuid: 'root',
                discardDirty: true,
                expectedCanvas: expectedFrom(state),
            } as IReloadFromDiskOptions) as any;
            expect(res).toMatchObject({ ok: false, code: 'DIRTY', reason: STALE_SNAPSHOT });
        });

        it('waits once before swap for an Editor.lock acquired during import', async () => {
            let lockedDuringImport = false;
            onRefresh = () => {
                if (!lockedDuringImport) {
                    lockedDuringImport = true;
                    void editor.lock();
                }
            };
            let settled = false;
            const reloadPromise = editor.reloadFromDisk({ discardDirty: true }).then(res => {
                settled = true;
                return res;
            });
            try {
                // Every mocked step resolves immediately, so after one macrotask only the held lock can block the reload.
                await new Promise(resolve => setImmediate(resolve));
                expect(lockedDuringImport).toBe(true);
                expect(settled).toBe(false);
                expect(editor.getRootNode()).toBe(old);
            } finally {
                editor.unlock();
            }
            await expect(reloadPromise).resolves.toMatchObject({ ok: true, sourceDigest: 'new-root' });
            expect(settled).toBe(true);
        });

        it('rejects reload when an edit completed while a lock was held during import', async () => {
            let ran = false;
            onRefresh = () => {
                if (ran) return;
                ran = true;
                void editor.lock().then(() => {
                    canvasRevision.bump();
                    editor.unlock();
                });
            };
            const res = await editor.reloadFromDisk({ discardDirty: true });
            expect(res).toMatchObject({ ok: false, code: 'DIRTY' });
            expect(editor.getRootNode()).toBe(old);
        });

        it('blocks new Editor.lock calls behind the swap gate until commit finishes', async () => {
            const swapEntered = deferred<void>();
            const allowSwap = deferred<void>();
            mockRun.mockImplementationOnce(async (asset: any) => {
                swapEntered.resolve();
                await allowSwap.promise;
                return asset.scene;
            });

            const reloadPromise = editor.reloadFromDisk({ discardDirty: true });
            let lockPromise: Promise<void> | undefined;
            let lockSettled = false;
            try {
                await swapEntered.promise;
                expect(canvasRevision.swapGate()).toBeDefined();
                lockPromise = editor.lock().then(() => {
                    lockSettled = true;
                });
                await Promise.resolve();
                await Promise.resolve();
                expect(lockSettled).toBe(false);
            } finally {
                allowSwap.resolve();
            }

            await expect(reloadPromise).resolves.toMatchObject({ ok: true, sourceDigest: 'new-root' });
            await lockPromise;
            try {
                expect(lockSettled).toBe(true);
                expect(editor.getRootNode()).toMatchObject({ name: 'fresh' });
            } finally {
                editor.unlock();
            }
        });

        it('reports editedDuringSwap and keeps canvas dirty when a sync edit happens during swap', async () => {
            mockRun.mockImplementationOnce((asset: any) => {
                canvasRevision.bump();
                return asset.scene;
            });
            const res = await editor.reloadFromDisk({ discardDirty: true }) as any;
            expect(res).toMatchObject({ ok: true, editedDuringSwap: true });
            expect(mockUndo.markSaved).toHaveBeenLastCalledWith({ commandId: null, generation: -1 });
        });

        it('releases the swap gate when commitReloadFromDisk throws', async () => {
            mockRun.mockImplementationOnce(() => {
                throw new Error('runScene failed');
            });
            const res = await editor.reloadFromDisk({ discardDirty: true });
            expect(res).toMatchObject({ ok: false, code: 'LOAD_FAILED' });
            expect(canvasRevision.swapGate()).toBeUndefined();

            let lockSettled = false;
            const lockPromise = editor.lock().then(() => { lockSettled = true; });
            await lockPromise;
            try {
                expect(lockSettled).toBe(true);
            } finally {
                editor.unlock();
            }
        });

        it.each([false, true])('guards an explicit snapshot during refresh with implicit checks off and discardDirty=%s', async discardDirty => {
            editor.setImplicitSaveCheckConflict(false);
            mockUndo.isDirty.mockReturnValue(discardDirty);
            const session = editor.getEditorSession();
            const expectedCanvas = expectedFrom(await editor.querySyncState() as IGuardedSyncState);
            onRefresh = () => {
                canvasRevision.bump();
                mockUndo.isDirty.mockReturnValue(true);
            };
            await expect(editor.reloadFromDisk({ expectedCanvas, discardDirty })).resolves.toMatchObject({
                ok: false, code: 'DIRTY', reason: STALE_SNAPSHOT,
            });
            expect(editor.getRootNode()).toBe(old);
            expect(editor.getEditorSession()).toEqual(session);
            expect(mockUndo.clearHistory).not.toHaveBeenCalled();
            expect(mockUndo.markSaved).not.toHaveBeenCalled();
            expect(canvasRevision.swapGate()).toBeUndefined();
        });

        it('pins the explicit undo cursor and gates the retry even when discarding existing edits with implicit checks off', async () => {
            editor.setImplicitSaveCheckConflict(false);
            mockUndo.isDirty.mockReturnValue(true);
            const expectedCanvas = expectedFrom(await editor.querySyncState() as IGuardedSyncState);
            onRefresh = () => mockUndo.createCheckpoint.mockReturnValue({ commandId: 'later', generation: 1 });
            await expect(editor.reloadFromDisk({ expectedCanvas, discardDirty: true })).resolves.toMatchObject({
                code: 'DIRTY', reason: STALE_SNAPSHOT,
            });
            expect(editor.getRootNode()).toBe(old);
            expect(mockUndo.clearHistory).not.toHaveBeenCalled();

            onRefresh = () => {};
            mockRun.mockImplementationOnce((asset: any) => {
                expect(canvasRevision.swapGate()).toBeDefined();
                return asset.scene;
            });
            await expect(editor.reloadFromDisk({ expectedCanvas, discardDirty: true })).resolves.toMatchObject({ ok: true });
            expect(canvasRevision.swapGate()).toBeUndefined();
        });

        it('keeps unprotected reloadFromDisk behavior unchanged without waiting on locks or holding swap gate', async () => {
            const plain = new EditorService();
            mockLoad.mockResolvedValueOnce({ scene: old }).mockResolvedValue({ scene: { name: 'fresh', ...extras('new-root') } });
            await plain.open({ urlOrUUID: 'root' });
            mockUndo.isDirty.mockReturnValue(true);

            let gateSeenDuringRun: Promise<void> | undefined;
            mockRun.mockImplementationOnce((asset: any) => {
                gateSeenDuringRun = canvasRevision.swapGate();
                return asset.scene;
            });
            let locked = false;
            onRefresh = () => {
                if (!locked) {
                    locked = true;
                    canvasRevision.bump();
                    void plain.lock();
                }
            };
            try {
                const res = await plain.reloadFromDisk({ discardDirty: true }) as any;
                expect(res).toMatchObject({ ok: true, code: 'OK' });
                expect(res.editedDuringSwap).toBeUndefined();
                expect(gateSeenDuringRun).toBeUndefined();
                expect(canvasRevision.swapGate()).toBeUndefined();
            } finally {
                if (locked) plain.unlock();
            }
        });

        it('rejects discard-and-close with mismatched expectedCanvas and preserves canvas', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            const state = await editor.querySyncState() as IGuardedSyncState;
            const session = editor.getEditorSession();
            onQueryAssetInfo = () => { canvasRevision.bump(); };
            await expect(editor.close({
                save: false,
                expectedCanvas: expectedFrom(state),
            } as ICloseOptions)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
            expect(editor.getRootNode()).toBe(old);
            expect(editor.getEditorSession()).toEqual(session);
        });

        it('allows discard-and-close when expectedCanvas matches without saving', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            const state = await editor.querySyncState() as IGuardedSyncState;
            await expect(editor.close({
                save: false,
                expectedCanvas: expectedFrom(state),
            } as ICloseOptions)).resolves.toBe(true);
            expect(mockRequest.mock.calls.some(([, m]) => m === 'saveAsset')).toBe(false);
        });

        it('rejects a guarded close aimed at another asset and leaves the open canvas alone', async () => {
            const state = await editor.querySyncState() as IGuardedSyncState;
            const emit = (editor as unknown as { emit: jest.Mock }).emit;
            emit.mockClear();
            await expect(editor.close({
                urlOrUUID: 'other',
                save: false,
                expectedCanvas: expectedFrom(state),
            } as ICloseOptions)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
            expect(editor.getRootNode()).toBe(old);
            expect(emit).not.toHaveBeenCalledWith('editor:close');
            await expect(editor.close({ urlOrUUID: 'other', save: false })).resolves.toBe(true);
            expect(editor.getRootNode()).toBe(old);
        });

        it('rejects a guarded close while an edit is in progress', async () => {
            const endWrite = canvasRevision.beginWrite();
            try {
                const state = await editor.querySyncState() as IGuardedSyncState;
                await expect(editor.close({
                    save: false,
                    expectedCanvas: expectedFrom(state),
                } as ICloseOptions)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
                expect(editor.getRootNode()).toBe(old);
            } finally {
                endWrite();
            }
        });

        it('reports busy while a lock or the swap gate is held, or when an edit lands during the path query', async () => {
            await editor.lock();
            try {
                expect((await editor.querySyncState() as IGuardedSyncState).busy).toBe(true);
            } finally {
                editor.unlock();
            }
            const releaseSwap = canvasRevision.holdSwap();
            try {
                expect((await editor.querySyncState() as IGuardedSyncState).busy).toBe(true);
            } finally {
                releaseSwap();
            }
            expect((await editor.querySyncState() as IGuardedSyncState).busy).toBe(false);
            onQueryPath = () => canvasRevision.bump();
            expect((await editor.querySyncState() as IGuardedSyncState).busy).toBe(true);
        });
    });
});
