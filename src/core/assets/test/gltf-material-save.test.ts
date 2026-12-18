import { GltfMaterialHandler } from '../asset-handler/assets/gltf/material';

jest.mock('cc', () => ({}));
jest.mock('../asset-handler/assets/utils/gltf-converter', () => ({}));
jest.mock('../asset-handler/assets/gltf/asset-finder', () => ({}));
jest.mock('../asset-handler/assets/utils/load-asset-sync', () => ({}));
jest.mock('../asset-handler/assets/gltf/reader-manager', () => ({}));
jest.mock('../manager/asset-db', () => ({}));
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
