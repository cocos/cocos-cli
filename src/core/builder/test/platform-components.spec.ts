/**
 * 按组件下载的 CLI 里，构建目标平台的组件不一定在本机：
 * 不经过命令入口的调用（MCP 的 builder-build）、等锁期间别的进程装好了组件、
 * 合并构建里单独打包的子平台，都要能把平台找到并注册。
 */
const mockEnsurePlatformComponents = jest.fn(async (_platform: string) => [] as string[]);

jest.mock('../../../entry/components', () => ({
    ensurePlatformComponents: mockEnsurePlatformComponents,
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

import { PluginManager } from '../manager/plugin';

type Internals = {
    platformRegisterInfoPool: Map<string, unknown>;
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
                    internals.platformRegisterInfoPool.set(platform, { platform, pkgName: platform, path: `/plugins/${platform}`, config: {}, hooks: '' });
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
});
