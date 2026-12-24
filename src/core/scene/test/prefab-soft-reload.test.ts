import { ReloadResult } from '../common';
import { PrefabSoftReloadScheduler } from '../scene-process/service/prefab/soft-reload';

const mockEditor = {
    checksImplicitSaves: false,
    getEditorSession: () => ({ uuid: 'scene-a', generation: 1 }),
    hasOpen: async () => true,
    reloadForSession: jest.fn().mockResolvedValue(ReloadResult.SUCCESS),
};
const mockUndo = {
    isDirty: jest.fn(() => false),
    hasActiveRecording: jest.fn(() => false),
    isGroupActive: jest.fn(() => false),
};
const mockConsumeReloadState = jest.fn().mockReturnValue({ preserveUndoHistory: false, editorSession: null });
jest.mock('cc', () => ({}));
jest.mock('../scene-process/rpc', () => ({}));
jest.mock('../scene-process/service/core', () => ({
    BaseService: class {},
    register: () => () => undefined,
    Service: { Editor: mockEditor, Undo: mockUndo },
    ServiceEvents: { emit: jest.fn() },
    queryRegisteredService: (name: string) => name === 'Editor' ? mockEditor : null,
}));
jest.mock('../scene-process/service/prefab/node', () => ({ nodeOperation: { assetToNodesMap: new Map([['prefab-a', []]]) } }));
jest.mock('../scene-process/service/prefab/component', () => ({}));
jest.mock('../scene-process/service/prefab/utils', () => ({}));
jest.mock('../scene-process/service/scene/utils', () => ({}));
jest.mock('../scene-process/service/undo/commands/prefab-unwrap-command', () => ({}));
jest.mock('../scene-process/service/prefab/prefab-undo', () => ({
    PrefabUndoHelper: class { consumePreserveUndoHistoryForPrefabReload = mockConsumeReloadState; },
}));
import { nodeOperation } from '../scene-process/service/prefab/node';
import { PrefabService } from '../scene-process/service/prefab';

describe('PrefabService soft reload', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        nodeOperation.assetToNodesMap.clear();
        nodeOperation.assetToNodesMap.set('prefab-a', []);
        mockEditor.checksImplicitSaves = false;
        mockUndo.isDirty.mockReturnValue(false);
        mockUndo.hasActiveRecording.mockReturnValue(false);
        mockUndo.isGroupActive.mockReturnValue(false);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    describe.each(['onAssetChanged', 'onAssetDeleted'] as const)('%s', (event) => {
        it('leaves a protected text dependency and its original digest available for reconciliation', async () => {
            mockEditor.checksImplicitSaves = true;
            mockUndo.isDirty.mockReturnValue(true);
            const data = { __editorExtras__: { tscene: { sourceDigest: 'loaded' } } };
            nodeOperation.assetToNodesMap.set('prefab-a', [{ _prefab: { asset: { data } } } as any]);
            const service = new PrefabService();
            await service[event]('prefab-a');
            expect(service.reloadPending).toBe(false);
            await jest.advanceTimersByTimeAsync(500);
            expect(mockEditor.reloadForSession).not.toHaveBeenCalled();
            expect(data.__editorExtras__.tscene.sourceDigest).toBe('loaded');
        });

        it.each(['model@sub', 'json'])('still reloads untracked %s assets in protected mode', async uuid => {
            mockEditor.checksImplicitSaves = true;
            const data = uuid === 'json' ? {} : { __editorExtras__: { tscene: { sourceDigest: 'model' } } };
            nodeOperation.assetToNodesMap.set(uuid, [{ _prefab: { asset: { data } } } as any]);
            await new PrefabService()[event](uuid);
            await jest.advanceTimersByTimeAsync(500);
            expect(mockEditor.reloadForSession).toHaveBeenCalledTimes(1);
        });

        it('keeps a dirty flag sampled when the reload was scheduled', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            await new PrefabService()[event]('prefab-a');
            mockUndo.isDirty.mockReturnValue(false);
            jest.advanceTimersByTime(500);
            await flushPromises();
            expect(mockEditor.reloadForSession).toHaveBeenCalledWith(
                { preserveUndoHistory: true, urlOrUUID: 'scene-a' }, mockEditor.getEditorSession(),
            );
        });

        it.each(['isDirty', 'hasActiveRecording', 'isGroupActive', 'checksImplicitSaves'] as const)(
            'preserves undo when %s becomes true during debounce', async (flag) => {
                await new PrefabService()[event]('prefab-a');
                jest.advanceTimersByTime(499);
                expect(mockEditor.reloadForSession).not.toHaveBeenCalled();
                if (flag === 'checksImplicitSaves') mockEditor.checksImplicitSaves = true;
                else mockUndo[flag].mockReturnValue(true);
                jest.advanceTimersByTime(1);
                await flushPromises();
                expect(mockEditor.reloadForSession).toHaveBeenCalledWith(
                    { preserveUndoHistory: true, urlOrUUID: 'scene-a' }, mockEditor.getEditorSession(),
                );
            },
        );
    });

    it('does not gate headless asset notifications on disk reload', async () => {
        const service = new PrefabService();
        service.setDiskReloadActive(true);
        expect(service.reloadPending).toBe(false);
        await service.onAssetChanged('prefab-a');
        await jest.advanceTimersByTimeAsync(500);
        expect(mockEditor.reloadForSession).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('replays notifications across hasOpen only on abort (commit=%s)', async commit => {
        mockEditor.checksImplicitSaves = true;
        const service = new PrefabService();
        nodeOperation.assetToNodesMap.set('model@sub', [{} as any]);
        const event = service.onAssetChanged('model@sub');
        service.setDiskReloadActive(true);
        await event;
        await jest.advanceTimersByTimeAsync(600);
        expect(mockEditor.reloadForSession).not.toHaveBeenCalled();
        if (commit) service.invalidateSoftReload();
        service.setDiskReloadActive(false);
        await jest.advanceTimersByTimeAsync(501);
        expect(mockEditor.reloadForSession).toHaveBeenCalledTimes(commit ? 0 : 1);
    });

    it('keeps an explicit undo request on a deletion even when the canvas is clean', async () => {
        mockConsumeReloadState.mockReturnValueOnce({ preserveUndoHistory: true, editorSession: mockEditor.getEditorSession() });
        await new PrefabService().onAssetDeleted('prefab-a');
        jest.advanceTimersByTime(500);
        await flushPromises();
        expect(mockEditor.reloadForSession).toHaveBeenCalledWith(
            { preserveUndoHistory: true, urlOrUUID: 'scene-a' }, mockEditor.getEditorSession(),
        );
    });

    it('defers a stale self-write marker in a new protected session', async () => {
        mockEditor.checksImplicitSaves = true;
        mockConsumeReloadState.mockReturnValueOnce({ preserveUndoHistory: true, editorSession: { uuid: 'scene-a', generation: 0 } });
        const service = new PrefabService();
        await service.onAssetChanged('prefab-a');
        expect(service.reloadPending).toBe(false);
    });

    it('discards a deletion originating in a stale editor session', async () => {
        mockConsumeReloadState.mockReturnValueOnce({ preserveUndoHistory: true, editorSession: { uuid: 'scene-a', generation: 0 } });
        await new PrefabService().onAssetDeleted('prefab-a');
        jest.advanceTimersByTime(500);
        await flushPromises();
        expect(mockEditor.reloadForSession).not.toHaveBeenCalled();
    });
});

