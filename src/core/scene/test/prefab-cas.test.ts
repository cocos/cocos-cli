const mockRequest = jest.fn();
const mockEditor = { checksImplicitSaves: true };
const mockAsset = { _uuid: 'prefab', data: { __editorExtras__: { tscene: { sourceDigest: 'opened' } } } };
const mockNode = { _prefab: { asset: mockAsset, instance: { propertyOverrides: ['keep'] } } };
const previousEditor = (global as any).EditorExtends;
(global as any).EditorExtends = { Node: { getNode: () => mockNode }, serialize: () => 'before' };
jest.mock('cc', () => ({
    assetManager: { assets: { get: jest.fn() } }, Prefab: { _utils: {} }, Component: class {}, Node: class {},
}));
jest.mock('../scene-process/rpc', () => ({ Rpc: { getInstance: () => ({ request: mockRequest }) } }));
jest.mock('../scene-process/service/core', () => ({
    Service: { Editor: mockEditor, Prefab: {} }, queryRegisteredService: () => mockEditor,
}));
jest.mock('../scene-process/service/node/node-utils', () => ({}));
jest.mock('../scene-process/service/scene/utils', () => ({}));
jest.mock('../scene-process/service/dump', () => ({}));
jest.mock('../scene-process/service/prefab/utils', () => ({
    prefabUtils: {
        getPrefab: () => mockNode._prefab,
        getOutMostPrefabInstanceInfo: () => ({ outMostPrefabInstanceNode: mockNode, targetPath: ['x'] }),
        isSubAsset: () => false,
        generatePrefabDataFromNode: () => ({ prefabData: 'after' }),
        removePrefabAssetNodeInstanceCache: jest.fn(),
        getPrefabAssetNodeInstance: jest.fn(),
        getTarget: jest.fn(),
        fireBeforeChangeMsg: jest.fn(),
        deleteRemovedComponent: jest.fn(),
        fireChangeMsg: jest.fn(),
    },
}));
jest.mock('../scene-process/service/undo/commands/node-structure-command-utils', () => ({
    createNodeCommandMeta: () => ({ id: 'apply', label: 'Apply', scope: {} }),
    ...jest.requireActual('../scene-process/service/undo/commands/command-utils-shared'),
}));
jest.mock('../scene-process/service/undo/commands/prefab-command-utils', () => ({
    replacePrefabNodeSnapshot: jest.fn(async () => ({ success: true })),
}));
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
    beforeEach(() => {
        jest.clearAllMocks();
        disk = 'external';
        mockEditor.checksImplicitSaves = true;
        mockAsset.data.__editorExtras__.tscene.sourceDigest = 'opened';
        nodeOperation.assetToNodesMap.set('prefab', [mockNode as any]);
        mockRequest.mockImplementation(async (_, method, args) => {
            if (method === 'queryAssetInfo') return info;
            if (method === 'readTextPrefabSource') {
                if (args[1] !== disk) throw new TsceneSaveConflictError(source, 'opened');
                return 'source-' + disk;
            }
            if (method === 'queryTextSourceDigest') return disk;
            if (method === 'queryProjectFormatMode') return 'text';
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
        jest.spyOn(nodeOperation, 'applyMountedChildren').mockReturnValue(new Map());
        jest.spyOn(componentOperation, 'applyMountedComponents').mockReturnValue(new Map());
        jest.spyOn(nodeOperation, 'applyRemovedComponents').mockImplementation(jest.fn());
        jest.spyOn(nodeOperation, 'applyTargetOverrides').mockImplementation(jest.fn());
        jest.spyOn(nodeOperation, 'applyPropertyOverrides').mockImplementation(jest.fn());
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(() => { (global as any).EditorExtends = previousEditor; });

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
        (nodeOperation.applyPropertyOverrides as jest.Mock).mockImplementationOnce(() => { disk = 'changed'; });
        await expect(nodeOperation.doApplyPrefab('n')).rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened');
        disk = 'opened';
        await expect(nodeOperation.doApplyPrefab('n')).resolves.toMatchObject({ sourceDigest: 'opened+' });
        expect(mockAsset.data.__editorExtras__.tscene.sourceDigest).toBe('opened+');
        expect(saved).toHaveBeenLastCalledWith('prefab', 'after', { checkConflict: true, expectedDigest: 'opened' });
    });

    it('keeps undo and redo cursors on conflict and uses the last successful receipt', async () => {
        const undo = new SceneUndoManager();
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

    it('passes expectedDigest on overwrite create and component Apply success, and advances digest', async () => {
        disk = 'opened';
        jest.spyOn(nodeOperation, 'canBeMadeToPrefabAsset').mockReturnValue(true);
        jest.spyOn(nodeOperation, 'replaceNewPrefabAssetWithClearedReference').mockResolvedValue(mockNode as any);
        await nodeOperation.createPrefabAssetFromNode('n', source, { overwrite: true });
        expect(created).toHaveBeenLastCalledWith(expect.objectContaining({
            target: source,
            overwrite: true,
            expectedDigest: 'opened',
        }));

        disk = 'opened';
        const compStub = {
            node: { components: [] as any[] },
            _instantiate: () => ({ cloned: true }),
            _destroyImmediate: jest.fn(),
        };
        compStub.node.components.push(compStub);
        (prefabUtils.getPrefabAssetNodeInstance as jest.Mock).mockReturnValue({ _prefab: {} });
        (prefabUtils.getTarget as jest.Mock).mockReturnValue(compStub);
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

        jest.spyOn(nodeOperation, 'canBeMadeToPrefabAsset').mockReturnValue(true);
        jest.spyOn(nodeOperation, 'replaceNewPrefabAssetWithClearedReference').mockResolvedValue(mockNode as any);
        await nodeOperation.createPrefabAssetFromNode('n', source, { overwrite: true });
        expect(created).toHaveBeenLastCalledWith({ target: source, content: 'after', overwrite: true });

        const compStub = {
            node: { components: [] as any[] },
            _instantiate: () => ({ cloned: true }),
            _destroyImmediate: jest.fn(),
        };
        compStub.node.components.push(compStub);
        (prefabUtils.getPrefabAssetNodeInstance as jest.Mock).mockReturnValue({ _prefab: {} });
        (prefabUtils.getTarget as jest.Mock).mockReturnValue(compStub);
        await componentOperation.doApplyRemovedComponent('n', 'component');
        expect(created).toHaveBeenLastCalledWith({ target: source, content: 'after', overwrite: true });
        expect(mockRequest.mock.calls.some(([, m]) => m === 'queryTextSourceDigest')).toBe(false);
    });
});
