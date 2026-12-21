import { GltfMaterialHandler } from '../asset-handler/assets/gltf/material';

jest.mock('cc', () => ({}));
jest.mock('../asset-handler/assets/utils/gltf-converter', () => ({}));
jest.mock('../asset-handler/assets/gltf/asset-finder', () => ({}));
jest.mock('../asset-handler/assets/utils/load-asset-sync', () => ({}));
jest.mock('../asset-handler/assets/gltf/reader-manager', () => ({}));
jest.mock('../manager/asset-db', () => ({}));
jest.mock('../asset-config', () => ({}));
jest.mock('../asset-handler/assets/fbx', () => ({}));
jest.mock('../asset-handler/assets/gltf', () => ({}));

const save = GltfMaterialHandler.createInfo!.save!;

function fixture() {
    const meta = { uuid: 'model@a', importer: 'gltf-material', subMetas: {}, userData: { gltfIndex: 0 } };
    const userData = { materials: { 'model@b': { value: 2 } } };
    const parent = { meta: { uuid: 'model', importer: 'gltf', subMetas: { a: meta }, userData } };
    const persist = jest.fn(async () => true);
    const asset = { uuid: meta.uuid, meta, parent, save: persist } as unknown as Parameters<typeof save>[0];
    return { asset, parent, persist };
}

it('saves repeated material edits without overwriting the virtual child with its parent', async () => {
    const { asset, parent, persist } = fixture();
    const originalChildren = JSON.stringify(parent.meta.subMetas);
    await save(asset, '{"value":1}');
    await save(asset, '{"value":3}');
    expect(persist).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(parent.meta.subMetas)).toBe(originalChildren);
    expect(parent.meta.userData.materials).toEqual({ 'model@a': { value: 3 }, 'model@b': { value: 2 } });
});

it('propagates a failed write and restores the last saved override', async () => {
    const { asset, parent, persist } = fixture();
    await save(asset, '{"value":1}');
    persist.mockRejectedValueOnce(new Error('write failed'));
    await expect(save(asset, '{"value":3}')).rejects.toThrow('write failed');
    expect(parent.meta.userData.materials).toEqual({ 'model@a': { value: 1 }, 'model@b': { value: 2 } });
});

it('rejects an orphan material before attempting persistence', async () => {
    const { asset, persist } = fixture();
    Object.assign(asset, { parent: undefined });
    await expect(save(asset, '{}')).rejects.toThrow('Missing parent');
    expect(persist).not.toHaveBeenCalled();
});

it('rolls back an override when the parent refuses to write', async () => {
    const { asset, parent, persist } = fixture();
    persist.mockResolvedValueOnce(false);
    await expect(save(asset, '{}')).rejects.toThrow('Failed to save');
    expect(parent.meta.userData.materials).toEqual({ 'model@b': { value: 2 } });
});

jest.mock('../manager/query', () => ({
    __esModule: true,
    default: { queryAsset: jest.fn(), encodeAsset: (asset: { uuid: string }) => asset.uuid },
}));
jest.mock('../manager/asset-handler', () => ({
    __esModule: true,
    default: { saveAsset: (asset: Parameters<typeof save>[0], content: string) => save(asset, content) },
}));

it.each(['null', 'false', '1', '"invalid"', '[]', '[null]', '{"__type__":"cc.Prefab"}'])('rejects invalid material %s before writing', async (content) => {
    const { asset, persist, parent } = fixture();
    await expect(save(asset, content)).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
    expect(parent.meta.userData.materials).toEqual({ 'model@b': { value: 2 } });
});

it.each([null, [], { materials: [{ value: 1 }] }].map(userData => ({ userData })))('rejects malformed parent metadata without overwriting it: %j', async ({ userData }) => {
    const { asset, parent, persist } = fixture();
    Object.assign(parent.meta, { userData });
    await expect(save(asset, '{}')).rejects.toThrow('Invalid material metadata');
    expect(parent.meta.userData).toBe(userData);
    expect(persist).not.toHaveBeenCalled();
});

it('preserves serialized material object tables', async () => {
    const { asset, parent } = fixture();
    const table = [{ __type__: 'cc.Material', _props: [{ __id__: 1 }] }, { color: 42 }];
    await save(asset, JSON.stringify(table));
    expect(parent.meta.userData.materials).toHaveProperty('model@a', table);
});

it('serializes sibling material writes through reimport and resolves replacement assets after a failure', async () => {
    const { assetOperation } = require('../manager/operation') as typeof import('../manager/operation');
    const query = require('../manager/query').default.queryAsset as jest.Mock;
    const { parent, persist } = fixture();
    const reimport = jest.fn(async () => true);
    const makeAsset = (uuid: string) => ({
        uuid, source: 'model.glb@' + uuid, parent: Object.assign(parent, { uuid: 'model' }),
        meta: { importer: 'gltf-material' }, imported: true, invalid: false,
        _assetDB: { options: {}, reimport }, save: jest.fn(async () => true),
    });
    const first = makeAsset('model@a');
    const stale = makeAsset('model@b');
    const fresh = makeAsset(stale.uuid);
    const assets = new Map([[first.uuid, first], [stale.uuid, stale]]);
    query.mockImplementation((uuid: string) => assets.get(uuid));
    let fail!: () => void;
    first.save = persist.mockImplementationOnce(() => new Promise<boolean>((_, reject) => {
        fail = () => reject(new Error('write failed'));
    }));
    const a = assetOperation.saveAsset(first.uuid, '{"value":1}');
    const b = assetOperation.saveAsset(stale.uuid, '{"value":3}');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assets.set(stale.uuid, fresh);
    fail();
    await expect(a).rejects.toThrow('write failed');
    await b;
    expect(stale.save).not.toHaveBeenCalled();
    expect(fresh.save).toHaveBeenCalledTimes(1);
    expect(parent.meta.userData.materials).toEqual({ 'model@b': { value: 3 } });

    let release!: () => void;
    reimport.mockImplementationOnce(() => new Promise<boolean>((resolve) => { release = () => resolve(true); }));
    const retry = assetOperation.saveAsset(first.uuid, '{"value":4}');
    const next = assetOperation.saveAsset(fresh.uuid, '{"value":5}');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fresh.save).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([retry, next]);
    expect(parent.meta.userData.materials).toEqual({ 'model@a': { value: 4 }, 'model@b': { value: 5 } });
});
