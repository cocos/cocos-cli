/**
 * createBuildTask 是 MCP 的 builder-build 和命令行构建共用的入口：
 * 按组件下载的 CLI 里，目标平台的组件要先准备好（下载并注册），再检查平台是否受支持。
 */
const calls: string[] = [];
const mockPluginManager = {
    ensurePlatform: jest.fn(async (_platform: string) => { calls.push('ensurePlatform'); return true; }),
    checkPlatform: jest.fn((_platform: string) => { calls.push('checkPlatform'); return true; }),
    getOptionsByPlatform: jest.fn(async (platform: string) => { calls.push('getOptionsByPlatform'); return { platform, taskName: platform, skipCheck: true }; }),
    checkOptions: jest.fn(),
};

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: jest.fn(async () => []) }));
jest.mock('fs-extra', () => ({}));
jest.mock('../manager/plugin', () => ({ pluginManager: mockPluginManager }));
jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: { projectRoot: 'project-root', projectTempDir: 'project-root/temp' },
}));
jest.mock('../share/common-options-validator', () => ({ fillIncludeModulesFromProjectConfig: jest.fn() }));
jest.mock('../../base/console', () => ({
    newConsole: { record: jest.fn(), createLogSinkRestorer: jest.fn(() => jest.fn()), error: jest.fn() },
}));
jest.mock('../../base/utils', () => ({
    __esModule: true,
    default: { Path: { resolveToRaw: jest.fn((path: string) => path), resolveToUrl: jest.fn((path: string) => path) } },
}));
jest.mock('../../assets/manager/asset', () => ({ __esModule: true, default: { queryAsset: jest.fn() } }));
jest.mock('../worker/builder', () => ({
    BuildTask: class { constructor(public id: string, public options: unknown) {} },
}));

import { createBuildTask } from '../index';

describe('createBuildTask prepares the target platform first', () => {
    beforeEach(() => {
        calls.length = 0;
        mockPluginManager.ensurePlatform.mockClear().mockImplementation(async () => { calls.push('ensurePlatform'); return true; });
        mockPluginManager.checkPlatform.mockClear().mockImplementation(() => { calls.push('checkPlatform'); return true; });
        mockPluginManager.getOptionsByPlatform.mockClear();
    });

    it('ensures the platform component before reading its default options or checking support', async () => {
        const task = await createBuildTask('android' as never);
        expect(task).toBeDefined();
        expect(mockPluginManager.ensurePlatform).toHaveBeenCalledWith('android');
        expect(calls.slice(0, 3)).toEqual(['ensurePlatform', 'getOptionsByPlatform', 'checkPlatform']);
    });

    it('still reports a platform that no component provides as unsupported', async () => {
        mockPluginManager.ensurePlatform.mockResolvedValue(false);
        mockPluginManager.checkPlatform.mockReturnValue(false);
        await expect(createBuildTask('nowhere' as never, { skipCheck: true } as never)).rejects.toThrow('Unsupported platform nowhere for build command!');
        expect(mockPluginManager.ensurePlatform).toHaveBeenCalledWith('nowhere');
    });
});
