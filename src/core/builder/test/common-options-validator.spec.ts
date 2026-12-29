import { resolve } from 'path';

const mockGetConfig = jest.fn();
const mockGetInfo = jest.fn();
const mockFilterEngineModules = jest.fn();

jest.mock('../../engine', () => ({
    Engine: {
        getConfig: mockGetConfig,
        getInfo: mockGetInfo,
        filterEngineModules: mockFilterEngineModules,
    },
}));

jest.mock('../../assets/manager/asset', () => ({
    __esModule: true,
    default: {
        queryAsset: jest.fn(),
        queryAssets: jest.fn(() => []),
        queryUrl: jest.fn(),
    },
}));

function createEngineConfig(overrides: Record<string, any> = {}) {
    return {
        designResolution: { width: 960, height: 640 },
        renderPipeline: '',
        physicsConfig: { defaultMaterial: '' },
        customLayers: [],
        sortingLayers: [],
        macroConfig: {},
        includeModules: ['default-module'],
        splashScreen: {},
        ...overrides,
    };
}

describe('common-options-validator', () => {
    describe('built-in server options', () => {
        it.each([[undefined, false], ['false', false], ['true', true]])('normalizes %s to %s', async (value, expected) => {
            const { checkBuildCommonOptionsByKey } = await import('../share/common-options-validator');
            expect(await checkBuildCommonOptionsByKey('useBuiltinServer', value, {} as any)).toMatchObject({ valid: true, fixedValue: expected });
        });
        it.each([0, 1, null, {}, 'yes'])('rejects invalid value %s', async value => {
            const { checkBuildCommonOptionsByKey } = await import('../share/common-options-validator');
            expect(await checkBuildCommonOptionsByKey('useBuiltinServer', value, {} as any)).toMatchObject({ valid: false });
        });
        it.each([true, 'true'])('skips unused manual server when enabled: %s', async useBuiltinServer => {
            const { checkBuildCommonOptionsByKey } = await import('../share/common-options-validator');
            expect(await checkBuildCommonOptionsByKey('server', 'old-invalid-url', { useBuiltinServer } as any)).toMatchObject({ valid: true });
        });
    });
    beforeEach(() => {
        jest.clearAllMocks();
        mockGetInfo.mockReturnValue({ version: 'test' });
        mockFilterEngineModules.mockImplementation(async (includeModules) => ({
            includeModules: [...includeModules], moduleToFallBack: {},
        }));
    });

    describe('checkProjectSetting', () => {
        it.each([false, true])('respects explicit debug-renderer selection: %s', async (enabled) => {
            mockGetConfig.mockReturnValue(createEngineConfig());
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { includeModules: enabled ? ['base', 'debug-renderer'] : ['base'] } as any;
            await checkProjectSetting(options);
            expect(options.includeModules.includes('debug-renderer')).toBe(enabled);
        });

        it('keeps debug-renderer disabled by a panel override', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig({ includeModules: ['base', 'debug-renderer'] }));
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { overwriteProjectSettings: { includeModules: { 'debug-renderer': 'off' } } } as any;
            await checkProjectSetting(options);
            expect(options.includeModules).toEqual(['base']);
        });

        it('merges selected profile flags with explicit flags without changing the profile', async () => {
            const flags = { LOAD_SPINE_MANUALLY: true, LOAD_BULLET_MANUALLY: true };
            mockGetConfig.mockReturnValue(createEngineConfig({
                flags: { LOAD_SPINE_MANUALLY: false },
                configs: { selected: { includeModules: ['base'], flags } },
            }));
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { engineModulesConfigKey: 'selected', flags: { LOAD_BULLET_MANUALLY: false } } as any;
            await checkProjectSetting(options);
            expect(options.flags).toEqual({ LOAD_SPINE_MANUALLY: true, LOAD_BULLET_MANUALLY: false });
            expect(flags).toEqual({ LOAD_SPINE_MANUALLY: true, LOAD_BULLET_MANUALLY: true });
        });

        it('uses effective global flags when no profile is selected', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig({ flags: { LOAD_SPINE_MANUALLY: true } }));
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {} as any;
            await checkProjectSetting(options);
            expect(options.flags.LOAD_SPINE_MANUALLY).toBe(true);
        });

        it('aggregates graphics for a selected profile before applying panel overrides', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig({
                graphics: { pipeline: 'legacy-pipeline', 'custom-pipeline-post-process': false },
                configs: { selected: { includeModules: ['base', 'custom-pipeline', 'custom-pipeline-post-process'] } },
            }));
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { engineModulesConfigKey: 'selected' } as any;
            await checkProjectSetting(options);
            expect(options.includeModules).toEqual(['base', 'legacy-pipeline']);
            expect(options.customPipeline).toBe(false);
        });

        it.each([false, true])('filters before panel overrides with empty flags like Editor, preview: %s', async (preview) => {
            mockGetConfig.mockReturnValue(createEngineConfig());
            mockFilterEngineModules.mockResolvedValue({ includeModules: ['base'], moduleToFallBack: { webview: '' } });
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const { checkProjectSetting } = await import('../share/common-options-validator');
                const options = {
                    includeModules: ['base', 'webview'], platformType: 'WECHAT', preview,
                    flags: { LOAD_SPINE_MANUALLY: true },
                    overwriteProjectSettings: { includeModules: { webview: 'on' } },
                } as any;
                await checkProjectSetting(options);
                expect(mockFilterEngineModules).toHaveBeenCalledWith(['base', 'webview'], {
                    mode: preview ? 'PREVIEW' : 'BUILD', platform: 'WECHAT', flags: {},
                });
                // Editor 允许面板在基础过滤之后重新开启模块，不再次过滤面板结果。
                expect(options.includeModules).toContain('webview');
                expect(options.flags.LOAD_SPINE_MANUALLY).toBe(true);
                expect(mockFilterEngineModules).toHaveBeenCalledTimes(1);
                expect(warn).toHaveBeenCalledWith(expect.stringContaining('webview'));
            } finally {
                warn.mockRestore();
            }
        });

        it.each([
            ['on', false, true], ['off', true, false], ['inherit-project-setting', true, true],
        ])('applies cleanupImageCache %s', async (setting, initial, expected) => {
            const macroConfig = { CLEANUP_IMAGE_CACHE: initial };
            mockGetConfig.mockReturnValue(createEngineConfig({ macroConfig }));
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { overwriteProjectSettings: { macroConfig: { cleanupImageCache: setting } } } as any;
            await checkProjectSetting(options);
            expect(options.macroConfig.CLEANUP_IMAGE_CACHE).toBe(expected);
            expect(macroConfig.CLEANUP_IMAGE_CACHE).toBe(initial);
        });

        it.each([
            { customPipeline: true, modules: ['base', 'legacy-pipeline'], expected: false },
            { customPipeline: false, modules: ['base', 'custom-pipeline'], expected: true },
        ])('derives customPipeline from final modules: $expected', async ({ customPipeline, modules, expected }) => {
            mockGetConfig.mockReturnValue(createEngineConfig());
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { includeModules: modules, customPipeline } as any;

            await checkProjectSetting(options);

            expect(options.customPipeline).toBe(expected);
        });

        it('does not restore custom pipeline after a panel override disables it', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig());
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {
                includeModules: ['base', 'custom-pipeline', 'custom-pipeline-builtin-scripts'],
                customPipeline: true,
                overwriteProjectSettings: { includeModules: { 'custom-pipeline': 'off' } },
            } as any;

            await checkProjectSetting(options);

            expect(options.customPipeline).toBe(false);
            expect(options.includeModules).not.toContain('custom-pipeline');
        });

        it.each([false, true])('applies panel overrides with explicit modules: %s', async (explicit) => {
            const modules = ['base', 'physics-ammo', 'gfx-webgl', 'webview'];
            mockGetConfig.mockReturnValue(createEngineConfig({
                configs: { selected: { includeModules: modules } },
            }));
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {
                engineModulesConfigKey: 'selected',
                ...(explicit ? { includeModules: modules } : {}),
                overwriteProjectSettings: {
                    includeModules: {
                        physics: 'physics-builtin',
                        'gfx-webgl2': 'on',
                        webview: 'off',
                        'gfx-webgl': 'inherit-project-setting',
                        'custom-pipeline': 'on',
                    },
                },
            } as any;

            await checkProjectSetting(options);

            expect(options.includeModules).toEqual([
                'base', 'physics-builtin', 'gfx-webgl', 'gfx-webgl2', 'custom-pipeline',
            ]);
            expect(options.customPipeline).toBe(true);
            expect(modules).toEqual(['base', 'physics-ammo', 'gfx-webgl', 'webview']);
        });

        it('uses engineModulesConfigKey to select includeModules from Engine config', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig({
                configs: {
                    defaultConfig: {
                        includeModules: ['default-module'],
                    },
                    migrationsConfig: {
                        includeModules: ['migration-module'],
                    },
                    'custom-config-97fe9ed0-e4b5-4f54-a122-959feba4586e': {
                        includeModules: ['base', 'gfx-webgl', 'webview'],
                    },
                },
                globalConfigKey: 'migrationsConfig',
            }));

            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {
                engineModulesConfigKey: 'custom-config-97fe9ed0-e4b5-4f54-a122-959feba4586e',
            } as any;

            await checkProjectSetting(options);

            expect(options.includeModules).toEqual(['base', 'gfx-webgl', 'webview']);
        });

        it('uses Engine includeModules when engineModulesConfigKey is not specified', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig({
                includeModules: ['2d', '3d', 'base'],
                configs: {
                    defaultConfig: {
                        includeModules: ['default-module'],
                    },
                    migrationsConfig: {
                        includeModules: ['migration-module'],
                    },
                },
                globalConfigKey: 'migrationsConfig',
            }));

            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {} as any;

            await checkProjectSetting(options);

            expect(options.includeModules).toEqual(['2d', '3d', 'base']);
        });

        it('replaces stale includeModules when a profile is selected', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig({
                configs: {
                    custom: {
                        includeModules: ['custom-module'],
                    },
                },
            }));

            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {
                engineModulesConfigKey: 'custom',
                includeModules: ['explicit-module'],
            } as any;

            await checkProjectSetting(options);

            expect(options.includeModules).toEqual(['custom-module']);
        });

        it('preserves explicit modules when no profile key is provided', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig());
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { includeModules: ['explicit-module'] } as any;
            await checkProjectSetting(options);
            expect(options.includeModules).toEqual(['explicit-module']);
        });

        it('refreshes modules when the profile key or profile contents change', async () => {
            const configs = {
                first: { includeModules: ['base', 'first-module'] },
                second: { includeModules: ['base', 'second-module'] },
            };
            const config = createEngineConfig({ configs });
            mockGetConfig.mockReturnValue(config);
            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = { engineModulesConfigKey: 'first' } as any;
            await checkProjectSetting(options);
            expect(options.includeModules).toEqual(['base', 'first-module']);
            options.engineModulesConfigKey = 'second';
            await checkProjectSetting(options);
            expect(options.includeModules).toEqual(['base', 'second-module']);
            configs.second.includeModules = ['base', 'updated-module'];
            await checkProjectSetting(options);
            expect(options.includeModules).toEqual(['base', 'updated-module']);
        });

        it('throws when engineModulesConfigKey does not exist', async () => {
            mockGetConfig.mockReturnValue(createEngineConfig({
                configs: {
                    custom: {
                        includeModules: ['custom-module'],
                    },
                },
            }));

            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {
                engineModulesConfigKey: 'missing',
            } as any;

            await expect(checkProjectSetting(options)).rejects.toThrow('Invalid engineModulesConfigKey: missing');
        });

        it('does not mutate objects from Engine config when filling project settings', async () => {
            const engineConfig = createEngineConfig({
                designResolution: { width: 1280, height: 720 },
                physicsConfig: { defaultMaterial: '' },
                customLayers: [{ name: 'LayerA', value: 1 }],
                sortingLayers: [{ id: 1, name: 'SortingA' }],
                macroConfig: { ENABLE_FOO: true },
                splashScreen: { totalTime: 1000 },
            });
            mockGetConfig.mockReturnValue(engineConfig);

            const { checkProjectSetting } = await import('../share/common-options-validator');
            const options = {} as any;

            await checkProjectSetting(options);

            options.designResolution.width = 1;
            options.physicsConfig.defaultMaterial = 'changed';
            options.customLayers[0].name = 'ChangedLayer';
            options.sortingLayers[0].name = 'ChangedSorting';
            options.macroConfig.ENABLE_FOO = false;
            options.splashScreen.totalTime = 1;

            expect(engineConfig.designResolution).toEqual({ width: 1280, height: 720 });
            expect(engineConfig.physicsConfig).toEqual({ defaultMaterial: '' });
            expect(engineConfig.customLayers).toEqual([{ name: 'LayerA', value: 1 }]);
            expect(engineConfig.sortingLayers).toEqual([{ id: 1, name: 'SortingA' }]);
            expect(engineConfig.macroConfig).toEqual({ ENABLE_FOO: true });
            expect(engineConfig.splashScreen).toEqual({ totalTime: 1000 });
        });
    });

    describe('handleOverwriteProjectSettings', () => {
        it('does not mutate the original includeModules array while applying overwrites', async () => {
            const { handleOverwriteProjectSettings } = await import('../share/common-options-validator');
            const includeModules = ['base', 'physics-builtin'];
            const options = {
                includeModules,
                overwriteProjectSettings: {
                    includeModules: {
                        webview: 'on',
                        physics: 'physics-physx',
                    },
                },
            } as any;

            handleOverwriteProjectSettings(options);

            expect(includeModules).toEqual(['base', 'physics-builtin']);
            expect(options.includeModules).toEqual(['base', 'physics-physx', 'webview']);
        });
    });

    describe('applyBuildCustomPipelineFallback', () => {
        const SWITCH_KEY = 'COCOS_PERF_BUILD_CUSTOM_PIPELINE_FALLBACK';
        const savedEnv = process.env[SWITCH_KEY];

        afterEach(() => {
            if (savedEnv === undefined) {
                delete process.env[SWITCH_KEY];
            } else {
                process.env[SWITCH_KEY] = savedEnv;
            }
        });

        it('changes Deferred macroConfig to Builtin on a clone and adds custom-pipeline-builtin-scripts when enabled', async () => {
            delete process.env[SWITCH_KEY];
            const { refreshPerfSwitchCache } = await import('../../base/perf-switches');
            refreshPerfSwitchCache();
            const { applyBuildCustomPipelineFallback } = await import('../share/common-options-validator');
            const originalMacro = { CUSTOM_PIPELINE_NAME: 'Deferred', ENABLE_WEBGL_ANTIALIAS: false };
            const options = { macroConfig: originalMacro, includeModules: ['base', 'custom-pipeline'], customPipeline: true };
            try {
                expect(applyBuildCustomPipelineFallback(options)).toBe(true);
                expect(options.macroConfig).not.toBe(originalMacro);
                expect(options.macroConfig).toEqual({ CUSTOM_PIPELINE_NAME: 'Builtin', ENABLE_WEBGL_ANTIALIAS: false });
                expect(originalMacro.CUSTOM_PIPELINE_NAME).toBe('Deferred');
                expect(options.includeModules).toEqual(['base', 'custom-pipeline', 'custom-pipeline-builtin-scripts']);
            } finally {
                refreshPerfSwitchCache();
            }
        });

        it('is a no-op for non-Deferred pipelines or when switch is off', async () => {
            const { refreshPerfSwitchCache } = await import('../../base/perf-switches');
            const { applyBuildCustomPipelineFallback } = await import('../share/common-options-validator');
            try {
                process.env[SWITCH_KEY] = 'off';
                refreshPerfSwitchCache();
                const offOptions = { macroConfig: { CUSTOM_PIPELINE_NAME: 'Deferred' }, includeModules: ['custom-pipeline'] };
                expect(applyBuildCustomPipelineFallback(offOptions)).toBe(false);
                expect(offOptions.macroConfig.CUSTOM_PIPELINE_NAME).toBe('Deferred');

                process.env[SWITCH_KEY] = '1';
                refreshPerfSwitchCache();
                const builtinOptions = { macroConfig: { CUSTOM_PIPELINE_NAME: 'Builtin' }, includeModules: ['custom-pipeline'] };
                expect(applyBuildCustomPipelineFallback(builtinOptions)).toBe(false);
                expect(builtinOptions.macroConfig.CUSTOM_PIPELINE_NAME).toBe('Builtin');
            } finally {
                refreshPerfSwitchCache();
            }
        });

        it('checkProjectSetting applies formal build pipeline fallback end-to-end when enabled', async () => {
            const { refreshPerfSwitchCache } = await import('../../base/perf-switches');
            process.env[SWITCH_KEY] = '1';
            refreshPerfSwitchCache();
            mockGetConfig.mockReturnValue(createEngineConfig({
                macroConfig: { CUSTOM_PIPELINE_NAME: 'Deferred' },
                includeModules: ['base', 'custom-pipeline'],
            }));
            try {
                const { checkProjectSetting } = await import('../share/common-options-validator');
                const options = {} as any;
                await checkProjectSetting(options);
                expect(options.macroConfig.CUSTOM_PIPELINE_NAME).toBe('Builtin');
                expect(options.customPipeline).toBe(true);
                expect(options.includeModules).toEqual(expect.arrayContaining(['custom-pipeline', 'custom-pipeline-builtin-scripts']));
            } finally {
                refreshPerfSwitchCache();
            }
        });
    });
});


describe('registered native platform validation', () => {
    it.each(['outputName', 'buildPath'])('validates %s by registered capability, not platform ID', async key => {
        const { pluginManager } = await import('../manager/plugin');
        const { checkBuildCommonOptionsByKey } = await import('../share/common-options-validator');
        const platform = 'partner-native-review';
        const options = { platform } as any;
        const value = key === 'outputName' ? '测试' : resolve('测试', 'build');
        try {
            pluginManager.platformConfig[platform] = { type: 'native' } as any;
            expect(await checkBuildCommonOptionsByKey(key, value, options)).toMatchObject({
                valid: false, level: 'error',
            });
            pluginManager.platformConfig[platform].type = 'web';
            expect(await checkBuildCommonOptionsByKey(key, value, options)).toMatchObject({ valid: true });
        } finally { delete pluginManager.platformConfig[platform]; }
    });
});
