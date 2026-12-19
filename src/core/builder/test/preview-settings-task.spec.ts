// 预览 settings 只走构建器的共用层：这里把共用层的协作者换成桩，
// 并记录产出文件那一层的模块有没有被加载。
const mockLoaded: string[] = [];
const mockTaskCalls: string[] = [];
const mockTaskThis: unknown[] = [];
const mockBundleManager = {
    options: {} as Record<string, unknown>,
    destDir: '',
    progress: 0,
    error: undefined as Error | undefined,
    hookMap: { onBeforeBundleInit: 'onBeforeBundleInit', onAfterBundleInit: 'onAfterBundleInit' },
    bundles: [{ config: { name: 'main' } }, { config: { name: 'internal' } }],
    initOptions: jest.fn(),
    runPluginTask: jest.fn(),
    initBundle: jest.fn(),
};
const mockGetOptionsByPlatform = jest.fn();
const mockCheckProjectSetting = jest.fn();

function mockTask(name: string) {
    return {
        title: name,
        name,
        async handle(this: unknown) {
            mockTaskCalls.push(name);
            mockTaskThis.push(this);
        },
    };
}

function mockExecutor(name: string) {
    mockLoaded.push(name);
    return {};
}

jest.mock('cc', () => ({ ResolutionPolicy: { SHOW_ALL: 0, FIXED_HEIGHT: 1, FIXED_WIDTH: 2, NO_BORDER: 3 } }));
jest.mock('../manager/plugin', () => ({
    pluginManager: {
        getHooksInfo: jest.fn(() => ({ pkgNameOrder: ['web-desktop'], infos: { 'web-desktop': { path: 'missing-hooks', internal: true } } })),
        getOptionsByPlatform: mockGetOptionsByPlatform,
        platformConfig: { 'web-desktop': { platformType: 'HTML5' } },
    },
}));
jest.mock('../share/builder-config', () => ({ __esModule: true, default: {} }));
jest.mock('../share/utils', () => ({
    formatMSTime: jest.fn((time: number) => `${time}ms`),
    cloneConfigValue: jest.fn((value: unknown) => JSON.parse(JSON.stringify(value))),
}));
jest.mock('../share/common-options-validator', () => ({ checkProjectSetting: mockCheckProjectSetting }));
jest.mock('../../base/console', () => ({
    newConsole: {
        debug: jest.fn(),
        log: jest.fn(),
        error: jest.fn(),
        trackTimeStart: jest.fn(),
        trackTimeEnd: jest.fn(async () => 1),
        trackMemoryStart: jest.fn(),
        trackMemoryEnd: jest.fn(),
    },
}));
jest.mock('../../base/utils', () => ({
    __esModule: true,
    default: {
        Math: { clamp01: (value: number) => Math.max(0, Math.min(1, value)) },
        Path: { resolveToRaw: (path: string) => path },
        File: { requireFile: jest.fn(() => { throw new Error('preview must not load build hooks'); }) },
    },
}));
jest.mock('../../base/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../../assets/manager/asset', () => ({
    __esModule: true,
    default: {
        queryAsset: jest.fn((uuid: string) => uuid === 'script-a' ? { url: 'db://assets/scripts/a.ts', library: 'library/sc/script-a' } : null),
    },
}));
jest.mock('../worker/builder/utils', () => ({
    isInstallNodeJs: jest.fn(),
    relativeUrl: jest.fn(),
    transformCode: jest.fn(),
    removeDbHeader: (url: string) => url.replace('db://', ''),
}));
jest.mock('../worker/builder/manager/asset', () => ({
    BuilderAssetCache: jest.fn().mockImplementation(() => ({ init: jest.fn(), scriptUuids: ['script-a', 'script-missing'] })),
}));
jest.mock('../worker/builder/manager/build-result', () => ({
    InternalBuildResult: jest.fn().mockImplementation((_task: unknown, preview: boolean) => ({
        preview,
        paths: { assets: 'build/preview/assets' },
        settings: { engine: {} },
    })),
}));
jest.mock('../worker/builder/asset-handler/bundle', () => ({ BundleManager: { create: jest.fn(async () => mockBundleManager) } }));
jest.mock('../worker/builder/tasks/data-task/asset', () => mockTask('data-task/asset'));
jest.mock('../worker/builder/tasks/data-task/script', () => mockTask('data-task/script'));
jest.mock('../worker/builder/tasks/setting-task/asset', () => mockTask('setting-task/asset'));
jest.mock('../worker/builder/tasks/setting-task/script', () => mockTask('setting-task/script'));
jest.mock('../worker/builder/tasks/setting-task/options', () => mockTask('setting-task/options'));
// 产出文件那一层：预览用不到，被加载就记一笔
jest.mock('../index', () => mockExecutor('index'));
jest.mock('../build.middleware', () => mockExecutor('build.middleware'));
jest.mock('../worker/builder/index', () => mockExecutor('worker/builder/index'));
jest.mock('../worker/builder/task-config', () => mockExecutor('worker/builder/task-config'));
jest.mock('../worker/builder/stage-task-manager', () => mockExecutor('worker/builder/stage-task-manager'));
jest.mock('../worker/builder/manager/build-template', () => mockExecutor('worker/builder/manager/build-template'));
jest.mock('../worker/builder/tasks/build-task/script', () => mockExecutor('tasks/build-task/script'));
jest.mock('../worker/builder/tasks/build-task/asset', () => mockExecutor('tasks/build-task/asset'));
jest.mock('../worker/builder/tasks/postprocess-task/template', () => mockExecutor('tasks/postprocess-task/template'));
jest.mock('../worker/builder/tasks/postprocess-task/suffix', () => mockExecutor('tasks/postprocess-task/suffix'));

