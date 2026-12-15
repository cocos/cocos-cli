import { configurationRegistry } from '../../configuration';
import { ConfigurationRegistry } from '../../configuration/script/registry';
import { validatorManager } from '../share/validator-manager';
import { PluginManager } from '../manager/plugin';
import builderConfig from '../share/builder-config';
import type { BuildRegistration } from '../registration';
import { BaseConfiguration } from '../../configuration/script/config';
import { configGroups } from '../share/texture-compress';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

jest.mock('../../base/i18n', () => ({
    __esModule: true,
    default: {
        transI18nName(name: string) { return name; },
        t(key: string) { return key; },
        registerLanguagePatch() {},
    },
}));

jest.mock('../../base/console', () => ({
    newConsole: {
        debug: jest.fn(),
        error: jest.fn(),
        success: jest.fn(),
        pluginTask: jest.fn(),
        trackTimeStart: jest.fn(),
        trackTimeEnd: jest.fn(() => 0),
    },
}));

jest.mock('../share/common-options-validator', () => ({
    checkBuildCommonOptionsByKey: jest.fn(),
    checkBundleCompressionSetting: jest.fn(),
}));

jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: {
        commonOptionConfigs: {},
        getProject: jest.fn(),
        setProject: jest.fn(),
    },
}));

jest.mock('../../configuration', () => ({
    configurationRegistry: { register: jest.fn() },
}));

jest.mock('../../../global', () => ({
    GlobalPaths: { workspace: '/tmp/test-workspace', enginePath: '/tmp/test-engine' },
}));


const platform = (id: string): Extract<BuildRegistration, { kind: 'platform' }> => ({
    kind: 'platform', platform: id, extensionId: 'sud.platforms', root: '/arbitrary-layout',
    config: { displayName: id, platformType: 'HTML5' }, hooks: '/arbitrary-layout/platform-hooks.js',
});

