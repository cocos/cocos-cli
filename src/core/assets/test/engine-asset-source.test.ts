'use strict';

describe('engine asset source', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    it('answers with no assets until the asset database module is loaded', async () => {
        const { getEngineAssetSource } = require('../../engine/asset-source') as typeof import('../../engine/asset-source');
        const source = getEngineAssetSource();

        expect(source.queryBundleNames()).toEqual([]);
        expect(source.queryAssetMeta('uuid')).toBeNull();
        expect(source.queryAssetInfo('uuid')).toBeNull();
        await expect(source.getRawInstanceFromImportFile('/missing.json', { uuid: 'uuid', url: 'db://assets/a' })).resolves.toBeNull();
    });

    it('answers from the asset database once the asset database module is loaded', () => {
        const { getEngineAssetSource } = require('../../engine/asset-source') as typeof import('../../engine/asset-source');
        const { assetManager } = require('../index') as typeof import('../index');
        const utils = require('../utils') as typeof import('../utils');
        const meta = { userData: { jointsLength: 4 } };
        const info = { uuid: 'uuid', url: 'db://assets/a', library: { '.json': '/library/a.json' } };
        const queryAssets = jest.spyOn(assetManager, 'queryAssets').mockReturnValue([
            { name: 'renamed', meta: { userData: { bundleName: 'levels' } } },
            { name: 'resources', meta: { userData: {} } },
        ] as any);
        jest.spyOn(assetManager, 'queryAssetMeta').mockReturnValue(meta as any);
        jest.spyOn(assetManager, 'queryAssetInfo').mockReturnValue(info as any);

        const source = getEngineAssetSource();

        expect(source.queryBundleNames()).toEqual(['levels', 'resources']);
        expect(queryAssets).toHaveBeenCalledWith({ isBundle: true });
        expect(source.queryAssetMeta('uuid')).toBe(meta);
        expect(source.queryAssetInfo('uuid')).toBe(info);
        expect(source.getRawInstanceFromImportFile).toBe(utils.getRawInstanceFromImportFile);
    });
});
