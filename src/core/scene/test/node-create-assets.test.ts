import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockAsset = { name: 'Dragged asset', _uuid: 'asset-uuid' };

class MockMeshRenderer {
    mesh: object | null = null;
}

class MockArmatureDisplay {
    dragonAsset: object | null = null;
    dragonAtlasAsset: object | null = null;
}

class MockSkeleton {
    skeletonData: object | null = null;
}

class MockNode {
    layer = 0;
    private readonly components: object[] = [];

    constructor(public name: string) {}

    getComponentsInChildren() { return []; }
    destroy() {}

    addComponent<T extends object>(component: new () => T): T {
        if (!component) {
            throw new TypeError('getComponent: Type must be non-nil');
        }
        const instance = new component();
        this.components.push(instance);
        return instance;
    }

    getComponent<T extends object>(component: new () => T): T | null {
        return this.components.find((instance): instance is T => instance instanceof component) ?? null;
    }
}

jest.mock('cc', () => ({
    Node: MockNode,
    MeshRenderer: MockMeshRenderer,
    dragonBones: { ArmatureDisplay: MockArmatureDisplay },
    sp: { Skeleton: MockSkeleton },
    instantiate: jest.fn((asset: { name: string }) => new MockNode(asset.name)),
    Layers: { Enum: { UI_2D: 1 << 25 } },
    assetManager: {
        assets: { remove: jest.fn(), get: jest.fn(() => mockAsset) },
        loadAny: (_uuid: string, callback: (error: Error | null, asset: object) => void) =>
            callback(null, mockAsset),
    },
}));
jest.mock('../scene-process/service/core/decorator', () => ({ Service: {} }));
const mockRequest = jest.fn();
jest.mock('../scene-process/rpc', () => ({ Rpc: { getInstance: () => ({ request: mockRequest }) } }));
jest.mock('../../assets/manager/query', () => ({ queryAsset: jest.fn() }));
jest.mock('../../assets/manager/operation', () => ({}));
jest.mock('../../assets/asset-handler/assets/scene/tscene', () => ({}));
jest.mock('../../assets/asset-config', () => ({ data: { root: '' } }));

import assetConfig from '../../assets/asset-config';
import assetQuery from '../../assets/manager/query';
import { textAssetHost } from '../main-process/text-asset-host';
import { clearProjectFormatModeCache } from '../../tscene/format-registry';

import { Layers, MeshRenderer, Node, dragonBones, instantiate, sp } from 'cc';
import { createNodeByAsset, queryCanvasRequiredByAsset } from '../scene-process/service/node/node-create';

describe('asset node creation with the engine module exports', () => {
    const previousCC = Object.getOwnPropertyDescriptor(globalThis, 'cc');

    beforeAll(() => {
        // The legacy global exposes only a subset of the loaded engine module.
        Object.defineProperty(globalThis, 'cc', {
            configurable: true,
            writable: true,
            value: { Animation: class Animation {}, instantiate },
        });
    });

    afterAll(() => {
        if (previousCC) {
            Object.defineProperty(globalThis, 'cc', previousCC);
        } else {
            Reflect.deleteProperty(globalThis, 'cc');
        }
    });

    describe('prefab format guard over host RPC', () => {
        const root = mkdtempSync(join(tmpdir(), 'node-prefab-'));
        beforeAll(() => {
            assetConfig.data.root = root;
            mkdirSync(join(root, 'settings'));
            writeFileSync(join(root, 'settings', 'cocos.config.json'), '{"sceneFormat":"text"}');
            mockRequest.mockImplementation((module, method, [uuid]) => {
                expect(module).toBe('textAssetHost');
                expect(method).toBe('assertAssetFormatAllowed');
                return textAssetHost.assertAssetFormatAllowed(uuid);
            });
        });
        afterAll(() => {
            clearProjectFormatModeCache(root);
            rmSync(root, { recursive: true, force: true });
        });

        it.each(['Hero.prefab', 'Hero.tprefab', 'Hero@lod.fbx', 'Hero@lod.gltf'])('checks %s before preflight and creation', async name => {
            const owner = { source: join(root, 'assets', name), url: 'db://assets/' + name };
            const model = /\.(fbx|gltf)$/.test(name);
            const asset = model ? { _parent: { _parent: owner }, source: owner.source + '@part.prefab' } : owner;
            jest.mocked(assetQuery.queryAsset).mockReturnValue(asset as any);
            jest.mocked(instantiate).mockClear();
            const info = { uuid: model ? 'model@part@prefab' : 'hero', type: 'cc.Prefab' };
            if (name === 'Hero.prefab') {
                await expect(queryCanvasRequiredByAsset(info)).rejects.toThrow('[ASSET_FORMAT_MISMATCH]');
                await expect(createNodeByAsset(info)).rejects.toThrow('[ASSET_FORMAT_MISMATCH]');
                expect(instantiate).not.toHaveBeenCalled();
            } else {
                await expect(queryCanvasRequiredByAsset(info)).resolves.toBe(false);
                await expect(createNodeByAsset(info)).resolves.toMatchObject({ canvasRequired: false });
                expect(instantiate).toHaveBeenCalledTimes(2);
            }
            expect(assetQuery.queryAsset).toHaveBeenCalledWith(info.uuid);
        });
    });

    it('creates a MeshRenderer and binds the dragged mesh', async () => {
        const result = await createNodeByAsset({ uuid: mockAsset._uuid, type: 'cc.Mesh' });

        expect({
            mesh: result.node.getComponent(MeshRenderer)?.mesh,
            canvasRequired: result.canvasRequired,
        }).toEqual({ mesh: mockAsset, canvasRequired: false });
    });

    it.each([
        {
            type: 'dragonBones.DragonBonesAsset',
            boundAsset: (node: Node) => node.getComponent(dragonBones.ArmatureDisplay)?.dragonAsset,
        },
        {
            type: 'dragonBones.DragonBonesAtlasAsset',
            boundAsset: (node: Node) => node.getComponent(dragonBones.ArmatureDisplay)?.dragonAtlasAsset,
        },
        {
            type: 'sp.SkeletonData',
            boundAsset: (node: Node) => node.getComponent(sp.Skeleton)?.skeletonData,
        },
    ])('creates $type with the Canvas requirement reported by preflight', async ({ type, boundAsset }) => {
        const info = { uuid: mockAsset._uuid, type };
        const preflightCanvasRequired = await queryCanvasRequiredByAsset(info);
        const result = await createNodeByAsset(info);

        expect({
            asset: boundAsset(result.node),
            layer: result.node.layer,
            preflightCanvasRequired,
            canvasRequired: result.canvasRequired,
        }).toEqual({
            asset: mockAsset,
            layer: Layers.Enum.UI_2D,
            preflightCanvasRequired: true,
            canvasRequired: true,
        });
    });
});
