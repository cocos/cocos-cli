const mockRequest = jest.fn();
let mockPrefabService: PrefabService | undefined;
const mockAsset = { _uuid: 'prefab', data: { __editorExtras__: { tscene: { sourceDigest: 'opened' } } } };
const activeOverride = () => ({ targetInfo: { localID: ['child'] }, propertyPath: ['_active'], value: false });
const mockNode = {
    uuid: 'n', isValid: true, components: [], children: [{ uuid: 'child', name: 'Original', components: [], children: [], _active: false }],
    _prefab: {
        fileId: 'root', asset: mockAsset,
        instance: {
            fileId: 'instance', propertyOverrides: [activeOverride()], removedComponents: [{ localID: ['component'] }],
            mountedChildren: [], mountedComponents: [],
        },
    },
};
const mockScene = { _prefab: { targetOverrides: [] as unknown[] } };
const mockEditor = {
    reloadForSession: jest.fn(),
    checksImplicitSaves: true, getRootNode: () => mockScene, hasOpen: async () => false,
    getEditorSession: () => ({ uuid: 'scene', generation: 0 }),
};
const mockCache = jest.fn();
const mockInstantiate = jest.fn();
const mockEvents = jest.fn();
const previousEditor = (global as any).EditorExtends;
(global as any).EditorExtends = {
    Node: {
        getNode: () => mockNode, getNodeByPathOrThrow: () => mockNode,
        getNodePath: () => 'Hero', getNodeUuidByPathOrThrow: () => 'n',
    },
    serialize: () => 'before',
};
jest.mock('cc', () => ({
    assetManager: { assets: { get: mockCache } }, Prefab: { _utils: {} }, Component: class {}, Node: class {},
    ValueType: class {}, CCClass: { Attr: {} }, instantiate: mockInstantiate,
}));
jest.mock('../scene-process/rpc', () => ({ Rpc: { getInstance: () => ({ request: mockRequest }) } }));
jest.mock('../scene-process/service/core', () => ({
    Service: { Editor: mockEditor, Prefab: {} },
    queryRegisteredService: (name: string) => name === 'Prefab' ? mockPrefabService : name === 'Editor' ? mockEditor : undefined,
    register: () => () => undefined, BaseService: class {}, ServiceEvents: { emit: mockEvents },
}));
jest.mock('../scene-process/service/node/node-utils', () => ({
    isPartOfNode: (node: any, root: any) => node === root || root.children.includes(node),
}));
jest.mock('../scene-process/service/scene/utils', () => ({ sceneUtils: { generateNodeDump: (node: any) => node } }));
jest.mock('../scene-process/service/editors', () => ({ SceneEditor: class {}, PrefabEditor: class {} }));
jest.mock('../scene-process/service/baking/lightfx/scene-operation', () => ({ lightFXSceneOperation: {} }));
jest.mock('../scene-process/service/prefab/prefab-editor-utils', () => ({}));
jest.mock('../scene-process/service/dump', () => ({}));
jest.mock('../scene-process/service/undo/commands/node-structure-command-utils', () => ({
    captureNodeStructureSnapshot: (node: any) => structuredClone(node),
    createNodeCommandMeta: () => ({ id: 'apply', label: 'Apply', scope: {} }),
    ...jest.requireActual('../scene-process/service/undo/commands/command-utils-shared'),
}));
jest.mock('../scene-process/service/undo/commands/prefab-command-utils', () => ({
    replacePrefabNodeSnapshot: jest.fn(async () => ({ success: true })),
}));
import { ReloadResult } from '../common';
import { canvasRevision, runtimeIdOf } from '../scene-process/service/core/canvas-revision';
import { Service } from '../scene-process/service/core';
import { EditorService } from '../scene-process/service/editor';
import { PrefabService } from '../scene-process/service/prefab';
import { nodeOperation } from '../scene-process/service/prefab/node';
import { componentOperation } from '../scene-process/service/prefab/component';
import { prefabUtils } from '../scene-process/service/prefab/utils';
import { PrefabApplyCommand } from '../scene-process/service/undo/commands/prefab-apply-command';
import { SceneUndoManager } from '../scene-process/service/undo/scene-undo-manager';
import { TsceneSaveConflictError } from '../../tscene/errors';
import { assertPrefabTargetFresh } from '../scene-process/service/source-digest';

