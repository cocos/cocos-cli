const mockGetDefaultStartScene = jest.fn();
const mockGetDefaultScenes = jest.fn();
const mockQueryAssetInfo = jest.fn();
const mockQueryAssetInfos = jest.fn();
const mockGetPreviewSettings = jest.fn();
const mockQueryDefaultBuildConfigByPlatform = jest.fn();
const mockFillIncludeModulesFromProjectConfig = jest.fn();

jest.mock('../../builder/share/common-options-validator', () => ({
    getDefaultStartScene: (...args: unknown[]) => mockGetDefaultStartScene(...args),
    getDefaultScenes: (...args: unknown[]) => mockGetDefaultScenes(...args),
    fillIncludeModulesFromProjectConfig: (...args: unknown[]) => mockFillIncludeModulesFromProjectConfig(...args),
}));

jest.mock('../../assets/index', () => ({
    assetDBManager: { ready: true },
    assetManager: {
        queryAssetInfo: (...args: unknown[]) => mockQueryAssetInfo(...args),
        queryAssetInfos: (...args: unknown[]) => mockQueryAssetInfos(...args),
    },
}));

jest.mock('../../builder/index', () => ({
    getPreviewSettings: (...args: unknown[]) => mockGetPreviewSettings(...args),
    queryDefaultBuildConfigByPlatform: (...args: unknown[]) => mockQueryDefaultBuildConfigByPlatform(...args),
}));

import {
    getCachedPreviewSettings,
    invalidatePreviewSettings,
    PreviewNotReadyError,
} from '../runtime/resources/settings';
import { sceneRuntimeResources } from '../runtime/resources';

describe('preview default start scene', () => {
    beforeEach(() => {
        invalidatePreviewSettings();
        mockGetDefaultStartScene.mockReset();
        mockGetDefaultScenes.mockReset();
        mockQueryAssetInfo.mockReset();
        mockQueryAssetInfos.mockReset();
        mockGetPreviewSettings.mockReset();
        mockQueryDefaultBuildConfigByPlatform.mockReset();
        mockFillIncludeModulesFromProjectConfig.mockReset();

        mockQueryDefaultBuildConfigByPlatform.mockResolvedValue({
            startScene: '',
            packages: {},
        });
        mockFillIncludeModulesFromProjectConfig.mockResolvedValue(undefined);
        mockQueryAssetInfo.mockReturnValue(undefined);
        mockQueryAssetInfos.mockReturnValue([]);
        mockGetDefaultScenes.mockReturnValue([]);
        mockGetPreviewSettings.mockImplementation(async (options: { startScene?: string }) => ({
            settings: {
                launch: { launchScene: options.startScene || '' },
                engine: { builtinAssets: ['builtin'] },
                rendering: {},
            },
        }));
    });

    it('uses the first project scene for preview boot when every scene is bundled', async () => {
        mockGetDefaultStartScene.mockReturnValue(undefined);
        mockGetDefaultScenes.mockReturnValue([{
            url: 'db://assets/bundle-a/main.scene',
            uuid: 'bundled-scene-uuid',
            bundle: 'db://assets/bundle-a',
        }]);

        const result = await getCachedPreviewSettings('');

        expect(mockGetDefaultStartScene).toHaveBeenCalled();
        expect(mockGetDefaultScenes).toHaveBeenCalled();
        expect(result.settings.launch.launchScene).toBe('bundled-scene-uuid');
        expect(mockGetPreviewSettings.mock.calls[0][0].startScene).toBe('bundled-scene-uuid');
        // Boot consumer must request a concrete scene asset, never /scene/.json.
        expect(`/scene/${result.settings.launch.launchScene}.json`).toBe('/scene/bundled-scene-uuid.json');
    });

    it('rejects preview settings when the project has no scene assets at all', async () => {
        mockGetDefaultStartScene.mockReturnValue(undefined);
        mockGetDefaultScenes.mockReturnValue([]);

        await expect(getCachedPreviewSettings('')).rejects.toBeInstanceOf(PreviewNotReadyError);
        expect(mockGetPreviewSettings).not.toHaveBeenCalled();
    });

    it('uses the same launchable scene the build validator would accept', async () => {
        mockGetDefaultStartScene.mockReturnValue('main-scene-uuid');

        const result = await getCachedPreviewSettings('');

        expect(result.settings.launch.launchScene).toBe('main-scene-uuid');
        expect(mockGetPreviewSettings.mock.calls[0][0].startScene).toBe('main-scene-uuid');
        expect(mockGetDefaultScenes).not.toHaveBeenCalled();
    });

    it('boot consumer rejects an empty /scene/.json request', async () => {
        const route = sceneRuntimeResources.get!.find((entry) =>
            entry.url instanceof RegExp && entry.url.test('/scene/.json'));
        expect(route).toBeDefined();

        const status = jest.fn().mockReturnThis();
        const json = jest.fn().mockReturnThis();
        const set = jest.fn().mockReturnThis();
        const next = jest.fn();
        await route!.handler(
            { path: '/scene/.json' } as any,
            { status, json, set } as any,
            next,
        );

        expect(set).toHaveBeenCalledWith('Cache-Control', 'no-store');
        expect(status).toHaveBeenCalledWith(400);
        expect(json).toHaveBeenCalledWith(expect.objectContaining({
            error: expect.stringMatching(/Empty launch scene/i),
        }));
        expect(next).not.toHaveBeenCalled();
    });
});
