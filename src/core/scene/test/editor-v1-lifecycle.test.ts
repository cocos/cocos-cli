import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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

const mockUndo = {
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
import { withoutRootSourceDigest } from '../scene-process/service/component/explicit-state';
import { SchemaInsertTextAtLineInfo } from '../../../api/system/file-editor-schema';
import { flushLiveSceneMutation } from '../../../api/scene/live-mutation';
import { getCommonErrorCode } from '../../../api/base/schema-base';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');

function createPairedProcesses() {
    const a = new EventEmitter() as any;
    const b = new EventEmitter() as any;
    a.connected = true;
    b.connected = true;
    a.send = (msg: any) => setImmediate(() => b.emit('message', msg));
    b.send = (msg: any) => setImmediate(() => a.emit('message', msg));
    return { a, b };
}

describe('v1 Editor lifecycle: saveCurrent, SAVE_CONFLICT RPC, reloadFromDisk, saveAs digest, and Item 7 helpers', () => {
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

    test('Test 6: ProcessRPC propagates SAVE_CONFLICT code, open({ saveCurrent: false }) skips saving, and conflict never hangs lifecycle lock', async () => {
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

    test('Test 7: EditorService.reloadFromDisk preserves canvas on IMPORT_FAILED/LOAD_FAILED, handles guards, reloads & restores selection on OK, and invalidates savedDigestChains', async () => {
        const editorService = new EditorService();
        const initialScene = { __editorExtras__: { tscene: { sourceDigest: 'digest-v1' } }, name: 'MainV1' };
        const reloadedScene = { __editorExtras__: { tscene: { sourceDigest: 'digest-v2' } }, name: 'MainV2' };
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
            sourceDigest: 'digest-v2',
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
        const diskV1 = 'format: tscene\n\n.:\n  name: Main\n';
        const diskV2 = 'format: tscene\n\n.:\n  name: MainEdited\n';
        writeFileSync(scenePath, diskV2, 'utf8');
        invalidateSavedDigestChain('uuid-chain', computeSourceDigest(diskV2));
        const staleJson = JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Main' },
            { __type__: 'cc.Scene', _name: 'Main', __editorExtras__: { tscene: { sourceDigest: computeSourceDigest(diskV1) } } },
        ]);
        expect(() => tsceneTextToSave(
            { uuid: 'uuid-chain', url: 'db://assets/Main.tscene', basename: 'Main', source: scenePath },
            'scene',
            staleJson,
            () => null,
            { checkConflict: true },
        )).toThrow(TsceneSaveConflictError);
    });

    test('Item 5: withoutRootSourceDigest strips only serialized payload digest and saveAs preserves live root digest', async () => {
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

    test('Item 7: FILE_EXTENSIONS includes tscene/tprefab and flushLiveSceneMutation covers all 4 branches', async () => {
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

    test('Edge cases Items 4 & 5: SceneEditor commit rollback, discardDirty: true, selection path fallback, ProcessRPC Web transport errorCode, PrefabEditor reloadFromDisk & saveAs, and defensive withoutRootSourceDigest', async () => {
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
        const sceneV1 = { __editorExtras__: { tscene: { sourceDigest: 'd1' } }, name: 'V1' };
        const sceneV2 = { __editorExtras__: { tscene: { sourceDigest: 'd2' } }, name: 'V2' };
        const restoredScene = { __editorExtras__: { tscene: { sourceDigest: 'd1' } }, name: 'Restored' };
        mockLoadAny.mockResolvedValueOnce({ scene: sceneV1 });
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
        mockLoadAny.mockResolvedValueOnce({ scene: sceneV2 });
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
        const prefabInstV1: any = {
            uuid: 'prefab-node-1',
            name: 'Hero',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d1' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        const prefabInstV2: any = {
            uuid: 'prefab-node-2',
            name: 'HeroV2',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d2' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        ccMod.instantiate
            .mockReturnValueOnce(prefabInstV1)
            .mockReturnValueOnce(prefabInstV2);
        const prefabEditorService = new EditorService();
        const prefabRaw = JSON.stringify([
            { __type__: 'cc.Prefab', _name: 'Hero' },
            { __type__: 'cc.Node', _name: 'Hero', __editorExtras__: { tscene: { sourceDigest: 'pf-d1' } } },
        ]);
        mockSerialize.mockReturnValue(prefabRaw);
        mockLoadAny
            .mockResolvedValueOnce({ _name: 'Hero' })
            .mockResolvedValueOnce({ _name: 'HeroV2' });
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
        expect(prefabInstV1.__editorExtras__.tscene.sourceDigest).toBe('pf-d1');

        const pfReload = await prefabEditorService.reloadFromDisk();
        expect(pfReload).toMatchObject({ ok: true, code: 'OK', sourceDigest: 'pf-d2' });
        expect(prefabEditorService.getRootNode()).toBe(prefabInstV2);

        // PrefabEditor commit failure triggers rollbackReloadFromDisk and restores previous instance
        const prefabInstV3: any = {
            uuid: 'prefab-node-3',
            name: 'HeroV3',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d3' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        const prefabRestored: any = {
            uuid: 'prefab-node-2',
            name: 'HeroV2',
            __editorExtras__: { tscene: { sourceDigest: 'pf-d2' } },
            getComponentInChildren: () => null,
            getComponentsInChildren: () => [],
        };
        ccMod.instantiate.mockReturnValueOnce(prefabInstV3);
        mockLoadAny.mockResolvedValueOnce({ _name: 'HeroV3' });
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
});