describe('text prefab writes', () => {
    const source = 'db://assets/Hero.tprefab';
    const info = { source, file: source, url: source, uuid: 'prefab' };
    const saved = jest.fn();
    const created = jest.fn();
    let disk = '';
    let undo: SceneUndoManager;
    let beforeWrite: () => void | Promise<void>;
    let staged: typeof mockNode;
    function withComponent() {
        const components: any[] = [];
        const root = { _prefab: {}, components, _components: components };
        components.push({ node: root, _instantiate: () => ({ cloned: true }), _destroyImmediate: jest.fn() });
        return root;
    }
    beforeEach(() => {
        jest.clearAllMocks();
        disk = 'external';
        undo = new SceneUndoManager();
        Object.assign(Service, { Undo: undo });
        mockCache.mockReset();
        mockInstantiate.mockImplementation(withComponent);
        beforeWrite = () => {};
        mockNode.children.splice(1);
        mockNode.components.length = 0;
        mockNode._prefab.instance.mountedChildren = [];
        mockNode._prefab.instance.mountedComponents = [];
        mockNode.children[0].name = 'Original';
        mockNode._prefab.asset = mockAsset;
        mockNode._prefab.instance.propertyOverrides = [activeOverride()];
        mockNode._prefab.instance.removedComponents = [{ localID: ['component'] }];
        mockScene._prefab.targetOverrides = [{
            source: mockNode, target: mockNode, targetInfo: { localID: ['child'] }, propertyPath: ['nodeRef'],
        }];
        mockEditor.checksImplicitSaves = true;
        mockAsset.data.__editorExtras__.tscene.sourceDigest = 'opened';
        nodeOperation.assetToNodesMap.clear();
        nodeOperation.assetToNodesMap.set('prefab', [mockNode as any]);
        mockRequest.mockImplementation(async (_, method, args) => {
            if (method === 'queryAssetInfo') return info;
            if (method === 'readTextPrefabSource') {
                if (args[1] !== disk) throw new TsceneSaveConflictError(source, 'opened');
                return 'source-' + disk;
            }
            if (method === 'queryTextSourceDigest') return disk;
            if (method === 'resolveCreateTarget') return { targetUrl: source, exists: !!disk };
            if (method === 'saveAsset' || method === 'createAsset') await beforeWrite();
            if (method === 'saveAsset') {
                saved(...args);
                if (args[2] && args[2].expectedDigest !== disk) throw new TsceneSaveConflictError(source, 'opened');
                disk += '+';
                return { sourceDigest: disk };
            }
            if (method === 'createAsset') {
                created(...args);
                const opts = args[0];
                if (opts?.expectedDigest && opts.expectedDigest !== disk) throw new TsceneSaveConflictError(source, 'opened');
                disk += '+';
                return { uuid: 'prefab', sourceDigest: disk };
            }
        });
        jest.spyOn(prefabUtils, 'generatePrefabDataFromNode').mockImplementation((node, prepare) => {
            if (prepare) {
                staged = structuredClone(node) as unknown as typeof mockNode;
                prepare(staged as any);
            }
            return { prefabData: 'after', clearedReference: undefined as any };
        });
        jest.spyOn(prefabUtils, 'getTarget').mockImplementation(([id], root) =>
            id === 'child' ? root.children[0] : root.components[0]);
        jest.spyOn(prefabUtils, 'getPrefabAssetNodeInstance').mockImplementation(() => withComponent() as any);
        jest.spyOn(nodeOperation, 'applyMountedChildren');
        jest.spyOn(nodeOperation, 'applyPropertyOverrides');
        jest.spyOn(nodeOperation, 'canBeMadeToPrefabAsset').mockReturnValue(true);
        jest.spyOn(nodeOperation, 'replaceNewPrefabAssetWithClearedReference').mockImplementation(async () =>
            ({ ...mockNode, uuid: 'replacement' }) as any);
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(() => { (global as any).EditorExtends = previousEditor; });

    describe('source canvas binding', () => {
        const stale = { code: 'STALE_SNAPSHOT', message: expect.stringMatching(/^Stale canvas snapshot:/) };
        const expectedCanvas = () => ({
            ...mockEditor.getEditorSession(), runtimeId: runtimeIdOf(mockEditor), editRevision: canvasRevision.value,
        });

        beforeEach(() => {
            jest.spyOn(console, 'error').mockImplementation(() => {});
        });

        it.each([false, true])('rejects a create queued during a successful disk reload (overwrite=%s)', async overwrite => {
            const service = mockPrefabService = new PrefabService();
            const editor = new EditorService();
            editor.setImplicitSaveCheckConflict(true);
            editor.seedSessionGeneration(1);
            editor['currentEditorUuid'] = 'scene';
            Object.assign(editor, { emitInternal: jest.fn(), broadcast: jest.fn() });
            jest.spyOn(mockEditor, 'getEditorSession').mockImplementation(() => ({
                uuid: 'scene', generation: editor.getEditorSession().generation,
            }));
            const scene = { uuid: 'scene', file: 'Main.tscene', url: 'db://assets/Main.tscene', imported: true };
            mockRequest.mockResolvedValueOnce(scene);
            const target = overwrite ? 'opened' : '';
            disk = target;
            mockNode.children[0].name = 'OriginalOnly';
            const replacement = structuredClone(mockNode);
            replacement.children[0].name = 'ReplacementOnly';
            const nodes = (global as any).EditorExtends.Node;
            const lookup = jest.spyOn(nodes, 'getNodeUuidByPathOrThrow');
            const getNode = jest.spyOn(nodes, 'getNode');
            editor['editorMap'].set('scene', {
                prepareReloadFromDisk: async () => replacement,
                commitReloadFromDisk: async () => {
                    getNode.mockReturnValue(replacement);
                    return { entity: replacement };
                },
            } as any);
            let started!: () => void;
            let resume!: () => void;
            const paused = new Promise<void>(resolve => { started = resolve; });
            const importing = new Promise<void>(resolve => { resume = resolve; });
            jest.spyOn(editor as any, 'refreshImported').mockImplementation(async () => {
                started();
                await importing;
                return scene;
            });
            jest.spyOn(editor as any, 'refreshTextClosure').mockImplementation(async root => root);
            try {
                const reload = editor.reloadFromDisk({ discardDirty: true });
                await paused;
                expect(editor.getEditorSession().generation).toBe(1);
                const write = service.createPrefabFromNode({
                    nodePath: 'Source', dbURL: source, overwrite, expectedTargetUrl: source,
                    expectedDigest: overwrite ? target : undefined,
                });
                expect(canvasRevision.busy).toBe(false);
                resume();
                await expect(reload).resolves.toMatchObject({ ok: true });
                expect(editor.getEditorSession().generation).toBe(2);
                await expect(write).rejects.toMatchObject(stale);
                expect(lookup).not.toHaveBeenCalled();
                expect(created).not.toHaveBeenCalled();
                expect(disk).toBe(target);
                expect(undo.canUndo()).toBe(false);
            } finally {
                resume();
                mockPrefabService = undefined;
            }
        });

        it.each([
            ['create', (s: PrefabService) => s.createPrefabFromNode({ nodePath: 'Source', dbURL: source })],
            ['apply', (s: PrefabService) => s.applyPrefabChanges({ nodePath: 'Source' })],
            ['revert', (s: PrefabService) => s.revertToPrefab({ nodePath: 'Source' })],
            ['unpack', (s: PrefabService) => s.unpackPrefabInstance({ nodePath: 'Source' })],
            ['unlink', (s: PrefabService) => s.unlinkPrefab({ nodePath: 'Source' })],
            ['apply component', (s: PrefabService) => s.applyRemovedComponent('n', 'component')],
            ['revert component', (s: PrefabService) => s.revertRemovedComponent('n', 'component')],
        ] as const)('checks the source before %s can touch a replacement node', async (_, write) => {
            const service = new PrefabService();
            const current = jest.spyOn(mockEditor, 'getEditorSession');
            const nodes = (global as any).EditorExtends.Node;
            const lookups = ['getNode', 'getNodeByPathOrThrow', 'getNodeUuidByPathOrThrow'].map(key => jest.spyOn(nodes, key));
            for (const next of [{ uuid: 'scene', generation: 1 }, { uuid: 'other', generation: 0 }]) {
                current.mockReturnValue({ uuid: 'scene', generation: 0 });
                service.setDiskReloadActive(true);
                const pending = write(service);
                current.mockReturnValue(next);
                service.setDiskReloadActive(false);
                await expect(pending).rejects.toMatchObject(stale);
            }
            for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
            expect(mockRequest).not.toHaveBeenCalled();
            expect(canvasRevision.busy).toBe(false);
        });

        it('checks explicit guards before waiting, even in a headless session', async () => {
            mockEditor.checksImplicitSaves = false;
            const service = new PrefabService();
            const snapshot = expectedCanvas();
            const gate = jest.spyOn(canvasRevision, 'swapGate');
            for (const mismatch of [{ runtimeId: 'another' }, { uuid: 'another' }, { generation: 2 }, { generation: NaN }]) {
                await expect(service.applyPrefabChanges({ nodePath: 'Source', expectedCanvas: { ...snapshot, ...mismatch } }))
                    .rejects.toMatchObject(stale);
            }
            expect(gate).not.toHaveBeenCalled();
        });

        it('rechecks an explicit guard after a swap before waiting on a second gate', async () => {
            const service = new PrefabService();
            const release = canvasRevision.holdSwap();
            const pending = service.unlinkPrefab({ nodePath: 'Source', expectedCanvas: expectedCanvas() });
            jest.spyOn(mockEditor, 'getEditorSession').mockReturnValue({ uuid: 'scene', generation: 1 });
            service.setDiskReloadActive(true);
            release();
            try {
                await expect(pending).rejects.toMatchObject(stale);
            } finally {
                service.setDiskReloadActive(false);
            }
        });

        it.each([true, false])('checks the session after the soft reload becomes idle (explicit=%s)', async explicit => {
            mockEditor.checksImplicitSaves = !explicit;
            const service = new PrefabService();
            const lookup = jest.spyOn((global as any).EditorExtends.Node, 'getNodeUuidByPathOrThrow');
            const write = service.createPrefabFromNode({
                nodePath: 'Source', dbURL: source, expectedCanvas: explicit ? expectedCanvas() : undefined,
            });
            expect(canvasRevision.busy).toBe(true);
            jest.spyOn(mockEditor, 'getEditorSession').mockReturnValue({ uuid: 'other', generation: 0 });
            await expect(write).rejects.toMatchObject(stale);
            expect(lookup).not.toHaveBeenCalled();
            expect(canvasRevision.busy).toBe(false);
        });

        it('allows a same-session revision change while an explicit write waits', async () => {
            const service = new PrefabService();
            service.setDiskReloadActive(true);
            disk = 'opened';
            const write = service.applyPrefabChanges({ nodePath: 'Hero', expectedCanvas: expectedCanvas() });
            canvasRevision.bump();
            service.setDiskReloadActive(false);
            await expect(write).resolves.toBe(true);
            expect(saved).toHaveBeenCalledTimes(1);
        });

        it('leaves an unguarded headless write unbound across a swap', async () => {
            mockEditor.checksImplicitSaves = false;
            const release = canvasRevision.holdSwap();
            const write = new PrefabService().createPrefabFromNode({ nodePath: 'Hero', dbURL: source, overwrite: true });
            jest.spyOn(mockEditor, 'getEditorSession').mockReturnValue({ uuid: 'other', generation: 1 });
            release();
            await write;
            expect(created).toHaveBeenCalledWith({ target: source, content: 'after', overwrite: true });
        });
    });

    it.each([
        ['Apply', () => nodeOperation.doApplyPrefab('n')],
        ['overwrite', () => nodeOperation.createPrefabAssetFromNode('n', source, { overwrite: true })],
        ['component Apply', () => componentOperation.doApplyRemovedComponent('n', 'component')],
    ] as const)('rejects stale %s before changing the instance', async (_, apply) => {
        await expect(apply()).rejects.toMatchObject({ code: 'SAVE_CONFLICT', phase: 'opened' });
        expect(nodeOperation.applyPropertyOverrides).not.toHaveBeenCalled();
        expect(nodeOperation.applyMountedChildren).not.toHaveBeenCalled();
        expect(prefabUtils.getPrefabAssetNodeInstance).not.toHaveBeenCalled();
        expect(nodeOperation.assetToNodesMap.has('prefab')).toBe(true);
        expect(saved).not.toHaveBeenCalled();
    });

    it.each(['apply', 'overwrite', 'component'] as const)('preserves live overrides, siblings and Undo on late %s conflict and allows retry', async action => {
        disk = 'opened';
        const service = new PrefabService();
        const sibling = { uuid: 'other' } as any;
        const members = [mockNode as any, sibling];
        nodeOperation.assetToNodesMap.set('prefab', members);
        const cached = withComponent();
        const cachedComponent = cached.components[0];
        (prefabUtils.getPrefabAssetNodeInstance as jest.Mock).mockReturnValue(cached);
        const run = () => {
            if (action === 'apply') return service.applyPrefabChanges({ nodePath: 'Hero' });
            if (action === 'component') return service.applyRemovedComponent('n', 'component');
            return service.createPrefabFromNode({ nodePath: 'Hero', dbURL: source, overwrite: true });
        };
        const instance = mockNode._prefab.instance;
        const outer = [...mockScene._prefab.targetOverrides];
        const concurrentOverride = { propertyPath: ['later'] };
        const assertUntouched = () => {
            expect(instance.propertyOverrides).toEqual([activeOverride()]);
            expect(instance.removedComponents).toEqual([{ localID: ['component'] }]);
            expect(mockScene._prefab.targetOverrides).toEqual(outer);
            expect(nodeOperation.assetToNodesMap.get('prefab')).toBe(members);
            expect(members).toEqual([mockNode, sibling]);
            expect(mockEvents).not.toHaveBeenCalled();
            expect(cached.components).toEqual([cachedComponent]);
            expect(cachedComponent._destroyImmediate).not.toHaveBeenCalled();
            expect(undo.canUndo()).toBe(false);
            expect(undo.canRedo()).toBe(false);
        };
        beforeWrite = () => {
            assertUntouched();
            if (action !== 'component') {
                expect(staged._prefab.instance.propertyOverrides).toEqual([]);
                expect(staged.children[0]._active).toBe(false);
            }
            mockNode.children[0].name = 'Edited during write';
            mockScene._prefab.targetOverrides.push(concurrentOverride);
            throw new TsceneSaveConflictError(source, 'saving');
        };
        await expect(run()).rejects.toMatchObject({ code: 'SAVE_CONFLICT', phase: 'saving' });
        outer.push(concurrentOverride);
        assertUntouched();
        expect(mockNode.children[0].name).toBe('Edited during write');
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened');

        beforeWrite = () => {};
        await run();
        expect(undo.canUndo()).toBe(true);
        expect(members).toContain(sibling);
        if (action === 'apply') {
            expect(instance.propertyOverrides).toEqual([]);
            expect(mockScene._prefab.targetOverrides).toEqual([concurrentOverride]);
        } else if (action === 'component') {
            expect(instance.removedComponents).toEqual([]);
            expect(mockEvents.mock.calls.map(([event]) => event)).toEqual(['node:before-change', 'node:change']);
        } else {
            expect(members.map(node => node.uuid)).toEqual(['other', 'replacement']);
        }
    });

    it.each([true, false])('binds a caller digest even if the target enters cache after confirmation (implicit=%s)', async implicit => {
        mockEditor.checksImplicitSaves = implicit;
        mockNode._prefab.asset = { ...mockAsset, _uuid: 'other-asset' };
        const overwrite = (expectedDigest: string) => nodeOperation.createPrefabAssetFromNode('n', source, { overwrite: true, expectedDigest });
        disk = 'v1';
        const confirmed = await assertPrefabTargetFresh(undefined, info as any, disk);
        disk = 'v2';
        const cached = { _uuid: info.uuid, data: { __editorExtras__: { tscene: { sourceDigest: disk } } } };
        mockCache.mockReturnValue(cached);
        await expect(overwrite(confirmed!)).rejects.toMatchObject({ code: 'SAVE_CONFLICT', phase: 'opened' });
        expect(created).not.toHaveBeenCalled();
        expect(saved).not.toHaveBeenCalled();

        // The cache can also lag a fresh caller confirmation.
        cached.data.__editorExtras__.tscene.sourceDigest = 'v1';
        await overwrite('v2');
        expect(created).toHaveBeenCalledWith(expect.objectContaining({ expectedDigest: 'v2' }));
    });

    it.each([true, false])('rejects a stale source instance even if the caller confirms current disk bytes (implicit=%s)', async implicit => {
        mockEditor.checksImplicitSaves = implicit;
        await expect(nodeOperation.createPrefabAssetFromNode('n', source, { overwrite: true, expectedDigest: disk }))
            .rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
        expect(created).not.toHaveBeenCalled();
    });

    it('allows an explicitly confirmed aligned overwrite but makes an unconfirmed new name exclusive', async () => {
        disk = 'opened';
        const legacy = 'db://assets/Hero.prefab';
        await nodeOperation.createPrefabAssetFromNode('n', legacy, { overwrite: true, expectedTargetUrl: source });
        expect(created).toHaveBeenCalledWith(expect.objectContaining({ target: source, overwrite: true, expectedDigest: 'opened' }));
        mockRequest.mockResolvedValueOnce({ targetUrl: source, exists: false });
        await nodeOperation.createPrefabAssetFromNode('n', legacy, { overwrite: true });
        expect(created).toHaveBeenLastCalledWith(expect.objectContaining({ target: source, overwrite: false }));
    });

    it('reports a missing text prefab after AssetDB has removed its record', async () => {
        mockRequest.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
        await expect(nodeOperation.doApplyPrefab('n')).rejects.toMatchObject({ code: 'SAVE_CONFLICT', phase: 'missing' });
        await expect(componentOperation.doApplyRemovedComponent('n', 'c')).rejects.toMatchObject({ code: 'SAVE_CONFLICT', phase: 'missing' });
        expect(prefabUtils.getPrefabAssetNodeInstance).not.toHaveBeenCalled();
    });

    it('requires a loaded baseline, and checks caller confirmation for an unloaded target', async () => {
        mockAsset.data.__editorExtras__.tscene.sourceDigest = '';
        await expect(nodeOperation.doApplyPrefab('n')).rejects.toMatchObject({ phase: 'baseline' });
        await expect(assertPrefabTargetFresh(undefined, info as any, 'confirmed')).rejects.toMatchObject({ phase: 'opened' });
        await expect(assertPrefabTargetFresh(undefined, info as any)).resolves.toBe(disk);
    });

    it('propagates write-time conflict, then advances the digest on success', async () => {
        disk = 'opened';
        beforeWrite = () => { disk = 'changed'; };
        await expect(nodeOperation.doApplyPrefab('n')).rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened');
        beforeWrite = () => {};
        disk = 'opened';
        await expect(nodeOperation.doApplyPrefab('n')).resolves.toMatchObject({ sourceDigest: 'opened+' });
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened+');
        expect(saved).toHaveBeenLastCalledWith('prefab', 'after', { checkConflict: true, expectedDigest: 'opened' });
    });

    it('keeps undo and redo cursors on conflict and uses the last successful receipt', async () => {
        undo.push(new PrefabApplyCommand('apply', 'Apply', {} as any, {} as any, 'prefab', source, 'before', 'after', 'opened'));
        await expect(undo.undo()).resolves.toMatchObject({ success: false, code: 'SAVE_CONFLICT' });
        expect(undo.canUndo()).toBe(true);
        expect(undo.canRedo()).toBe(false);
        disk = 'opened';
        await expect(undo.undo()).resolves.toMatchObject({ success: true });
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened+');
        disk = 'changed';
        await expect(undo.redo()).resolves.toMatchObject({ success: false, code: 'SAVE_CONFLICT' });
        expect(undo.canRedo()).toBe(true);
        expect(undo.canUndo()).toBe(false);
        disk = 'opened+';
        await expect(undo.redo()).resolves.toMatchObject({ success: true });
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened++');
        expect(saved).toHaveBeenLastCalledWith('prefab', 'source-opened', { checkConflict: true, expectedDigest: 'opened+' });
        await expect(undo.undo()).resolves.toMatchObject({ success: true });
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened+++');
        expect(saved).toHaveBeenLastCalledWith('prefab', 'before', { checkConflict: true, expectedDigest: 'opened++' });
    });

    it.each(['apply', 'overwrite'])('refreshes siblings after protected self-initiated %s', async operation => {
        jest.useFakeTimers();
        const service = new PrefabService();
        const previous = Service.Prefab;
        Object.assign(Service, { Prefab: service });
        jest.spyOn(mockEditor, 'hasOpen').mockResolvedValue(true);
        mockEditor.reloadForSession.mockResolvedValue(ReloadResult.SUCCESS);
        disk = 'opened';
        nodeOperation.assetToNodesMap.get('prefab')!.push({ ...mockNode, uuid: 'sibling' } as any);
        try {
            beforeWrite = () => { void service.onAssetChanged('prefab'); };
            const write = operation === 'apply'
                ? service.applyPrefabChanges({ nodePath: 'Hero' })
                : service.createPrefabFromNode({ nodePath: 'Hero', dbURL: source, overwrite: true });
            await jest.advanceTimersByTimeAsync(500);
            await write;
            expect(mockEditor.reloadForSession).toHaveBeenCalledWith(
                { urlOrUUID: 'scene', preserveUndoHistory: true }, mockEditor.getEditorSession(),
            );
            await service.onAssetChanged('prefab');
            expect(service.reloadPending).toBe(false);
        } finally {
            Object.assign(Service, { Prefab: previous });
            jest.useRealTimers();
        }
    });

    it.each(['disk first', 'apply first'])('keeps Apply and Undo through an aborted disk reload (%s)', async order => {
        jest.useFakeTimers();
        const service = mockPrefabService = new PrefabService();
        disk = 'opened';
        jest.spyOn(mockEditor, 'hasOpen').mockResolvedValue(true);
        mockEditor.reloadForSession.mockResolvedValue(ReloadResult.SUCCESS);
        nodeOperation.assetToNodesMap.get('prefab')!.push({ ...mockNode, uuid: 'sibling' } as any);
        nodeOperation.assetToNodesMap.set('model@sub', [{} as any]);
        const editor = new EditorService();
        editor.setImplicitSaveCheckConflict(true);
        editor['currentEditorUuid'] = 'scene';
        editor['editorMap'].set('scene', { prepareReloadFromDisk: jest.fn() } as any);
        let finishImport!: () => void;
        const importing = new Promise<void>(resolve => { finishImport = resolve; });
        jest.spyOn(editor as any, 'refreshImported').mockImplementation(async () => {
            await service.onAssetChanged(order === 'apply first' ? 'prefab' : 'model@sub');
            await importing;
            return { uuid: 'scene', file: 'Main.tscene', imported: true };
        });
        jest.spyOn(editor as any, 'refreshTextClosure').mockImplementation(async root => root);
        let reload!: ReturnType<EditorService['reloadFromDisk']>;
        try {
            if (order === 'disk first') {
                reload = editor.reloadFromDisk({ discardDirty: true });
                await jest.advanceTimersByTimeAsync(0);
                beforeWrite = () => service.onAssetChanged('prefab');
            } else {
                beforeWrite = () => { reload = editor.reloadFromDisk({ discardDirty: true }); };
            }
            const apply = service.applyPrefabChanges({ nodePath: 'Hero' });
            await jest.advanceTimersByTimeAsync(600);
            expect(editor['refreshImported']).toHaveBeenCalledTimes(1);
            expect(saved).toHaveBeenCalledTimes(order === 'disk first' ? 0 : 1);
            expect(mockEditor.reloadForSession).not.toHaveBeenCalled();
            if (order === 'disk first') canvasRevision.bump();
            finishImport();
            await expect(reload).resolves.toMatchObject({ ok: false, code: 'DIRTY' });
            await jest.advanceTimersByTimeAsync(1001);
            expect(mockEditor.reloadForSession).toHaveBeenCalledTimes(order === 'disk first' ? 2 : 1);
            await expect(apply).resolves.toBe(true);
            expect(undo.canUndo()).toBe(true);
            expect(canvasRevision.busy).toBe(false);
        } finally {
            mockPrefabService = undefined;
            jest.useRealTimers();
        }
    });

    it('consumes only staged overrides when concurrent edits arrive during saveAsset', async () => {
        jest.useFakeTimers();
        const service = new PrefabService();
        disk = 'opened';
        const instance: any = mockNode._prefab.instance;
        const child = { uuid: 'mounted', children: [], components: [], _prefab: { fileId: 'm', instance: {} } };
        const comp = { uuid: 'mounted-comp', __prefab: { fileId: 'c' } };
        (mockNode.children as any[]).push(child);
        (mockNode.components as any[]).push(comp);
        const targetInfo = { localID: ['child'] };
        instance.mountedChildren = [{ targetInfo, nodes: [child] }];
        instance.mountedComponents = [{ targetInfo, components: [comp] }];
        const changed = { targetInfo, propertyPath: ['color'], value: { channels: [1, 2] } };
        instance.propertyOverrides.push(changed);
        const later = { targetInfo, propertyPath: ['size'], value: 10 };
        const outer = mockScene._prefab.targetOverrides[0] as any;
        jest.spyOn(prefabUtils, 'setMountedRoot').mockImplementation(() => {});
        jest.spyOn(mockEditor, 'hasOpen').mockResolvedValue(true);
        mockEditor.reloadForSession.mockImplementationOnce(async () => {
            // A soft reload expands the new asset and then appends outstanding instance mounts.
            const children = [...staged.children, ...instance.mountedChildren.flatMap((g: any) => g.nodes)];
            const components = [...staged.components, ...instance.mountedComponents.flatMap((g: any) => g.components)];
            expect(children.map(n => n.uuid)).toEqual(['child', 'mounted', 'later']);
            expect(components.map(c => c.uuid)).toEqual(['mounted-comp', 'later-comp']);
            return ReloadResult.SUCCESS;
        });
        beforeWrite = () => {
            canvasRevision.bump();
            instance.mountedChildren[0].nodes.push({ uuid: 'later' });
            instance.mountedComponents[0].components.push({ uuid: 'later-comp' });
            changed.value.channels[0] = 9;
            instance.propertyOverrides.push(later);
            instance.removedComponents.push({ localID: ['later'] });
            outer.propertyPath[0] = 'laterRef';
            void service.onAssetChanged('prefab');
        };
        try {
            const apply = service.applyPrefabChanges({ nodePath: 'Hero' });
            await jest.advanceTimersByTimeAsync(501);
            await expect(apply).resolves.toBe(true);
            expect(mockEditor.reloadForSession).toHaveBeenCalledTimes(1);
            expect(instance.propertyOverrides).toEqual([changed, later]);
            expect(changed.value.channels).toEqual([9, 2]);
            expect(instance.removedComponents).toEqual([{ localID: ['later'] }]);
            expect(mockScene._prefab.targetOverrides).toEqual([outer]);
        } finally {
            jest.useRealTimers();
        }
    });

    it('cancels the self-refresh marker if an overwrite fails', async () => {
        const service = new PrefabService();
        const previous = Service.Prefab;
        Object.assign(Service, { Prefab: service });
        jest.spyOn(mockEditor, 'hasOpen').mockResolvedValue(true);
        disk = 'opened';
        beforeWrite = () => { throw new TsceneSaveConflictError(source, 'saving'); };
        try {
            await expect(service.createPrefabFromNode({ nodePath: 'Hero', dbURL: source, overwrite: true }))
                .rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
            await service.onAssetChanged('prefab');
            expect(service.reloadPending).toBe(false);
        } finally {
            Object.assign(Service, { Prefab: previous });
        }
    });

    it('passes expectedDigest on overwrite create and component Apply success, and advances digest', async () => {
        disk = 'opened';
        await nodeOperation.createPrefabAssetFromNode('n', source, { overwrite: true });
        expect(created).toHaveBeenLastCalledWith(expect.objectContaining({
            target: source,
            overwrite: true,
            expectedDigest: 'opened',
        }));

        disk = 'opened';
        const applied = await componentOperation.doApplyRemovedComponent('n', 'component');
        expect(applied).toMatchObject({ nodeUUID: 'n', compIndex: 0 });
        expect(created).toHaveBeenLastCalledWith(expect.objectContaining({
            target: source,
            overwrite: true,
            expectedDigest: 'opened',
        }));
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened+');
    });

    it('preserves unchecked writes when conflict protection is disabled', async () => {
        mockEditor.checksImplicitSaves = false;
        await nodeOperation.doApplyPrefab('n');
        expect(saved).toHaveBeenCalledWith(source, 'after');

        await nodeOperation.createPrefabAssetFromNode('n', source, { overwrite: true });
        expect(created).toHaveBeenLastCalledWith({ target: source, content: 'after', overwrite: true });

        await componentOperation.doApplyRemovedComponent('n', 'component');
        expect(created).toHaveBeenLastCalledWith({ target: source, content: 'after', overwrite: true });
        expect(mockRequest.mock.calls.some(([, m]) => m === 'queryTextSourceDigest')).toBe(false);
    });
});
