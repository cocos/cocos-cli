import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let mockDirty = true;
const mockSaveTerrain = jest.fn();
const mockRpcRequest = jest.fn();

jest.mock('../scene-process/service/scene/utils', () => ({
    sceneUtils: { serialize: jest.fn() },
}));
jest.mock('../scene-process/service/prefab/prefab-editor-utils', () => ({ editorPrefabUtils: { serialize: jest.fn() } }));
jest.mock('../scene-process/service/dump', () => ({ __esModule: true, default: {} }));
jest.mock('../scene-process/service/undo/commands/command-utils-shared', () => ({}));

jest.mock('cc', () => ({
    __esModule: true,
    default: { director: { getScene: jest.fn(() => null) } },
    director: { getScene: jest.fn(() => null) },
}));

jest.mock('../scene-process/rpc', () => ({
    Rpc: { getInstance: () => ({ request: mockRpcRequest }) },
}));

jest.mock('../scene-process/service/core', () => ({
    BaseService: class {
        protected isOpen = false;
        protected emit() { }
        protected emitInternal() { }
        protected broadcast() { }
    },
    register: () => (target: unknown) => target,
    queryRegisteredService: (name: string) => name === 'Terrain'
        ? { saveAsset: mockSaveTerrain, isTerrainChange: false } : undefined,
    Service: {
        Undo: {
            clearHistory: jest.fn(() => { mockDirty = false; }),
            isDirty: () => mockDirty,
            hasActiveRecording: () => false,
            isGroupActive: () => false,
            markSaved: jest.fn(),
        },
    },
}));

jest.mock('../scene-process/service/node/node-create', () => ({}));
jest.mock('../scene-process/service/editors', () => ({
    ...jest.requireActual('../scene-process/service/editors/scene-editor'),
    ...jest.requireActual('../scene-process/service/editors/prefab-editor'),
}));

import { canvasRevision, runtimeIdOf } from '../scene-process/service/core/canvas-revision';
import { TsceneSaveConflictError } from '../../tscene/errors';
import { expectCommittedWrite } from '../../../../tests/helpers/scene-reopen';
import { readSaveAsReopenFailure } from '../session/protocol';
import { globalEventEmitter } from '../scene-process/service/core/global-events';

const { EditorService } = require('../scene-process/service/editor');
const { SceneEditor, PrefabEditor } = require('../scene-process/service/editors');

