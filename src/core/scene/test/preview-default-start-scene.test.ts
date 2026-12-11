const mockGetDefaultStartScene = jest.fn();
const mockQueryAssetInfo = jest.fn();
const mockQueryAssetInfos = jest.fn();
const mockGetPreviewSettings = jest.fn();
const mockQueryDefaultBuildConfigByPlatform = jest.fn();
const mockFillIncludeModulesFromProjectConfig = jest.fn();

jest.mock('../../builder/share/common-options-validator', () => ({
    getDefaultStartScene: (...args: unknown[]) => mockGetDefaultStartScene(...args),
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
} from '../runtime/resources/settings';

describe('preview default start scene', () => {
    beforeEach(() => {
        invalidatePreviewSettings();
        mockGetDefaultStartScene.mockReset();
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
        mockGetPreviewSettings.mockImplementation(async (options: { startScene?: string }) => ({
            settings: {
                launch: { launchScene: options.startScene || '' },
                engine: { builtinAssets: ['builtin'] },
                rendering: {},
            },
        }));
    });

    it('leaves the launch scene empty when the project only has bundled scenes', async () => {
        mockGetDefaultStartScene.mockReturnValue(undefined);

        const result = await getCachedPreviewSettings('');

        expect(mockGetDefaultStartScene).toHaveBeenCalled();
        expect(result.settings.launch.launchScene).toBe('');
        expect(mockGetPreviewSettings.mock.calls[0][0].startScene).toBe('');
    });

    it('uses the same launchable scene the build validator would accept', async () => {
        mockGetDefaultStartScene.mockReturnValue('main-scene-uuid');

        const result = await getCachedPreviewSettings('');

        expect(result.settings.launch.launchScene).toBe('main-scene-uuid');
        expect(mockGetPreviewSettings.mock.calls[0][0].startScene).toBe('main-scene-uuid');
    });
});
