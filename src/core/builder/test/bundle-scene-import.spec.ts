const assets: any[] = [];

jest.mock('@cocos/asset-db', () => ({ Asset: class Asset {}, VirtualAsset: class VirtualAsset {} }));
jest.mock('cc', () => ({}), { virtual: true });
jest.mock('sharp', () => ({}));
jest.mock('fast-glob', () => ({}), { virtual: true });
jest.mock('../share/bundle-utils', () => ({
    BundleCompressionTypes: { NONE: 'none', MERGE_ALL_JSON: 'merge_all_json' },
    BuiltinBundleName: { MAIN: 'main', INTERNAL: 'internal', RESOURCES: 'resources', START_SCENE: 'start-scene' },
}));
jest.mock('../worker/builder/manager/asset-library', () => ({
    buildAssetLibrary: {
        get assets() { return assets; },
        getAssetProperty: () => 'cc.SceneAsset',
        getAsset() {},
        queryAssetUsers() {},
    },
}));
jest.mock('../worker/builder/utils', () => ({}));
jest.mock('../worker/builder/utils/zip', () => ({}));
jest.mock('../worker/builder/utils/cconb', () => ({}));
jest.mock('../worker/builder/asset-handler/bundle/utils', () => ({ initBundleConfig: () => [] }));
jest.mock('../worker/builder/asset-handler/bundle/json-group', () => ({}));
jest.mock('../worker/builder/asset-handler/bundle/bin-group', () => ({}));
jest.mock('../worker/builder/asset-handler/texture-packer', () => ({}));
jest.mock('../worker/builder/asset-handler/texture-packer/pac-info', () => ({}));
jest.mock('../worker/builder/asset-handler/texture-compress', () => ({}));
jest.mock('../worker/builder/asset-handler/script', () => ({}));
jest.mock('../worker/builder/manager/asset', () => ({ BuilderAssetCache: class BuilderAssetCache {} }));
jest.mock('../worker/builder/manager/task-base', () => ({ BuildTaskBase: class BuildTaskBase {} }));
jest.mock('../manager/plugin', () => ({ pluginManager: { getAssetHandlers: () => ({ pkgNameOrder: [] }) } }));
jest.mock('../share/utils', () => ({ formatMSTime: () => '', compareUUID: () => 0, defaultsDeep: (value: unknown) => value }));
jest.mock('../share/builder-config', () => ({ __esModule: true, default: { projectRoot: '.' } }));
jest.mock('../../base/i18n', () => ({ __esModule: true, default: { t: (_key: string, params: { url: string }) => params.url } }));
jest.mock('../../scripting', () => ({}));
jest.mock('../../assets/manager/query', () => ({}));
jest.mock('../share/global', () => ({ BuildGlobalInfo: {} }));
jest.mock('../../base/console', () => ({ newConsole: console }));
jest.mock('../../base/utils', () => ({ __esModule: true, default: {} }));
jest.mock('../worker/builder/asset-handler/bundle/bundle', () => ({ Bundle: class Bundle {} }));
jest.mock('../worker/builder/asset-handler/bundle/texture-compress', () => ({}));
jest.mock('../worker/builder/asset-handler/bundle/pac', () => ({}));

import { BundleManager } from '../worker/builder/asset-handler/bundle';

function scene(url: string, uuid: string, broken = false) {
    return {
        url, uuid, source: url, invalid: broken, imported: !broken,
        isDirectory: () => false,
    };
}

