import { join } from 'path';

const mockGetBuildStageWithHookTasks = jest.fn();
const mockGetHooksInfo = jest.fn();
const mockReadJSONSync = jest.fn();
const mockRecord = jest.fn();
const mockCreateLogSinkRestorer = jest.fn(() => jest.fn());
const mockRequireFile = jest.fn();
const mockEnsurePlatform = jest.fn(async () => true);
const mockEnsureEnginePlatform = jest.fn(async (_platform: string, _options?: { enginePath?: string }) => [] as string[]);

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: mockEnsureEnginePlatform }));

jest.mock('fs-extra', () => ({
    readJSONSync: mockReadJSONSync,
}));

jest.mock('../manager/plugin', () => ({
    pluginManager: {
        ensurePlatform: mockEnsurePlatform,
        usePlatformKey: jest.fn(async () => undefined),
        getBuildStageWithHookTasks: mockGetBuildStageWithHookTasks,
        getHooksInfo: mockGetHooksInfo,
    },
}));

jest.mock('../share/common-options-validator', () => ({
    fillIncludeModulesFromProjectConfig: jest.fn(),
}));

jest.mock('../../base/console', () => ({
    newConsole: {
        record: mockRecord,
        createLogSinkRestorer: mockCreateLogSinkRestorer,
        trackMemoryStart: jest.fn(),
        trackMemoryEnd: jest.fn(),
        trackTimeStart: jest.fn(),
        trackTimeEnd: jest.fn(() => 1),
        pluginTask: jest.fn(),
        debug: jest.fn(),
        success: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock('../../base/utils', () => ({
    __esModule: true,
    default: {
        Path: {
            resolveToRaw: jest.fn((path: string) => path.startsWith('raw:') ? path : `raw:${path}`),
            resolveToUrl: jest.fn((path: string) => `project://${path}`),
        },
        Math: {
            clamp01: jest.fn((value: number) => Math.max(0, Math.min(1, value))),
        },
        File: {
            requireFile: mockRequireFile,
        },
    },
}));

jest.mock('../../assets/manager/asset', () => ({
    __esModule: true,
    default: {
        queryAsset: jest.fn(),
    },
}));

describe('createBuildStageTask', () => {
    const stageConfig = {
        name: 'run',
        hook: 'run',
        displayName: 'Run',
        parallelism: 'all' as const,
    };
    const hooksInfo = {
        pkgNameOrder: ['web-desktop'],
        infos: {
            'web-desktop': {
                path: 'web-desktop/hooks',
                internal: true,
            },
        },
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockGetBuildStageWithHookTasks.mockReturnValue(stageConfig);
        mockGetHooksInfo.mockReturnValue(hooksInfo);
        mockReadJSONSync.mockReturnValue(undefined);
        mockRequireFile.mockReturnValue({});
        jest.spyOn(console, 'debug').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('loads saved options for a Web stage that requires them', async () => {
        const { createBuildStageTask } = await import('../../../lib/builder/builder');
        mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'publish', hook: 'publish', requiredBuildOptions: true });
        mockReadJSONSync.mockReturnValue({ packages: { 'web-desktop': { mode: 'saved', retained: true } } });
        const task = await createBuildStageTask('task-id', 'publish', {
            dest: 'build/web-desktop', platform: 'web-desktop',
            packages: { 'web-desktop': { mode: 'explicit' } },
        });
        expect(mockReadJSONSync).toHaveBeenCalledWith(join('raw:build/web-desktop', 'cocos.compile.config.json'));
        expect(task.options.packages).toEqual({ 'web-desktop': { mode: 'explicit', retained: true } });
    });

    it('rejects missing or malformed saved options when a stage requires them by default', async () => {
        const { createBuildStageTask } = await import('../index');
        const missing = Object.assign(new Error('Build options missing'), { code: 'ENOENT' });
        mockReadJSONSync.mockImplementation(() => { throw missing; });
        const options = { dest: 'build/windows', platform: 'windows' };
        await expect(createBuildStageTask('task-id', 'run', { ...options })).rejects.toBe(missing);
        mockReadJSONSync.mockReturnValue([]);
        await expect(createBuildStageTask('task-id', 'run', { ...options })).rejects.toThrow('Build options must be an object.');
    });

    it('uses the stage requirements registered by a lazily loaded platform', async () => {
        const { createBuildStageTask } = await import('../index');
        mockGetBuildStageWithHookTasks.mockReturnValue(undefined);
        mockEnsurePlatform.mockImplementationOnce(async () => {
            mockGetBuildStageWithHookTasks.mockReturnValue({ ...stageConfig, requiredBuildOptions: false });
            return true;
        });
        await expect(createBuildStageTask('task-id', 'run', { dest: 'build/windows', platform: 'windows' }))
            .resolves.toMatchObject({ options: { platform: 'windows', packages: {} } });
        expect(mockReadJSONSync).not.toHaveBeenCalled();
    });

    it.each(['web-desktop', 'web-mobile'])('runs the %s SDK preview without reading saved options', async (platform) => {
        const { createBuildStageTask } = await import('../../../lib/builder/builder');
        const dest = `build/${platform}`;
        mockGetBuildStageWithHookTasks.mockReturnValue({ ...stageConfig, requiredBuildOptions: false });
        const persistedBuildOptions = {
            platform,
            packages: {
                [platform]: {
                    versionName: '1.0.0',
                    bridgeLink: 'https://example.com/bridge.js',
                },
            },
        };
        mockReadJSONSync.mockReturnValue(persistedBuildOptions);
        const run = jest.fn();
        mockRequireFile.mockReturnValue({ run });

        const task = await createBuildStageTask('task-id', 'run', {
            dest,
            platform,
            packages: { [platform]: { mode: 'explicit' } },
        });

        expect(await task.run()).toBe(true);
        expect(mockReadJSONSync).not.toHaveBeenCalled();
        expect(mockGetBuildStageWithHookTasks).toHaveBeenCalledWith(platform, 'run');
        expect(mockGetHooksInfo).toHaveBeenCalledWith(platform);
        expect(run).toHaveBeenCalledWith(`raw:${dest}`, task.options);
        expect(task.id).toBe('task-id');
        expect(task.name).toBe('run');
        expect(task.hooksInfo).toBe(hooksInfo);
        expect(task.options).toEqual({
            platform,
            packages: { [platform]: { mode: 'explicit' } },
            dest: `raw:${dest}`,
        });
        expect(task.hookMap).toEqual({
            onBeforeRun: 'onBeforeRun',
            run: 'run',
            onAfterRun: 'onAfterRun',
        });
        expect(task.buildExitRes.dest).toBe(`raw:${dest}`);
    });

    it('installs engine parts where the stage task is created, for the engine the saved build configuration names', async () => {
        const { createBuildStageTask } = await import('../index');
        mockReadJSONSync.mockReturnValue({ platform: 'android', packages: {}, cocosParams: { enginePath: '/engines/native-make' } });

        // run / upload / publish 只是打开或发出已有的构建产物，不需要引擎分包
        for (const stage of ['run', 'upload', 'publish']) {
            await createBuildStageTask('task-id', stage, { dest: 'build/android', platform: 'android' as any });
        }
        expect(mockEnsureEnginePlatform).not.toHaveBeenCalled();

        await createBuildStageTask('task-id', 'make', { dest: 'build/android', platform: 'android' as any });
        mockGetBuildStageWithHookTasks.mockReturnValueOnce({ name: 'make', hook: 'make', requiredBuildOptions: false });
        await createBuildStageTask('task-id', 'make', { dest: 'build/web-desktop', platform: 'web-desktop' });
        expect(mockEnsureEnginePlatform.mock.calls).toEqual([
            ['android', { enginePath: '/engines/native-make' }],
            ['web-desktop', undefined],
        ]);

        // 分包装不上：不创建任务
        mockEnsureEnginePlatform.mockRejectedValueOnce(new Error('Engine registry has no part native-android'));
        await expect(createBuildStageTask('task-id', 'make', { dest: 'build/android', platform: 'android' as any })).rejects.toThrow('Engine registry has no part native-android');

        // 平台没有这个阶段：任务运行时会跳过，不为它装分包
        mockEnsureEnginePlatform.mockClear();
        mockGetBuildStageWithHookTasks.mockReturnValue(null);
        const skipped = await createBuildStageTask('task-id', 'make', { dest: 'build/android', platform: 'android' as any });
        expect(await skipped.run()).toBe(true);
        expect(mockEnsureEnginePlatform).not.toHaveBeenCalled();
    });

    it('reads and merges persisted build options for non-web stage tasks', async () => {
        const { createBuildStageTask } = await import('../index');
        const buildOptions = {
            platform: 'openpaas',
            packages: {
                openpaas: {
                    versionName: '1.0.0',
                    accessToken: 'persisted-token',
                },
            },
        };
        const openpaasHooksInfo = {
            pkgNameOrder: ['openpaas'],
            infos: {
                openpaas: {
                    path: 'openpaas/hooks',
                    internal: false,
                },
            },
        };
        mockReadJSONSync.mockReturnValue(buildOptions);
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'upload',
            hook: 'upload',
            displayName: 'Upload',
            parallelism: 'all',
        });
        mockGetHooksInfo.mockReturnValue(openpaasHooksInfo);

        const task = await createBuildStageTask('task-id', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
            packages: {
                openpaas: {
                    accessToken: 'runtime-token',
                },
            },
        });

        expect(mockReadJSONSync).toHaveBeenCalledWith(join('raw:build/openpaas', 'cocos.compile.config.json'));
        expect(task.name).toBe('upload');
        expect(task.hooksInfo).toBe(openpaasHooksInfo);
        expect(task.options!.packages.openpaas).toEqual({
            versionName: '1.0.0',
            accessToken: 'runtime-token',
        });
        expect(task.hookMap).toEqual({
            onBeforeUpload: 'onBeforeUpload',
            upload: 'upload',
            onAfterUpload: 'onAfterUpload',
        });
        expect(task.buildExitRes.dest).toBe('raw:build/openpaas');
    });

    it('merges stage logDest into build hook options without opening a log sink during task creation', async () => {
        const { createBuildStageTask } = await import('../index');
        const buildOptions = {
            platform: 'openpaas',
            logDest: 'temp/builder/log/build-log.log',
            packages: {
                openpaas: {
                    versionName: '1.0.0',
                },
            },
        };
        mockReadJSONSync.mockReturnValue(buildOptions);
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'upload',
            hook: 'upload',
            displayName: 'Upload',
            parallelism: 'all',
        });

        const task = await createBuildStageTask('task-id', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
            logDest: 'custom-stage-log',
        });

        expect(mockRecord).not.toHaveBeenCalled();
        expect(task.options!.logDest).toBe('custom-stage-log');
        expect((task.options! as any).packages.openpaas.logDest).toBeUndefined();
    });

    it('runs the corresponding platform stage hooks', async () => {
        const { createBuildStageTask } = await import('../index');
        const calls: string[] = [];
        const bytedanceHooksPath = 'web-desktop/hooks';
        const bytedanceHooksInfo = {
            pkgNameOrder: ['bytedance-mini-game'],
            infos: {
                'bytedance-mini-game': {
                    path: bytedanceHooksPath,
                    internal: true,
                },
            },
        };
        const buildOptions = {
            platform: 'bytedance-mini-game',
            packages: {
                'bytedance-mini-game': {
                    appid: 'test-appid',
                },
            },
        };
        const hookModule = {
            throwError: true,
            run: jest.fn(async function(this: any, root: string, options: any) {
                calls.push('run');
                expect(this.id).toBe('task-id');
                expect(this.name).toBe('run');
                expect(this.buildExitRes.dest).toBe('raw:build/bytedance-mini-game');
                expect(root).toBe('raw:build/bytedance-mini-game');
                expect(options).toBe(buildOptions);
            }),
        };
        mockGetHooksInfo.mockReturnValue(bytedanceHooksInfo);
        mockReadJSONSync.mockReturnValue(buildOptions);
        mockRequireFile.mockReturnValue(hookModule);

        const task = await createBuildStageTask('task-id', 'run', {
            dest: 'build/bytedance-mini-game',
            platform: 'bytedance-mini-game',
        });
        const result = await task.run();

        expect(result).toBe(true);
        expect(mockReadJSONSync).toHaveBeenCalledWith(join('raw:build/bytedance-mini-game', 'cocos.compile.config.json'));
        expect(mockRequireFile).toHaveBeenCalledWith(bytedanceHooksPath);
        expect(calls).toEqual(['run']);
        expect(hookModule.run).toHaveBeenCalledTimes(1);
    });

    it('skips unsupported stage when the task runs', async () => {
        const { createBuildStageTask } = await import('../index');
        const persistedBuildOptions = {
            platform: 'web-desktop',
            packages: {
                'web-desktop': {
                    versionName: '1.0.0',
                },
            },
        };
        mockGetBuildStageWithHookTasks.mockReturnValue(undefined);
        mockReadJSONSync.mockReturnValue(persistedBuildOptions);

        const task = await createBuildStageTask('task-id', 'deploy', {
            dest: 'build/web-desktop',
            platform: 'web-desktop',
        });
        const result = await task.run();

        // web 平台不读取 cocos.compile.config.json，而是合成最小构建选项
        expect(result).toBe(true);
        expect(mockReadJSONSync).not.toHaveBeenCalled();
        expect(task.name).toBe('deploy');
        expect(task.options).toEqual({
            platform: 'web-desktop',
            packages: {},
            dest: 'raw:build/web-desktop',
        });
        expect(task.buildExitRes).toEqual({
            code: 0,
            dest: 'raw:build/web-desktop',
            custom: {
                skipped: true,
            },
        });
    });

    it('skips missing make stage when the task runs', async () => {
        const { createBuildStageTask } = await import('../index');
        const persistedBuildOptions = {
            platform: 'web-desktop',
            packages: {
                'web-desktop': {
                    versionName: '1.0.0',
                },
            },
        };
        mockGetBuildStageWithHookTasks.mockReturnValue(undefined);
        mockReadJSONSync.mockReturnValue(persistedBuildOptions);

        const task = await createBuildStageTask('task-id', 'make', {
            dest: 'build/openpaas/web-desktop',
            platform: 'web-desktop',
        });
        const result = await task.run();

        // web 平台不读取 cocos.compile.config.json，而是合成最小构建选项
        expect(result).toBe(true);
        expect(mockReadJSONSync).not.toHaveBeenCalled();
        expect(mockGetHooksInfo).toHaveBeenCalledWith('web-desktop');
        expect(task.id).toBe('task-id');
        expect(task.name).toBe('make');
        expect(task.hooksInfo).toBe(hooksInfo);
        expect(task.options).toEqual({
            platform: 'web-desktop',
            packages: {},
            dest: 'raw:build/openpaas/web-desktop',
        });
        expect(task.hookMap).toEqual({
            onBeforeMake: 'onBeforeMake',
            make: 'make',
            onAfterMake: 'onAfterMake',
        });
        expect(task.buildExitRes).toEqual({
            code: 0,
            dest: 'raw:build/openpaas/web-desktop',
            custom: {
                skipped: true,
            },
        });
    });
});
