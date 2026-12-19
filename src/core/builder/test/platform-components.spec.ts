/**
 * 按组件下载的 CLI 里，构建目标平台的组件不一定在本机：
 * 不经过命令入口的调用（MCP 的 builder-build）、等锁期间别的进程装好了组件、
 * 合并构建里单独打包的子平台，都要能把平台找到并注册。
 */
const mockEnsurePlatformComponents = jest.fn(async (_platform: string) => [] as string[]);
const mockIsPlatformInstalled = jest.fn((_platform: string) => true);
const mockIsPlatformPluginInstalled = jest.fn((_directory: string, _platform: string) => true);

jest.mock('../../../entry/components', () => ({
    ensurePlatformComponents: mockEnsurePlatformComponents,
    isPlatformInstalled: mockIsPlatformInstalled,
    isPlatformPluginInstalled: mockIsPlatformPluginInstalled,
}));

jest.mock('../../base/i18n', () => ({
    __esModule: true,
    default: {
        transI18nName(name: string) { return name; },
        t(key: string) { return key; },
        setLanguage() {},
        registerLanguagePatch() {},
        _lang: 'en',
    },
}));

jest.mock('../share/common-options-validator', () => ({
    checkBuildCommonOptionsByKey: jest.fn(),
    checkBundleCompressionSetting: jest.fn(),
}));

jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: { commonOptionConfigs: {} },
}));

jest.mock('../share/texture-compress', () => ({
    configGroups: {},
}));

jest.mock('../../configuration', () => ({
    configurationRegistry: { register: jest.fn() },
}));

jest.mock('../../../global', () => ({
    GlobalPaths: { workspace: '/tmp/test-workspace' },
}));

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PluginManager } from '../manager/plugin';

type Internals = {
    platformRegisterInfoPool: Map<string, { path: string; config: { displayName?: string } }>;
    platformRoots: () => Array<{ root: string; builtin: boolean }>;
    scanPlatforms: () => Promise<void>;
    registerContribution: (input: { platform: string }) => Promise<void>;
    ensurePlatformRegistered: (platform: string) => Promise<void>;
};