import { getPreviewSettings, queryRegisteredBuildConfigByPlatform } from '../core';
import { PreviewSettingsTask } from '../worker/builder/preview-settings-task';

const releaseAll = jest.fn();

function previewOptions(extra: Record<string, unknown> = {}) {
    return {
        platform: 'web-desktop',
        designResolution: { width: 1280, height: 720, fitWidth: true, fitHeight: false },
        macroConfig: {},
        includeModules: ['2d', 'ui'],
        ...extra,
    };
}

describe('preview settings', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockTaskCalls.length = 0;
        mockTaskThis.length = 0;
        mockBundleManager.options = {};
        mockBundleManager.error = undefined;
        (globalThis as unknown as { cc: unknown }).cc = { assetManager: { releaseAll } };
    });

    it('runs the data and setting tasks in order and returns settings, the script map and bundle configs', async () => {
        const options = previewOptions();
        const result = await getPreviewSettings(options as never);

        expect(mockTaskCalls).toEqual(['data-task/asset', 'data-task/script', 'setting-task/asset', 'setting-task/script', 'setting-task/options']);
        // 任务照旧以构建任务对象为 this，从它身上拿分包管理器
        expect(new Set(mockTaskThis).size).toBe(1);
        expect(mockTaskThis[0]).toBeInstanceOf(PreviewSettingsTask);
        expect((mockTaskThis[0] as PreviewSettingsTask).bundleManager).toBe(mockBundleManager);
        expect(result.settings).toEqual({ engine: { engineModules: ['2d', 'ui', 'legacy-pipeline'] } });
        expect(result.script2library).toEqual({ 'assets/scripts/a.js': 'library/sc/script-a.js' });
        expect(result.bundleConfigs).toEqual([{ name: 'main' }, { name: 'internal' }]);
        // 传进来的参数不被改动
        expect(options).toEqual(previewOptions());
    });

    it('prepares options the way a preview build did: preview flag, platform type, resolution, bundle options', async () => {
        await getPreviewSettings(previewOptions() as never);

        const task = mockTaskThis[0] as PreviewSettingsTask;
        expect(task.options.preview).toBe(true);
        expect(task.options.platformType).toBe('HTML5');
        expect(task.options.resolution).toEqual({ width: 1280, height: 720, policy: 2 });
        expect((task.result as unknown as { preview: boolean }).preview).toBe(true);
        expect(mockCheckProjectSetting).toHaveBeenCalledWith(task.options);
        expect(releaseAll).toHaveBeenCalledTimes(1);
        expect(mockBundleManager.initOptions).toHaveBeenCalledTimes(1);
        expect(mockBundleManager.options.dest).toBe('build/preview/assets');
        expect(mockBundleManager.destDir).toBe('build/preview/assets');
        // 只有构建才用的参数不在预览里整理
        expect(task.options.buildEngineParam).toBeUndefined();
        expect(task.options.buildScriptParam).toBeUndefined();
        expect(task.progress).toBeCloseTo(1);
    });

    it('falls back to the default web-desktop options', async () => {
        mockGetOptionsByPlatform.mockResolvedValue(previewOptions({ taskId: 'from-default' }));
        await getPreviewSettings();
        expect(mockGetOptionsByPlatform).toHaveBeenCalledWith('web-desktop');
        expect((mockTaskThis[0] as PreviewSettingsTask).id).toBe('from-default');

        const defaults = await queryRegisteredBuildConfigByPlatform('web-desktop' as never);
        expect(defaults).toEqual(previewOptions({ taskId: 'from-default' }));
        expect(defaults).not.toBe(await mockGetOptionsByPlatform.mock.results[1].value);
    });

    it('never runs build hooks', async () => {
        const task = new PreviewSettingsTask('v', previewOptions({ preview: true }) as never);
        await task.runPluginTask('onBeforeBuild');
        await expect(task.run()).resolves.toBe(true);
        expect(task.error).toBeUndefined();
        // 不带 preview 参数创建的话会走到钩子，此时明确报错而不是悄悄执行
        await expect(task.handleHook()).rejects.toThrow('does not run build hooks');
    });

    it('stops at the first failing task and reports it on the bundle manager too', async () => {
        const failure = new Error('bundleMap[internal] is missing');
        const assetTask = jest.requireMock('../worker/builder/tasks/setting-task/asset') as { handle: () => Promise<void> };
        const handle = jest.spyOn(assetTask, 'handle').mockRejectedValueOnce(failure);

        await expect(getPreviewSettings(previewOptions() as never)).rejects.toBe(failure);
        expect(mockTaskCalls).toEqual(['data-task/asset', 'data-task/script']);
        expect(mockBundleManager.error).toBe(failure);
        handle.mockRestore();
    });

    it('does not load the layer that produces build output', () => {
        expect(mockLoaded).toEqual([]);
    });
});
