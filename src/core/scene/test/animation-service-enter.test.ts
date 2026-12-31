const mockAnimationRequest = jest.fn();
const mockService = {
    Editor: {
        getCurrentEditorType: jest.fn(() => 'scene'),
        getRootNode: jest.fn(() => ({ name: 'SceneRoot' })),
    },
    Selection: {
        query: jest.fn(() => ['Canvas/Previous']),
        clear: jest.fn(),
        select: jest.fn(),
    },
    Engine: {
        repaintInEditMode: jest.fn(async () => undefined),
        enterAnimationMode: jest.fn(),
        exitAnimationMode: jest.fn(),
    },
    Node: {
        queryNodeTree: jest.fn(),
    },
    Undo: {
        beginRecording: jest.fn(() => 'rebind'),
        endRecording: jest.fn(),
        cancelRecording: jest.fn(),
        createCheckpoint: jest.fn(() => ({ commandId: null, generation: 0 })),
        hasScopedDifference: jest.fn(() => false),
        hasScopedDifferenceAfterCheckpoint: jest.fn(() => false),
        discardScopedChangesAfterCheckpoint: jest.fn(async () => ({ success: true })),
        hasDifferenceOutsideScope: jest.fn(() => false),
        isDirty: jest.fn(() => false),
        markSaved: jest.fn(),
    },
};

jest.mock('cc', () => ({
    Animation: class Animation {},
    Asset: class Asset {},
    AnimationClip: class AnimationClip {
        static WrapMode: { Reverse: number } = { Reverse: 1 };
    },
    AnimationState: class AnimationState {
        clip: unknown;
        initialize = jest.fn();
        destroy = jest.fn();

        constructor(clip: unknown) {
            this.clip = clip;
        }
    },
    CCClass: { attr: jest.fn(), Attr: { PrimitiveType: class PrimitiveType {} } },
    Component: class Component {},
    Node: class Node {},
    RealCurve: class RealCurve {},
    Scene: class Scene {},
    SkeletalAnimation: class SkeletalAnimation {},
    animation: { AnimationController: class AnimationController {} },
    assetManager: { assets: { get: jest.fn() }, loadAny: jest.fn() },
    editorExtrasTag: Symbol.for('editorExtrasTag'),
    js: { getClassName: jest.fn(() => 'cc.Component') },
}));

jest.mock('cc/editor/new-gen-anim', () => ({
    visitAnimationClipsInController: (controller: { graphClips: unknown[] }) => controller.graphClips,
}), { virtual: true });

jest.mock('cc/editor/embedded-player', () => ({
    EmbeddedAnimationClipPlayable: class EmbeddedAnimationClipPlayable {},
    EmbeddedParticleSystemPlayable: class EmbeddedParticleSystemPlayable {},
    EmbeddedPlayer: class EmbeddedPlayer {},
    addEmbeddedPlayerTag: Symbol.for('addEmbeddedPlayerTag'),
    clearEmbeddedPlayersTag: Symbol.for('clearEmbeddedPlayersTag'),
    getEmbeddedPlayersTag: Symbol.for('getEmbeddedPlayersTag'),
}));

jest.mock('../scene-process/service/core', () => ({
    BaseService: class BaseService {},
    register: () => (target: unknown) => target,
    Service: mockService,
}));

jest.mock('../scene-process/service/dump', () => ({
    __esModule: true,
    default: {
        dumpNode: jest.fn(() => ({ name: 'Root' })),
        restoreNode: jest.fn(),
    },
}));

jest.mock('../scene-process/rpc', () => ({
    Rpc: {
        getInstance: jest.fn(() => ({ request: mockAnimationRequest })),
    },
}));

jest.mock('../scene-process/service/animation/clip-library', () => ({
    ...jest.requireActual('../scene-process/service/animation/clip-library'),
    createWorkingClip: ({ _uuid, ...data }: any) => ({ ...data }),
}));

jest.mock('../scene-process/service/animation/service-save', () => ({
    saveAnimationServiceClip: jest.fn(),
}));

(globalThis as any).EditorExtends = {
    Node: {
        getNode: jest.fn(),
        getNodeByPath: jest.fn(),
        getNodePath: jest.fn(() => 'Canvas/AnimatedRoot'),
    },
    serialize: jest.fn(),
};

const { AnimationService } = require('../scene-process/service/animation');
const {
    isCurrentAnimationSessionClipQuery,
    resolveAnimationFrameQueryNode,
} = require('../scene-process/service/animation/service-target');
const { normalizeAnimationOperation } = require('../scene-process/service/animation/operation-normalizer');
const { saveAnimationServiceClip: saveAnimationServiceClipMock } = require('../scene-process/service/animation/service-save');