describe('platform components of a CLI that downloads them on demand', () => {
    let manager: PluginManager;
    let internals: Internals;
    /** 平台目录里“现在”有哪些平台，扫描时才会进池子 */
    let installed: Set<string>;
    let scans: number;

    beforeEach(() => {
        mockEnsurePlatformComponents.mockReset().mockResolvedValue([]);
        manager = new PluginManager();
        internals = manager as unknown as Internals;
        installed = new Set();
        scans = 0;
        jest.spyOn(internals, 'scanPlatforms').mockImplementation(async () => {
            scans++;
            for (const platform of installed) {
                if (!internals.platformRegisterInfoPool.has(platform)) {
                    internals.platformRegisterInfoPool.set(platform, { platform, pkgName: platform, path: `/plugins/${platform}`, config: {}, hooks: '' } as never);
                }
            }
        });
        jest.spyOn(internals, 'registerContribution').mockImplementation(async input => {
            manager.platformConfig[input.platform] = { platformType: 'ANDROID' } as never;
        });
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('ensurePlatform downloads the component, rescans and registers a platform that is not on this machine yet', async () => {
        mockEnsurePlatformComponents.mockImplementation(async platform => { installed.add(platform); return ['native-android']; });
        expect(manager.checkPlatform('android')).toBe(false);
        await expect(manager.ensurePlatform('android')).resolves.toBe(true);
        expect(mockEnsurePlatformComponents).toHaveBeenCalledWith('android');
        expect(manager.checkPlatform('android')).toBe(true);
    });

    it('rescans even when this process installed nothing, because another process may have installed it while waiting for the lock', async () => {
        installed.add('android'); // 别的进程装好的
        mockEnsurePlatformComponents.mockResolvedValue([]); // 本进程等锁之后什么都不用装
        await expect(manager.ensurePlatform('android')).resolves.toBe(true);
        expect(scans).toBe(1);
        expect(manager.checkPlatform('android')).toBe(true);
    });

    it('register finds a platform another process installed meanwhile instead of failing', async () => {
        installed.add('google-play');
        await manager.register('google-play');
        expect(internals.registerContribution).toHaveBeenCalledWith(expect.objectContaining({ platform: 'google-play' }));
    });

    it('a platform that no component provides stays unsupported and does not throw from ensurePlatform', async () => {
        await expect(manager.ensurePlatform('nowhere')).resolves.toBe(false);
        await expect(manager.register('nowhere')).rejects.toThrow('Can not find platform register info for nowhere');
    });

    it('does not download or rescan for a platform that is already registered', async () => {
        manager.platformConfig.android = { platformType: 'ANDROID' } as never;
        await expect(manager.ensurePlatform('android')).resolves.toBe(true);
        expect(mockEnsurePlatformComponents).not.toHaveBeenCalled();
        expect(scans).toBe(0);
    });

    it('resolves a child platform of a combined build from its own component', async () => {
        mockEnsurePlatformComponents.mockImplementation(async platform => { installed.add(platform); return ['platform-child']; });
        await internals.ensurePlatformRegistered('child-package');
        expect(mockEnsurePlatformComponents).toHaveBeenCalledWith('child-package');
        expect(manager.checkPlatform('child-package')).toBe(true);
    });

    it('still reports a child platform that no component provides', async () => {
        await expect(internals.ensurePlatformRegistered('missing-child')).rejects.toThrow('Support platform missing-child is not registered');
    });

    it('requests for the same platform at the same time share one download and one registration', async () => {
        mockEnsurePlatformComponents.mockImplementation(async platform => {
            await new Promise(resolve => setTimeout(resolve, 20));
            installed.add(platform);
            return ['native-android'];
        });
        const registered: string[] = [];
        jest.spyOn(internals, 'registerContribution').mockImplementation(async input => {
            // 和真的注册一样：同一个平台注册第二遍是冲突
            if (registered.includes(input.platform)) throw new Error(`Build registration conflict: platform=${input.platform}`);
            await new Promise(resolve => setTimeout(resolve, 20));
            registered.push(input.platform);
            manager.platformConfig[input.platform] = { platformType: 'ANDROID' } as never;
        });
        await expect(Promise.all([manager.ensurePlatform('android'), manager.ensurePlatform('android'), manager.ensurePlatform('android')])).resolves.toEqual([true, true, true]);
        expect(registered).toEqual(['android']);
        expect(mockEnsurePlatformComponents).toHaveBeenCalledTimes(1);
        // 失败不留下来：下一次请求重新来过
        mockEnsurePlatformComponents.mockRejectedValueOnce(new Error('Cannot download'));
        await expect(manager.ensurePlatform('ios')).rejects.toThrow('Cannot download');
        mockEnsurePlatformComponents.mockImplementation(async platform => { installed.add(platform); return []; });
        await expect(manager.ensurePlatform('ios')).resolves.toBe(true);
    });

    it('a host that registers its platforms itself gets no download and no scan for a platform it did not register', async () => {
        installed.add('android'); // 本机目录里有，但宿主没有注册它
        manager.useExternalDiscovery();
        await expect(manager.ensurePlatform('android')).resolves.toBe(false);
        expect(mockEnsurePlatformComponents).not.toHaveBeenCalled();
        expect(scans).toBe(0);
        expect(manager.checkPlatform('android')).toBe(false);
        // 宿主注册过的照常可用
        manager.platformConfig.ios = { platformType: 'IOS' } as never;
        await expect(manager.ensurePlatform('ios')).resolves.toBe(true);
    });
});

describe('scanning the platform directories', () => {
    let manager: PluginManager;
    let internals: Internals;
    let root: string;
    let builtin: string;
    let extra: string;

    /** 一个平台插件目录：package.json 声明平台，config.js 是它的配置 */
    const plugin = (directory: string, name: string, platform: string, displayName: string) => {
        const target = join(directory, name);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'package.json'), JSON.stringify({ name, contributes: { builder: { register: true, platform, config: './config.js' } } }));
        writeFileSync(join(target, 'config.js'), `exports.default = { displayName: ${JSON.stringify(displayName)}, platformType: 'HTML5' };`);
        return target;
    };

    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'platform-roots-')));
        builtin = join(root, 'builtin');
        extra = join(root, 'packages', 'platforms');
        mockIsPlatformInstalled.mockReset().mockReturnValue(true);
        mockIsPlatformPluginInstalled.mockReset().mockReturnValue(true);
        mockEnsurePlatformComponents.mockReset().mockResolvedValue([]);
        manager = new PluginManager();
        internals = manager as unknown as Internals;
        jest.spyOn(internals, 'platformRoots').mockReturnValue([{ root: builtin, builtin: true }, { root: extra, builtin: false }]);
        jest.spyOn(internals, 'registerContribution').mockImplementation(async input => {
            manager.platformConfig[input.platform] = { platformType: 'HTML5' } as never;
        });
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    function protectedPlugin() {
        jest.mocked(internals.registerContribution).mockRestore();
        const target = plugin(extra, 'sudv2', 'openpaas', 'SUDv2');
        const loader = join(target, 'loader');
        mkdirSync(loader);
        writeFileSync(join(target, 'package.json'), JSON.stringify({
            name: 'sudv2', cocosPlatformKey: { environment: 'dev', platformCode: 'openpaas', channelCode: 'opengame', releaseId: 'fixture' },
            contributes: { builder: { register: true, platform: 'openpaas', config: './loader/config.cjs', hooks: './loader/hooks.cjs' } },
        }));
        return loader;
    }

    it.each(['validation', 'options', 'stage', 'template', 'copy', 'texture'])('drops protected %s on the first access after logout', async access => {
        const loader = protectedPlugin();
        const template = join(root, 'main.ejs');
        writeFileSync(template, 'example');
        writeFileSync(join(loader, 'loader.cjs'), 'exports.initialize = async () => {}; exports.close = () => {};');
        writeFileSync(join(loader, 'config.cjs'), `
            exports.default = {
                displayName: 'SUDv2', platformType: 'HTML5',
                options: { example: { type: 'string', default: 'yes', verifyRules: ['verifySample'] } },
                verifyRuleMap: { verifySample: { func: () => false, message: 'example rule executed' } },
                buildTemplateConfig: { templates: [{ path: ${JSON.stringify(template)}, destUrl: 'main.js' }], version: '1.0.0' },
                customBuildStages: [{ name: 'upload', hook: 'upload' }],
            };
        `);
        const previous = process.env.COCOS_PLATFORM_ACCESS_TOKEN;
        const options = { platform: 'openpaas', packages: {} } as any;
        try {
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'initial';
            expect(await manager.ensurePlatform('openpaas')).toBe(true);
            expect(manager.getBuildTemplateConfig('openpaas')).toBeDefined();
            expect(manager.getBuildStageWithHookTasks('openpaas', 'upload')?.name).toBe('upload');
            expect((await manager.checkBuildOption('openpaas', 'example', 'no', options)).valid).toBe(false);
            delete process.env.COCOS_PLATFORM_ACCESS_TOKEN;
            switch (access) {
                case 'validation': await expect(manager.checkBuildOption('openpaas', 'example', 'no', options)).rejects.toThrow(/session expired/); break;
                case 'options': await expect(manager.checkBuildOptions('openpaas', options)).rejects.toThrow(/session expired/); break;
                case 'stage': expect(manager.getBuildStageWithHookTasks('openpaas', 'upload')).toBeNull(); break;
                case 'template': expect(manager.getBuildTemplateConfig('openpaas')).toBeUndefined(); break;
                case 'copy': await expect(manager.createBuildTemplate('SUDv2')).rejects.toThrow(/no build template/); break;
                case 'texture': expect(manager.getTexturePlatformConfigs()).not.toHaveProperty('openpaas'); break;
            }
            expect(manager.platformConfig.openpaas).toBeUndefined();
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'next';
            expect(await manager.ensurePlatform('openpaas')).toBe(true);
            expect((await manager.checkBuildOption('openpaas', 'example', 'no', options)).valid).toBe(false);
        } finally {
            delete process.env.COCOS_PLATFORM_ACCESS_TOKEN;
            manager.checkPlatform('openpaas');
            if (previous !== undefined) process.env.COCOS_PLATFORM_ACCESS_TOKEN = previous;
        }
    });

    it('does not let a pending login block or remove a newer platform request', async () => {
        const loader = protectedPlugin();
        writeFileSync(join(loader, 'config.cjs'), "exports.default = { displayName: 'SUDv2', platformType: 'HTML5' };");
        writeFileSync(join(loader, 'loader.cjs'), 'exports.close = () => {};');
        const api = require(join(loader, 'loader.cjs'));
        let startFirst!: () => void;
        let startSecond!: () => void;
        const firstStarted = new Promise<void>(resolve => { startFirst = resolve; });
        const secondStarted = new Promise<void>(resolve => { startSecond = resolve; });
        let finishFirst!: () => void;
        let finishSecond!: () => void;
        api.initialize = jest.fn()
            .mockImplementationOnce(() => new Promise<void>(resolve => { finishFirst = resolve; startFirst(); }))
            .mockImplementationOnce(() => new Promise<void>(resolve => { finishSecond = resolve; startSecond(); }));
        const previous = process.env.COCOS_PLATFORM_ACCESS_TOKEN;
        try {
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'first';
            const first = manager.ensurePlatform('openpaas');
            await firstStarted;
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'second';
            const second = manager.ensurePlatform('openpaas');
            await secondStarted;
            finishFirst();
            await expect(first).resolves.toBe(false);
            const concurrent = manager.ensurePlatform('openpaas');
            finishSecond();
            await expect(Promise.all([second, concurrent])).resolves.toEqual([true, true]);
            expect(api.initialize).toHaveBeenCalledTimes(2);
            expect(manager.checkPlatform('openpaas')).toBe(true);
        } finally {
            finishFirst?.();
            finishSecond?.();
            delete process.env.COCOS_PLATFORM_ACCESS_TOKEN;
            manager.checkPlatform('openpaas');
            if (previous !== undefined) process.env.COCOS_PLATFORM_ACCESS_TOKEN = previous;
        }
    }, 10000);

    it('reuses a protected session only until the token changes, fails or is cleared', async () => {
        const loader = protectedPlugin();
        const loaded = join(loader, 'loaded');
        writeFileSync(join(loader, 'loader.cjs'), `
            const log = value => require('fs').appendFileSync(${JSON.stringify(loaded)}, value);
            exports.close = () => log('x');
            exports.initialize = async ({ environment, accessToken }) => {
                await Promise.resolve();
                if (environment !== 'dev' || accessToken === 'invalid') throw new Error('rejected ' + accessToken);
                log(accessToken === 'fixture-token' ? '1' : '2');
            };
        `);
        writeFileSync(join(loader, 'config.cjs'), `
            if (!require('fs').existsSync(${JSON.stringify(loaded)})) throw new Error('loader not initialized');
            exports.default = { displayName: 'SUDv2', platformType: 'HTML5' };
        `);
        const previous = process.env.COCOS_PLATFORM_ACCESS_TOKEN;
        try {
            delete process.env.COCOS_PLATFORM_ACCESS_TOKEN;
            const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
            await internals.scanPlatforms();
            expect(internals.platformRegisterInfoPool.has('openpaas')).toBe(false);
            expect(String(errors.mock.calls[0][0])).toContain('COCOS_PLATFORM_ACCESS_TOKEN');
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'fixture-token';
            await internals.scanPlatforms();
            await internals.scanPlatforms();
            expect(internals.platformRegisterInfoPool.get('openpaas')?.config.displayName).toBe('SUDv2');
            expect(readFileSync(loaded, 'utf8')).toBe('1');
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            expect(manager.getHooksInfo('openpaas').pkgNameOrder).toEqual(['openpaas']);
            const hooks = join(root, 'custom-hooks.cjs');
            const assetHandlers = join(root, 'processors.cjs');
            writeFileSync(assetHandlers, 'exports.compressTextures = () => "processed";');
            const extension = {
                kind: 'plugin' as const, platform: 'openpaas', extensionId: 'custom.build', root, hooks, assetHandlers,
                config: { options: { stamp: { type: 'string' as const, default: 'stable' } } },
            };
            await manager.registerContribution(extension);
            const checkExtension = () => {
                expect(manager.getHooksInfo('openpaas').pkgNameOrder).toEqual(['openpaas', 'custom.build']);
                expect(manager.getHooksInfo('openpaas').infos['custom.build']).toEqual({ path: hooks, internal: false });
                expect(manager.pkgOptionConfigs.openpaas['custom.build']).toEqual(extension.config.options);
                expect(manager.getAssetHandlers('compressTextures', 'openpaas').handles['custom.build']()).toBe('processed');
            };
            checkExtension();
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'other-token';
            await expect(Promise.all([manager.ensurePlatform('openpaas'), manager.ensurePlatform('openpaas')])).resolves.toEqual([true, true]);
            checkExtension();
            await expect(manager.registerContribution(extension)).rejects.toThrow('Build registration conflict');
            expect(readFileSync(loaded, 'utf8')).toBe('1x2');
            delete process.env.COCOS_PLATFORM_ACCESS_TOKEN;
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(false);
            expect(manager.checkPlatform('openpaas')).toBe(false);
            expect(manager.getHooksInfo('openpaas').pkgNameOrder).toEqual([]);
            expect(manager.getAssetHandlers('compressTextures', 'openpaas').required).toEqual([]);
            expect(internals.platformRegisterInfoPool.has('openpaas')).toBe(false);
            expect(readFileSync(loaded, 'utf8')).toBe('1x2x');
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'invalid';
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(false);
            expect(manager.getHooksInfo('openpaas').pkgNameOrder).toEqual([]);
            expect(String(errors.mock.calls.flat())).not.toContain('rejected invalid');
            process.env.COCOS_PLATFORM_ACCESS_TOKEN = 'fixture-token';
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            expect(readFileSync(loaded, 'utf8')).toBe('1x2xx1');
            checkExtension();
        } finally {
            delete process.env.COCOS_PLATFORM_ACCESS_TOKEN;
            manager.checkPlatform('openpaas');
            if (previous !== undefined) process.env.COCOS_PLATFORM_ACCESS_TOKEN = previous;
        }
    });

    it('a plugin in packages/platforms replaces the built-in platform of the same name, also when it appears after the first scan', async () => {
        const registerI18n = jest.spyOn(manager, '_registerI18n');
        const own = plugin(builtin, 'web-mobile', 'web-mobile', 'built-in');
        plugin(builtin, 'android', 'android', 'built-in android');
        await internals.scanPlatforms();
        expect(internals.platformRegisterInfoPool.get('web-mobile')!.path).toBe(own);

        const replacement = plugin(extra, 'my-web', 'web-mobile', 'replacement');
        await internals.scanPlatforms();
        expect(internals.platformRegisterInfoPool.get('web-mobile')!.path).toBe(replacement);
        expect(internals.platformRegisterInfoPool.get('web-mobile')!.config.displayName).toBe('replacement');
        expect(internals.platformRegisterInfoPool.get('android')!.config.displayName).toBe('built-in android');

        // 再扫一遍不变，同一个目录的记录也不重建
        const kept = internals.platformRegisterInfoPool.get('web-mobile');
        await internals.scanPlatforms();
        expect(internals.platformRegisterInfoPool.get('web-mobile')).toBe(kept);
        // 每个目录的翻译只登记一次，自带的在前、替换它的在后：插件没写的文案沿用自带的
        expect(registerI18n.mock.calls.map(([info]) => info.path)).toEqual([join(builtin, 'android'), own, replacement]);
    });

    it('a platform that is already registered keeps its registration when a later scan finds another directory for it', async () => {
        const own = plugin(builtin, 'web-mobile', 'web-mobile', 'built-in');
        await expect(manager.ensurePlatform('web-mobile')).resolves.toBe(true);
        plugin(extra, 'my-web', 'web-mobile', 'replacement');
        await internals.scanPlatforms();
        expect(internals.platformRegisterInfoPool.get('web-mobile')!.path).toBe(own);
    });

    it('a built-in platform directory whose component has no complete install record is not used until the component is installed', async () => {
        const half = plugin(builtin, 'android', 'android', 'half extracted');
        const local = plugin(extra, 'my-platform', 'my-platform', 'local plugin');
        mockIsPlatformInstalled.mockImplementation(platform => platform !== 'android');
        await internals.scanPlatforms();
        expect(internals.platformRegisterInfoPool.has('android')).toBe(false);
        // 本机另外放的插件不归组件管，照常用
        expect(internals.platformRegisterInfoPool.get('my-platform')!.path).toBe(local);

        // 用到这个平台时装组件，装完再扫才认它
        mockEnsurePlatformComponents.mockImplementation(async () => { mockIsPlatformInstalled.mockReturnValue(true); return ['native-android']; });
        await expect(manager.ensurePlatform('android')).resolves.toBe(true);
        expect(mockEnsurePlatformComponents).toHaveBeenCalledWith('android');
        expect(internals.platformRegisterInfoPool.get('android')!.path).toBe(half);
    });

    it('a plugin directory the registry provides is not used without its install record; plugins of this machine and replacements of built-in platforms are', async () => {
        const half = plugin(extra, 'WeChat', 'wechatgame', 'half extracted');
        const local = plugin(extra, 'my-platform', 'my-platform', 'local plugin');
        plugin(builtin, 'android', 'android', 'built-in');
        const replacement = plugin(extra, 'android-custom', 'android', 'replacement');
        // components.ts 里的规则：下载源提供的插件目录（WeChat）要有完整的安装记录，其余目录不归组件管
        mockIsPlatformPluginInstalled.mockImplementation(directory => directory !== 'WeChat');
        await internals.scanPlatforms();
        expect(mockIsPlatformPluginInstalled.mock.calls).toEqual(expect.arrayContaining([['WeChat', 'wechatgame'], ['my-platform', 'my-platform'], ['android-custom', 'android']]));
        // 自带平台的目录不按插件的规则问
        expect(mockIsPlatformPluginInstalled.mock.calls.some(([directory]) => directory === 'android')).toBe(false);
        expect(internals.platformRegisterInfoPool.has('wechatgame')).toBe(false);
        expect(internals.platformRegisterInfoPool.get('my-platform')!.path).toBe(local);
        expect(internals.platformRegisterInfoPool.get('android')!.path).toBe(replacement);

        // 用到这个平台时装组件，装完再扫才认它
        mockEnsurePlatformComponents.mockImplementation(async () => { mockIsPlatformPluginInstalled.mockReturnValue(true); return ['platform-wechat']; });
        await expect(manager.ensurePlatform('wechatgame')).resolves.toBe(true);
        expect(mockEnsurePlatformComponents).toHaveBeenCalledWith('wechatgame');
        expect(internals.platformRegisterInfoPool.get('wechatgame')!.path).toBe(half);
    });

    it('does not load the configuration of a directory that is not usable, so the one the install writes later in the same process is the one registered', async () => {
        // 解压到一半：清单在，配置文件是空的（合法的 JS，没有导出）
        const halfPlugin = plugin(extra, 'WeChat', 'wechatgame', 'half extracted');
        const halfBuiltin = plugin(builtin, 'android', 'android', 'half extracted');
        for (const directory of [halfPlugin, halfBuiltin]) writeFileSync(join(directory, 'config.js'), '');
        mockIsPlatformPluginInstalled.mockImplementation(directory => directory !== 'WeChat');
        mockIsPlatformInstalled.mockImplementation(platform => platform !== 'android');
        await internals.scanPlatforms();
        expect(internals.platformRegisterInfoPool.size).toBe(0);
        expect(mockIsPlatformPluginInstalled).toHaveBeenCalledWith('WeChat', 'wechatgame');
        expect(mockIsPlatformInstalled).toHaveBeenCalledWith('android');

        // 同一个进程把组件装完：配置文件写全了，安装记录也有了
        mockEnsurePlatformComponents.mockImplementation(async platform => {
            const [directory, name] = platform === 'android' ? [builtin, 'android'] : [extra, 'WeChat'];
            plugin(directory, name, platform, 'complete');
            if (platform === 'android') mockIsPlatformInstalled.mockReturnValue(true); else mockIsPlatformPluginInstalled.mockReturnValue(true);
            return [platform];
        });
        for (const platform of ['wechatgame', 'android']) {
            await expect(manager.ensurePlatform(platform)).resolves.toBe(true);
            expect(internals.platformRegisterInfoPool.get(platform)!.config.displayName).toBe('complete');
        }
    });
});