describe('PrefabSoftReloadScheduler', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('suspends pending changes and idle waiters without invalidating Apply', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const scheduler = new PrefabSoftReloadScheduler(reload, jest.fn(), () => ({ uuid: 'a', generation: 1 }));
        const waiter = scheduler.waitForAssetReload('p');
        scheduler.schedule({ changedUuid: 'p', preserveUndoHistory: true });
        scheduler.suspend();
        scheduler.schedule({ changedUuid: 'other' });
        const idle = jest.fn();
        void scheduler.waitForIdle().then(idle);
        await jest.advanceTimersByTimeAsync(900);
        expect(scheduler.pending).toBe(true);
        expect(idle).not.toHaveBeenCalled();
        expect(reload).not.toHaveBeenCalled();
        scheduler.resume();
        await jest.advanceTimersByTimeAsync(500);
        await waiter.promise;
        expect(idle).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith({ preserveUndoHistory: true, urlOrUUID: 'a' }, expect.anything());
    });

    it('debounces changed prefab assets and emits reload events after editor reload', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );

        scheduler.schedule({
            changedUuid: 'prefab-a',
            preserveUndoHistory: true,
            editorSession: { uuid: 'scene-a', generation: 1 },
        });

        jest.advanceTimersByTime(499);
        expect(reload).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        await flushPromises();

        expect(reload).toHaveBeenCalledWith(
            { preserveUndoHistory: true, urlOrUUID: 'scene-a' },
            { uuid: 'scene-a', generation: 1 },
        );
        expect(emitAssetReload).toHaveBeenCalledWith('prefab-a');
    });

    it('does not reload a different editor after the scheduled session becomes stale', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        let session: { uuid: string | null; generation: number } = { uuid: 'scene-a', generation: 1 };
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            (() => session) as any,
            500,
        );

        scheduler.schedule({
            changedUuid: 'prefab-a',
            editorSession: { uuid: 'scene-a', generation: 1 },
        });
        session = { uuid: 'prefab-b', generation: 2 };

        jest.advanceTimersByTime(500);
        await flushPromises();

        expect(reload).not.toHaveBeenCalled();
        expect(emitAssetReload).not.toHaveBeenCalled();
    });

    it('rejects reload waiters when the reload operation fails', async () => {
        const reload = jest.fn().mockRejectedValue(new Error('reload failed'));
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            jest.fn(),
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );
        const waiter = scheduler.waitForAssetReload('prefab-a');
        const result = waiter.promise.catch(error => error);

        scheduler.schedule({ changedUuid: 'prefab-a', editorSession: { uuid: 'scene-a', generation: 1 } });
        jest.advanceTimersByTime(500);
        await flushPromises();

        await expect(result).resolves.toEqual(expect.objectContaining({ message: 'reload failed' }));
    });

    it('rejects reload waiters for a non-success reload result', async () => {
        const reload = jest.fn().mockResolvedValue(4);
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            jest.fn(),
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );
        const waiter = scheduler.waitForAssetReload('prefab-a');
        const result = waiter.promise.catch(error => error);

        scheduler.schedule({ changedUuid: 'prefab-a', editorSession: { uuid: 'scene-a', generation: 1 } });
        jest.advanceTimersByTime(500);
        await flushPromises();

        await expect(result).resolves.toEqual(expect.objectContaining({ message: expect.stringContaining('Prefab reload failed') }));
    });

    it('resolves asset reload waiters after editor reload', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );
        const onReload = jest.fn();

        scheduler.waitForAssetReload('prefab-a').promise.then(onReload);
        scheduler.schedule({
            changedUuid: 'prefab-a',
            editorSession: { uuid: 'scene-a', generation: 1 },
        });

        jest.advanceTimersByTime(500);
        await flushPromises();

        expect(onReload).toHaveBeenCalledTimes(1);
        expect(emitAssetReload).toHaveBeenCalledWith('prefab-a');
    });

    it('can cancel asset reload waiters', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );
        const onReload = jest.fn();
        const waiter = scheduler.waitForAssetReload('prefab-a');

        waiter.promise.then(onReload);
        waiter.cancel();
        scheduler.schedule({
            changedUuid: 'prefab-a',
            editorSession: { uuid: 'scene-a', generation: 1 },
        });

        jest.advanceTimersByTime(500);
        await flushPromises();

        expect(onReload).not.toHaveBeenCalled();
        expect(emitAssetReload).toHaveBeenCalledWith('prefab-a');

        jest.advanceTimersByTime(10000);
        await flushPromises();

        expect(onReload).not.toHaveBeenCalled();
    });

    it('waits for pending reloads to become idle', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );
        const onIdle = jest.fn();

        scheduler.schedule({
            changedUuid: 'prefab-a',
            editorSession: { uuid: 'scene-a', generation: 1 },
        });
        scheduler.waitForIdle().then(onIdle);

        jest.advanceTimersByTime(499);
        await flushPromises();
        expect(onIdle).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        await flushPromises();

        expect(onIdle).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledWith(
            { preserveUndoHistory: false, urlOrUUID: 'scene-a' },
            { uuid: 'scene-a', generation: 1 },
        );
    });

    it('resolves idle immediately when no reload is pending', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );
        const onIdle = jest.fn();

        scheduler.waitForIdle().then(onIdle);
        await flushPromises();

        expect(onIdle).toHaveBeenCalledTimes(1);
        expect(reload).not.toHaveBeenCalled();
    });

    it('deleting a pending changed asset clears its reload event and preserve flag', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
        );

        scheduler.schedule({
            changedUuid: 'prefab-a',
            preserveUndoHistory: true,
            editorSession: { uuid: 'scene-a', generation: 1 },
        });
        scheduler.schedule({
            deletedUuid: 'prefab-a',
            editorSession: { uuid: 'scene-a', generation: 1 },
        });

        jest.advanceTimersByTime(500);
        await flushPromises();

        expect(reload).toHaveBeenCalledWith(
            { preserveUndoHistory: false, urlOrUUID: 'scene-a' },
            { uuid: 'scene-a', generation: 1 },
        );
        expect(emitAssetReload).not.toHaveBeenCalled();
    });

    it('resolves asset reload waiters by timeout when reload event is removed before flush', async () => {
        const reload = jest.fn().mockResolvedValue(ReloadResult.SUCCESS);
        const emitAssetReload = jest.fn();
        const scheduler = new PrefabSoftReloadScheduler(
            reload,
            emitAssetReload,
            () => ({ uuid: 'scene-a', generation: 1 }),
            500,
            1000,
        );
        const onReload = jest.fn();

        scheduler.waitForAssetReload('prefab-a').promise.then(onReload);
        scheduler.schedule({
            changedUuid: 'prefab-a',
            editorSession: { uuid: 'scene-a', generation: 1 },
        });
        scheduler.schedule({
            deletedUuid: 'prefab-a',
            editorSession: { uuid: 'scene-a', generation: 1 },
        });

        jest.advanceTimersByTime(500);
        await flushPromises();

        expect(reload).toHaveBeenCalledWith(
            { preserveUndoHistory: false, urlOrUUID: 'scene-a' },
            { uuid: 'scene-a', generation: 1 },
        );
        expect(emitAssetReload).not.toHaveBeenCalled();
        expect(onReload).not.toHaveBeenCalled();

        jest.advanceTimersByTime(499);
        await flushPromises();
        expect(onReload).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        await flushPromises();
        expect(onReload).toHaveBeenCalledTimes(1);
    });
});

async function flushPromises(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}
