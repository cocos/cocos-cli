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

it('preserves child metadata and sibling overrides across repeated material saves', async () => {
    const meta = { uuid: 'model@a', importer: 'gltf-material', subMetas: {}, userData: { gltfIndex: 0 } };
    const materials = { 'model@b': { value: 2 } };
    const parent = {
        meta: { uuid: 'model', importer: 'gltf', subMetas: { a: meta }, userData: { materials } },
        save: jest.fn(async () => true),
    };
    const asset = { uuid: meta.uuid, meta, parent } as unknown as Parameters<typeof save>[0];
    const original = structuredClone(meta);

    for (const value of [1, 3]) {
        await expect(save(asset, JSON.stringify({ value }))).resolves.toBe(true);
        expect(parent.meta.subMetas.a).toBe(asset.meta);
        expect(asset.meta).toEqual(original);
        expect(parent.meta.userData.materials).toEqual({ 'model@a': { value }, 'model@b': { value: 2 } });
    }
    expect(parent.save).toHaveBeenCalledTimes(2);
});
