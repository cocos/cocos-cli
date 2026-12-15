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

    // Only assert the empty-rejection path here: it throws before getPreviewSettings, so it
    // stays green under CI's EngineLoader module-resolution hijack that breaks builder mocks.
    // Selection rules (bundled fallback / non-bundled prefer) live in check-options.spec.ts.
    it('rejects preview settings when the project has no scene assets at all', async () => {
        mockGetDefaultStartScene.mockReturnValue(undefined);
        mockGetDefaultScenes.mockReturnValue([]);

        await expect(getCachedPreviewSettings('')).rejects.toBeInstanceOf(PreviewNotReadyError);
        expect(mockGetPreviewSettings).not.toHaveBeenCalled();
    });
});
