const mockBuilderConfigInit = jest.fn(async () => undefined);
const mockPluginManagerInit = jest.fn(async () => undefined);
const mockRegister = jest.fn(async () => undefined);
const mockRegisterAllPlatform = jest.fn(async () => undefined);
const mockUseExternalDiscovery = jest.fn();
const mockMiddlewareRegister = jest.fn();
const mockBuildMiddleware = {};

jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: {
        init: mockBuilderConfigInit,
    },
}));

jest.mock('../manager/plugin', () => ({
    pluginManager: {
        init: mockPluginManagerInit,
        register: mockRegister,
        registerAllPlatform: mockRegisterAllPlatform,
        useExternalDiscovery: mockUseExternalDiscovery,
    },
}));

jest.mock('../../../server/middleware/core', () => ({
    middlewareService: {
        register: mockMiddlewareRegister,
    },
}));

jest.mock('../build.middleware', () => ({
    __esModule: true,
    default: mockBuildMiddleware,
}));

jest.mock('../../base/i18n', () => ({
    __esModule: true,
    default: {
        t: (key: string) => key,
    },
}));

jest.mock('../../base/console', () => ({
    newConsole: {
        record: jest.fn(),
        createLogSinkRestorer: jest.fn(() => jest.fn()),
    },
}));

jest.mock('../../assets/manager/asset', () => ({
    __esModule: true,
    default: {},
}));

import { init } from '../index';
import { initBuildCore } from '../core';
import corePack from '../core-pack';
import builderPack from '../pack';

describe('builder init', () => {
    it('rejects invalid discovery modes before initializing services', async () => {
        await expect(init({ discovery: 'invalid' } as unknown as Parameters<typeof init>[0])).rejects.toThrow('Unsupported build discovery mode');
        expect(mockBuilderConfigInit).not.toHaveBeenCalled();
    });
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('external discovery initializes services without scanning or registering defaults', async () => {
        await init({ discovery: 'external' });
        // 之后遇到宿主没注册的平台，也不去扫本机目录、不下载组件
        expect(mockUseExternalDiscovery).toHaveBeenCalledTimes(1);
        expect(mockBuilderConfigInit).toHaveBeenCalledTimes(1);
        expect(mockMiddlewareRegister).toHaveBeenCalledWith('Build', mockBuildMiddleware);
        expect(mockPluginManagerInit).not.toHaveBeenCalled();
        expect(mockRegisterAllPlatform).not.toHaveBeenCalled();
        expect(mockRegister).not.toHaveBeenCalled();
    });

    it('registers every requested platform', async () => {
        await init(['web-desktop', 'android']);

        expect(mockBuilderConfigInit).toHaveBeenCalledTimes(1);
        expect(mockPluginManagerInit).toHaveBeenCalledTimes(1);
        expect(mockMiddlewareRegister).toHaveBeenCalledWith('Build', mockBuildMiddleware);
        expect(mockRegister).toHaveBeenNthCalledWith(1, 'web-desktop');
        expect(mockRegister).toHaveBeenNthCalledWith(2, 'android');
        expect(mockRegister).toHaveBeenCalledTimes(2);
        expect(mockRegisterAllPlatform).not.toHaveBeenCalled();
    });

    it.each<[string[] | undefined]>([[undefined], [[]]])('registers all platforms when platform list is %p', async (platforms) => {
        await init(platforms);

        expect(mockRegister).not.toHaveBeenCalled();
        expect(mockRegisterAllPlatform).toHaveBeenCalledTimes(1);
    });

    it('initializes the layer shared with preview without the build output route', async () => {
        await initBuildCore(['web-desktop']);

        expect(mockBuilderConfigInit).toHaveBeenCalledTimes(1);
        expect(mockPluginManagerInit).toHaveBeenCalledTimes(1);
        expect(mockRegister.mock.calls).toEqual([['web-desktop']]);
        expect(mockMiddlewareRegister).not.toHaveBeenCalled();
    });

    it('splits startup between the two packs: build-core registers platforms, builder-common only adds the route', async () => {
        await corePack.start!({ projectPath: 'project', options: {} });
        expect(mockBuilderConfigInit).toHaveBeenCalledTimes(1);
        expect(mockRegisterAllPlatform).toHaveBeenCalledTimes(1);
        expect(mockMiddlewareRegister).not.toHaveBeenCalled();

        await corePack.start!({ projectPath: 'project', options: { platforms: ['android'] } });
        expect(mockRegister.mock.calls).toEqual([['android']]);

        jest.clearAllMocks();
        await builderPack.start!({ projectPath: 'project', options: {} });
        expect(mockMiddlewareRegister.mock.calls).toEqual([['Build', mockBuildMiddleware]]);
        // 平台已经由 build-core 注册过，这里不重复
        expect(mockBuilderConfigInit).not.toHaveBeenCalled();
        expect(mockPluginManagerInit).not.toHaveBeenCalled();
        expect(mockRegisterAllPlatform).not.toHaveBeenCalled();
    });
});