describe('explicit build registration', () => {
    let configuration: BaseConfiguration;
    const originalGroups = structuredClone(configGroups);
    let registry: ConfigurationRegistry;
    beforeEach(async () => {
        jest.resetAllMocks();
        Object.assign(configGroups, structuredClone(originalGroups));
        configuration = new BaseConfiguration('builder', { platforms: {} });
        registry = new ConfigurationRegistry();
        await registry.register('builder', configuration);
        jest.mocked(configurationRegistry.register).mockImplementation(registry.register.bind(registry));
        jest.mocked(builderConfig.getProject).mockImplementation(configuration.get.bind(configuration));
        jest.mocked(builderConfig.setProject).mockImplementation(configuration.set.bind(configuration));
    });

    it.each([
        null,
        { platformType: 'web' },
        { platformType: 'web', support: { rgb: [] } },
        { platformType: 'web', support: { rgb: 'jpg', rgba: [] } },
        { platformType: 'web', support: { rgb: [42], rgba: [] } },
        { platformType: 'unknown', support: { rgb: [], rgba: [] } },
    ])('rejects invalid texture declarations before mutating platform state: %j', async texture => {
        const manager = new PluginManager();
        const input = platform('sample-web');
        Object.assign(input.config!, { textureCompressConfig: texture });
        await expect(manager.registerContribution(input)).rejects.toThrow(/platform=sample-web provider=sud.platforms.*field=textureCompressConfig/);
        expect(manager.platformConfig['sample-web']).toBeUndefined();
        expect(manager.configMap['sample-web']).toBeUndefined();
        expect(configGroups).toEqual(originalGroups);
        expect(builderConfig.setProject).not.toHaveBeenCalled();
        Object.assign(input.config!, { textureCompressConfig: { platformType: 'web', support: { rgb: ['etc2_rgb'], rgba: [] } } });
        await manager.registerContribution(input);
        expect(manager.platformConfig['sample-web'].texture?.support.rgb).toContain('etc2_rgb');
        expect(manager.platformConfig['sample-web'].texture?.support.rgb).toContain('jpg');
        expect(manager.platformConfig['sample-web'].texture?.support.rgba).toContain('png');
        expect(input.config!.textureCompressConfig?.support).toEqual({ rgb: ['etc2_rgb'], rgba: [] });
    });

    it('initializes missing platform defaults and preserves other packages and saved settings', async () => {
        const manager = new PluginManager();
        await configuration.set('platforms.android.packages', { android: { appid: 'saved' } }, 'project');
        await configuration.set('platforms.android.packages', { android: { appid: 'local' } }, 'local');
        await expect(configuration.get('platforms.android.packages', 'default')).rejects.toThrow();
        const input = platform('android');
        input.config!.options = { appid: { type: 'string', default: 'default-app' } };
        await manager.registerContribution(input);
        await manager.registerContribution({
            kind: 'plugin', platform: 'android', extensionId: 'acme.stamp', root: '/plugin',
            config: { options: { stamp: { type: 'string', default: 'stable' } } },
        });
        expect(await configuration.get('platforms.android.packages', 'default')).toMatchObject({
            android: { appid: 'default-app' }, 'acme.stamp': { stamp: 'stable' },
        });
        expect(await configuration.get('platforms.android.packages', 'project')).toEqual({ android: { appid: 'saved' } });
        expect(await configuration.get('platforms.android.packages', 'local')).toEqual({ android: { appid: 'local' } });
    });

    it('scopes resource processors to matching platforms and preserves remaining tasks', async () => {
        const root = mkdtempSync(join(tmpdir(), 'build-processors-'));
        try {
            const assetHandlers = join(root, 'processors.cjs');
            writeFileSync(assetHandlers, 'exports.compressTextures = async tasks => { tasks.splice(0, 1); };');
            const manager = new PluginManager();
            await manager.registerContribution(platform('web-a'));
            await manager.registerContribution(platform('web-b'));
            await manager.registerContribution({ kind: 'plugin', platform: 'web-a', extensionId: 'acme.textures', root, assetHandlers });
            const handlers = manager.getAssetHandlers('compressTextures', 'web-a');
            const tasks = [{ uuid: 'handled' }, { uuid: 'remaining' }];
            await handlers.handles['acme.textures'](tasks);
            expect(tasks).toEqual([{ uuid: 'remaining' }]);
            expect(handlers.required).toEqual(['acme.textures']);
            expect(manager.getAssetHandlers('compressTextures', 'web-b').pkgNameOrder).toEqual([]);
            expect(manager.getAssetHandlers('compressTextures').pkgNameOrder).toEqual([]);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('registers multiple platforms without manifest, config entry or language directory', async () => {
        const manager = new PluginManager();
        await manager.registerContribution(platform('web-a'));
        await manager.registerContribution(platform('web-b'));
        expect(manager.getHooksInfo('web-a').infos).toEqual({
            'web-a': { path: '/arbitrary-layout/platform-hooks.js', internal: true },
        });
        expect(manager.getHooksInfo('web-b').infos).toEqual({
            'web-b': { path: '/arbitrary-layout/platform-hooks.js', internal: true },
        });
    });

    it('keeps dotted plugin parameter keys intact and accepts parameter-only contributions', async () => {
        const manager = new PluginManager();
        await manager.registerContribution(platform('web-a'));
        const func = jest.fn(() => true);
        const config = { options: { stamp: { type: 'string' as const, default: 'stable' } }, verifyRuleMap: { stamp: { func, message: 'Invalid stamp' } } };
        await manager.registerContribution({ kind: 'plugin', platform: 'web-a', extensionId: 'acme.stamp', root: '/nonexistent', config });
        expect(manager.pkgOptionConfigs['web-a']['acme.stamp']).toEqual(config.options);
        expect(await configuration.get('platforms.web-a.packages', 'default')).toMatchObject({ 'acme.stamp': { stamp: 'stable' } });
        expect(manager.getHooksInfo('web-a').infos['acme.stamp']).toBeUndefined();
        expect(config).toEqual({ options: { stamp: { type: 'string', default: 'stable' } }, verifyRuleMap: { stamp: { func, message: 'Invalid stamp' } } });
    });

    it('allows hook-only contributions with the existing public callback convention', async () => {
        const manager = new PluginManager();
        await manager.registerContribution(platform('web-a'));
        await manager.registerContribution({ kind: 'plugin', platform: 'web-a', extensionId: 'acme.hooks', root: '/hooks', hooks: '/hooks/after.js' });
        expect(manager.getHooksInfo('web-a').infos['acme.hooks']).toEqual({ path: '/hooks/after.js', internal: false });
    });

    it('rejects conflicts even when registrations arrive concurrently', async () => {
        const manager = new PluginManager();
        const results = await Promise.allSettled([manager.registerContribution(platform('web-a')), manager.registerContribution({ ...platform('web-a'), extensionId: 'other.platforms' })]);
        expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
        expect(String((results[1] as PromiseRejectedResult).reason)).toContain('providers=sud.platforms,other.platforms');
    });

    it('rejects unattached contributions without implicitly discovering platforms', async () => {
        const manager = new PluginManager();
        await expect(manager.registerContribution({ kind: 'plugin', platform: 'missing', extensionId: 'acme.hooks', root: '/hooks', hooks: '/hooks/hooks.js' })).rejects.toThrow('not registered');
    });
    it('rejects unknown kinds before modifying the registry', async () => {
        const manager = new PluginManager();
        await expect(manager.registerContribution({ ...platform('web-a'), kind: 'other' } as unknown as Parameters<PluginManager['registerContribution']>[0])).rejects.toThrow('Unsupported build registration kind');
        expect(manager.platformConfig['web-a']).toBeUndefined();
    });

    it('does not publish partially registered platforms and can retry after metadata failure', async () => {
        const manager = new PluginManager();
        const input = platform('transaction-platform');
        input.config.options = { enabled: { type: 'boolean', default: true } };
        input.config.verifyRuleMap = { reviewRule: { func: () => false, message: 'failed rule' } };
        input.config.textureCompressConfig = { platformType: 'web', support: { rgb: ['review_format'], rgba: [] } };
        const addRule = jest.spyOn(validatorManager, 'addRule');
        let reject!: (error: Error) => void;
        let entered!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        jest.mocked(configurationRegistry.register).mockImplementationOnce(() => {
            entered();
            return new Promise((_, fail) => { reject = fail; });
        });
        const attempt = manager.registerContribution(input);
        await started;
        expect(manager.getRegisteredPlatforms()).toEqual([]);
        expect(manager.queryPlatformConfig()).toEqual([]);
        expect(manager.getHooksInfo(input.platform).pkgNameOrder).toEqual([]);
        reject(new Error('metadata unavailable'));
        await expect(attempt).rejects.toThrow('metadata unavailable');
        expect(manager.configMap[input.platform]).toBeUndefined();
        expect(manager.pkgOptionConfigs[input.platform]).toBeUndefined();
        expect(configGroups).toEqual(originalGroups);
        expect(configuration.getDefaultConfig()).toEqual({ platforms: {} });
        expect(await registry.getMetadata()).toEqual([]);
        expect(addRule).not.toHaveBeenCalled();
        await manager.registerContribution(input);
        expect(manager.getRegisteredPlatforms()).toEqual([input.platform]);
        expect(await configuration.get(`platforms.${input.platform}.packages`, 'default')).toEqual({ [input.platform]: { enabled: true } });
        expect(configGroups.web.support.rgb).toContain('review_format');
        expect(addRule).toHaveBeenCalledTimes(1);
        addRule.mockRestore();
    });

    it('failed addon registration preserves existing defaults, metadata and hooks', async () => {
        const manager = new PluginManager();
        await manager.registerContribution(platform('web-a'));
        const before = { defaults: structuredClone(configuration.getDefaultConfig()), metadata: await registry.getMetadata(), hooks: manager.getHooksInfo('web-a') };
        const input: BuildRegistration = { kind: 'plugin', platform: 'web-a', extensionId: 'vendor.failure', root: '/addon', hooks: '/addon/hooks.js', config: {
            options: { flag: { type: 'boolean', default: true } },
            commonOptions: { debug: { default: false } },
            customBuildStages: [{ name: 'inspect', displayName: 'Inspect', hook: 'inspect' }],
        } };
        jest.mocked(configurationRegistry.register).mockRejectedValueOnce(new Error('cannot register metadata'));
        await expect(manager.registerContribution(input)).rejects.toThrow('cannot register metadata');
        expect(configuration.getDefaultConfig()).toEqual(before.defaults);
        expect(await registry.getMetadata()).toEqual(before.metadata);
        expect(manager.getHooksInfo('web-a')).toEqual(before.hooks);
        expect(manager.configMap['web-a']['vendor.failure']).toBeUndefined();
        expect(manager.getBuildStageConfigByPlatform('web-a' as never)).toBeNull();
        await manager.registerContribution(input);
        expect(manager.getHooksInfo('web-a').pkgNameOrder).toEqual(['web-a', 'vendor.failure']);
    });

    it('sorts dynamic platform hooks first and isolates addon priorities across platforms', async () => {
        const manager = new PluginManager();
        for (const id of ['dynamic-a', 'dynamic-b']) { await manager.registerContribution(platform(id)); }
        const addon = (id: string, extensionId: string, priority: number): BuildRegistration => ({
            kind: 'plugin', platform: id, extensionId, root: '/addon', hooks: '/addon/hooks.js', config: { priority,
                customBuildStages: [{ name: extensionId, displayName: extensionId, hook: extensionId }],
            },
        });
        await manager.registerContribution(addon('dynamic-a', 'vendor.shared', 10));
        await manager.registerContribution(addon('dynamic-a', 'vendor.other', 5));
        expect(manager.getHooksInfo('dynamic-a').pkgNameOrder).toEqual(['dynamic-a', 'vendor.shared', 'vendor.other']);
        await manager.registerContribution(addon('dynamic-b', 'vendor.shared', 0));
        await manager.registerContribution(addon('dynamic-b', 'vendor.other', 5));
        expect(manager.getHooksInfo('dynamic-a').pkgNameOrder).toEqual(['dynamic-a', 'vendor.shared', 'vendor.other']);
        expect(manager.getHooksInfo('dynamic-b').pkgNameOrder).toEqual(['dynamic-b', 'vendor.other', 'vendor.shared']);
        expect(manager.getBuildStageConfigByPlatform('dynamic-a' as never)!.buttons.map((item: { name: string }) => item.name)).toEqual(['vendor.shared', 'vendor.other']);
        expect(manager.queryPlatformConfig().find(item => item.platform === 'dynamic-a')?.customBuildStages?.map(item => item.name)).toEqual(['vendor.shared', 'vendor.other']);
    });

    it('isolates processor ordering for the same extension on multiple platforms', async () => {
        const root = mkdtempSync(join(tmpdir(), 'processor-priority-'));
        try {
            const file = join(root, 'handlers.cjs');
            writeFileSync(file, 'exports.compressTextures = async tasks => tasks;');
            const manager = new PluginManager();
            for (const id of ['dynamic-a', 'dynamic-b']) {
                await manager.registerContribution({ ...platform(id), assetHandlers: file });
                for (const [extensionId, priority] of [['vendor.shared', id === 'dynamic-a' ? 10 : 0], ['vendor.other', 5]] as const) {
                    await manager.registerContribution({ kind: 'plugin', platform: id, extensionId, root, assetHandlers: file, config: { priority } });
                }
            }
            expect(manager.getAssetHandlers('compressTextures', 'dynamic-a').pkgNameOrder).toEqual(['dynamic-a', 'vendor.shared', 'vendor.other']);
            expect(manager.getAssetHandlers('compressTextures', 'dynamic-b').pkgNameOrder).toEqual(['dynamic-b', 'vendor.other', 'vendor.shared']);
            expect(manager.getAssetHandlers('compressTextures').pkgNameOrder).toEqual([]);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('updates the Builder cache, settings and configuration queries without renaming the platform', async () => {
        const manager = new PluginManager();
        const input = platform('web-a');
        input.config.displayName = 'Registered';
        input.config.assetBundleConfig = { platformType: 'web', supportedCompressionTypes: ['none'] };
        input.config.textureCompressConfig = { platformType: 'web', support: { rgb: [], rgba: [] } };
        await manager.registerContribution(input);
        const defaults = structuredClone(configuration.getDefaultConfig());
        const readNames = () => [
            manager.platformConfig['web-a'].name,
            manager.queryPlatformConfig()[0].displayName,
            manager.getTexturePlatformConfigs()['web-a'].name,
            manager.queryBundleConfig().web.platformConfigs['web-a'].platformName,
            manager.queryTextureCompressConfig().platformRenderConfigs.web.platformConfigs['web-a'].platformName,
        ];
        const title = async () => (await registry.getMetadata()).find(node => node.id === 'builder.platforms.web-a')!.title;
        const originalTitle = await title();
        expect(originalTitle).toContain('Registered');
        expect(manager.getPlatformDisplayName('web-a')).toBe('Registered');
        expect(manager.getPlatformDisplayName('web-a', 'web-a')).toBe('web-a');
        const names = { 'web-a': ' Mobile ' };
        manager.updatePlatformDisplayNames(names);
        names['web-a'] = 'Mutated';
        expect(readNames()).toEqual(Array(5).fill('Mobile'));
        expect(await title()).toBe(originalTitle.replace('Registered', 'Mobile'));
        expect(manager.getPlatformDisplayName('web-a')).toBe('Mobile');
        expect(manager.getPlatformDisplayName('web-a', 'web-a')).toBe('Mobile');
        expect(manager.getRegisteredPlatforms()).toEqual(['web-a']);
        expect(configuration.getDefaultConfig()).toEqual(defaults);
        expect(input.config.displayName).toBe('Registered');
        manager.updatePlatformDisplayNames({});
        expect(readNames()).toEqual(Array(5).fill('Registered'));
        expect(await title()).toBe(originalTitle);
        expect(manager.getPlatformDisplayName('web-a')).toBe('Registered');
        expect(manager.getPlatformDisplayName('web-a', 'web-a')).toBe('web-a');
    });

    it('applies names supplied before registration and replaces the entire map atomically', async () => {
        const manager = new PluginManager();
        expect(manager.getPlatformDisplayName('web-a')).toBe('web-a');
        manager.updatePlatformDisplayNames({ 'web-a': 'First' });
        expect(manager.getPlatformDisplayName('web-a')).toBe('First');
        await manager.registerContribution(platform('web-a'));
        expect(manager.platformConfig['web-a'].name).toBe('First');
        expect(() => manager.updatePlatformDisplayNames({ 'web-a': 'Partial', other: ' ' })).toThrow(TypeError);
        expect(() => manager.updatePlatformDisplayNames({ constructor: 'Invalid' })).toThrow(TypeError);
        expect(manager.queryPlatformConfig()[0].displayName).toBe('First');
        manager.updatePlatformDisplayNames({ 'web-b': 'Second' });
        await manager.registerContribution(platform('web-b'));
        expect(manager.queryPlatformConfig().map(item => item.displayName)).toEqual(['web-a', 'Second']);
        const other = new PluginManager();
        await other.registerContribution(platform('web-b'));
        expect(other.queryPlatformConfig()[0].displayName).toBe('web-b');
    });

    it('reports native template instances using registered platform capabilities', async () => {
        const manager = new PluginManager();
        const input = platform('partner-windows');
        input.config.platformType = 'WINDOWS';
        input.config.assetBundleConfig = { platformType: 'native', supportedCompressionTypes: ['merge_dep'] };
        await manager.registerContribution(input);
        expect(manager.queryPlatformConfig()[0].isNative).toBe(true);
        await manager.registerContribution(platform('web-a'));
        expect(manager.queryPlatformConfig()[1].isNative).toBe(false);
    });

});
