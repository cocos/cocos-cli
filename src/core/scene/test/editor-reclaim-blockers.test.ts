const mockRequest = jest.fn();
const mockLoad = jest.fn();
const mockRunScene = jest.fn();
const mockServices: Record<string, any> = {};
jest.mock('../scene-process/rpc', () => ({ Rpc: { getInstance: () => ({ request: mockRequest }) } }));
jest.mock('../scene-process/service/core', () => ({
    register: () => () => undefined,
    BaseService: class { isOpen = false; emit = jest.fn(); emitInternal = jest.fn(); broadcast = jest.fn(); },
    Service: new Proxy({}, {
        get(_target, name: string) {
            if (!(name in mockServices)) throw new Error(`[Service] '${name}' is not registered.`);
            return mockServices[name];
        },
    }),
    queryRegisteredService: (name: string) => mockServices[name] ?? null,
}));
jest.mock('cc', () => ({
    __esModule: true,
    default: { director: { getScene: jest.fn() }, assetManager: { assets: { remove: jest.fn(), get: jest.fn() } } },
    Scene: class {}, Node: class {}, Component: class {}, js: {},
}));
jest.mock('../scene-process/service/scene/utils', () => ({
    sceneUtils: {
        loadAny: mockLoad, runScene: (asset: any) => asset.scene, serialize: () => '[]',
        runSceneImmediateByJson: mockRunScene,
        generateNodeDump: (scene: any) => ({ isScene: true, name: scene.name }),
    },
}));
jest.mock('../scene-process/service/prefab/prefab-editor-utils', () => ({
    editorPrefabUtils: { storePrefabUUID: () => new Map(), restorePrefabUUID: jest.fn() },
}));
jest.mock('../scene-process/service/baking/lightfx/deleted-lightmap-assets', () => ({ deletedLightmapAssets: { transfer: jest.fn() } }));
jest.mock('../scene-process/service/dump', () => ({}));
jest.mock('../scene-process/service/undo/commands/command-utils-shared', () => ({ createUndoId: (label: string) => `${label}-${++mockIds.next}` }));
const mockIds = { next: 0 };

import type { IEditorHostService, ISceneReclaimBlockers, IUndoCommand, IUndoRedoResult } from '../common';
import { EditorService } from '../scene-process/service/editor';
import { lightFXSceneOperation } from '../scene-process/service/baking/lightfx/scene-operation';
import { canvasRevision } from '../scene-process/service/core/canvas-revision';
import { PrefabSoftReloadScheduler } from '../scene-process/service/prefab/soft-reload';
import { SceneUndoManager } from '../scene-process/service/undo/scene-undo-manager';
import { ReloadResult } from '../common';
import { sceneSessionMethods } from '../session/methods';

class Command implements IUndoCommand {
    meta: IUndoCommand['meta'];
    constructor(id: string) {
        this.meta = { id, label: id, type: 'test:command', scope: {}, timestamp: 1 };
    }
    async undo(): Promise<IUndoRedoResult> { return { success: true, commandId: this.meta.id, label: this.meta.label }; }
    async redo(): Promise<IUndoRedoResult> { return { success: true, commandId: this.meta.id, label: this.meta.label }; }
}

const FREE = {
    dirty: false, history: false, busy: false, inPreview: false,
    particlesPlaying: false, animationSession: false, bakeRunning: false,
};

