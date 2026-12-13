const mockRequest = jest.fn();
const mockLoad = jest.fn();
const mockRemove = jest.fn();
const mockSuppress = jest.fn();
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
    queryRegisteredService: (name: string) => name === 'Prefab' ? { setDiskReloadActive: mockSuppress } : undefined,
}));
jest.mock('cc', () => ({
    __esModule: true,
    default: { director: { getScene: jest.fn() }, assetManager: { assets: { remove: mockRemove, get: jest.fn() } } },
    Scene: class {}, Node: class {}, Component: class {}, js: {},
}));
jest.mock('../scene-process/service/scene/utils', () => ({
    sceneUtils: {
        loadAny: mockLoad, runScene: (asset: any) => asset.scene, serialize: () => '[]',
        generateNodeDump: (scene: any) => ({ isScene: true, name: scene.name }),
    },
}));
jest.mock('../scene-process/service/prefab/prefab-editor-utils', () => ({ editorPrefabUtils: { storePrefabUUID: () => new Map() } }));
jest.mock('../scene-process/service/baking/lightfx/deleted-lightmap-assets', () => ({ deletedLightmapAssets: { transfer: jest.fn() } }));
jest.mock('../scene-process/service/dump', () => ({}));
jest.mock('../scene-process/service/undo/commands/command-utils-shared', () => ({}));
import { EditorService } from '../scene-process/service/editor';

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
    const refreshes = () => mockRequest.mock.calls.filter(([, m]) => m === 'refreshAssetOnly').map(([, , args]) => args[0]);

    beforeEach(async () => {
        jest.clearAllMocks();
        mockUndo.isDirty.mockReturnValue(false);
        mockUndo.hasActiveRecording.mockReturnValue(false);
        mockUndo.createCheckpoint.mockReturnValue({ generation: 1, commandId: null });
        editor = new EditorService();
        editor.setImplicitSaveCheckConflict(true);
        dependencies = [dep('a')];
        invalid = '';
        onRefresh = () => {};
        old = { name: 'old', children: [instance('a')], ...extras('root-digest') };
        mockLoad.mockResolvedValueOnce({ scene: old }).mockResolvedValue({ scene: { name: 'fresh', ...extras('new-root') } });
        mockRequest.mockImplementation(async (_, method, [uuid]) => {
            if (method === 'queryPath') return file(uuid);
            if (method === 'queryAssetInfo') return { uuid, file: file(uuid), url: 'db:/' + file(uuid), type: 'cc.SceneAsset', imported: true, invalid: invalid === uuid };
            if (method === 'refreshAssetOnly') { onRefresh(); return 0; }
            if (method === 'queryTextPrefabDependencies') return dependencies;
            if (method === 'saveAsset') throw new Error('reload must not write');
        });
        await editor.open({ urlOrUUID: 'root' });
        mockRequest.mockClear();
        mockRemove.mockClear();
        mockSuppress.mockClear();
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
});