describe('bundle scene import', () => {
    beforeEach(() => {
        assets.length = 0;
    });

    it('ignores a broken scene that this bundle-only build does not include', async () => {
        const added: string[] = [];
        const bundle = { root: 'db://assets/features', output: true, addRootAsset: (asset: { uuid: string }) => added.push(asset.uuid), addScript() {} };
        assets.push(
            scene('db://assets/features/ok.scene', 'ok'),
            scene('db://assets/unrelated.scene', 'bad', true),
        );
        const manager: any = Object.create(BundleManager.prototype);
        Object.assign(manager, {
            options: { buildBundleOnly: true },
            bundleMap: {},
            bundles: [bundle],
            cache: { addAsset() {}, scenes: [], scriptUuids: [], assetUuids: [] },
            updateProcess() {},
        });
        await manager.initBundleRootAssets();
        expect(added).toEqual(['ok']);
    });

    it('still fails when the broken scene belongs to the bundle being built', async () => {
        const bundle = { root: 'db://assets/features', output: true, addRootAsset() {}, addScript() {} };
        assets.push(scene('db://assets/features/bad.scene', 'bad', true));
        const manager: any = Object.create(BundleManager.prototype);
        Object.assign(manager, {
            options: { buildBundleOnly: true },
            bundleMap: {},
            bundles: [bundle],
            cache: { addAsset() {}, scenes: [], scriptUuids: [], assetUuids: [] },
            updateProcess() {},
        });
        await expect(manager.initBundleRootAssets()).rejects.toThrow('db://assets/features/bad.scene');
    });

    describe('with a bundle filter', () => {
        const setup = (bundleFilterConfig: unknown[]) => {
            const added: string[] = [];
            const bundle = {
                root: 'db://assets/features', output: true, bundleFilterConfig,
                addRootAsset: (asset: { uuid: string }) => added.push(asset.uuid), addScript() {},
            };
            assets.push(
                scene('db://assets/features/ok.scene', 'ok'),
                scene('db://assets/features/bad.scene', 'bad', true),
            );
            const manager: any = Object.create(BundleManager.prototype);
            Object.assign(manager, {
                options: { buildBundleOnly: true },
                bundleMap: {},
                bundles: [bundle],
                cache: { addAsset() {}, scenes: [], scriptUuids: [], assetUuids: [] },
                updateProcess() {},
            });
            return { manager, added };
        };

        it('ignores a broken scene the filter excludes', async () => {
            const { manager, added } = setup([{ range: 'exclude', type: 'asset', assets: ['bad'] }]);
            await manager.initBundleRootAssets();
            expect(added).toContain('ok');
        });

        it('ignores a broken scene outside the included range', async () => {
            const { manager, added } = setup([{ range: 'include', type: 'url', patchOption: { patchType: 'glob', value: '**/ok.scene' } }]);
            await manager.initBundleRootAssets();
            expect(added).toContain('ok');
        });

        it('still fails when the filter keeps the broken scene', async () => {
            const { manager } = setup([{ range: 'exclude', type: 'asset', assets: ['ok'] }]);
            await expect(manager.initBundleRootAssets()).rejects.toThrow('db://assets/features/bad.scene');
        });
    });

    describe('with a bundle that is not output', () => {
        const setup = (legacyOutput: boolean) => {
            const added: string[] = [];
            const features = { root: 'db://assets/features', output: true, addRootAsset: (asset: { uuid: string }) => added.push(asset.uuid), addScript() {} };
            const legacy = { root: 'db://assets/legacy', output: legacyOutput, addRootAsset() {}, addScript() {} };
            assets.push(
                scene('db://assets/features/ok.scene', 'ok'),
                scene('db://assets/legacy/bad.scene', 'bad', true),
            );
            const manager: any = Object.create(BundleManager.prototype);
            Object.assign(manager, {
                options: {},
                bundleMap: {},
                bundles: [features, legacy],
                cache: { addAsset() {}, scenes: [], scriptUuids: [], assetUuids: [] },
                updateProcess() {},
            });
            return { manager, added };
        };

        it('ignores a broken scene in that bundle', async () => {
            const { manager, added } = setup(false);
            await manager.initBundleRootAssets();
            expect(added).toEqual(['ok']);
        });

        it('keeps pending imports from blocking preview bundle setup', async () => {
            const { manager } = setup(true);
            assets.find(asset => asset.uuid === 'bad').invalid = false;
            manager.options = { preview: true, scenes: [{ uuid: 'bad' }] };
            await expect(manager.initBundleRootAssets()).resolves.toBeUndefined();
        });

        it('still fails when that bundle is output', async () => {
            const { manager } = setup(true);
            await expect(manager.initBundleRootAssets()).rejects.toThrow('db://assets/legacy/bad.scene');
        });
    });
});
