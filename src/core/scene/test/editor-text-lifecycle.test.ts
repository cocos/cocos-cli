import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock engine & scene process globals before importing EditorService
const mockRpcRequest = jest.fn();
jest.mock('../scene-process/rpc', () => ({
    Rpc: {
        getInstance: () => ({
            request: (...args: unknown[]) => mockRpcRequest(...args),
        }),
    },
}));

const mockRunScene = jest.fn();
const mockRunSceneImmediateByJson = jest.fn();
const mockSerialize = jest.fn();
const mockGenerateNodeDump = jest.fn();
const mockLoadAny = jest.fn();
jest.mock('../scene-process/service/scene/utils', () => ({
    sceneUtils: {
        runScene: (...args: unknown[]) => mockRunScene(...args),
        runSceneImmediateByJson: (...args: unknown[]) => mockRunSceneImmediateByJson(...args),
        serialize: (...args: unknown[]) => mockSerialize(...args),
        generateNodeDump: (...args: unknown[]) => mockGenerateNodeDump(...args),
        loadAny: (...args: unknown[]) => mockLoadAny(...args),
    },
}));

const mockStorePrefabUUID = jest.fn((..._args: unknown[]) => new Map());
const mockRestorePrefabUUID = jest.fn((..._args: unknown[]) => undefined);
jest.mock('../scene-process/service/prefab/prefab-editor-utils', () => ({
    editorPrefabUtils: {
        storePrefabUUID: (...args: unknown[]) => mockStorePrefabUUID(...args),
        restorePrefabUUID: (...args: unknown[]) => mockRestorePrefabUUID(...args),
        serialize: (...args: unknown[]) => mockSerialize(...args),
        preparePrefabRootForEditing: jest.fn(),
        generateSceneAsset: jest.fn(() => ({})),
        removePrefabInstanceRoots: jest.fn(),
    },
}));

const mockTerrain = { isTerrainChange: false, saveAsset: jest.fn() };
const mockUndo = {
    createCheckpoint: jest.fn(() => ({ commandId: 'a', generation: 1 })),
    hasActiveRecording: jest.fn(() => false),
    isGroupActive: jest.fn(() => false),
    isDirty: jest.fn(() => false),
    clearHistory: jest.fn(),
    markSaved: jest.fn(),
};
const mockSelection = {
    query: jest.fn(() => [] as string[]),
    clear: jest.fn(),
    select: jest.fn(),
};
const mockPrefabService = {
    invalidateSoftReload: jest.fn(),
};

jest.mock('../scene-process/service/core', () => ({
    BaseService: class {
        emit = jest.fn();
        broadcast = jest.fn();
        emitInternal = jest.fn();
        isOpen = false;
    },
    register: () => () => undefined,
    Service: {
        Undo: mockUndo,
        Selection: mockSelection,
        Engine: { repaintInEditMode: jest.fn() },
        Script: { suspend: jest.fn() },
    },
    queryRegisteredService: (name: string) => {
        if (name === 'Terrain') return mockTerrain;
        if (name === 'Prefab') return mockPrefabService;
        return undefined;
    },
}));

jest.mock('../scene-process/service/core/global-events', () => ({
    ServiceEvents: { emit: jest.fn() },
}));

jest.mock('../scene-process/service/dump', () => ({
    __esModule: true,
    default: {
        dumpNode: jest.fn(() => ({})),
        dumpComponent: jest.fn(() => ({})),
    },
}));

jest.mock('../scene-process/service/baking/lightfx/deleted-lightmap-assets', () => ({
    deletedLightmapAssets: { transfer: jest.fn() },
}));

jest.mock('cc', () => {
    class MockScene {
        uuid = 'scene-uuid';
        name: string;
        __editorExtras__: any;
        children: any[] = [];
        components: any[] = [];
        constructor(name = '') { this.name = name; }
        addChild(child: any) { this.children.push(child); }
        destroy() { /* noop */ }
    }
    class MockSceneAsset {
        scene: any;
    }
    const assetsMap = new Map<string, any>();
    return {
        __esModule: true,
        default: {
            director: { getScene: jest.fn(() => new MockScene('cur')) },
            assetManager: {
                assets: {
                    get: (k: string) => assetsMap.get(k),
                    add: (k: string, v: any) => assetsMap.set(k, v),
                    remove: (k: string) => assetsMap.delete(k),
                    forEach: (cb: any) => assetsMap.forEach(cb),
                },
            },
            js: { getClassId: () => 'cc.Node', getClassName: () => 'cc.Node' },
        },
        Scene: MockScene,
        SceneAsset: MockSceneAsset,
        Node: MockScene,
        Prefab: Object.assign(class {}, { _utils: { applyTargetOverrides: jest.fn() } }),
        Canvas: class {},
        UITransform: class {},
        CCClass: {},
        Component: class {},
        js: { getClassId: () => 'cc.Node', getClassName: () => 'cc.Node' },
        find: jest.fn(),
        instantiate: jest.fn(),
    };
});

import cc from 'cc';
import { SAVE_CONFLICT, TsceneSaveConflictError, isSaveConflictError } from '../../tscene/errors';
import {
    clearSavedDigestChains,
    computeSourceDigest,
    invalidateSavedDigestChain,
    tsceneTextToSave,
} from '../../assets/asset-handler/assets/scene/tscene';
import { ProcessRPC } from '../process-rpc';
import { ReloadResult } from '../common';
import { EditorService } from '../scene-process/service/editor';
import {
    canvasRevision,
    resetCanvasRevisionForTesting,
    STALE_SNAPSHOT,
    type IGuardedSyncState,
} from '../scene-process/service/core/canvas-revision';
import type { ISaveOptions } from '../common';
import { withoutRootSourceDigest } from '../scene-process/service/component/explicit-state';
import { SchemaInsertTextAtLineInfo } from '../../../api/system/file-editor-schema';
import { flushLiveSceneMutation } from '../../../api/scene/live-mutation';
import { getCommonErrorCode } from '../../../api/base/schema-base';

function createPairedProcesses() {
    const a = new EventEmitter() as any;
    const b = new EventEmitter() as any;
    a.connected = true;
    b.connected = true;
    a.send = (msg: any) => setImmediate(() => b.emit('message', msg));
    b.send = (msg: any) => setImmediate(() => a.emit('message', msg));
    return { a, b };
}