describe('AnimationService enter', () => {
    it.each(['clean', 'dirty', 'editing-during-load'])('refreshes imported clip settings safely: %s', async (mode) => {
        const dirty = mode === 'dirty';
        const { Animation, AnimationClip, assetManager } = require('cc');
        const service = new AnimationService() as any;
        const oldClip = Object.assign(new AnimationClip(), { _uuid: 'clip-uuid', name: 'Imported', speed: 1, wrapMode: 2 });
        const importedClip = Object.assign(new AnimationClip(), { _uuid: 'clip-uuid', name: 'Imported', speed: 2.5, wrapMode: 22 });
        const animComp = new Animation();
        animComp.clips = [oldClip];
        animComp.defaultClip = oldClip;
        const rootNode = { uuid: 'root-uuid', getComponent: (ctor: unknown) => ctor === Animation ? animComp : null };
        service._session = { clipUuid: 'clip-uuid', rootUuid: rootNode.uuid, undoBaseline: { commandId: null, generation: 0 } };
        service._getSessionRootNode = jest.fn(() => rootNode);
        service._isAnimationSessionDirty = jest.fn(() => dirty);
        service._animationStates.create('clip-uuid', oldClip);
        service.setTime = jest.fn(async () => true);
        service._broadcastClipChanged = jest.fn();
        assetManager.assets.get.mockReturnValue(importedClip);

        expect(service.preserveCurrentClipAssetForChange('unrelated')).toBe(false);
        expect(service.preserveCurrentClipAssetForChange('clip-uuid')).toBe(dirty);
        const refresh = service._refreshCurrentClipAsset('clip-uuid');
        if (mode === 'editing-during-load') {
            service._isAnimationSessionDirty.mockReturnValue(true);
        }
        await refresh;
        const working = service._animationStates.get('clip-uuid').clip;
        expect(working).not.toBe(importedClip);
        expect(working.speed).toBe(mode === 'clean' ? 2.5 : 1);
        expect(working.wrapMode).toBe(mode === 'clean' ? 22 : 2);
        expect(animComp.defaultClip).toBe(oldClip);
        expect(service._broadcastClipChanged).toHaveBeenCalledTimes(mode === 'clean' ? 1 : 0);
    });

    it('reports whether an editing session is open', () => {
        const service = new AnimationService() as any;
        expect(service.hasSession).toBe(false);
        service._session = { rootUuid: 'root-uuid', rootPath: 'Root', clipUuid: 'clip-uuid' };
        expect(service.hasSession).toBe(true);
        service._disposeSession();
        expect(service.hasSession).toBe(false);
    });

    it('queryState exposes sceneDirty independently from animation dirty', async () => {
        const service = new AnimationService() as any;
        service._session = {
            rootUuid: 'root-uuid',
            rootPath: 'Root',
            clipUuid: 'clip-uuid',
            undoBaseline: { commandId: null, generation: 0 },
            globalDirtyAtEnter: false,
        };
        mockService.Undo.hasScopedDifference.mockReturnValue(true);
        mockService.Undo.hasScopedDifferenceAfterCheckpoint.mockReturnValue(true);
        mockService.Undo.hasDifferenceOutsideScope.mockReturnValue(false);

        let state = await service.queryState();
        expect(state.dirty).toBe(true);
        expect(state.sceneDirty).toBe(false);

        mockService.Undo.hasScopedDifference.mockReturnValue(false);
        mockService.Undo.hasScopedDifferenceAfterCheckpoint.mockReturnValue(false);
        mockService.Undo.hasDifferenceOutsideScope.mockReturnValue(true);

        state = await service.queryState();
        expect(state.dirty).toBe(false);
        expect(state.sceneDirty).toBe(true);
        expect(mockService.Undo.hasDifferenceOutsideScope).toHaveBeenCalledWith(
            service._session.undoBaseline,
            { assetUuid: 'clip-uuid', editorType: 'animation', mode: 'animation' },
        );
    });

    beforeEach(() => {
        jest.clearAllMocks();
        const { assetManager } = require('cc');
        assetManager.assets.get.mockReset();
        assetManager.loadAny.mockReset();
        mockAnimationRequest.mockReset();
        saveAnimationServiceClipMock.mockResolvedValue(true);
    });

    function createRecoverySession() {
        const { Animation, AnimationClip, assetManager } = require('cc');
        const service = new AnimationService();
        const clip = Object.assign(new AnimationClip(), { name: 'Walk', speed: 3, events: [] });
        const source = Object.assign(new AnimationClip(), { _uuid: 'old', name: 'Walk', speed: 1, events: [] });
        const other = Object.assign(new AnimationClip(), { _uuid: 'other', name: 'Idle' });
        const component = Object.assign(new Animation(), { uuid: 'component', clips: [source, other], defaultClip: source });
        const root = { getComponent: (type: unknown) => type === Animation ? component : null };
        service._session = { clipUuid: 'old', rootUuid: 'root', undoBaseline: { generation: 0 } };
        service._getSessionRootNode = () => root;
        service._isAnimationSessionDirty = jest.fn(() => true);
        service._animationStates.create('old', clip);
        service._broadcastStateChanged = jest.fn();
        service._broadcastClipChanged = jest.fn();
        service.setTime = jest.fn();
        service._stopCurrent = jest.fn();
        return { service, clip, source, other, component, assetManager };
    }

    it('preserves edits after a deletion notification until explicitly discarded', async () => {
        const { service, clip } = createRecoverySession();
        service.onAssetDeleted('old');
        expect(service._broadcastStateChanged).toHaveBeenCalledTimes(1);
        expect(await service.queryState()).toMatchObject({ active: true, dirty: true, missingClipSource: true });
        await expect(service.exit({})).rejects.toThrow('explicitly discard');
        await expect(service.changeEditClip({ clipUuid: 'other' })).rejects.toThrow('Recover or discard');
        expect(service._animationStates.get('old').clip).toBe(clip);
        await service.exit({ save: false });
        expect((await service.queryState()).active).toBe(false);
    });

    it('switches only the recovered binding after import succeeds', async () => {
        const { service, source, component, other, assetManager } = createRecoverySession();
        const recovered = Object.assign(new (require('cc').AnimationClip)(), { _uuid: 'new', name: 'Copy' });
        service.onAssetDeleted('other');
        expect((await service.queryState()).missingClipSource).toBeUndefined();
        service.onAssetDeleted('old');
        mockAnimationRequest.mockResolvedValueOnce(null);
        await expect(service.save()).rejects.toThrow('asset not found');
        expect(mockAnimationRequest).toHaveBeenCalledWith('assetManager', 'queryAssetInfo', ['old']);
        expect(saveAnimationServiceClipMock).not.toHaveBeenCalled();
        const recoverTo = '/project/assets/Copy.anim';
        mockAnimationRequest.mockRejectedValueOnce(new Error('occupied'));
        await expect(service.save({ recoverTo })).rejects.toThrow('occupied');
        expect(component.defaultClip).toBe(source);
        expect((await service.queryState()).missingClipSource).toBe(true);
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'new' });
        assetManager.assets.get.mockReturnValue(recovered);
        (EditorExtends.serialize as jest.Mock).mockReturnValueOnce('edited clip');
        await expect(service.save({ recoverTo })).resolves.toBe(true);
        expect(mockAnimationRequest).toHaveBeenLastCalledWith('assetManager', 'createAsset', [{
            target: recoverTo, content: 'edited clip', overwrite: false,
        }]);
        expect(component.clips).toEqual([recovered, other]);
        expect(component.defaultClip).toBe(recovered);
        expect((await service.queryState()).clipUuid).toBe('new');
        expect((await service.queryState()).missingClipSource).toBeFalsy();
        expect(service._animationStates.get('new').clip).not.toBe(recovered);
        expect(service._animationStates.get('new').clip.name).toBe('Copy');
        expect(mockService.Undo.endRecording).toHaveBeenCalledWith('rebind');
    });

    it('recovers a default-only clip without appending a slot, including on rollback', async () => {
        const { service, source, component, other, assetManager } = createRecoverySession();
        component.clips = [null, other];
        let current = source;
        Object.defineProperty(component, 'defaultClip', {
            get: () => current,
            set: value => {
                current = value;
                if (value && !component.clips.includes(value)) {
                    component.clips.push(value);
                }
            },
        });
        service.onAssetDeleted('old');
        const recovered = Object.assign(new (require('cc').AnimationClip)(), { _uuid: 'new', name: 'Copy' });
        mockAnimationRequest.mockResolvedValue({ uuid: 'new' });
        assetManager.assets.get.mockReturnValue(recovered);
        mockService.Undo.endRecording.mockRejectedValueOnce(new Error('recording failed'));
        await expect(service.save({ recoverTo: 'First.anim' })).rejects.toThrow('recording failed');
        expect(component.defaultClip).toBe(source);
        expect(component.clips).toEqual([null, other]);
        await service.save({ recoverTo: 'Copy.anim' });
        expect(component.defaultClip).toBe(recovered);
        expect(component.clips).toEqual([null, other]);
    });

    it('keeps a replacement default if the binding changes while recovery is loading', async () => {
        const { service, component, other, assetManager } = createRecoverySession();
        component.clips = [other];
        service.onAssetDeleted('old');
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'new' });
        assetManager.assets.get.mockImplementationOnce(() => {
            component.defaultClip = other;
            return Object.assign(new (require('cc').AnimationClip)(), { _uuid: 'new' });
        });
        await expect(service.save({ recoverTo: 'Copy.anim' })).rejects.toThrow('binding changed');
        expect(component.defaultClip).toBe(other);
        expect(component.clips).toEqual([other]);
        expect(mockService.Undo.beginRecording).not.toHaveBeenCalled();
    });

    it('exports graph-only edits without changing the controller or discarding the session', async () => {
        const { service, source } = createRecoverySession();
        const { AnimationController } = require('cc').animation;
        const controller = Object.assign(new AnimationController(), { graphClips: [source] });
        service._getSessionRootNode = () => ({ getComponent: (type: unknown) => type === AnimationController ? controller : null });
        service.onAssetDeleted('old');
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'copy' });
        (EditorExtends.serialize as jest.Mock).mockReturnValueOnce('edited graph clip');
        await expect(service.save({ recoverTo: 'Copy.anim' })).resolves.toBe(true);
        expect(mockAnimationRequest).toHaveBeenCalledWith('assetManager', 'createAsset', [{
            target: 'Copy.anim', content: 'edited graph clip', overwrite: false,
        }]);
        expect(controller.graphClips).toEqual([source]);
        expect(mockService.Undo.beginRecording).not.toHaveBeenCalled();
        expect(await service.queryState()).toMatchObject({ clipUuid: 'old', dirty: true, missingClipSource: true });
    });

    it.each(['save', 'refresh'])('recognizes a restored source on %s without replacing working data', async mode => {
        const { service, clip } = createRecoverySession();
        service.onAssetDeleted('old');
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'old' });
        if (mode === 'refresh') {
            await service._refreshCurrentClipAsset('old');
            expect(await service.queryState()).toMatchObject({ dirty: true });
            expect((await service.queryState()).missingClipSource).toBeFalsy();
        }
        await expect(service.save()).resolves.toBe(true);
        expect(mockAnimationRequest).toHaveBeenCalledTimes(1);
        expect(mockAnimationRequest).toHaveBeenCalledWith('assetManager', 'queryAssetInfo', ['old']);
        expect(saveAnimationServiceClipMock).toHaveBeenCalledWith(expect.objectContaining({ clip }));
        expect((await service.queryState()).missingClipSource).toBeFalsy();
        await service.exit({ save: false });
    });

    it('ignores an earlier asset query when the same clip is deleted again', async () => {
        const { service } = createRecoverySession();
        service.onAssetDeleted('old');
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'old' });
        const refresh = service._refreshCurrentClipAsset('old');
        service.onAssetDeleted('old');
        await refresh;
        expect((await service.queryState()).missingClipSource).toBe(true);
        await service.exit({ save: false });
    });

    it('keeps the missing session if the restoration query fails', async () => {
        const { service } = createRecoverySession();
        service.onAssetDeleted('old');
        mockAnimationRequest.mockRejectedValueOnce(new Error('query failed'));
        await expect(service.save()).rejects.toThrow('query failed');
        expect(await service.queryState()).toMatchObject({ dirty: true, missingClipSource: true });
        expect(saveAnimationServiceClipMock).not.toHaveBeenCalled();
    });

    it('keeps the original save requests and preserves edits if deletion is reported during save', async () => {
        const { service, clip } = createRecoverySession();
        saveAnimationServiceClipMock.mockImplementationOnce(
            jest.requireActual('../scene-process/service/animation/service-save').saveAnimationServiceClip,
        );
        (EditorExtends.serialize as jest.Mock).mockReturnValueOnce('edited clip');
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'old' })
            .mockImplementationOnce(async () => {
                service.onAssetDeleted('old');
                return { uuid: 'old' };
            });
        await expect(service.save()).rejects.toThrow('deleted during save');
        expect(mockAnimationRequest.mock.calls).toEqual([
            ['assetManager', 'queryAssetInfo', ['old']],
            ['assetManager', 'saveAsset', ['old', 'edited clip']],
        ]);
        expect(await service.queryState()).toMatchObject({ dirty: true, missingClipSource: true });
        expect(service._animationStates.get('old').clip).toBe(clip);
    });

    it('reports the recovered binding even if the scene save fails', async () => {
        const { service, assetManager } = createRecoverySession();
        service.onAssetDeleted('old');
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'new' });
        assetManager.assets.get.mockReturnValue(Object.assign(new (require('cc').AnimationClip)(), { _uuid: 'new' }));
        service._saveSceneForAnimationSession = jest.fn().mockRejectedValue(new Error('scene save failed'));
        await expect(service.save({ recoverTo: 'Copy.anim', saveScene: true })).rejects.toThrow('scene save failed');
        expect(service._broadcastStateChanged).toHaveBeenLastCalledWith('change-clip', expect.objectContaining({
            clipUuid: 'new', sceneDirty: true,
        }));
    });

    it('retains a dirty clip if import fails and keeps unrelated defaults on retry', async () => {
        const { service, clip, source, component, other, assetManager } = createRecoverySession();
        component.defaultClip = other;
        service.onAssetDeleted('old');
        const recoverTo = '/project/assets/Copy.anim';
        mockAnimationRequest.mockResolvedValue({ uuid: 'new' });
        assetManager.loadAny.mockImplementationOnce((_uuid: string, done: (error: Error) => void) => done(new Error('import failed')));
        await expect(service.save({ recoverTo })).rejects.toThrow('import failed');
        expect(service._animationStates.get('old').clip).toBe(clip);
        expect(component.clips).toEqual([source, other]);

        const recovered = Object.assign(new (require('cc').AnimationClip)(), { _uuid: 'new', name: 'Copy' });
        assetManager.assets.get.mockReturnValue(recovered);
        service._saveSceneForAnimationSession = jest.fn();
        mockService.Undo.hasDifferenceOutsideScope.mockReturnValue(false);
        mockService.Undo.isDirty.mockReturnValue(false);
        await service.save({ recoverTo, saveScene: true });
        expect(component.defaultClip).toBe(other);
        expect(service._saveSceneForAnimationSession).toHaveBeenCalledWith(service._session);
        expect(service._broadcastStateChanged).toHaveBeenLastCalledWith('change-clip', await service.queryState());
    });

    it('does not enable recovery for unrelated save failures', async () => {
        const { service } = createRecoverySession();
        saveAnimationServiceClipMock.mockRejectedValueOnce(new Error('read only'));
        await expect(service.save()).rejects.toThrow('read only');
        expect((await service.queryState()).missingClipSource).toBeUndefined();
        await expect(service.save({ recoverTo: '/assets/Foo.anim' })).rejects.toThrow('Only a missing');
    });

    it('keeps normal deletion for clean clips and model sub-assets', () => {
        const { service } = createRecoverySession();
        service.exit = jest.fn().mockResolvedValue({});
        service._isAnimationSessionDirty.mockReturnValue(false);
        service.onAssetDeleted('old');
        service._session.clipUuid = 'model@walk';
        service._animationStates.create('model@walk', new (require('cc').AnimationClip)());
        service._isAnimationSessionDirty.mockReturnValue(true);
        service.onAssetDeleted('model@walk');
        expect(service.exit).toHaveBeenCalledTimes(2);
    });

    it('keeps unsaved inactive edits on reimport and ignores an obsolete restoration', async () => {
        const { service, clip, source } = createRecoverySession();
        await service.changeEditClip({ clipUuid: 'other' });
        source.speed = 9;
        await service._refreshCurrentClipAsset('old');
        expect(service._animationStates.get('old').clip).toBe(clip);
        service._broadcastStateChanged.mockClear();
        service.onAssetDeleted('old');
        mockAnimationRequest.mockResolvedValueOnce({ uuid: 'old' });
        const refresh = service._refreshCurrentClipAsset('old');
        service.onAssetDeleted('old');
        await refresh;
        expect(service._broadcastStateChanged).not.toHaveBeenCalled();
        await service.changeEditClip({ clipUuid: 'old' });
        expect(await service.queryState()).toMatchObject({ clipUuid: 'old', dirty: true, missingClipSource: true });
        expect(service._animationStates.get('old').clip.speed).toBe(3);
    });

    it('removes a clean inactive clip without exiting or touching the active clip', async () => {
        const { service } = createRecoverySession();
        service._isAnimationSessionDirty.mockReturnValue(false);
        await service.changeEditClip({ clipUuid: 'other' });
        const active = service._animationStates.get('other');
        service.onAssetDeleted('old');
        expect(service._animationStates.get('old')).toBeUndefined();
        expect(service._animationStates.get('other')).toBe(active);
        expect(await service.queryState()).toMatchObject({ active: true, clipUuid: 'other', dirty: false });
    });

    it.each(['onEditorClosed', 'onEditorDisposed'])('broadcasts a single exit for an active session on %s', hook => {
        const service = new AnimationService() as any;
        service.broadcast = jest.fn();
        service[hook]();
        expect(service.broadcast).not.toHaveBeenCalled();
        service._session = { clipUuid: 'clip-uuid' };
        const disposed = () => { throw new Error('disposed'); };
        mockService.Editor.getCurrentEditorType.mockImplementationOnce(disposed);
        mockService.Selection.query.mockImplementationOnce(disposed);
        mockService.Undo.isDirty.mockImplementationOnce(disposed);
        service[hook]();
        service.onEditorClosed();
        service.onEditorDisposed();
        expect(service.hasSession).toBe(false);
        expect(service.broadcast).toHaveBeenCalledTimes(1);
        expect(service.broadcast).toHaveBeenCalledWith('animation:state-changed', {
            reason: 'exit',
            state: expect.objectContaining({ active: false, selection: [], sceneDirty: false, editorType: 'unknown' }),
        });
    });

    it('saving a clip copy preserves the source session dirty state', async () => {
        const { AnimationClip } = require('cc');
        const service = new AnimationService() as any;
        const clip = new AnimationClip();
        clip.events = [];
        const undoBaseline = { commandId: 'source-change', generation: 7 };
        const session = {
            clipUuid: 'clip-uuid',
            rootUuid: 'root-uuid',
            rootPath: 'Canvas/AnimatedRoot',
            undoBaseline,
            globalDirtyAtEnter: false,
        };
        service._session = session;
        service._getSessionRootNode = jest.fn(() => ({ getComponent: jest.fn(() => null) }));
        service._getAnimationState = jest.fn(async () => ({ clip }));

        await expect(service.save({ target: '/project/assets/anims/RunCopy.anim' })).resolves.toBe(true);

        expect(saveAnimationServiceClipMock).toHaveBeenCalledWith(expect.objectContaining({
            session,
            clip,
            target: '/project/assets/anims/RunCopy.anim',
        }));
        expect(mockService.Undo.markSaved).not.toHaveBeenCalled();
        expect(mockService.Undo.createCheckpoint).not.toHaveBeenCalled();
        expect(session.undoBaseline).toBe(undoBaseline);
    });

    it('treats undoing a saved checkpoint command as animation dirty without changing discard scope detection', () => {
        const service = new AnimationService() as any;
        const session = {
            clipUuid: 'clip-uuid',
            undoBaseline: {
                commandId: 'saved-animation-command',
                generation: 0,
                includeCheckpointCommand: true,
            },
        };
        mockService.Undo.hasScopedDifference.mockReturnValue(true);
        mockService.Undo.hasScopedDifferenceAfterCheckpoint.mockReturnValue(false);

        expect(service._isAnimationSessionDirty(session)).toBe(true);
        expect(mockService.Undo.hasScopedDifference).toHaveBeenCalledWith(
            session.undoBaseline,
            { assetUuid: 'clip-uuid', editorType: 'animation', mode: 'animation' },
        );
        expect(mockService.Undo.hasScopedDifferenceAfterCheckpoint).not.toHaveBeenCalled();
    });

    it('matches current clip queries with normalized root paths', () => {
        const session = {
            rootUuid: 'root-uuid',
            rootPath: 'Canvas/AnimatedRoot',
            clipUuid: 'clip-uuid',
        };

        expect(isCurrentAnimationSessionClipQuery(session, {
            rootPath: '/Canvas/AnimatedRoot/',
            clipUuid: 'clip-uuid',
        }, 'clip-uuid', true)).toBe(true);
    });


    it.each([
        ['the animation root is renamed', 'Canvas/OldRoot', 'Canvas/RenamedRoot'],
        ['the animation root is moved', 'Canvas/AnimatedRoot', 'UI/AnimatedRoot'],
        ['an ancestor is renamed', 'Canvas/OldGroup/AnimatedRoot', 'Canvas/RenamedGroup/AnimatedRoot'],
    ])('refreshes the session root path after %s', async (_scenario, oldPath, currentPath) => {
        const service = new AnimationService() as any;
        const rootNode = { uuid: 'root-uuid', name: 'AnimatedRoot', children: [] };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: oldPath,
            clipUuid: 'clip-uuid',
            undoBaseline: { commandId: null, generation: 0 },
            restoreSelectionOnExit: true,
        };
        (globalThis as any).EditorExtends.Node.getNode.mockReturnValueOnce(rootNode);
        (globalThis as any).EditorExtends.Node.getNodePath.mockReturnValueOnce(currentPath);

        const state = await service.queryState();

        expect(state.rootPath).toBe(currentPath);
        expect(service._session.rootPath).toBe(currentPath);
    });

    it('keeps the last valid session root path while the path index is temporarily unavailable', async () => {
        const service = new AnimationService() as any;
        const rootNode = { uuid: 'root-uuid', name: 'AnimatedRoot', children: [] };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/AnimatedRoot',
            clipUuid: 'clip-uuid',
            undoBaseline: { commandId: null, generation: 0 },
            restoreSelectionOnExit: true,
        };
        (globalThis as any).EditorExtends.Node.getNode.mockReturnValueOnce(rootNode);
        (globalThis as any).EditorExtends.Node.getNodePath.mockReturnValueOnce('');

        const state = await service.queryState();

        expect(state.rootPath).toBe('Canvas/AnimatedRoot');
        expect(service._session.rootPath).toBe('Canvas/AnimatedRoot');
    });

    it('keeps the last valid session root path while the root UUID index is temporarily unavailable', async () => {
        const service = new AnimationService() as any;
        service._session = {
            rootUuid: 'root-uuid',
            rootPath: 'Canvas/AnimatedRoot',
            clipUuid: 'clip-uuid',
            undoBaseline: { commandId: null, generation: 0 },
            restoreSelectionOnExit: true,
        };
        (globalThis as any).EditorExtends.Node.getNode.mockReturnValueOnce(null);

        const state = await service.queryState();

        expect(state.rootPath).toBe('Canvas/AnimatedRoot');
        expect(service._session.rootPath).toBe('Canvas/AnimatedRoot');
        expect((globalThis as any).EditorExtends.Node.getNodePath).not.toHaveBeenCalled();
    });

    it('does not clear the cached root path when resolving the session root during path reindexing', () => {
        const service = new AnimationService() as any;
        const rootNode = { uuid: 'root-uuid', name: 'AnimatedRoot', children: [] };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/AnimatedRoot',
            clipUuid: 'clip-uuid',
        };
        (globalThis as any).EditorExtends.Node.getNode.mockReturnValueOnce(rootNode);
        (globalThis as any).EditorExtends.Node.getNodePath.mockReturnValueOnce('');

        expect(service._getSessionRootNode()).toBe(rootNode);
        expect(service._session.rootPath).toBe('Canvas/AnimatedRoot');
    });

    it('uses the current in-memory clip state when queryClip receives the refreshed root path', async () => {
        const { AnimationClip } = require('cc');
        const service = new AnimationService() as any;
        const clip = new AnimationClip();
        clip._uuid = 'clip-uuid';
        clip.name = 'Current';
        const state = { clip, current: 0.75 };
        const rootNode = {
            uuid: 'root-uuid',
            name: 'AnimatedRoot',
            children: [],
            components: [],
            getComponent: jest.fn(() => null),
        };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/OldGroup/AnimatedRoot',
            clipUuid: clip._uuid,
        };
        service._animationStates.get = jest.fn(() => state);
        service._resolveClipForQuery = jest.fn(() => {
            throw new Error('queryClip fell back to resolving a stale root path');
        });

        const editorNode = (globalThis as any).EditorExtends.Node;
        editorNode.getNode.mockImplementation(() => rootNode);
        editorNode.getNodePath.mockReturnValue('Canvas/RenamedGroup/AnimatedRoot');
        try {
            const dump = await service.queryClip({
                rootPath: 'Canvas/RenamedGroup/AnimatedRoot',
                clipUuid: clip._uuid,
            });

            expect(dump.time).toBe(0.75);
            expect(service._session.rootPath).toBe('Canvas/RenamedGroup/AnimatedRoot');
            expect(service._animationStates.get).toHaveBeenCalledWith(clip._uuid);
            expect(service._resolveClipForQuery).not.toHaveBeenCalled();
        } finally {
            editorNode.getNode.mockReset();
            editorNode.getNodePath.mockReset().mockReturnValue('Canvas/AnimatedRoot');
        }
    });

    it('broadcasts the refreshed root path after the animation root path changes', () => {
        const service = new AnimationService() as any;
        const rootNode = { uuid: 'root-uuid', name: 'AnimatedRoot', children: [] };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/AnimatedRoot',
            clipUuid: 'clip-uuid',
        };
        service._curEditTime = 0.5;
        service._playState = 'stop';
        service.broadcast = jest.fn();
        (globalThis as any).EditorExtends.Node.getNode.mockReturnValueOnce(rootNode);
        (globalThis as any).EditorExtends.Node.getNodePath.mockReturnValueOnce('UI/AnimatedRoot');

        service._broadcastTimeChanged('set-time');

        expect(service.broadcast).toHaveBeenCalledWith('animation:time-changed', {
            reason: 'set-time',
            rootUuid: rootNode.uuid,
            rootPath: 'UI/AnimatedRoot',
            clipUuid: 'clip-uuid',
            time: 0.5,
            playState: 'stop',
        });
    });

    it('broadcasts clip changes with the refreshed root path', () => {
        const service = new AnimationService() as any;
        const rootNode = { uuid: 'root-uuid', name: 'AnimatedRoot', children: [] };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/AnimatedRoot',
            clipUuid: 'clip-uuid',
        };
        service.broadcast = jest.fn();
        (globalThis as any).EditorExtends.Node.getNode.mockReturnValueOnce(rootNode);
        (globalThis as any).EditorExtends.Node.getNodePath.mockReturnValueOnce('UI/AnimatedRoot');

        service._broadcastClipChanged('operation');

        expect(service.broadcast).toHaveBeenCalledWith('animation:clip-changed', {
            reason: 'operation',
            rootUuid: rootNode.uuid,
            rootPath: 'UI/AnimatedRoot',
            clipUuid: 'clip-uuid',
        });
    });

    it('frame query rejects a later same-name sibling and accepts it after it becomes first', () => {
        const first = { uuid: 'enemy-a', name: 'Enemy', children: [] };
        const second = { uuid: 'enemy-b', name: 'Enemy', children: [] };
        const rootNode = {
            uuid: 'root-uuid',
            name: 'Root',
            children: [first, second],
            getChildByPath: jest.fn(() => first),
        };
        const session = { rootUuid: rootNode.uuid, rootPath: 'Root' };
        const getNode = (globalThis as any).EditorExtends.Node.getNode;
        getNode.mockImplementation((uuid: string) => (
            uuid === rootNode.uuid ? rootNode : null
        ));
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            expect(() => resolveAnimationFrameQueryNode({
                nodeUuid: second.uuid,
                propKey: 'position',
                frame: 0,
            }, session)).toThrow('not bound by the current animation hierarchy');

            rootNode.children = [second];
            rootNode.getChildByPath.mockReturnValue(second);
            expect(resolveAnimationFrameQueryNode({
                nodeUuid: second.uuid,
                propKey: 'position',
                frame: 0,
            }, session)).toBe(second);
        } finally {
            warn.mockRestore();
            getNode.mockReset();
        }
    });

    it('applyOperations rejects a later same-name sibling before mutating the clip', async () => {
        const service = new AnimationService() as any;
        const first = { uuid: 'enemy-a', name: 'Enemy', children: [] };
        const second = { uuid: 'enemy-b', name: 'Enemy', children: [] };
        const rootNode = {
            uuid: 'root-uuid',
            name: 'Root',
            components: [],
            children: [first, second],
            getChildByPath: jest.fn(() => first),
            getComponent: jest.fn(() => null),
        };
        const clip = {
            _uuid: 'clip-uuid',
            _tracks: [],
            sample: 30,
            duration: 0,
            speed: 1,
            wrapMode: 1,
            events: [],
        };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: 'Root',
            clipUuid: clip._uuid,
        };
        service._getSessionRootNode = jest.fn(() => rootNode);
        service._getAnimationState = jest.fn(async () => ({ clip }));
        service._animationStates.reset = jest.fn();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            await expect(service.applyOperations({
                operations: [{
                    type: 'createPropertyKey',
                    clipUuid: clip._uuid,
                    nodeUuid: second.uuid,
                    propKey: 'position',
                    frame: 0,
                    value: { x: 1, y: 2, z: 3 },
                }],
                recordUndo: false,
            })).resolves.toEqual({
                state: 'failure',
                result: false,
                reason: expect.stringContaining(second.uuid),
            });
            expect(service._animationStates.reset).not.toHaveBeenCalled();
            expect(clip._tracks).toHaveLength(0);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining(second.uuid));
        } finally {
            warn.mockRestore();
        }
    });

    it('applyOperations restores earlier changes when a later property target is rejected', async () => {
        const service = new AnimationService() as any;
        const first = { uuid: 'enemy-a', name: 'Enemy', children: [] };
        const second = { uuid: 'enemy-b', name: 'Enemy', children: [] };
        const rootNode = {
            uuid: 'root-uuid',
            name: 'Root',
            components: [],
            children: [first, second],
            getChildByPath: jest.fn(() => first),
            getComponent: jest.fn(() => null),
        };
        const clip = {
            _uuid: 'clip-uuid',
            _tracks: [],
            sample: 30,
            duration: 0,
            speed: 1,
            wrapMode: 1,
            events: [],
        };
        service._session = {
            rootUuid: rootNode.uuid,
            rootPath: 'Root',
            clipUuid: clip._uuid,
        };
        service._getSessionRootNode = jest.fn(() => rootNode);
        service._getAnimationState = jest.fn(async () => ({ clip }));
        service._animationStates.reset = jest.fn(async () => undefined);
        service._restoreFailedOperationSnapshot = jest.fn(async () => undefined);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            await expect(service.applyOperations({
                operations: [
                    { type: 'changeSample', clipUuid: clip._uuid, sample: 60 },
                    {
                        type: 'createPropertyKey',
                        clipUuid: clip._uuid,
                        nodeUuid: second.uuid,
                        propKey: 'position',
                        frame: 0,
                        value: { x: 1, y: 2, z: 3 },
                    },
                ],
                recordUndo: false,
            })).resolves.toEqual({
                state: 'failure',
                result: false,
                reason: expect.stringContaining(second.uuid),
            });
            expect(service._animationStates.reset).toHaveBeenCalledTimes(1);
            expect(service._restoreFailedOperationSnapshot).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('prefers nodePath over a stale nodeUuid and supports nodeUuid-only frame queries', () => {
        const pathNode = { uuid: 'path-node', name: 'Body', children: [] };
        const uuidNode = { uuid: 'legacy-node', name: 'Legacy', children: [] };
        const rootNode = {
            uuid: 'root-uuid',
            name: 'AnimatedRoot',
            children: [pathNode, uuidNode],
            getChildByPath: jest.fn((path: string) => (
                path === 'Body' ? pathNode : path === 'Legacy' ? uuidNode : null
            )),
        };
        const session = { rootUuid: rootNode.uuid, rootPath: 'Canvas/AnimatedRoot' };
        const nodeManager = (globalThis as any).EditorExtends.Node;
        nodeManager.getNode.mockImplementation((uuid: string) => uuid === rootNode.uuid ? rootNode : null);
        nodeManager.getNodeByPath.mockImplementation((path: string) => (
            path === 'Canvas/AnimatedRoot/Body' ? pathNode : null
        ));

        try {
            expect(resolveAnimationFrameQueryNode({
                nodePath: 'Canvas/AnimatedRoot/Body',
                nodeUuid: uuidNode.uuid,
                propKey: 'position',
                frame: 0,
            }, session)).toBe(pathNode);
            expect(resolveAnimationFrameQueryNode({
                nodeUuid: uuidNode.uuid,
                propKey: 'position',
                frame: 0,
            }, session)).toBe(uuidNode);
            expect(resolveAnimationFrameQueryNode({
                nodePath: 'Canvas/AnimatedRoot/Missing',
                nodeUuid: uuidNode.uuid,
                propKey: 'position',
                frame: 0,
            }, session)).toBe(uuidNode);
        } finally {
            nodeManager.getNode.mockReset();
            nodeManager.getNodeByPath.mockReset();
        }
    });

    it('samples a private working clip at time zero', async () => {
        const { Animation } = require('cc');
        const service = new AnimationService() as any;
        const clip = { _uuid: 'clip-uuid', name: 'Idle' };
        const animComp = new Animation();
        animComp.clips = [clip];
        animComp.defaultClip = clip;
        const rootNode = {
            uuid: 'root-uuid',
            name: 'AnimatedRoot',
            components: [animComp],
            children: [],
            getComponent: jest.fn((ctor) => ctor === Animation ? animComp : null),
        };
        (globalThis as any).EditorExtends.Node.getNodeByPath.mockReturnValueOnce(rootNode);
        service._getSessionRootNode = () => rootNode;
        service.broadcast = jest.fn();
        service.setTime = jest.fn(async () => true);
        service.queryState = jest.fn(async () => ({
            active: true,
            editorType: 'scene',
            mode: 'animation',
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/AnimatedRoot',
            clipUuid: clip._uuid,
            time: 0,
            playState: 'stop',
            selection: [],
            restoreSelectionOnExit: true,
        }));

        await service.enter({ rootPath: 'Canvas/AnimatedRoot' });
        const working = service._animationStates.get(clip._uuid).clip;
        expect(working).not.toBe(clip);
        expect(working.name).toBe(clip.name);
        expect(working._uuid).toBeUndefined();
        expect(animComp.defaultClip).toBe(clip);
        expect(service.setTime).toHaveBeenCalledWith({ time: 0 });
    });

    it('does not resolve or rebind non-current clips from play controls', async () => {
        const service = new AnimationService() as any;
        service._session = { clipUuid: 'current-clip' };
        service._getAnimationState = jest.fn();

        await expect(service.changePlayState({ operate: 'play', clipUuid: 'other-clip' })).rejects.toThrow(
            "current edit clip: 'current-clip' but you want to operate: 'other-clip'",
        );
        expect(service._getAnimationState).not.toHaveBeenCalled();
    });

    it('does not recover clip bindings while resolving animation state', async () => {
        const { Animation, assetManager } = require('cc');
        const service = new AnimationService() as any;
        const animComp = new Animation();
        animComp.clips = [];
        animComp.defaultClip = null;
        const rootNode = {
            uuid: 'root-uuid',
            getComponent: jest.fn((ctor) => ctor === Animation ? animComp : null),
        };

        service._session = { clipUuid: 'clip-uuid', rootUuid: 'root-uuid', rootPath: 'Canvas/AnimatedRoot' };
        service._getSessionRootNode = jest.fn(() => rootNode);

        await expect(service._getAnimationState('clip-uuid')).rejects.toThrow('Animation clip is not open');

        expect(assetManager.loadAny).not.toHaveBeenCalled();
    });

    it('does not bind the working clip back on save or suppress a subsequent external refresh', async () => {
        const { service, component, assetManager, clip } = createRecoverySession();
        const { AnimationClip } = require('cc');
        const imported = Object.assign(new AnimationClip(), { _uuid: 'old', name: 'Walk', speed: 5 });
        service._isAnimationSessionDirty.mockReturnValue(false);
        saveAnimationServiceClipMock.mockImplementationOnce(async () => {
            component.clips[0] = component.defaultClip = imported;
            expect(service.preserveCurrentClipAssetForChange('old')).toBe(true);
            await service._refreshCurrentClipAsset('old');
            expect(service._animationStates.get('old').clip).toBe(clip);
            return true;
        });
        await service.save();
        expect(component.defaultClip).toBe(imported);
        expect(service.preserveCurrentClipAssetForChange('old')).toBe(false);
        assetManager.assets.get.mockReturnValue(imported);
        await service._refreshCurrentClipAsset('old');
        expect(service._animationStates.get('old').clip).not.toBe(imported);
        expect(service._animationStates.get('old').clip.speed).toBe(5);
    });

    it('does not mark later edits saved when the working state changes during save', async () => {
        const { service, clip } = createRecoverySession();
        const baseline = service._session.undoBaseline;
        saveAnimationServiceClipMock.mockImplementationOnce(async () => {
            clip.speed = 4;
            service._animationStates.reset('old');
            service._animationStates.create('old', clip);
            return true;
        });
        await expect(service.save()).rejects.toThrow('session changed');
        expect(service._session.undoBaseline).toBe(baseline);
        expect(service._animationStates.get('old').clip.speed).toBe(4);
    });

    it('keeps a running animation state playing after frame value query', async () => {
        const service = new AnimationService() as any;
        const rootNode = {
            uuid: 'root-uuid',
            position: { x: 4, y: 5, z: 6 },
            components: [],
        };
        let current = 0.4;
        let isPaused = false;
        const state = {
            clip: { sample: 30 },
            weight: 0,
            get current() {
                return current;
            },
            get isPlaying() {
                return true;
            },
            get isPaused() {
                return isPaused;
            },
            setTime: jest.fn((time: number) => {
                current = time;
            }),
            pause: jest.fn(() => {
                isPaused = true;
            }),
            resume: jest.fn(() => {
                isPaused = false;
            }),
            sample: jest.fn(() => {
                rootNode.position = current === 0.5 ? { x: 10, y: 11, z: 12 } : { x: 4, y: 5, z: 6 };
            }),
        };
        (globalThis as any).EditorExtends.Node.getNode
            .mockReturnValueOnce(rootNode)
            .mockReturnValueOnce(rootNode);
        (globalThis as any).EditorExtends.Node.getNodePath.mockReturnValueOnce('UI/AnimatedRoot');
        service._session = {
            clipUuid: 'clip-uuid',
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/AnimatedRoot',
        };
        service._curEditTime = 0.4;
        service._getAnimationState = jest.fn(async () => state);

        const value = await service.queryPropertyValueAtFrame({
            clipUuid: 'clip-uuid',
            nodePath: 'UI/AnimatedRoot',
            propKey: 'position',
            frame: 15,
        });

        expect(value).toEqual({ x: 10, y: 11, z: 12 });
        expect(service._session.rootPath).toBe('UI/AnimatedRoot');
        expect(state.pause).toHaveBeenCalled();
        expect(state.resume).toHaveBeenCalled();
        expect(state.current).toBe(0.4);
        expect(state.isPaused).toBe(false);
        expect(service._curEditTime).toBe(0.4);
    });

    it('keeps edit time unchanged when sampling reverse clips', async () => {
        const service = new AnimationService() as any;
        const state = {
            clip: { wrapMode: 1 },
            duration: 1,
            weight: 0,
            isPaused: false,
            setTime: jest.fn(),
            pause: jest.fn(function (this: { isPaused: boolean }) {
                this.isPaused = true;
            }),
            sample: jest.fn(),
        };
        service._session = { clipUuid: 'clip-uuid' };
        service._getAnimationState = jest.fn(async () => state);
        service._broadcastTimeChanged = jest.fn();

        await service.setTime({ time: 0.25 });

        expect(state.setTime).toHaveBeenCalledWith(0.75);
        expect(service._curEditTime).toBe(0.25);
    });

    it('uses the active session clip for root info on the current animation root', async () => {
        const { Animation } = require('cc');
        const service = new AnimationService() as any;
        const defaultClip = { _uuid: 'default-clip', name: 'Default' };
        const currentClip = { _uuid: 'current-clip', name: 'Current' };
        const animComp = new Animation();
        animComp.clips = [defaultClip, currentClip];
        animComp.defaultClip = defaultClip;
        const rootNode = {
            uuid: 'root-uuid',
            getComponent: jest.fn((ctor) => ctor === Animation ? animComp : null),
        };
        service._session = {
            clipUuid: 'current-clip',
            rootUuid: rootNode.uuid,
            rootPath: 'Canvas/AnimatedRoot',
        };
        service._resolveRootNode = jest.fn(() => rootNode);
        service.queryClip = jest.fn(async (options: { clipUuid: string }) => ({ uuid: options.clipUuid }));
        service.queryTime = jest.fn(async (options: { clipUuid: string }) => options.clipUuid === 'current-clip' ? 0.5 : 0.25);
        mockService.Node.queryNodeTree.mockResolvedValue({ name: 'AnimatedRoot' });

        const info = await service.queryRootInfo({ rootPath: 'Canvas/AnimatedRoot' });

        expect(info.defaultClip).toBe('default-clip');
        expect(info.clipDump).toEqual({ uuid: 'current-clip' });
        expect(info.time).toBe(0.5);
        expect(service.queryClip).toHaveBeenCalledWith({ rootUuid: rootNode.uuid, clipUuid: 'current-clip' });
        expect(service.queryTime).toHaveBeenCalledWith({ clipUuid: 'current-clip' });
    });

    it('reports stop play state for root info outside the active animation session', async () => {
        const { Animation } = require('cc');
        const service = new AnimationService() as any;
        const defaultClip = { _uuid: 'default-clip', name: 'Default' };
        const animComp = new Animation();
        animComp.clips = [defaultClip];
        animComp.defaultClip = defaultClip;
        const rootNode = {
            uuid: 'other-root-uuid',
            getComponent: jest.fn((ctor) => ctor === Animation ? animComp : null),
        };
        service._session = {
            clipUuid: 'current-clip',
            rootUuid: 'active-root-uuid',
            rootPath: 'Canvas/ActiveRoot',
        };
        service._playState = 'playing';
        service._resolveRootNode = jest.fn(() => rootNode);
        service.queryClip = jest.fn(async () => ({ uuid: 'default-clip' }));
        mockService.Node.queryNodeTree.mockResolvedValue({ name: 'OtherRoot' });

        const info = await service.queryRootInfo({ rootPath: 'Canvas/OtherRoot' });

        expect(info.state).toBe('stop');
    });

    it('does not report the current edit time for uncached non-current clips', async () => {
        const service = new AnimationService() as any;
        service._session = { clipUuid: 'current-clip' };
        service._curEditTime = 0.75;
        service._animationStates.get = jest.fn(() => undefined);

        await expect(service.queryTime({ clipUuid: 'other-clip' })).resolves.toBe(0);
    });

    it('recreates animation state after failed-operation snapshot restore without touching private curve flags', async () => {
        const service = new AnimationService() as any;
        const clip = {
            _uuid: 'clip-uuid',
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            events: [],
        };
        const snapshot = {
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            curves: [],
            events: [],
            embeddedPlayers: [],
            embeddedPlayerGroups: [],
            auxiliaryCurves: {},
        };
        const state = {};
        Object.defineProperty(state, '_curveLoaded', {
            set() {
                throw new Error('private curve flag should not be written');
            },
        });
        service._animationStates.get = jest.fn(() => state);
        service._animationStates.reset = jest.fn();
        service._animationStates.create = jest.fn();
        service._curEditTime = 0.5;
        service.setTime = jest.fn(async () => true);

        await expect(service._restoreFailedOperationSnapshot('clip-uuid', clip, snapshot)).resolves.toBeUndefined();

        expect(service._animationStates.reset).toHaveBeenCalledWith('clip-uuid');
        expect(service._animationStates.create).toHaveBeenCalledWith('clip-uuid', clip);
        expect(service.setTime).toHaveBeenCalledWith({ time: 0.5 });
    });

    it('destroys the current state before restoring a failed-operation snapshot', async () => {
        const service = new AnimationService() as any;
        const clip = {
            _uuid: 'clip-uuid',
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            events: [{ frame: 0.25, func: 'stale', params: [] }],
        };
        const snapshot = {
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            curves: [],
            events: [{ frame: 15, func: 'restored', params: ['ok'] }],
            embeddedPlayers: [],
            embeddedPlayerGroups: [],
            auxiliaryCurves: {},
        };
        const state = {};
        const order: string[] = [];
        service._animationStates.get = jest.fn(() => state);
        service._animationStates.reset = jest.fn(() => {
            order.push(`reset:${clip.events[0]?.func || 'none'}`);
            clip.events = [{ frame: 99, func: 'destroyed', params: [] }];
        });
        service._animationStates.create = jest.fn(() => {
            order.push(`create:${clip.events[0]?.func || 'none'}`);
        });
        service._curEditTime = 0.5;
        service.setTime = jest.fn(async () => true);

        await expect(service._restoreFailedOperationSnapshot('clip-uuid', clip, snapshot)).resolves.toBeUndefined();

        expect(order).toEqual(['reset:stale', 'create:restored']);
        expect(clip.events).toEqual([{ frame: 0.5, func: 'restored', params: ['ok'] }]);
        expect(service.setTime).toHaveBeenCalledWith({ time: 0.5 });
    });

    it('destroys the current state before restoring an undo snapshot', async () => {
        const service = new AnimationService() as any;
        const clip = {
            _uuid: 'clip-uuid',
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            events: [{ frame: 0.25, func: 'stale', params: [] }],
        };
        const snapshot = {
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            curves: [],
            events: [{ frame: 15, func: 'restored', params: ['ok'] }],
            embeddedPlayers: [],
            embeddedPlayerGroups: [],
            auxiliaryCurves: {},
        };
        const order: string[] = [];
        service._session = { clipUuid: 'clip-uuid' };
        service._getAnimationState = jest.fn(async () => ({ clip }));
        service._animationStates.reset = jest.fn(() => {
            order.push(`reset:${clip.events[0]?.func || 'none'}`);
            clip.events = [{ frame: 99, func: 'destroyed', params: [] }];
        });
        service._animationStates.create = jest.fn(() => {
            order.push(`create:${clip.events[0]?.func || 'none'}`);
        });
        service._curEditTime = 0.5;
        service.setTime = jest.fn(async () => true);
        service._broadcastClipChanged = jest.fn();

        await expect(service._restoreCurrentClipSnapshot('clip-uuid', snapshot)).resolves.toBeUndefined();

        expect(order).toEqual(['reset:stale', 'create:restored']);
        expect(clip.events).toEqual([{ frame: 0.5, func: 'restored', params: ['ok'] }]);
        expect(service.setTime).toHaveBeenCalledWith({ time: 0.5 });
        expect(service._broadcastClipChanged).toHaveBeenCalledWith('undo-redo');
    });

    it('recreates the current state when undo snapshot restore fails', async () => {
        const service = new AnimationService() as any;
        const clip = {
            _uuid: 'clip-uuid',
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            events: [],
        };
        service._session = { clipUuid: 'clip-uuid' };
        service._getAnimationState = jest.fn(async () => ({ clip }));
        service._animationStates.reset = jest.fn();
        service._animationStates.create = jest.fn();

        await expect(service._restoreCurrentClipSnapshot('clip-uuid', {
            duration: 1,
            sample: 30,
            speed: 1,
            wrapMode: 1,
            curves: [],
            events: [],
            embeddedPlayers: [{
                begin: 0,
                end: 30,
                reconciledSpeed: false,
                group: 'particle-track',
            }],
            embeddedPlayerGroups: [],
            auxiliaryCurves: {},
        })).rejects.toThrow('Failed to restore animation embedded players.');

        expect(service._animationStates.reset).toHaveBeenCalledWith('clip-uuid');
        expect(service._animationStates.create).toHaveBeenCalledWith('clip-uuid', clip);
    });

    it('returns empty clip info for animation roots without clips', async () => {
        const { Animation } = require('cc');
        const service = new AnimationService() as any;
        const animComp = new Animation();
        animComp.clips = [];
        animComp.defaultClip = null;
        const rootNode = {
            uuid: 'root-uuid',
            getComponent: jest.fn((ctor) => ctor === Animation ? animComp : null),
        };

        service._resolveRootNode = jest.fn(() => rootNode);
        service._getNodePath = jest.fn(() => 'Canvas/AnimatedRoot');
        mockService.Node.queryNodeTree.mockResolvedValue({ name: 'AnimatedRoot' });

        await expect(service.queryClips({ rootPath: 'Canvas/AnimatedRoot' })).resolves.toEqual({
            rootUuid: 'root-uuid',
            rootPath: 'Canvas/AnimatedRoot',
            clipsMenu: [],
            defaultClip: '',
        });
        await expect(service.queryRootInfo({ rootPath: 'Canvas/AnimatedRoot' })).resolves.toMatchObject({
            rootUuid: 'root-uuid',
            rootPath: 'Canvas/AnimatedRoot',
            clipsMenu: [],
            defaultClip: '',
            clipDump: null,
            time: 0,
        });
    });

    it('returns root tree info for nodes without animation components', async () => {
        const { Animation } = require('cc');
        const service = new AnimationService() as any;
        const rootNode = {
            uuid: 'root-uuid',
            getComponent: jest.fn((ctor) => ctor === Animation ? null : null),
        };

        service._resolveRootNode = jest.fn(() => rootNode);
        mockService.Node.queryNodeTree.mockResolvedValue({ name: 'AnimatedRoot' });

        await expect(service.queryRootInfo({ rootPath: 'Canvas/AnimatedRoot' })).resolves.toEqual({
            rootUuid: 'root-uuid',
            rootPath: 'Canvas/AnimatedRoot',
            clipsMenu: [],
            defaultClip: '',
            nodeTreeDump: { name: 'AnimatedRoot' },
            clipDump: null,
            time: 0,
            state: 'stop',
            useBakedAnimation: false,
        });
        expect(mockService.Node.queryNodeTree).toHaveBeenCalledWith({ path: 'Canvas/AnimatedRoot' });
    });
});
