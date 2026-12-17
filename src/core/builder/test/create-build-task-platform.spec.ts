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
    getBuildStageWithHookTasks: jest.fn((_platform: string, _stage: string): unknown => { calls.push('getBuildStageWithHookTasks'); return undefined; }),
    getHooksInfo: jest.fn((_platform: string) => ({ pkgNameOrder: [], infos: {} })),
};
const mockEnsureEnginePlatform = jest.fn(async (_platform: string) => [] as string[]);

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: mockEnsureEnginePlatform }));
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
jest.mock('../worker/builder/asset-handler/bundle', () => ({
    BundleManager: { create: jest.fn(async (options: unknown) => { calls.push('BundleManager.create'); return { options }; }) },
}));
jest.mock('../worker/builder/stage-task-manager', () => ({
    BuildStageTask: class { constructor(public id: string, public config: unknown) {} },
}));

import { createBuildStageTask, createBuildTask, createBundleBuildTask } from '../index';

describe('createBuildTask prepares the target platform first', () => {
    beforeEach(() => {
        calls.length = 0;
        mockPluginManager.ensurePlatform.mockClear().mockImplementation(async () => { calls.push('ensurePlatform'); return true; });
        mockPluginManager.checkPlatform.mockClear().mockImplementation(() => { calls.push('checkPlatform'); return true; });
        mockPluginManager.getOptionsByPlatform.mockClear();
        mockPluginManager.getBuildStageWithHookTasks.mockClear().mockImplementation(() => { calls.push('getBuildStageWithHookTasks'); return undefined; });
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

    // MCP 的 builder-make、builder-run 和 SDK 宿主走这两个入口，不经过 createBuildTask
    it('a stage task ensures the platform component before it looks up the stage, so a missing component is not a skipped stage', async () => {
        const task = await createBuildStageTask('t1', 'make', { platform: 'web-mobile', dest: 'project-root/build/web-mobile' } as never);
        expect(task).toBeDefined();
        expect(mockPluginManager.ensurePlatform).toHaveBeenCalledWith('web-mobile');
        expect(calls.slice(0, 2)).toEqual(['ensurePlatform', 'getBuildStageWithHookTasks']);

        // 组件下载不了：报错，而不是当成平台没有这个阶段
        mockPluginManager.ensurePlatform.mockRejectedValue(new Error('Cannot download native-android'));
        await expect(createBuildStageTask('t2', 'make', { platform: 'web-mobile', dest: 'project-root/build/web-mobile' } as never)).rejects.toThrow('Cannot download native-android');
    });

    it('a bundle-only build ensures the platform component before the engine parts of the platform', async () => {
        mockEnsureEnginePlatform.mockImplementationOnce(async () => { calls.push('ensureEnginePlatform'); return []; });
        await createBundleBuildTask({ buildTaskOptions: { platform: 'android' } } as never);
        expect(mockPluginManager.ensurePlatform).toHaveBeenCalledWith('android');
        expect(calls).toEqual(['ensurePlatform', 'ensureEnginePlatform', 'BundleManager.create']);
    });
});