describe('Editor lifecycle: saveCurrent, SAVE_CONFLICT RPC, reloadFromDisk, saveAs digest, and format helpers', () => {
    const tempDirs: string[] = [];

    beforeEach(() => {
        jest.clearAllMocks();
        clearSavedDigestChains();
        mockUndo.isDirty.mockReturnValue(false);
        mockSelection.query.mockReturnValue([]);
        mockSerialize.mockReturnValue('[{"__type__":"cc.SceneAsset"},{"__type__":"cc.Scene","__editorExtras__":{"tscene":{"sourceDigest":"old-digest"}}}]');
        mockGenerateNodeDump.mockReturnValue({ isScene: true, name: 'Main' });
        mockRunScene.mockImplementation(async (asset: any) => asset?.scene ?? asset);
        (global as any).EditorExtends = {
            serialize: jest.fn((obj: any) => JSON.stringify(obj ?? {})),
            Node: {
                getNodeUuidByPath: (p: string) => (p === 'Canvas/Player' ? 'node-player-uuid' : ''),
                getNode: (u: string) => (u === 'node-player-uuid' ? { uuid: u, name: 'Player' } : null),
                getNodeByPath: (p: string) => (p === 'Canvas/Fallback' ? { uuid: 'node-fb', name: 'Fallback' } : null),
                getNodePath: (n: any) => (n?.uuid === 'node-player-uuid' ? 'Canvas/Player' : 'Canvas/Fallback'),
            },
        };
    });

    afterAll(() => {
        delete (global as any).EditorExtends;
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('protected saves', () => {
        let editor: EditorService;
        let disk: string;
        let deleted: boolean;
        let duringSave: () => void;
        const save = jest.fn();
        beforeEach(async () => {
            resetCanvasRevisionForTesting();
            editor = new EditorService();
            editor.setImplicitSaveCheckConflict(true);
            disk = 'initial';
            deleted = false;
            duringSave = () => mockUndo.isDirty.mockReturnValue(false);
            mockTerrain.isTerrainChange = false;
            mockTerrain.saveAsset.mockImplementation(async () => { mockTerrain.isTerrainChange = false; });
            mockLoadAny.mockImplementation(async (name: string) => ({ scene: { name, __editorExtras__: { tscene: { sourceDigest: disk } } } }));
            mockRpcRequest.mockImplementation(async (_, method, args) => {
                const [uuid] = args;
                const file = '/project/assets/' + uuid + '.tscene';
                if (method === 'queryAssetInfo') return deleted && uuid === 'a' ? null
                    : { uuid, file, url: 'db://assets/' + uuid + '.tscene', type: 'cc.SceneAsset', imported: true };
                if (method === 'queryTextPrefabDependencies') return [];
                if (method === 'queryTextSourceDigest') return disk;
                if (method === 'saveAsset') {
                    save(args[2]);
                    duringSave();
                    disk += '+';
                    return { uuid, file, sourceDigest: disk };
                }
            });
            await editor.open({ urlOrUUID: 'a' });
        });

        afterEach(() => {
            resetCanvasRevisionForTesting();
        });

        test('rejects the invalid target before detaching or saving the old editor', async () => {
            const session = editor.getEditorSession();
            mockUndo.isDirty.mockReturnValue(true);
            mockRpcRequest.mockResolvedValueOnce({ uuid: 'other', url: 'db://assets/Other.scene' })
                .mockRejectedValueOnce(new Error('[ASSET_FORMAT_MISMATCH]'));
            await expect(editor.open({ urlOrUUID: 'other' })).rejects.toThrow(/ASSET_FORMAT_MISMATCH/);
            expect(editor.getEditorSession()).toEqual(session);
            expect(save).not.toHaveBeenCalled();
        });

        test('clean switch and close skip scene and terrain writes', async () => {
            await editor.open({ urlOrUUID: 'b' });
            await editor.close({});
            expect(save).not.toHaveBeenCalled();
            expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
        });

        test('dirty switch and bake preflight conflict preserve the canvas and session', async () => {
            const session = editor.getEditorSession();
            const root = editor.getRootNode();
            disk = 'external';
            mockUndo.isDirty.mockReturnValue(true);
            await expect(editor.open({ urlOrUUID: 'b' })).rejects.toMatchObject({ code: SAVE_CONFLICT });
            await expect(editor.runForSession(session, callback => callback())).rejects.toMatchObject({ phase: 'opened' });
            expect(editor.getEditorSession()).toEqual(session);
            expect(editor.getRootNode()).toBe(root);
            expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
            await editor.open({ urlOrUUID: 'b', saveCurrent: false });
            expect(save).not.toHaveBeenCalled();
        });

        test('closing cannot discard a new edit made during the write', async () => {
            let currentId = 'a';
            let savedId: string | null = null;
            mockUndo.createCheckpoint.mockImplementation(() => ({ generation: 1, commandId: currentId }));
            mockUndo.isDirty.mockImplementation(() => currentId !== savedId);
            mockUndo.markSaved.mockImplementation((cp?: { commandId: string | null }) => {
                savedId = cp ? cp.commandId : currentId;
            });
            duringSave = () => { currentId = 'b'; };
            const session = editor.getEditorSession();
            await expect(editor.close({})).rejects.toMatchObject({ code: 'DIRTY' });
            expect(editor.getEditorSession()).toEqual(session);
            expect(mockUndo.markSaved).toHaveBeenCalledWith({ generation: 1, commandId: 'a' });
            expect(save).toHaveBeenCalledTimes(1);

            // Second close with no concurrent edit transitions clean and closes.
            duringSave = () => {};
            await expect(editor.close({})).resolves.toBe(true);
            expect(save).toHaveBeenCalledTimes(2);
            mockUndo.createCheckpoint.mockReset().mockReturnValue({ generation: 1, commandId: 'a' });
            mockUndo.isDirty.mockReset().mockReturnValue(false);
            mockUndo.markSaved.mockReset();
        });

        test('only a matching tool canvas forwards its token, alongside the checked digest', async () => {
            const { uuid, runtimeId, generation } = await editor.querySyncState();
            const textToolWrite = { token: 'active', uuid: uuid!, runtimeId: runtimeId!, generation };
            const options = { textToolWrite, expectedDigest: 'initial' };
            const stale = { ...options, textToolWrite: { ...textToolWrite, generation: generation + 1 } };
            await expect(editor.save(stale)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
            expect(save).not.toHaveBeenCalled();
            await editor.save(options);
            expect(save).toHaveBeenCalledWith({ checkConflict: true, expectedDigest: 'initial', textToolWrite });
        });

        test('same-file Save As and repeated saves advance the loaded digest from receipts', async () => {
            await editor.saveAs({ urlOrUUID: 'a' });
            await editor.save({});
            expect(save.mock.calls).toEqual([[{ checkConflict: true, expectedDigest: 'initial' }],
                [{ checkConflict: true, expectedDigest: 'initial+' }]]);
            await expect(editor.save({ expectedDigest: disk, checkConflict: false })).rejects.toThrow(/checkConflict/);
        });

        test('deleted source and missing baseline fail before touching terrain', async () => {
            delete (editor.getRootNode() as any).__editorExtras__;
            await expect(editor.save({})).rejects.toMatchObject({ phase: 'baseline' });
            deleted = true;
            mockUndo.isDirty.mockReturnValue(true);
            await expect(editor.save({ urlOrUUID: 'b' })).rejects.toMatchObject({ phase: 'missing' });
            await expect(editor.close({})).rejects.toMatchObject({ phase: 'missing' });
            expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
        });

        test('terrain dirtiness alone triggers one protected write and script reload preserves undo', async () => {
            const reload = jest.spyOn(editor, 'reload').mockResolvedValue(ReloadResult.SUCCESS);
            editor.onScriptExecutionFinished();
            expect(reload).toHaveBeenCalledWith({ preserveUndoHistory: true });
            mockTerrain.isTerrainChange = true;
            await editor.close({});
            expect(mockTerrain.saveAsset).toHaveBeenCalledTimes(1);
            expect(save).toHaveBeenCalledTimes(1);
        });

        describe('soft reload', () => {
            beforeEach(() => {
                editor.setImplicitSaveCheckConflict(false);
                mockRunSceneImmediateByJson.mockResolvedValue(editor.getRootNode());
                mockUndo.clearHistory.mockClear().mockImplementation(() => { mockUndo.isDirty.mockReturnValue(false); });
            });

            afterEach(() => {
                mockRunSceneImmediateByJson.mockReset();
                mockUndo.clearHistory.mockReset();
            });

            test.each(['lifecycle queue', 'queryAssetInfo', 'waitLocks', 'editor.reload'])(
                'keeps an edit during %s dirty until a protected close saves it', async (stage) => {
                    const session = editor.getEditorSession();
                    const edit = () => {
                        canvasRevision.bump();
                        mockUndo.isDirty.mockReturnValue(true);
                    };
                    let pending: Promise<void> | undefined;
                    if (stage === 'lifecycle queue') {
                        pending = editor.runForSession(session, async () => edit());
                    } else if (stage === 'queryAssetInfo') {
                        const request = mockRpcRequest.getMockImplementation()!;
                        mockRpcRequest.mockImplementationOnce(async (...args) => {
                            expect(args[1]).toBe('queryAssetInfo');
                            edit();
                            return request(...args);
                        });
                    } else if (stage === 'waitLocks') {
                        jest.spyOn(editor, 'waitLocks').mockImplementationOnce(async () => edit());
                    } else {
                        mockRunSceneImmediateByJson.mockImplementationOnce(async () => {
                            edit();
                            return editor.getRootNode();
                        });
                    }
                    const reload = editor.reloadForSession({}, session);
                    await pending;
                    await expect(reload).resolves.toBe(ReloadResult.SUCCESS);
                    expect(mockUndo.clearHistory).not.toHaveBeenCalled();
                    expect(mockUndo.isDirty()).toBe(true);
                    editor.setImplicitSaveCheckConflict(true);
                    await expect(editor.close({})).resolves.toBe(true);
                    expect(save).toHaveBeenCalledWith({ checkConflict: true, expectedDigest: 'initial' });
                },
            );

            test('a session reload keeps clean undo history when the queued revision changed or protection is active', async () => {
                const session = editor.getEditorSession();
                const pending = editor.runForSession(session, async () => canvasRevision.bump());
                const reload = editor.reloadForSession({}, session);
                await pending;
                await expect(reload).resolves.toBe(ReloadResult.SUCCESS);
                expect(mockUndo.clearHistory).not.toHaveBeenCalled();

                editor.setImplicitSaveCheckConflict(true);
                await expect(editor.reloadForSession({}, session)).resolves.toBe(ReloadResult.SUCCESS);
                expect(mockUndo.clearHistory).not.toHaveBeenCalled();
            });

            test('coalesced reload requests keep an earlier preserve flag even when the last request clears it', async () => {
                mockRunSceneImmediateByJson.mockImplementationOnce(async () => {
                    // Re-enter the worker directly here because the public lifecycle queue serializes reload().
                    await expect(editor['reloadUnlocked']({ preserveUndoHistory: true })).resolves.toBe(ReloadResult.QUEUED);
                    await expect(editor['reloadUnlocked']({ preserveUndoHistory: false })).resolves.toBe(ReloadResult.QUEUED);
                    return editor.getRootNode();
                });
                await expect(editor.reload({})).resolves.toBe(ReloadResult.SUCCESS);
                expect(mockRunSceneImmediateByJson).toHaveBeenCalledTimes(2);
                expect(mockUndo.clearHistory).not.toHaveBeenCalled();
            });

            test('a direct reload clears pre-existing dirty history only when unprotected', async () => {
                mockUndo.isDirty.mockReturnValue(true);
                editor.setImplicitSaveCheckConflict(true);
                await expect(editor.reload({})).resolves.toBe(ReloadResult.SUCCESS);
                expect(mockUndo.clearHistory).not.toHaveBeenCalled();
                editor.setImplicitSaveCheckConflict(false);
                await expect(editor.reload({})).resolves.toBe(ReloadResult.SUCCESS);
                expect(mockUndo.clearHistory).toHaveBeenCalledTimes(1);
                expect(mockUndo.isDirty()).toBe(false);
            });

            test.each(['hasActiveRecording', 'isGroupActive'] as const)('a direct reload respects Undo.%s()', async (flag) => {
                mockUndo[flag].mockReturnValueOnce(true);
                await expect(editor.reload({})).resolves.toBe(ReloadResult.SUCCESS);
                expect(mockUndo.clearHistory).not.toHaveBeenCalled();
            });
        });

        describe.each([true, false])('runtime preview with implicit save protection %s', (protect) => {
            beforeEach(() => {
                editor.setImplicitSaveCheckConflict(protect);
                editor.adoptRuntimeScene({ uuid: 'a', name: 'Runtime' } as cc.Scene, { url: 'db://assets/Main.tscene' });
                mockUndo.isDirty.mockReturnValue(true);
                mockTerrain.isTerrainChange = true;
                mockRpcRequest.mockClear();
            });

            test('rejects save and saveAs until the runtime scene is released', async () => {
                await expect(editor.save({})).rejects.toMatchObject({ code: 'RUNTIME_SCENE' });
                await expect(editor.saveAs({ urlOrUUID: 'copy' })).rejects.toMatchObject({ code: 'RUNTIME_SCENE' });
                expect(mockRpcRequest).not.toHaveBeenCalled();
                expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
                expect(save).not.toHaveBeenCalled();

                editor.releaseRuntimeScene();
                await editor.open({ urlOrUUID: 'a' });
                await expect(editor.save({})).resolves.toMatchObject({ uuid: 'a' });
                await expect(editor.saveAs({ urlOrUUID: 'copy' })).resolves.toMatchObject({ uuid: 'copy' });
                expect(save).toHaveBeenCalledTimes(2);
            });

            test('switches directly to another asset without looking up or saving the runtime scene', async () => {
                await editor.open({ urlOrUUID: 'other' });
                expect(mockRpcRequest).not.toHaveBeenCalledWith('assetManager', 'queryAssetInfo', ['a']);
                expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
                expect(save).not.toHaveBeenCalled();
                expect(await editor.querySyncState()).toMatchObject({ uuid: 'other', inPreview: false });
                await expect(editor.save({})).resolves.toMatchObject({ uuid: 'other' });
            });

            test('closes the runtime scene without writing the scene or terrain', async () => {
                await expect(editor.close({})).resolves.toBe(true);
                expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
                expect(save).not.toHaveBeenCalled();
                expect(await editor.querySyncState()).toMatchObject({ uuid: null, inPreview: false });
            });

            test('also closes when the adopted runtime UUID is absent from AssetDB', async () => {
                deleted = true;
                await expect(editor.close({})).resolves.toBe(true);
                expect(await editor.hasOpen()).toBe(false);
                expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
                expect(save).not.toHaveBeenCalled();
            });
        });

        test('save with expectedCanvas rejects an edit made before serialization without saving or marking undo saved', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            const state = await editor.querySyncState() as IGuardedSyncState;
            const prevImpl = mockRpcRequest.getMockImplementation()!;
            let bumped = false;
            mockRpcRequest.mockImplementation(async (mod, method, args) => {
                if (method === 'queryTextSourceDigest' && !bumped) {
                    bumped = true;
                    canvasRevision.bump();
                }
                return prevImpl(mod, method, args);
            });
            mockUndo.markSaved.mockClear();

            await expect(editor.save({
                expectedCanvas: {
                    runtimeId: state.runtimeId,
                    uuid: state.uuid!,
                    generation: state.generation,
                    editRevision: state.editRevision,
                },
            } as ISaveOptions)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
            expect(save).not.toHaveBeenCalled();
            expect(mockUndo.markSaved).not.toHaveBeenCalled();
        });

        test('guarded Save As can commit inside its own lifecycle operation', async () => {
            const { runtimeId, uuid, generation, editRevision } = await editor.querySyncState() as IGuardedSyncState;
            const options = { urlOrUUID: 'copy', expectedCanvas: { runtimeId, uuid: uuid!, generation, editRevision } };
            await expect(editor.saveAs(options)).resolves.toMatchObject({ uuid: 'copy' });
            expect(save).toHaveBeenCalledTimes(1);
        });

        test('save with expectedCanvas succeeds when the canvas version still matches', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            const state = await editor.querySyncState() as IGuardedSyncState;

            const saved = await editor.save({
                expectedCanvas: {
                    runtimeId: state.runtimeId,
                    uuid: state.uuid!,
                    generation: state.generation,
                    editRevision: state.editRevision,
                },
            } as ISaveOptions);
            expect(saved).toMatchObject({ uuid: 'a', sourceDigest: 'initial+' });
            expect(save).toHaveBeenCalledTimes(1);
            expect(mockUndo.markSaved).toHaveBeenCalledTimes(1);
        });

        test('save with expectedCanvas notes terrain assets if an edit arrives during terrain save', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            const state = await editor.querySyncState() as IGuardedSyncState;
            mockTerrain.saveAsset.mockImplementationOnce(async () => {
                canvasRevision.bump();
                return 0;
            });

            await expect(editor.save({
                expectedCanvas: {
                    runtimeId: state.runtimeId,
                    uuid: state.uuid!,
                    generation: state.generation,
                    editRevision: state.editRevision,
                },
            } as ISaveOptions)).rejects.toThrow(/terrain assets may have been saved/);
            expect(save).not.toHaveBeenCalled();
        });

        test('save leaves an edit made while terrain assets are written unsaved', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            mockUndo.createCheckpoint.mockReturnValue({ commandId: 'before-terrain', generation: 1 });
            mockTerrain.saveAsset.mockImplementationOnce(async () => {
                mockUndo.createCheckpoint.mockReturnValue({ commandId: 'during-terrain', generation: 1 });
                return 0;
            });
            mockUndo.markSaved.mockClear();
            try {
                await editor.save({});
                expect(save).toHaveBeenCalledTimes(1);
                expect(mockUndo.markSaved).toHaveBeenCalledWith({ commandId: 'before-terrain', generation: 1 });
            } finally {
                mockUndo.createCheckpoint.mockReset().mockReturnValue({ generation: 1, commandId: 'a' });
            }
        });

        test('save with expectedCanvas rejects another target or an edit in progress before any write', async () => {
            mockUndo.isDirty.mockReturnValue(true);
            const state = await editor.querySyncState() as IGuardedSyncState;
            const expectedCanvas = {
                runtimeId: state.runtimeId,
                uuid: state.uuid!,
                generation: state.generation,
                editRevision: state.editRevision,
            };
            await expect(editor.save({ urlOrUUID: 'b', expectedCanvas } as ISaveOptions)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
            const endInteraction = canvasRevision.beginInteraction();
            try {
                await expect(editor.save({
                    expectedCanvas: { ...expectedCanvas, editRevision: canvasRevision.value },
                } as ISaveOptions)).rejects.toMatchObject({ code: STALE_SNAPSHOT });
            } finally {
                endInteraction();
            }
            expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
            expect(save).not.toHaveBeenCalled();
        });
    });

    test('editsTextDocument follows the format of the open document', async () => {
        const editor = new EditorService();
        mockLoadAny.mockImplementation(async (name: string) => ({ scene: { name } }));
        mockRpcRequest.mockImplementation(async (_: string, method: string, args: string[]) => (method === 'queryAssetInfo'
            ? { uuid: args[0], url: 'db://assets/' + args[0], file: '/project/assets/' + args[0], type: 'cc.SceneAsset', imported: true }
            : undefined));
        expect(editor.editsTextDocument).toBe(false);

        await editor.open({ urlOrUUID: 'Main.scene' });
        expect(editor.editsTextDocument).toBe(false);

        await editor.open({ urlOrUUID: 'Main.tscene', saveCurrent: false });
        expect(editor.editsTextDocument).toBe(true);

        await editor.close({ save: false });
        expect(editor.editsTextDocument).toBe(false);
    });

    test('ProcessRPC propagates SAVE_CONFLICT code, open({ saveCurrent: false }) skips saving, and conflict never hangs lifecycle lock', async () => {
        // 1) ProcessRPC preserves .code = 'SAVE_CONFLICT'
        const { a, b } = createPairedProcesses();
        const clientRpc = new ProcessRPC<{ assetManager: { saveAsset(): Promise<void> } }>();
        const serverRpc = new ProcessRPC<Record<string, any>>();
        clientRpc.attach(a);
        serverRpc.attach(b);
        serverRpc.register({
            assetManager: {
                async saveAsset() {
                    throw new TsceneSaveConflictError('db://assets/Main.tscene', 'opened');
                },
            },
        });
        try {
            await clientRpc.request('assetManager', 'saveAsset', []);
            throw new Error('Expected SAVE_CONFLICT rejection');
        } catch (err: any) {
            expect(err.code).toBe(SAVE_CONFLICT);
            expect(isSaveConflictError(err)).toBe(true);
            expect(err.message).toMatch(/^Save conflict on /);
        } finally {
            clientRpc.dispose();
            serverRpc.dispose();
        }

        // 2) EditorService.open respects saveCurrent: false and recovers cleanly after SAVE_CONFLICT on saveCurrent: true
        const editorService = new EditorService();
        const sceneA = { __editorExtras__: { tscene: { sourceDigest: 'digest-a' } }, name: 'SceneA' };
        const sceneB = { __editorExtras__: { tscene: { sourceDigest: 'digest-b' } }, name: 'SceneB' };
        mockLoadAny
            .mockResolvedValueOnce({ scene: sceneA })
            .mockResolvedValueOnce({ scene: sceneB });
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo') {
                if (args[0] === 'uuid-a') return { uuid: 'uuid-a', url: 'db://assets/A.tscene', type: 'cc.SceneAsset', name: 'A', file: '/tmp/A.tscene', imported: true, invalid: false };
                if (args[0] === 'uuid-b') return { uuid: 'uuid-b', url: 'db://assets/B.tscene', type: 'cc.SceneAsset', name: 'B', file: '/tmp/B.tscene', imported: true, invalid: false };
            }
            if (method === 'saveAsset') {
                throw new TsceneSaveConflictError('db://assets/A.tscene', 'opened');
            }
            return undefined;
        });

        await editorService.open({ urlOrUUID: 'uuid-a' });
        // Switching with default saveCurrent: true throws structured SAVE_CONFLICT and keeps scene A open.
        await expect(editorService.open({ urlOrUUID: 'uuid-b' })).rejects.toMatchObject({ code: SAVE_CONFLICT });
        expect(editorService.getCurrentEditorUuid()).toBe('uuid-a');

        // Immediately switching with saveCurrent: false succeeds (proves lifecycle lock did NOT hang and saveAsset is skipped).
        mockRpcRequest.mockClear();
        await editorService.open({ urlOrUUID: 'uuid-b', saveCurrent: false });
        expect(editorService.getCurrentEditorUuid()).toBe('uuid-b');
        expect(mockRpcRequest.mock.calls.some(([, method]) => method === 'saveAsset')).toBe(false);
    });

    test('EditorService.reloadFromDisk preserves canvas on IMPORT_FAILED/LOAD_FAILED, handles guards, reloads & restores selection on OK, and invalidates savedDigestChains', async () => {
        const editorService = new EditorService();
        const initialScene = { __editorExtras__: { tscene: { sourceDigest: 'digest-initial' } }, name: 'MainInitial' };
        const reloadedScene = { __editorExtras__: { tscene: { sourceDigest: 'digest-reloaded' } }, name: 'MainReloaded' };
        mockLoadAny.mockResolvedValueOnce({ scene: initialScene });
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-main') {
                return { uuid: 'uuid-main', url: 'db://assets/Main.tscene', type: 'cc.SceneAsset', name: 'Main', file: '/tmp/Main.tscene', imported: true, invalid: false };
            }
            return undefined;
        });

        // No editor open -> NO_EDITOR
        expect(await editorService.reloadFromDisk()).toMatchObject({ ok: false, code: 'NO_EDITOR' });

        await editorService.open({ urlOrUUID: 'uuid-main' });
        const sessionBefore = editorService.getEditorSession();

        // UUID_MISMATCH
        expect(await editorService.reloadFromDisk({ expectedUuid: 'other-uuid' })).toMatchObject({ ok: false, code: 'UUID_MISMATCH' });

        // DIRTY without discardDirty
        mockUndo.isDirty.mockReturnValue(true);
        expect(await editorService.reloadFromDisk()).toMatchObject({ ok: false, code: 'DIRTY' });
        mockUndo.isDirty.mockReturnValue(false);

        mockRpcRequest.mockResolvedValueOnce({ uuid: 'uuid-main', url: 'db://assets/Main.tscene' })
            .mockResolvedValueOnce(1).mockResolvedValueOnce(null);
        expect(await editorService.reloadFromDisk()).toMatchObject({ ok: false, code: 'ASSET_NOT_FOUND' });

        // IMPORT_FAILED (invalid YAML on refreshAsset) preserves canvas & session generation
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-main') {
                return { uuid: 'uuid-main', url: 'db://assets/Main.tscene', type: 'cc.SceneAsset', name: 'Main', file: '/tmp/Main.tscene', imported: true, invalid: false };
            }
            if (method === 'refreshAsset') {
                throw new Error('YAML syntax error at line 3');
            }
            return undefined;
        });
        const importFail = await editorService.reloadFromDisk();
        expect(importFail.ok).toBe(false);
        expect(importFail.code).toBe('IMPORT_FAILED');
        expect(importFail.diagnostics?.[0]?.message).toContain('YAML syntax error');
        expect(editorService.getRootNode()).toBe(initialScene);
        expect(editorService.getEditorSession().generation).toBe(sessionBefore.generation);

        // LOAD_FAILED (prepare throws) restores stale cache entry & preserves canvas
        const staleAsset = { scene: initialScene };
        cc.assetManager.assets.add('uuid-main', staleAsset as any);
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-main') {
                return { uuid: 'uuid-main', url: 'db://assets/Main.tscene', type: 'cc.SceneAsset', name: 'Main', file: '/tmp/Main.tscene', imported: true, invalid: false };
            }
            if (method === 'refreshAsset') return 0;
            return undefined;
        });
        mockLoadAny.mockImplementationOnce(async (uuid: string) => {
            cc.assetManager.assets.remove(uuid);
            throw new Error('Corrupt library json');
        });
        const loadFail = await editorService.reloadFromDisk();
        expect(loadFail).toMatchObject({ ok: false, code: 'LOAD_FAILED' });
        expect(cc.assetManager.assets.get('uuid-main')).toBe(staleAsset);
        expect(editorService.getRootNode()).toBe(initialScene);

        // Valid reload -> OK, clears undo, marks saved, increments generation, invalidates _softReload, restores selection
        mockSelection.query.mockReturnValue(['Canvas/Player']);
        mockLoadAny.mockResolvedValueOnce({ scene: reloadedScene });
        const okRes = await editorService.reloadFromDisk();
        expect(okRes).toMatchObject({
            ok: true,
            code: 'OK',
            uuid: 'uuid-main',
            sourceDigest: 'digest-reloaded',
            restoredSelection: ['Canvas/Player'],
        });
        expect(editorService.getRootNode()).toBe(reloadedScene);
        expect(mockUndo.clearHistory).toHaveBeenCalled();
        expect(mockUndo.markSaved).toHaveBeenCalled();
        expect(mockPrefabService.invalidateSoftReload).toHaveBeenCalled();
        expect(mockSelection.select).toHaveBeenCalledWith('Canvas/Player');
        expect(editorService.getEditorSession().generation).toBeGreaterThan(sessionBefore.generation);

        // Old session snapshot rejected by reloadForSession
        const staleSoftReload = await editorService.reloadForSession({}, sessionBefore);
        expect(staleSoftReload).toBe(ReloadResult.EDITOR_NOT_FOUND);

        // RUNTIME_SCENE rejected cleanly
        editorService.adoptRuntimeScene({ uuid: 'rt-1', name: 'Runtime' } as any);
        expect(await editorService.reloadFromDisk()).toMatchObject({ ok: false, code: 'RUNTIME_SCENE' });
        editorService.releaseRuntimeScene();

        // invalidateSavedDigestChain invalidates old chain after external disk edit reimport
        const tmpDir = mkdtempSync(join(tmpdir(), 'cocos-digest-chain-'));
        tempDirs.push(tmpDir);
        const scenePath = join(tmpDir, 'Main.tscene');
        const initialDisk = 'format: tscene\n\n.:\n  name: Main\n';
        const editedDisk = 'format: tscene\n\n.:\n  name: MainEdited\n';
        writeFileSync(scenePath, editedDisk, 'utf8');
        invalidateSavedDigestChain('uuid-chain', computeSourceDigest(editedDisk));
        const staleJson = JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Main' },
            { __type__: 'cc.Scene', _name: 'Main', __editorExtras__: { tscene: { sourceDigest: computeSourceDigest(initialDisk) } } },
        ]);
        expect(() => tsceneTextToSave(
            { uuid: 'uuid-chain', url: 'db://assets/Main.tscene', basename: 'Main', source: scenePath },
            'scene',
            staleJson,
            () => null,
            { checkConflict: true },
        )).toThrow(TsceneSaveConflictError);
    });

    test('withoutRootSourceDigest strips only serialized payload digest and saveAs preserves live root digest', async () => {
        const raw = JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Main' },
            { __type__: 'cc.Scene', _name: 'Main', __editorExtras__: { tscene: { sourceDigest: 'orig-digest', stickyTag: '' } } },
        ]);
        const stripped = withoutRootSourceDigest(raw);
        const parsed = JSON.parse(stripped);
        expect(parsed[1].__editorExtras__.tscene.sourceDigest).toBeUndefined();
        expect(parsed[1].__editorExtras__.tscene.stickyTag).toBe('');

        const editorService = new EditorService();
        const liveScene: any = { __editorExtras__: { tscene: { sourceDigest: 'orig-digest' } }, name: 'Main' };
        mockLoadAny.mockResolvedValueOnce({ scene: liveScene });
        let savedPayload = '';
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo') {
                if (args[0] === 'uuid-orig') return { uuid: 'uuid-orig', url: 'db://assets/Main.tscene', type: 'cc.SceneAsset', name: 'Main', file: '/tmp/Main.tscene' };
                if (args[0] === 'uuid-copy') return { uuid: 'uuid-copy', url: 'db://assets/Copy.tscene', type: 'cc.SceneAsset', name: 'Copy', file: '/tmp/Copy.tscene' };
            }
            if (method === 'saveAsset') {
                savedPayload = args[1];
                return { uuid: args[0], url: 'db://assets/Copy.tscene', file: '/tmp/Copy.tscene' };
            }
            return undefined;
        });
        mockSerialize.mockReturnValue(raw);

        await editorService.open({ urlOrUUID: 'uuid-orig' });
        await editorService.saveAs({ urlOrUUID: 'uuid-copy' });
        expect(JSON.parse(savedPayload)[1].__editorExtras__.tscene.sourceDigest).toBeUndefined();
        expect(liveScene.__editorExtras__.tscene.sourceDigest).toBe('orig-digest');
    });

    test('flushLiveSceneMutation silently skips a runtime scene with a real asset URL', async () => {
        const save = jest.fn().mockRejectedValue({ code: 'RUNTIME_SCENE' });
        await expect(flushLiveSceneMutation(true, {
            queryCurrent: async () => ({ assetUrl: 'db://assets/Main.tscene' }),
            save,
        })).resolves.toBeUndefined();
        expect(save).toHaveBeenCalledTimes(1);
    });

    test('FILE_EXTENSIONS includes tscene/tprefab and flushLiveSceneMutation covers all 4 branches', async () => {
        expect(SchemaInsertTextAtLineInfo.safeParse({
            dbURL: 'db://assets/Main.tscene',
            fileType: 'tscene',
            lineNumber: 1,
            text: 'foo: bar',
        }).success).toBe(true);
        expect(SchemaInsertTextAtLineInfo.safeParse({
            dbURL: 'db://assets/Hero.tprefab',
            fileType: 'tprefab',
            lineNumber: 1,
            text: 'foo: bar',
        }).success).toBe(true);

        const saveMock = jest.fn(async () => ({}));
        // 1) Explicit false never saves even in text mode
        await flushLiveSceneMutation(false, {
            resolveMode: () => 'text',
            queryCurrent: async () => ({ assetUrl: 'db://assets/Main.tscene' }),
            save: saveMock,
        });
        expect(saveMock).not.toHaveBeenCalled();

        // 2) Text mode default (undefined) saves when open scene has disk target
        await flushLiveSceneMutation(undefined, {
            resolveMode: () => 'text',
            queryCurrent: async () => ({ assetUrl: 'db://assets/Main.tscene' }),
            save: saveMock,
        });
        expect(saveMock).toHaveBeenCalledTimes(1);

        // 3) Explicit true in json mode saves, while runtime preview (empty assetUrl) skips save
        await flushLiveSceneMutation(true, {
            resolveMode: () => 'json',
            queryCurrent: async () => ({ assetUrl: '' }),
            save: saveMock,
        });
        expect(saveMock).toHaveBeenCalledTimes(1);

        await flushLiveSceneMutation(true, {
            resolveMode: () => 'json',
            queryCurrent: async () => ({ assetUrl: 'db://assets/Main.scene' }),
            save: saveMock,
        });
        expect(saveMock).toHaveBeenCalledTimes(2);

        // 4) Save failure wraps with in-memory note and preserves SAVE_CONFLICT code & message
        const conflictErr = new TsceneSaveConflictError('db://assets/Main.tscene', 'opened');
        expect(getCommonErrorCode(conflictErr)).toBe(SAVE_CONFLICT);
        await expect(flushLiveSceneMutation(true, {
            resolveMode: () => 'text',
            queryCurrent: async () => ({ assetUrl: 'db://assets/Main.tscene' }),
            save: async () => { throw conflictErr; },
        })).rejects.toMatchObject({
            code: SAVE_CONFLICT,
            message: expect.stringMatching(/In-memory mutation succeeded.*Save conflict on/),
        });

        // 5) Open Prefab (INodeInfo without assetUrl) saves cleanly
        await flushLiveSceneMutation(undefined, {
            resolveMode: () => 'text',
            queryCurrent: async () => ({ uuid: 'prefab-root-uuid', name: 'Hero' }),
            save: saveMock,
        });
        expect(saveMock).toHaveBeenCalledTimes(3);
    });

    test('Edge cases: SceneEditor commit rollback, discardDirty: true, selection path fallback, ProcessRPC Web transport errorCode, PrefabEditor reloadFromDisk & saveAs, and defensive withoutRootSourceDigest', async () => {
        // 1) Defensive withoutRootSourceDigest cases
        expect(withoutRootSourceDigest('not-json')).toBe('not-json');
        expect(withoutRootSourceDigest('{"not":"array"}')).toBe('{"not":"array"}');
        expect(withoutRootSourceDigest('[{"__type__":"cc.SceneAsset"},{"__type__":"cc.Scene"}]')).toBe('[{"__type__":"cc.SceneAsset"},{"__type__":"cc.Scene"}]');
        const objArr: any = [
            { __type__: 'cc.SceneAsset' },
            { __type__: 'cc.Scene', __editorExtras__: { tscene: { sourceDigest: 'abc', version: 1 } } },
        ];
        withoutRootSourceDigest(objArr);
        expect(objArr[1].__editorExtras__.tscene.sourceDigest).toBeUndefined();
        expect(objArr[1].__editorExtras__.tscene.version).toBe(1);

        // 2) ProcessRPC Web transport propagates errorCode: 'SAVE_CONFLICT'
        const origFetch = (global as any).fetch;
        (global as any).fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({
                id: 1,
                type: 'response',
                error: 'Save conflict on db://assets/Main.tscene: the file changed on disk since it was opened.',
                errorCode: SAVE_CONFLICT,
            }),
        }));
        try {
            const webRpc = new ProcessRPC<{ assetManager: { saveAsset(): Promise<void> } }>();
            webRpc.setWebTransport('http://127.0.0.1:9999');
            await expect(webRpc.request('assetManager', 'saveAsset', [])).rejects.toMatchObject({
                code: SAVE_CONFLICT,
                message: expect.stringMatching(/^Save conflict on /),
            });
            webRpc.dispose();
        } finally {
            (global as any).fetch = origFetch;
        }

        // 3) SceneEditor: discardDirty: true succeeds with path-based selection fallback; commit throw triggers rollbackReloadFromDisk
        const editorService = new EditorService();
        const initialSceneObj = { __editorExtras__: { tscene: { sourceDigest: 'd1' } }, name: 'Initial' };
        const reloadedSceneObj = { __editorExtras__: { tscene: { sourceDigest: 'd2' } }, name: 'Reloaded' };
        const restoredScene = { __editorExtras__: { tscene: { sourceDigest: 'd1' } }, name: 'Restored' };
        mockLoadAny.mockResolvedValueOnce({ scene: initialSceneObj });
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-s1') {
                return { uuid: 'uuid-s1', url: 'db://assets/S1.tscene', type: 'cc.SceneAsset', name: 'S1', file: '/tmp/S1.tscene', imported: true, invalid: false };
            }
            if (method === 'refreshAsset') return 0;
            return undefined;
        });
        await editorService.open({ urlOrUUID: 'uuid-s1' });

        // Dirty canvas + discardDirty: true + node UUID missing -> falls back to path selection 'Canvas/Fallback'
        mockUndo.isDirty.mockReturnValue(true);
        mockSelection.query.mockReturnValue(['Canvas/Fallback']);
        mockLoadAny.mockResolvedValueOnce({ scene: reloadedSceneObj });
        const discardOk = await editorService.reloadFromDisk({ discardDirty: true });
        expect(discardOk).toMatchObject({
            ok: true,
            code: 'OK',
            sourceDigest: 'd2',
            restoredSelection: ['Canvas/Fallback'],
        });

        // Commit throws during runScene -> rollbackReloadFromDisk runs and returns rolledBack: true
        mockUndo.isDirty.mockReturnValue(false);
        mockLoadAny.mockResolvedValueOnce({ scene: { name: 'BrokenScene' } });
        mockRunScene.mockRejectedValueOnce(new Error('Director runScene crash'));
        mockRunSceneImmediateByJson.mockResolvedValueOnce(restoredScene);
        const rollbackRes = await editorService.reloadFromDisk();
        expect(rollbackRes).toMatchObject({
            ok: false,
            code: 'LOAD_FAILED',
            rolledBack: true,
        });
        expect(editorService.getRootNode()).toBe(restoredScene);

        // 4) PrefabEditor: open -> saveAs strips sourceDigest & keeps live digest -> reloadFromDisk OK & commit rollback
        const ccMod = require('cc');
        const initialPrefabInst: any = {
            uuid: 'prefab-node-1',
            name: 'Hero',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d1' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        const reloadedPrefabInst: any = {
            uuid: 'prefab-node-2',
            name: 'HeroReloaded',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d2' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        ccMod.instantiate
            .mockReturnValueOnce(initialPrefabInst)
            .mockReturnValueOnce(reloadedPrefabInst);
        const prefabEditorService = new EditorService();
        const prefabRaw = JSON.stringify([
            { __type__: 'cc.Prefab', _name: 'Hero' },
            { __type__: 'cc.Node', _name: 'Hero', __editorExtras__: { tscene: { sourceDigest: 'pf-d1' } } },
        ]);
        mockSerialize.mockReturnValue(prefabRaw);
        mockLoadAny
            .mockResolvedValueOnce({ _name: 'Hero' })
            .mockResolvedValueOnce({ _name: 'HeroReloaded' });
        mockRunScene.mockImplementation(async (s: any) => s?.scene ?? s);
        let savedPrefabPayload = '';
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo') {
                if (args[0] === 'uuid-pf1') return { uuid: 'uuid-pf1', url: 'db://assets/Hero.tprefab', type: 'cc.Prefab', name: 'Hero', file: '/tmp/Hero.tprefab', imported: true, invalid: false };
                if (args[0] === 'uuid-pf2') return { uuid: 'uuid-pf2', url: 'db://assets/HeroCopy.tprefab', type: 'cc.Prefab', name: 'HeroCopy', file: '/tmp/HeroCopy.tprefab', imported: true, invalid: false };
            }
            if (method === 'saveAsset') {
                savedPrefabPayload = args[1];
                return { uuid: args[0], url: 'db://assets/HeroCopy.tprefab', file: '/tmp/HeroCopy.tprefab' };
            }
            if (method === 'refreshAsset') return 0;
            return undefined;
        });

        await prefabEditorService.open({ urlOrUUID: 'uuid-pf1' });
        await prefabEditorService.saveAs({ urlOrUUID: 'uuid-pf2' });
        expect(JSON.parse(savedPrefabPayload)[1].__editorExtras__.tscene.sourceDigest).toBeUndefined();
        expect(initialPrefabInst.__editorExtras__.tscene.sourceDigest).toBe('pf-d1');

        const pfReload = await prefabEditorService.reloadFromDisk();
        expect(pfReload).toMatchObject({ ok: true, code: 'OK', sourceDigest: 'pf-d2' });
        expect(prefabEditorService.getRootNode()).toBe(reloadedPrefabInst);

        // PrefabEditor commit failure triggers rollbackReloadFromDisk and restores previous instance
        const failedPrefabInst: any = {
            uuid: 'prefab-node-3',
            name: 'HeroCandidate',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d3' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        const prefabRestored: any = {
            uuid: 'prefab-node-2',
            name: 'HeroReloaded',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d2' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        ccMod.instantiate.mockReturnValueOnce(failedPrefabInst);
        mockLoadAny.mockResolvedValueOnce({ _name: 'HeroCandidate' });
        mockRunScene.mockRejectedValueOnce(new Error('Prefab preview mount crash'));
        mockRunSceneImmediateByJson.mockResolvedValueOnce(new ccMod.Scene('restored-virtual'));
        (global as any).EditorExtends.Node.getNode = (u: string) => (u === 'prefab-node-2' ? prefabRestored : null);
        const pfRollback = await prefabEditorService.reloadFromDisk();
        expect(pfRollback).toMatchObject({ ok: false, code: 'LOAD_FAILED', rolledBack: true });
        expect(prefabEditorService.getRootNode()).toBe(prefabRestored);

        // 5) SceneEditor & PrefabEditor apply saved.sourceDigest in browser/WebView mode and thread optional checkConflict
        const webScene: any = { __editorExtras__: { tscene: { sourceDigest: 'old-scene-digest' } }, name: 'WebScene' };
        const sceneSaveCalls: any[][] = [];
        mockLoadAny.mockResolvedValueOnce({ scene: webScene });
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-web-scene') {
                return { uuid: 'uuid-web-scene', url: 'db://assets/Web.tscene', type: 'cc.SceneAsset', name: 'Web', file: '/nonexistent/webview/Web.tscene', imported: true, invalid: false };
            }
            if (method === 'saveAsset') {
                sceneSaveCalls.push(args);
                return { uuid: args[0], url: 'db://assets/Web.tscene', file: '/nonexistent/webview/Web.tscene', sourceDigest: 'fresh-scene-digest' };
            }
            return undefined;
        });
        const webSceneEditor = new EditorService();
        await webSceneEditor.open({ urlOrUUID: 'uuid-web-scene' });
        await webSceneEditor.save({});
        expect(sceneSaveCalls[0]).toHaveLength(2);
        expect(webScene.__editorExtras__.tscene.sourceDigest).toBe('fresh-scene-digest');
        await webSceneEditor.save({ checkConflict: true });
        expect(sceneSaveCalls[1]).toHaveLength(3);
        expect(sceneSaveCalls[1][2]).toEqual({ checkConflict: true });

        const webPrefab: any = {
            uuid: 'web-prefab-node',
            name: 'WebHero',
            __editorExtras__: { tscene: { sourceDigest: 'old-prefab-digest' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        const prefabSaveCalls: any[][] = [];
        ccMod.instantiate.mockReturnValueOnce(webPrefab);
        mockLoadAny.mockResolvedValueOnce({ _name: 'WebHero' });
        mockRunScene.mockImplementation(async (s: any) => s?.scene ?? s);
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-web-pf') {
                return { uuid: 'uuid-web-pf', url: 'db://assets/WebHero.tprefab', type: 'cc.Prefab', name: 'WebHero', file: '/nonexistent/webview/WebHero.tprefab', imported: true, invalid: false };
            }
            if (method === 'saveAsset') {
                prefabSaveCalls.push(args);
                return { uuid: args[0], url: 'db://assets/WebHero.tprefab', file: '/nonexistent/webview/WebHero.tprefab', sourceDigest: 'fresh-prefab-digest' };
            }
            return undefined;
        });
        const webPrefabEditor = new EditorService();
        await webPrefabEditor.open({ urlOrUUID: 'uuid-web-pf' });
        await webPrefabEditor.save({});
        expect(prefabSaveCalls[0]).toHaveLength(2);
        expect(webPrefab.__editorExtras__.tscene.sourceDigest).toBe('fresh-prefab-digest');
        await webPrefabEditor.save({ checkConflict: true });
        expect(prefabSaveCalls[1]).toHaveLength(3);
        expect(prefabSaveCalls[1][2]).toEqual({ checkConflict: true });
    });

    it('marks saved checkpoint unreachable when saving during an active Undo group or recording', async () => {
        const scene: any = { __editorExtras__: { tscene: { sourceDigest: 'digest-1' } }, name: 'GroupScene' };
        mockLoadAny.mockResolvedValueOnce({ scene });
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-group') {
                return { uuid: 'uuid-group', url: 'db://assets/Group.tscene', type: 'cc.SceneAsset', name: 'Group', file: '/nonexistent/Group.tscene', imported: true, invalid: false };
            }
            if (method === 'saveAsset') {
                return { uuid: args[0], url: 'db://assets/Group.tscene', file: '/nonexistent/Group.tscene', sourceDigest: 'digest-2' };
            }
            return undefined;
        });

        const editorService = new EditorService();
        await editorService.open({ urlOrUUID: 'uuid-group' });

        mockUndo.isGroupActive.mockReturnValue(true);
        mockUndo.markSaved.mockClear();
        await editorService.save({});
        expect(mockUndo.markSaved).toHaveBeenCalledWith({ commandId: null, generation: -1 });

        mockUndo.isGroupActive.mockReturnValue(false);
        mockUndo.hasActiveRecording.mockReturnValue(true);
        mockUndo.markSaved.mockClear();
        await editorService.save({});
        expect(mockUndo.markSaved).toHaveBeenCalledWith({ commandId: null, generation: -1 });

        mockUndo.hasActiveRecording.mockReturnValue(false);
    });

    it('close({ save: true, expectedCanvas }) succeeds when implicitSaveCheckConflict is false and no concurrent edits occur', async () => {
        resetCanvasRevisionForTesting();
        const scene: any = { __editorExtras__: { tscene: { sourceDigest: 'digest-1' } }, name: 'CloseScene' };
        mockLoadAny.mockResolvedValueOnce({ scene });
        const saveCalls: any[][] = [];
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-close-guarded') {
                return { uuid: 'uuid-close-guarded', url: 'db://assets/Close.tscene', type: 'cc.SceneAsset', name: 'Close', file: '/nonexistent/Close.tscene', imported: true, invalid: false };
            }
            if (method === 'queryPath' && args[0] === 'uuid-close-guarded') {
                return '/nonexistent/Close.tscene';
            }
            if (method === 'saveAsset') {
                saveCalls.push(args);
                return { uuid: args[0], url: 'db://assets/Close.tscene', file: '/nonexistent/Close.tscene', sourceDigest: 'digest-2' };
            }
            return undefined;
        });

        const editorService = new EditorService();
        editorService.setImplicitSaveCheckConflict(false);
        await editorService.open({ urlOrUUID: 'uuid-close-guarded' });
        const sync = await editorService.querySyncState();
        const expectedCanvas = {
            runtimeId: sync.runtimeId!,
            uuid: sync.uuid!,
            generation: sync.generation,
            editRevision: sync.editRevision!,
        };

        await expect(editorService.close({ save: true, expectedCanvas })).resolves.toBe(true);
        expect(saveCalls).toHaveLength(1);
        expect(await editorService.hasOpen()).toBe(false);
    });

    it('querySyncState keeps busy=true when a save completes or mutates dirty/digest during await queryPath', async () => {
        resetCanvasRevisionForTesting();
        const scene: any = { __editorExtras__: { tscene: { sourceDigest: 'digest-old' } }, name: 'SyncBusyScene' };
        mockLoadAny.mockResolvedValueOnce({ scene });
        let onQueryPath: (() => void) | undefined;
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-sync-busy') {
                return { uuid: 'uuid-sync-busy', url: 'db://assets/SyncBusy.tscene', type: 'cc.SceneAsset', name: 'SyncBusy', file: '/nonexistent/SyncBusy.tscene', imported: true, invalid: false };
            }
            if (method === 'queryPath' && args[0] === 'uuid-sync-busy') {
                onQueryPath?.();
                return '/nonexistent/SyncBusy.tscene';
            }
            return undefined;
        });

        const editorService = new EditorService();
        await editorService.open({ urlOrUUID: 'uuid-sync-busy' });

        // Case 1: busy before await, finishes during await without bumping canvasRevision/generation
        mockUndo.isDirty.mockReturnValue(true);
        mockUndo.hasActiveRecording.mockReturnValue(true);
        onQueryPath = () => {
            mockUndo.hasActiveRecording.mockReturnValue(false);
        };
        const state1 = await editorService.querySyncState();
        expect(state1.busy).toBe(true);

        // Case 2: idle before await, save completes entirely during await (dirty/digest change)
        mockUndo.hasActiveRecording.mockReturnValue(false);
        mockUndo.isDirty.mockReturnValue(true);
        onQueryPath = () => {
            mockUndo.isDirty.mockReturnValue(false);
            scene.__editorExtras__.tscene.sourceDigest = 'digest-new';
        };
        const state2 = await editorService.querySyncState();
        expect(state2.busy).toBe(true);
        onQueryPath = undefined;
        mockUndo.isDirty.mockReturnValue(false);
    });

    it('save({ expectedDigest }) rejects non-text scene targets consistently with saveAs', async () => {
        resetCanvasRevisionForTesting();
        const scene: any = { name: 'JsonScene' };
        mockLoadAny.mockResolvedValueOnce({ scene });
        mockRpcRequest.mockImplementation(async (_mod: string, method: string, args: any[]) => {
            if (method === 'queryAssetInfo' && args[0] === 'uuid-json-scene') {
                return { uuid: 'uuid-json-scene', url: 'db://assets/Json.scene', type: 'cc.SceneAsset', name: 'Json', file: '/nonexistent/Json.scene', imported: true, invalid: false };
            }
            return undefined;
        });

        const editorService = new EditorService();
        await editorService.open({ urlOrUUID: 'uuid-json-scene' });
        mockTerrain.saveAsset.mockClear();

        await expect(editorService.save({ expectedDigest: 'abc' })).rejects.toThrow(/expectedDigest is only supported for text scene\/prefab targets/);
        expect(mockTerrain.saveAsset).not.toHaveBeenCalled();
    });
});