describe('Editor.queryReclaimBlockers', () => {
    let editor: EditorService;
    let undo: SceneUndoManager;

    const blockers = () => editor.queryReclaimBlockers();
    /** The flags that keep the worker, by name. */
    const blocking = async () => {
        const answer = await blockers();
        return (Object.keys(FREE) as (keyof typeof FREE)[]).filter(key => answer[key] !== false);
    };

    let logSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    afterEach(() => {
        logSpy.mockRestore();
        errorSpy.mockRestore();
    });

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.clearAllMocks();
        mockLoad.mockReset();
        mockRunScene.mockReset();
        mockRequest.mockReset();
        for (const name of Object.keys(mockServices)) delete mockServices[name];
        undo = new SceneUndoManager();
        mockServices.Undo = undo;
        mockLoad.mockImplementation(async (uuid: string) => ({ scene: { name: uuid, children: [] } }));
        mockRunScene.mockImplementation(async () => ({ name: 'reloaded', children: [] }));
        mockRequest.mockImplementation(async (_module: string, method: string, [uuid]: string[]) => {
            if (method === 'queryAssetInfo') return { uuid, file: `/assets/${uuid}.scene`, url: `db://assets/${uuid}.scene`, type: 'cc.SceneAsset', imported: true };
            if (method === 'queryPath') return `/assets/${uuid}.scene`;
            return undefined;
        });
        editor = new EditorService();
    });

    it('reports nothing to lose before any document is open', async () => {
        await expect(blockers()).resolves.toEqual({ ...FREE, current: null, generation: 0 });
    });

    it('reports the open asset and its session generation for a clean document', async () => {
        await editor.open({ urlOrUUID: 'main' });
        const answer = await blockers();
        expect(answer).toEqual({ ...FREE, current: 'main', generation: editor.getEditorSession().generation });
        expect(answer.generation).toBeGreaterThan(0);
        await editor.close({ save: false });
        await expect(blockers()).resolves.toMatchObject({ ...FREE, current: null });
    });

    it('is the host-only contract and is absent from the public editor surface', () => {
        const host: IEditorHostService = editor;
        expect(typeof host.queryReclaimBlockers).toBe('function');
        expect(typeof host.seedSessionGeneration).toBe('function');
        expect(sceneSessionMethods.Editor).not.toContain('queryReclaimBlockers');
        expect(sceneSessionMethods.Editor).not.toContain('seedSessionGeneration');
    });

    describe('unsaved changes and history', () => {
        beforeEach(async () => {
            await editor.open({ urlOrUUID: 'main' });
        });

        it('blocks on an edit until it is saved, and then still on the undo history', async () => {
            undo.push(new Command('edit'));
            expect(await blocking()).toEqual(['dirty', 'history']);
            undo.markSaved();
            expect(await blocking()).toEqual(['history']);
            await undo.undo();
            // Undone past the save point: dirty again, and the step can be redone.
            expect(await blocking()).toEqual(['dirty', 'history']);
            await undo.redo();
            undo.clearHistory();
            expect(await blocking()).toEqual([]);
        });

        it('stays dirty when the save point was evicted from the undo stack and cannot be reached again', async () => {
            undo.push(new Command('saved'));
            undo.markSaved();
            const saved = undo.createCheckpoint();
            for (let i = 0; i <= 100; i++) undo.push(new Command(`edit-${i}`));
            for (let i = 0; i < 100; i++) await undo.undo();
            expect(undo.canUndo()).toBe(false);
            expect(await blockers()).toMatchObject({ dirty: true, history: true });
            // The checkpoint taken at the save no longer names a reachable state.
            undo.markSaved(saved);
            expect(await blockers()).toMatchObject({ dirty: true });
            undo.markSaved();
            expect(await blockers()).toMatchObject({ dirty: false, history: true });
        });

        it('blocks on an open recording or group, and on unsaved terrain edits', async () => {
            const recording = undo.beginRecording(['node'], { customCommand: new Command('custom') });
            expect(await blocking()).toEqual(['dirty']);
            undo.cancelRecording(recording);
            expect(await blocking()).toEqual([]);

            const group = undo.beginGroup({ label: 'drag' });
            expect(await blocking()).toEqual(['dirty']);
            undo.cancelGroup(group);
            expect(await blocking()).toEqual([]);

            mockServices.Terrain = { isTerrainChange: true };
            expect(await blocking()).toEqual(['dirty']);
            mockServices.Terrain.isTerrainChange = false;
            expect(await blocking()).toEqual([]);
        });

        it('counts a state it cannot read as a blocker', async () => {
            delete mockServices.Undo;
            expect(await blocking()).toEqual(['dirty', 'history']);
            mockServices.Undo = undo;
            for (const name of ['Prefab', 'Particle', 'Animation', 'ReflectionProbe']) {
                mockServices[name] = new Proxy({}, { get() { throw new Error('service failed'); } });
            }
            expect(await blocking()).toEqual(['busy', 'particlesPlaying', 'animationSession', 'bakeRunning']);
        });
    });

    describe('work in progress', () => {
        it.each(['beginInteraction', 'beginWrite', 'holdSwap'] as const)('blocks until the canvas releases %s', async (begin) => {
            await editor.open({ urlOrUUID: 'main' });
            const end = canvasRevision[begin]();
            try {
                expect(await blocking()).toEqual(['busy']);
            } finally {
                end();
            }
            expect(await blocking()).toEqual([]);
        });

        it('blocks during a local LightFX transaction without a reflection probe bake', async () => {
            mockRequest.mockResolvedValueOnce({ transactionId: 'lightfx' });
            await lightFXSceneOperation.run('lightmap', 'bake', async () => {
                expect(await blocking()).toEqual(['bakeRunning']);
            });
            expect(await blocking()).toEqual([]);
        });

        it('blocks while an open, close or save is running or queued', async () => {
            let release!: (value: unknown) => void;
            mockRequest.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
            const opening = editor.open({ urlOrUUID: 'slow' }).catch(() => undefined);
            const queued = editor.close({ save: false });
            expect(await blocking()).toEqual(['busy']);
            release(null);
            await opening;
            await queued;
            expect(await blocking()).toEqual([]);
        });

        it('blocks while the editor is locked', async () => {
            await editor.lock();
            await editor.lock();
            expect(await blocking()).toEqual(['busy']);
            editor.unlock();
            expect(await blocking()).toEqual(['busy']);
            editor.unlock();
            expect(await blocking()).toEqual([]);
        });

        it('blocks while a reload runs or is pending', async () => {
            await editor.open({ urlOrUUID: 'main' });
            let finish!: (value: unknown) => void;
            mockRunScene.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
            const first = editor.reload({});
            await new Promise(resolve => setImmediate(resolve));
            expect(mockRunScene).toHaveBeenCalledTimes(1);
            expect(await blocking()).toEqual(['busy']);
            finish({ name: 'main', children: [] });
            await expect(first).resolves.toBe(ReloadResult.SUCCESS);
            expect(await blocking()).toEqual([]);

            // A reload requested during another one is remembered and run afterwards.
            (editor as unknown as { needReloadAgain: object | null }).needReloadAgain = {};
            expect(await blocking()).toEqual(['busy']);
            (editor as unknown as { needReloadAgain: object | null }).needReloadAgain = null;
            expect(await blocking()).toEqual([]);
        });

        it('blocks while a prefab soft reload is scheduled or the editor reloads from disk', async () => {
            jest.useFakeTimers();
            try {
                const reload = jest.fn(async () => ReloadResult.SUCCESS);
                const scheduler = new PrefabSoftReloadScheduler(reload, () => undefined, () => ({ uuid: 'main', generation: 1 }), 50);
                mockServices.Prefab = { get reloadPending() { return scheduler.pending; } };
                expect(await blocking()).toEqual([]);
                scheduler.schedule({ changedUuid: 'prefab' });
                expect(scheduler.pending).toBe(true);
                expect(await blocking()).toEqual(['busy']);
                await jest.advanceTimersByTimeAsync(60);
                expect(reload).toHaveBeenCalledTimes(1);
                expect(scheduler.pending).toBe(false);
                expect(await blocking()).toEqual([]);
                scheduler.schedule({ changedUuid: 'prefab' });
                scheduler.invalidate();
                expect(scheduler.pending).toBe(false);

                mockServices.Prefab = { reloadPending: true };
                expect(await blocking()).toEqual(['busy']);
            } finally {
                jest.useRealTimers();
            }
        });

        it.each<[keyof ISceneReclaimBlockers, string, object]>([
            ['particlesPlaying', 'Particle', { isPlaying: true }],
            ['animationSession', 'Animation', { hasSession: true }],
            ['bakeRunning', 'ReflectionProbe', { isBaking: true }],
        ])('reports %s from the %s service', async (flag, name, state) => {
            await editor.open({ urlOrUUID: 'main' });
            mockServices[name] = Object.fromEntries(Object.keys(state).map(key => [key, false]));
            expect(await blocking()).toEqual([]);
            mockServices[name] = state;
            expect(await blocking()).toEqual([flag]);
        });
    });

    describe('preview', () => {
        it('blocks while a runtime scene is adopted and never names it as the document to reopen', async () => {
            await editor.open({ urlOrUUID: 'main' });
            await editor.close({ save: false });
            editor.adoptRuntimeScene({ uuid: 'runtime-scene', name: 'Runtime' } as any, { url: 'db://assets/main.scene' });
            await expect(editor.hasOpen()).resolves.toBe(true);
            expect(await blockers()).toMatchObject({ inPreview: true, current: null });
            expect(await blocking()).toEqual(['inPreview']);
            editor.releaseRuntimeScene();
            expect(await blockers()).toMatchObject({ ...FREE, current: null });
        });
    });

    describe('seedSessionGeneration', () => {
        it('continues the previous worker\'s generations and never moves backwards', async () => {
            editor.seedSessionGeneration(40);
            expect(editor.getEditorSession().generation).toBe(40);
            expect((await editor.querySyncState()).generation).toBe(40);
            editor.seedSessionGeneration(7);
            editor.seedSessionGeneration(Number.NaN);
            editor.seedSessionGeneration(1.5);
            expect(editor.getEditorSession().generation).toBe(40);
            await editor.open({ urlOrUUID: 'main' });
            expect((await blockers()).generation).toBeGreaterThan(40);
        });
    });
});