describe('EditorService Save As', () => {
    let editorService: any;

    beforeEach(() => {
        mockDirty = true;
        mockSaveTerrain.mockReset().mockResolvedValue(0);
        editorService = new EditorService();
        mockRpcRequest.mockReset();
        mockRpcRequest.mockResolvedValue({});
        globalEventEmitter.removeAllListeners();
    });

    afterEach(() => {
        globalEventEmitter.removeAllListeners();
    });

    describe.each(['scene', 'prefab'])('guarded %s writes', type => {
        const target = { uuid: 'dest', url: 'db://assets/copy.t' + type, type };
        let source: any;
        let canvas: object;
        let disk: string | undefined;
        let onQuery: (() => void) | undefined;
        let onDigest: (() => void) | undefined;
        let beforeWrite: (() => void) | undefined;
        const write = jest.fn();
        beforeEach(() => {
            disk = 'destination';
            onQuery = onDigest = beforeWrite = undefined;
            write.mockClear();
            const editor = type === 'scene' ? new SceneEditor() : new PrefabEditor();
            source = { __editorExtras__: { tscene: { sourceDigest: 'source' } } };
            editor.setCurrentOpen({ identifier: { assetUuid: 'src' }, instance: source });
            editorService.editorMap.set('src', editor);
            editorService.currentEditorUuid = 'src';
            editorService.implicitSaveCheckConflict = true;
            canvas = { ...editorService.getEditorSession(), runtimeId: runtimeIdOf(editorService), editRevision: canvasRevision.value };
            const serializer = type === 'scene' ? require('../scene-process/service/scene/utils').sceneUtils
                : require('../scene-process/service/prefab/prefab-editor-utils').editorPrefabUtils;
            serializer.serialize.mockReturnValue(JSON.stringify([{}, source]));
            mockRpcRequest.mockImplementation(async (_service, method, args) => {
                if (method === 'queryAssetInfo') {
                    onQuery?.();
                    return args[0] === 'src' ? null : target;
                }
                if (method === 'queryTextSourceDigest') {
                    onDigest?.();
                    return disk;
                }
                if (method === 'saveAsset') {
                    write(...args);
                    beforeWrite?.();
                    if (args[2]?.checkConflict && args[2].expectedDigest !== disk) {
                        throw new TsceneSaveConflictError(target.url, disk ? 'saving' : 'missing');
                    }
                    disk = args[1];
                    return { ...target, sourceDigest: 'saved' };
                }
                throw new Error(method);
            });
        });

        const save = (expectedDigest?: string) => editorService.saveAs({ urlOrUUID: target.url, expectedCanvas: canvas, expectedDigest });
        it.each([true, false])('strips the source digest and preserves the source session (conditional %s)', async conditional => {
            const mark = jest.spyOn(editorService, '_markUndoSaved');
            await save(conditional ? disk : undefined);
            const args = ['dest', JSON.stringify([{}, { __editorExtras__: { tscene: {} } }])];
            expect(write.mock.calls).toEqual([conditional ? [...args, { checkConflict: true, expectedDigest: 'destination' }] : args]);
            expect(source.__editorExtras__.tscene.sourceDigest).toBe('source');
            expect(editorService.currentEditorUuid).toBe('src');
            expect(mark).not.toHaveBeenCalled();
            expect(mockSaveTerrain).not.toHaveBeenCalled();
            expect(editorService._isUndoDirty()).toBe(true);
        });
        it.each(['source', 'changed', 'deleted'])('protects destination against %s digest', async kind => {
            if (kind !== 'source') beforeWrite = () => { disk = kind === 'changed' ? 'external' : undefined; };
            await expect(save(kind === 'source' ? 'source' : disk)).rejects.toBeInstanceOf(TsceneSaveConflictError);
            expect(disk).toBe(kind === 'source' ? 'destination' : kind === 'changed' ? 'external' : undefined);
            expect(write).toHaveBeenCalledTimes(kind === 'source' ? 0 : 1);
        });
        it.each(['edit', 'reopen', 'busy'])('rejects source drift during lookup or digest check (%s)', async kind => {
            if (kind === 'edit') onQuery = () => canvasRevision.bump();
            if (kind === 'reopen') onDigest = () => editorService.invalidateEditorSession();
            if (kind === 'busy') onDigest = () => { editorService.lockCount = 1; };
            await expect(save(disk)).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
            expect(write).not.toHaveBeenCalled();
        });
        describe('switching to the saved target', () => {
            let dir: string;
            let file: string;
            let close: jest.Mock;
            let open: jest.Mock;
            let afterWrite: () => void;
            let onImport: () => void;
            const recover = (expectedDigest = 'destination', reopen = true) =>
                editorService.saveAs({ urlOrUUID: target.url, expectedCanvas: canvas, expectedDigest, reopen });

            beforeEach(() => {
                dir = mkdtempSync(join(tmpdir(), 'save-as-'));
                file = join(dir, 'copy.t' + type);
                writeFileSync(file, 'destination');
                afterWrite = onImport = () => {};
                const original = editorService.editorMap.get('src');
                editorService.isOpen = true;
                close = original.close = jest.fn().mockResolvedValue(true);
                const dest = type === 'scene' ? new SceneEditor() : new PrefabEditor();
                open = dest.open = jest.fn(async () => {
                    dest.setCurrentOpen({ identifier: { assetUuid: target.uuid }, instance: {} });
                    return {};
                });
                jest.spyOn(editorService, 'createEditor').mockReturnValue(dest);
                const rpc = mockRpcRequest.getMockImplementation()!;
                mockRpcRequest.mockImplementation(async (module, method, args) => {
                    switch (method) {
                        case 'queryPath': return args[0] === 'src' ? null : file;
                        case 'queryAssetInfo': return args[0] === 'src' ? null : { ...target, file, imported: true };
                        case 'assertSceneOpenTarget':
                        case 'waitForTextAssetImport': return;
                        case 'refreshAssetOnly': return onImport();
                        case 'queryTextPrefabDependencies': return [];
                        case 'queryTextSourceDigest': return readFileSync(file, 'utf8');
                        case 'saveAsset': {
                            disk = readFileSync(file, 'utf8');
                            const saved = await rpc(module, method, args);
                            writeFileSync(file, args[1]);
                            afterWrite();
                            return { ...saved, file, sourceDigest: args[1] };
                        }
                        default: throw new Error(method);
                    }
                });
            });

            afterEach(() => rmSync(dir, { recursive: true, force: true }));

            async function expectSourcePreserved() {
                expect(close).not.toHaveBeenCalled();
                expect(editorService.getRootNode()).toBe(source);
                expect(await editorService.querySyncState()).toMatchObject({ uuid: 'src', dirty: true, busy: false });
            }

            it('flushes terrain, conditionally writes B, and switches without saving deleted A', async () => {
                await expect(recover()).resolves.toMatchObject(target);
                expect(mockSaveTerrain).toHaveBeenCalledWith(false);
                expect(mockSaveTerrain.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
                expect(write).toHaveBeenCalledTimes(1);
                expect(write).toHaveBeenCalledWith('dest', readFileSync(file, 'utf8'), { checkConflict: true, expectedDigest: 'destination' });
                expect(close).toHaveBeenCalledWith({ save: false });
                expect(editorService.editorMap.has('src')).toBe(false);
                expect(await editorService.querySyncState()).toMatchObject({ uuid: 'dest', dirty: false, busy: false });
            });

            it.each(['write', 'import', 'disk'])('refuses reopen after a concurrent change during %s', async phase => {
                if (phase === 'write') beforeWrite = () => canvasRevision.bump();
                if (phase === 'import') onImport = () => canvasRevision.bump();
                if (phase === 'disk') afterWrite = () => writeFileSync(file, 'external');
                const attempt = recover();
                await expect(attempt).rejects.toThrow(target.url + ' was written but reopen refused');
                const err = await attempt.catch((error: unknown) => error);
                expect(err.code).toBe('SAVE_AS_REOPEN_REFUSED');
                expect(readSaveAsReopenFailure(err)).toStrictEqual({
                    code: 'SAVE_AS_REOPEN_REFUSED', targetUuid: 'dest', targetUrl: target.url,
                    sourceUuid: 'src', sourceBound: true, causeCode: phase === 'disk' ? 'SAVE_CONFLICT' : 'STALE_SNAPSHOT',
                });
                expectCommittedWrite(err);
                expect(write).toHaveBeenCalledTimes(1);
                expect(readFileSync(file, 'utf8')).toBe(phase === 'disk' ? 'external' : write.mock.calls[0][1]);
                await expectSourcePreserved();
            });

            it('reports the written target when opening it fails after detaching the source', async () => {
                const cause = new Error('cannot load B');
                open.mockRejectedValueOnce(cause);
                const err = await recover().catch((error: unknown) => error);
                expect(err).toMatchObject({ code: 'SAVE_AS_REOPEN_FAILED', cause });
                expect(readSaveAsReopenFailure(err)).toStrictEqual({
                    code: 'SAVE_AS_REOPEN_FAILED', targetUuid: 'dest', targetUrl: target.url,
                    sourceUuid: 'src', sourceBound: false,
                });
                expect(write).toHaveBeenCalledTimes(1);
                expect(editorService.getCurrentEditorUuid()).toBeNull();
                expect(editorService.isOpen).toBe(false);
                expect(canvasRevision.swapGate()).toBeUndefined();
            });

            it('preserves edits during a deleted-source recovery write', async () => {
                beforeWrite = () => canvasRevision.bump();
                const err = await editorService.save({ urlOrUUID: target.url, checkConflict: false }).catch((error: unknown) => error);
                expect(readSaveAsReopenFailure(err)).toMatchObject({
                    code: 'SAVE_AS_REOPEN_REFUSED', sourceBound: true, causeCode: 'STALE_SNAPSHOT',
                });
                expect(write).toHaveBeenCalledTimes(1);
                await expectSourcePreserved();
            });

            it('recovers to a JSON target without implicitly saving the dirty deleted source', async () => {
                const json = { ...target, url: 'db://assets/copy.' + type, file: join(dir, 'copy.' + type) };
                const rpc = mockRpcRequest.getMockImplementation()!;
                mockRpcRequest.mockImplementation(async (module, method, args) => {
                    if (method === 'queryAssetInfo') return args[0] === 'src' ? null : json;
                    if (method === 'saveAsset') {
                        write(...args);
                        return json;
                    }
                    return rpc(module, method, args);
                });
                expect(editorService.implicitSaveCheckConflict).toBe(true);
                expect(editorService._isUndoDirty()).toBe(true);
                await expect(editorService.save({ urlOrUUID: json.url })).resolves.toEqual(json);
                expect(write).toHaveBeenCalledTimes(1);
                expect(close).toHaveBeenCalledWith({ save: false });
                expect(editorService.getCurrentEditorUuid()).toBe('dest');
                expect(editorService._isUndoDirty()).toBe(false);
            });

            it('checks the target digest before terrain or write', async () => {
                await expect(recover('wrong')).rejects.toBeInstanceOf(TsceneSaveConflictError);
                expect(mockSaveTerrain).not.toHaveBeenCalled();
                expect(write).not.toHaveBeenCalled();
                expect(readFileSync(file, 'utf8')).toBe('destination');
                await expectSourcePreserved();
            });

            it('checks the canvas again after flushing terrain', async () => {
                mockSaveTerrain.mockImplementationOnce(async () => canvasRevision.bump());
                await expect(recover()).rejects.toMatchObject({ code: 'STALE_SNAPSHOT' });
                expect(write).not.toHaveBeenCalled();
                await expectSourcePreserved();
            });

            it('keeps the dirty source when reopening is disabled', async () => {
                await recover('destination', false);
                expect(mockSaveTerrain).not.toHaveBeenCalled();
                expect(write).toHaveBeenCalledTimes(1);
                await expectSourcePreserved();
            });

            it('detects a concurrent edit even without an explicit canvas token', async () => {
                beforeWrite = () => canvasRevision.bump();
                await expect(editorService.saveAs({ urlOrUUID: target.url, reopen: true })).rejects.toThrow('reopen refused');
                await expectSourcePreserved();
            });
        });

        it('delegates same-target reopen to ordinary save', async () => {
            mockRpcRequest.mockResolvedValueOnce({ ...target, uuid: 'src' });
            const saveUnlocked = jest.spyOn(editorService, 'saveUnlocked').mockResolvedValue({});
            const params = { urlOrUUID: 'src', reopen: true };
            await editorService.saveAs(params);
            expect(saveUnlocked).toHaveBeenCalledWith(params);
            expect(write).not.toHaveBeenCalled();
        });

        it('rejects disabled checks, JSON targets and ordinary saves after deletion', async () => {
            await expect(editorService.saveAs({ urlOrUUID: target.url, expectedDigest: disk, checkConflict: false })).rejects.toThrow('checkConflict: false');
            mockRpcRequest.mockResolvedValueOnce({ ...target, url: 'db://assets/copy.' + type });
            await expect(save(disk)).rejects.toThrow('only supported for text');
            await expect(editorService.save({})).rejects.toMatchObject({ url: 'src', phase: 'missing', code: 'SAVE_CONFLICT' });
            expect(write).not.toHaveBeenCalled();
        });
    });

    it.each([false, true])('rejects an obsolete result session inside the lifecycle queue (same UUID=%s)', async sameUuid => {
        editorService.currentEditorUuid = 'source';
        editorService.isOpen = true;
        const session = editorService.getEditorSession();
        const change = editorService.runLifecycle(async () => {
            editorService.invalidateEditorSession();
            editorService.currentEditorUuid = sameUuid ? 'source' : 'replacement';
        });
        const apply = jest.fn();
        const result = editorService.runForSession(session, apply);
        await change;
        await expect(result).rejects.toThrow('source scene session changed');
        expect(apply).not.toHaveBeenCalled();
    });

    it('holds the original session through result save and cleanup without re-entering the lifecycle queue', async () => {
        editorService.currentEditorUuid = 'source';
        editorService.isOpen = true;
        const session = editorService.getEditorSession();
        const events: string[] = [];
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const started = new Promise<void>(resolve => { entered = resolve; });
        const saveUnlocked = jest.spyOn(editorService, 'saveUnlocked').mockImplementation(async (...args: unknown[]) => {
            expect(args[0]).toEqual({ urlOrUUID: 'source' });
            expect(editorService.currentEditorUuid).toBe('source');
            events.push('save');
        });
        const apply = editorService.runForSession(session, async (save: () => Promise<unknown>) => {
            events.push('apply');
            entered();
            await gate;
            await save();
            events.push('cleanup');
        });
        await started;
        const change = editorService.runLifecycle(async () => {
            editorService.invalidateEditorSession();
            editorService.currentEditorUuid = 'replacement';
            events.push('switch');
        });
        await Promise.resolve();
        expect(events).toEqual(['apply']);
        release();
        await Promise.all([apply, change]);
        expect(events).toEqual(['apply', 'save', 'cleanup', 'switch']);
        expect(saveUnlocked).toHaveBeenCalledTimes(1);
    });

    it('requires Save As for a target other than the existing source asset', async () => {
        const sourceUuid = 'source-uuid';
        const target = { uuid: 'target-uuid', url: 'db://assets/copied.scene', type: 'scene' };
        const editor = Object.assign(Object.create(SceneEditor.prototype), {
            save: jest.fn(),
            saveAs: jest.fn(),
        });
        editorService.editorMap.set(sourceUuid, editor);
        editorService.currentEditorUuid = sourceUuid;
        mockRpcRequest
            .mockResolvedValueOnce(target)
            .mockResolvedValueOnce({ uuid: sourceUuid, url: 'db://assets/source.scene', type: 'scene' });

        await expect(editorService.save({ urlOrUUID: target.url })).rejects.toThrow('请使用另存为');

        expect(editor.save).not.toHaveBeenCalled();
        expect(editor.saveAs).not.toHaveBeenCalled();
        expect(editorService.currentEditorUuid).toBe(sourceUuid);
    });

    it('uses Save As only to recover a deleted source and then reopens the target', async () => {
        const sourceUuid = 'source-uuid';
        const target = { uuid: 'target-uuid', url: 'db://assets/recovered.scene', type: 'scene' };
        const editor = Object.assign(Object.create(SceneEditor.prototype), {
            saveAs: jest.fn().mockResolvedValue(target),
        });
        const openUnlocked = jest.spyOn(editorService as any, 'openUnlocked').mockResolvedValue({});
        editorService.editorMap.set(sourceUuid, editor);
        editorService.currentEditorUuid = sourceUuid;
        mockRpcRequest
            .mockResolvedValueOnce(target)
            .mockResolvedValueOnce(null);

        try {
            await editorService.save({ urlOrUUID: target.url });

            expect(editor.saveAs).toHaveBeenCalledWith(target);
            expect(openUnlocked).toHaveBeenCalledWith({ urlOrUUID: target.uuid, saveCurrent: false }, expect.any(Function));
        } finally {
            openUnlocked.mockRestore();
        }
    });

    it('keeps the source editor identity and dirty state after Save As', async () => {
        const listener = jest.fn();
        globalEventEmitter.on('editor:save', listener);
        const sourceUuid = 'source-uuid';
        const target = { uuid: 'target-uuid', url: 'db://assets/copied.scene', type: 'scene' };
        const editor = Object.assign(Object.create(SceneEditor.prototype), {
            saveAs: jest.fn().mockResolvedValue(target),
        });
        const markSaved = jest.spyOn(editorService as any, '_markUndoSaved');
        editorService.editorMap.set(sourceUuid, editor);
        editorService.currentEditorUuid = sourceUuid;
        mockRpcRequest.mockResolvedValueOnce(target);

        await editorService.saveAs({ urlOrUUID: target.url });

        expect(editor.saveAs).toHaveBeenCalledWith(target);
        expect(editorService.currentEditorUuid).toBe(sourceUuid);
        expect(editorService.editorMap.get(sourceUuid)).toBe(editor);
        expect(editorService.editorMap.get(target.uuid)).toBeUndefined();
        expect(markSaved).not.toHaveBeenCalled();
        expect(listener).not.toHaveBeenCalled();
    });

    it('requires an explicit target without changing the source editor', async () => {
        const sourceUuid = 'source-uuid';
        const editor = Object.assign(Object.create(SceneEditor.prototype), {
            saveAs: jest.fn(),
        });
        editorService.editorMap.set(sourceUuid, editor);
        editorService.currentEditorUuid = sourceUuid;

        await expect(editorService.saveAs({})).rejects.toThrow('另存为需要指定目标资源');

        expect(mockRpcRequest).not.toHaveBeenCalled();
        expect(editor.saveAs).not.toHaveBeenCalled();
        expect(editorService.currentEditorUuid).toBe(sourceUuid);
    });

    it('rejects a missing or incompatible target without changing the source editor', async () => {
        const sourceUuid = 'source-uuid';
        const target = { uuid: 'target-uuid', url: 'db://assets/copied.prefab', type: 'prefab' };
        const editor = Object.assign(Object.create(SceneEditor.prototype), {
            saveAs: jest.fn(),
        });
        editorService.editorMap.set(sourceUuid, editor);
        editorService.currentEditorUuid = sourceUuid;

        mockRpcRequest.mockResolvedValueOnce(null);
        await expect(editorService.saveAs({ urlOrUUID: 'db://assets/missing.scene' })).rejects.toThrow('请求资源失败');

        mockRpcRequest.mockResolvedValueOnce(target);
        await expect(editorService.saveAs({ urlOrUUID: target.url })).rejects.toThrow('不能将 scene 保存到 prefab 资源');

        expect(editor.saveAs).not.toHaveBeenCalled();
        expect(editorService.currentEditorUuid).toBe(sourceUuid);
    });

    it('rejects an inconsistent Save As result without changing the source editor', async () => {
        const sourceUuid = 'source-uuid';
        const target = { uuid: 'target-uuid', url: 'db://assets/copied.scene', type: 'scene' };
        const editor = Object.assign(Object.create(SceneEditor.prototype), {
            saveAs: jest.fn().mockResolvedValue({ ...target, uuid: 'unexpected-uuid' }),
        });
        editorService.editorMap.set(sourceUuid, editor);
        editorService.currentEditorUuid = sourceUuid;
        mockRpcRequest.mockResolvedValueOnce(target);

        await expect(editorService.saveAs({ urlOrUUID: target.url })).rejects.toThrow('保存目标资源标识不一致');

        expect(editorService.currentEditorUuid).toBe(sourceUuid);
        expect(editorService.editorMap.get(sourceUuid)).toBe(editor);
        expect(editorService.editorMap.get(target.uuid)).toBeUndefined();
    });
});
