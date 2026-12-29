import { join } from 'path';

const mockGetBuildStageWithHookTasks = jest.fn();
const mockGetHooksInfo = jest.fn();
const mockRequireFile = jest.fn();
const mockRestoreLogSink = jest.fn();
const mockStopRecord = jest.fn();
const mockReadJSONSync = jest.fn();
const mockEnsureEnginePlatform = jest.fn(async (_platform: string) => [] as string[]);

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: mockEnsureEnginePlatform }));

jest.mock('fs-extra', () => ({
    readJSONSync: mockReadJSONSync,
}));

jest.mock('../manager/plugin', () => ({
    pluginManager: {
        ensurePlatform: jest.fn(async () => true),
        usePlatformKey: jest.fn(async () => undefined),
        getBuildStageWithHookTasks: mockGetBuildStageWithHookTasks,
        getHooksInfo: mockGetHooksInfo,
    },
}));

jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: {
        projectRoot: 'project-root',
        projectTempDir: 'project-root/temp',
    },
}));

jest.mock('../share/common-options-validator', () => ({
    fillIncludeModulesFromProjectConfig: jest.fn(),
}));

jest.mock('../../base/console', () => ({
    newConsole: {
        createLogSinkRestorer: jest.fn(() => mockRestoreLogSink),
        stopRecord: mockStopRecord,
        record: jest.fn(),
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
            resolveToRaw: jest.fn((path: string) => path),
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

describe('executeBuildStageTask', () => {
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
    const hookModule = {
        throwError: true,
        run: jest.fn(),
    };
    let consoleLog: jest.SpyInstance;
    let consoleDebug: jest.SpyInstance;
    let consoleError: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        mockStopRecord.mockClear();
        consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
        consoleDebug = jest.spyOn(console, 'debug').mockImplementation(() => {});
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
        mockGetBuildStageWithHookTasks.mockReturnValue(stageConfig);
        mockGetHooksInfo.mockReturnValue(hooksInfo);
        mockRequireFile.mockReturnValue(hookModule);
        mockReadJSONSync.mockReturnValue({
            platform: 'web-desktop',
            packages: {
                'web-desktop': {},
            },
        });
        hookModule.run.mockResolvedValue(undefined);
    });

    afterEach(() => {
        consoleLog.mockRestore();
        consoleDebug.mockRestore();
        consoleError.mockRestore();
    });

    it.each(['web-desktop', 'web-mobile', 'custom-platform'])('uses runtime options in both SDK entry points for %s without a saved file', async (platform) => {
        const { createBuildStageTask, executeBuildStageTask } = await import('../../../lib/builder/builder');
        mockGetBuildStageWithHookTasks.mockReturnValue({ ...stageConfig, requiredBuildOptions: false });
        mockReadJSONSync.mockImplementation(() => { throw new Error('No saved file'); });
        const dest = `build/${platform}`;
        const packages = { [platform]: { mode: 'explicit' } };
        const task = await createBuildStageTask('create', 'run', { platform, dest, packages });
        expect(await task.run()).toBe(true);
        const result = await executeBuildStageTask('execute', 'run', { platform, dest, packages });
        expect(result.code).toBe(0);
        expect(mockReadJSONSync).not.toHaveBeenCalled();
        expect(hookModule.run).toHaveBeenCalledTimes(2);
        for (const [, options] of hookModule.run.mock.calls) {
            expect(options).toMatchObject({ platform, dest, packages });
        }
    });

    it('requires saved options by default in both SDK entry points', async () => {
        const { createBuildStageTask, executeBuildStageTask } = await import('../../../lib/builder/builder');
        mockReadJSONSync.mockImplementation(() => { throw new Error('No saved file'); });
        const options = { platform: 'custom-platform', dest: 'build/custom-platform' };
        await expect(createBuildStageTask('create', 'run', { ...options })).rejects.toThrow('No saved file');
        await expect(executeBuildStageTask('execute', 'run', { ...options })).resolves.toMatchObject({ code: 34, reason: 'No saved file' });
        expect(hookModule.run).not.toHaveBeenCalled();
    });

    it('reads the parent once and runs a child that does not require a saved file', async () => {
        const { executeBuildStageTask } = await import('../index');
        mockReadJSONSync.mockReturnValueOnce({
            platform: 'openpaas',
            subTaskPlatforms: ['web-desktop'],
            subTaskBuildOutputs: { 'web-desktop': { dest: 'build/child' } },
        }).mockImplementation(() => { throw new Error('Unexpected read'); });
        mockGetBuildStageWithHookTasks.mockImplementation(platform => ({
            ...stageConfig, requiredBuildOptions: platform !== 'web-desktop',
        }));
        const result = await executeBuildStageTask('parent', 'run', { platform: 'openpaas', dest: 'build/parent' });
        expect(result.code).toBe(0);
        expect(mockReadJSONSync).toHaveBeenCalledTimes(1);
        expect(hookModule.run.mock.calls.map(([root]) => root)).toEqual(['build/parent', 'build/child']);
    });

    it('uses explicit child outputs when the parent stage has no saved options', async () => {
        const { executeBuildStageTask } = await import('../index');
        mockReadJSONSync.mockReturnValue({ platform: 'android', packages: { android: { mode: 'saved' } } });
        mockGetBuildStageWithHookTasks.mockImplementation(platform => ({
            ...stageConfig, requiredBuildOptions: platform !== 'web-desktop',
        }));
        const result = await executeBuildStageTask('parent', 'run', {
            platform: 'web-desktop', dest: 'build/parent', subTaskPlatforms: ['android'],
            subTaskBuildOutputs: { android: { platform: 'android', dest: 'build/child', buildPath: 'build', outputName: 'child' } },
        });
        expect(result.code).toBe(0);
        expect(mockReadJSONSync).toHaveBeenCalledTimes(1);
        expect(mockReadJSONSync).toHaveBeenCalledWith(join('build/child', 'cocos.compile.config.json'));
        expect(hookModule.run.mock.calls.map(([root]) => root)).toEqual(['build/parent', 'build/child']);
    });

    it('forwards build stage progress updates through callback', async () => {
        const { executeBuildStageTask } = await import('../index');
        const onProgress = jest.fn();

        const result = await executeBuildStageTask('task-id', 'run', {
            dest: 'build/web-desktop',
            platform: 'web-desktop',
        }, onProgress);

        expect(result).toEqual({
            code: 0,
            dest: 'project://build/web-desktop',
            custom: {},
        });
        expect(onProgress).toHaveBeenCalledWith('init options success', 0.1);
        expect(onProgress).toHaveBeenCalledWith(expect.stringContaining('web-desktop:run completed'), expect.any(Number));
        expect(hookModule.run).toHaveBeenCalledWith('build/web-desktop', expect.objectContaining({
            platform: 'web-desktop',
            dest: 'build/web-desktop',
            packages: {
                'web-desktop': {},
            },
        }));
    });

    it('installs the engine parts of the platform before stages that use them, and fails the stage when that fails', async () => {
        const { executeBuildStageTask } = await import('../index');
        const options = () => ({ dest: 'build/web-desktop', platform: 'web-desktop' });

        // Web run / upload / publish only serve or ship the existing build — no engine parts first.
        expect(await executeBuildStageTask('task-id', 'run', options(), jest.fn())).toMatchObject({ code: 0 });
        expect(mockEnsureEnginePlatform).not.toHaveBeenCalled();
        expect(hookModule.run).toHaveBeenCalled();

        for (const stage of ['upload', 'publish'] as const) {
            jest.clearAllMocks();
            mockGetBuildStageWithHookTasks.mockReturnValue({
                name: stage,
                hook: stage,
                root: 'platforms/web-desktop',
            });
            mockRequireFile.mockReturnValue({
                throwError: true,
                [stage]: jest.fn(async () => undefined),
            });
            expect(await executeBuildStageTask('task-id', stage, options(), jest.fn())).toMatchObject({ code: 0 });
            expect(mockEnsureEnginePlatform).not.toHaveBeenCalled();
        }

        jest.clearAllMocks();
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'make',
            hook: 'run',
            root: 'platforms/web-desktop',
        });
        mockEnsureEnginePlatform.mockRejectedValueOnce(new Error('Engine registry has no part source'));
        expect(await executeBuildStageTask('task-id', 'make', options(), jest.fn())).toEqual({ code: 34, reason: 'Engine registry has no part source' });
        expect(hookModule.run).not.toHaveBeenCalled();
        expect(mockRestoreLogSink).toHaveBeenCalled();
    });

    it('installs the parts of the engine the saved build configuration names, also for native make configurations', async () => {
        const { executeBuildStageTask } = await import('../index');
        const options = () => ({ dest: 'build/web-desktop', platform: 'web-desktop' });
        const saved = (extra: object) => mockReadJSONSync.mockReturnValue({ platform: 'web-desktop', packages: { 'web-desktop': {} }, ...extra });
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'make',
            hook: 'run',
            root: 'platforms/web-desktop',
        });

        saved({ engineInfo: { typescript: { path: '/engines/from-engine-info' } }, cocosParams: { enginePath: '/engines/ignored' } });
        await executeBuildStageTask('task-id', 'make', options(), jest.fn());
        // 原生平台的 make 配置没有 engineInfo，引擎目录在 cocosParams 里
        saved({ cocosParams: { enginePath: '/engines/native-make' } });
        await executeBuildStageTask('task-id', 'make', options(), jest.fn());
        // 更旧的配置整个文件就是 cocosParams
        saved({ cMakeConfig: {}, enginePath: '/engines/legacy-params' });
        await executeBuildStageTask('task-id', 'make', options(), jest.fn());

        expect(mockEnsureEnginePlatform.mock.calls).toEqual([
            ['web-desktop', { enginePath: '/engines/from-engine-info' }],
            ['web-desktop', { enginePath: '/engines/native-make' }],
            ['web-desktop', { enginePath: '/engines/legacy-params' }],
        ]);
    });

    it('returns the thrown hook error message as failed result reason', async () => {
        const { executeBuildStageTask } = await import('../index');
        hookModule.run.mockRejectedValueOnce(new Error('custom stage failed'));

        const result = await executeBuildStageTask('task-id', 'run', {
            dest: 'build/web-desktop',
            platform: 'web-desktop',
        }, jest.fn());

        expect(result).toEqual({
            code: 34,
            reason: 'custom stage failed',
        });
    });

    // MCP 的 builder-make：公开档位的下载源不提供 android，这次 make 要报失败，不是“跳过、成功”
    it('fails the stage when the platform is not registered and no component provides it, instead of reporting a skipped stage as a success', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { pluginManager } = jest.requireMock('../manager/plugin') as { pluginManager: { ensurePlatform: jest.Mock } };
        pluginManager.ensurePlatform.mockResolvedValueOnce(false);
        mockReadJSONSync.mockReturnValue({ platform: 'android', packages: { android: {} } });

        const result = await executeBuildStageTask('task-id', 'make', { dest: 'build/android', platform: 'android' as never }, jest.fn());

        expect(result).toEqual({
            code: 34,
            reason: 'Unsupported platform android for the make stage: it is not registered, and no CLI component provides it.',
        });
        expect(mockGetBuildStageWithHookTasks).not.toHaveBeenCalled();
        expect(hookModule.run).not.toHaveBeenCalled();
    });

    it('restores log sinks when a stage hook fails', async () => {
        const { executeBuildStageTask } = await import('../index');
        hookModule.run.mockRejectedValueOnce(new Error('custom stage failed'));

        await executeBuildStageTask('task-id', 'run', {
            dest: 'build/web-desktop',
            platform: 'web-desktop',
        }, jest.fn());

        expect(mockStopRecord).not.toHaveBeenCalled();
        expect(mockRestoreLogSink).toHaveBeenCalled();
    });

    it('executes arbitrary upload stage hooks in order and returns custom upload result', async () => {
        const { executeBuildStageTask } = await import('../index');
        const calls: string[] = [];
        const uploadHookModule = {
            throwError: true,
            onBeforeUpload: jest.fn(async () => calls.push('onBeforeUpload')),
            upload: jest.fn(async function(this: any) {
                calls.push('upload');
                this.buildExitRes.custom.upload = { success: true, packageId: 'pkg-1' };
            }),
            onAfterUpload: jest.fn(async () => calls.push('onAfterUpload')),
        };
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'upload',
            hook: 'upload',
            displayName: 'Upload',
            parallelism: 'all',
        });
        mockRequireFile.mockReturnValue(uploadHookModule);

        const result = await executeBuildStageTask('task-id', 'upload', {
            dest: 'build/web-desktop',
            platform: 'web-desktop',
        });

        expect(calls).toEqual(['onBeforeUpload', 'upload', 'onAfterUpload']);
        expect(result).toEqual({
            code: 0,
            dest: 'project://build/web-desktop',
            custom: {
                upload: {
                    success: true,
                    packageId: 'pkg-1',
                },
            },
        });
    });

    it('merges runtime package options into compile options for non-web stages', async () => {
        const { executeBuildStageTask } = await import('../index');
        let receivedOptions: any;
        const uploadHookModule = {
            throwError: true,
            upload: jest.fn(async (_root: string, options: any) => {
                receivedOptions = options;
            }),
        };
        mockReadJSONSync.mockReturnValue({
            platform: 'persisted-openpaas',
            dest: 'persisted-dest',
            logDest: 'persisted-log',
            packages: {
                openpaas: {
                    versionName: '1.0.0',
                },
            },
        });
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: ['openpaas'],
            infos: {
                openpaas: {
                    path: 'openpaas/hooks',
                    internal: true,
                },
            },
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'upload',
            hook: 'upload',
            displayName: 'Upload',
            parallelism: 'all',
        });
        mockRequireFile.mockReturnValue(uploadHookModule);

        await executeBuildStageTask('task-id', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
            logDest: 'runtime-log',
            packages: {
                openpaas: {
                    accessToken: 'token-1',
                },
            },
        });

        expect(receivedOptions.packages.openpaas).toEqual({
            versionName: '1.0.0',
            accessToken: 'token-1',
        });
        expect(receivedOptions.platform).toBe('openpaas');
        expect(receivedOptions.dest).toBe('build/openpaas');
        expect(receivedOptions.logDest).toBe(join('project-root', 'runtime-log.log'));
    });

    it('overrides compile options with injected package objects for non-web stages', async () => {
        const { executeBuildStageTask } = await import('../index');
        let receivedOptions: any;
        const runHookModule = {
            throwError: true,
            run: jest.fn(async (_root: string, options: any) => {
                receivedOptions = options;
            }),
        };
        mockReadJSONSync.mockReturnValue({
            platform: 'wechatgame',
            packages: {
                wechatgame: {
                    wechatToolsPath: 'old-tools-path',
                    appid: 'persisted-appid',
                    nestedConfig: {
                        mode: 'persisted',
                        keepMe: true,
                    },
                },
            },
        });
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: ['wechatgame'],
            infos: {
                wechatgame: {
                    path: 'wechatgame/hooks',
                    internal: true,
                },
            },
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'run',
            hook: 'run',
            displayName: 'Run',
            parallelism: 'all',
        });
        mockRequireFile.mockReturnValue(runHookModule);

        await executeBuildStageTask('task-id', 'run', {
            dest: 'build/wechatgame',
            platform: 'wechatgame',
            packages: {
                wechatgame: {
                    wechatToolsPath: 'c:\\Program Files (x86)\\Tencent\\微信web开发者工具\\微信开发者工具.exe',
                    nestedConfig: {
                        mode: 'runtime',
                    },
                },
            },
        });

        expect(receivedOptions.packages.wechatgame).toEqual({
            wechatToolsPath: 'c:\\Program Files (x86)\\Tencent\\微信web开发者工具\\微信开发者工具.exe',
            appid: 'persisted-appid',
            nestedConfig: {
                mode: 'runtime',
            },
        });
    });

    it('fails an upload when the platform has no upload stage and no upload options were supplied', async () => {
        const { executeBuildStageTask } = await import('../index');
        mockGetBuildStageWithHookTasks.mockReturnValue(null);

        const result = await executeBuildStageTask('task-id', 'upload', {
            dest: 'build/wechatgame',
            platform: 'wechatgame',
        });

        expect(result).toMatchObject({ code: 34, reason: 'The installed platform plugin does not support upload.' });
        expect(mockRequireFile).not.toHaveBeenCalled();
    });

    it.each(['wechatgame', 'bytedance-mini-game', 'alipay-mini-game', 'huawei-quick-game', 'taobao-mini-game'])(
        'fails when %s registers upload without exporting its hook', async (platform) => {
            const { executeBuildStageTask } = await import('../index');
            const onAfterUpload = jest.fn();
            mockReadJSONSync.mockReturnValue({ platform });
            mockGetHooksInfo.mockReturnValue({
                pkgNameOrder: [platform], infos: { [platform]: { path: platform + '/hooks', internal: true } },
            });
            mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'upload', hook: 'upload' });
            mockRequireFile.mockReturnValue({ throwError: true, onAfterUpload });
            const result = await executeBuildStageTask('task-id', 'upload', { dest: 'build', platform });
            expect(result).toMatchObject({ code: 34, reason: expect.stringContaining('did not confirm') });
            expect(onAfterUpload).not.toHaveBeenCalled();
        },
    );

    it('passes upload options through the original stage hook', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { getUploadStageOptions } = await import('../share/platforms-options');
        const uploadOptions = { version: '1.0.0', privateKeyPath: 'C:/ci secrets/upload.key' };
        const uploadResult = { platform: 'wechatgame', version: '1.0.0' };
        const upload = jest.fn(async function (this: { buildExitRes: { custom: Record<string, unknown> } }, _root, options) {
            expect(options.packages.wechatgame.version).toBe(uploadOptions.version);
            expect(options.packages.wechatgame.privateKeyPath).toBe(uploadOptions.privateKeyPath);
            this.buildExitRes.custom.upload = uploadResult;
        });
        mockReadJSONSync.mockReturnValue({ platform: 'wechatgame' });
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: ['wechatgame'],
            infos: { wechatgame: { path: 'wechatgame/hooks', internal: true } },
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'upload', hook: 'upload' });
        mockRequireFile.mockReturnValue({ throwError: true, upload });

        const result = await executeBuildStageTask('task-id', 'upload', {
            dest: 'build/wechatgame',
            platform: 'wechatgame',
            ...getUploadStageOptions('wechatgame', undefined, uploadOptions),
        });

        expect(upload.mock.calls[0]).toHaveLength(2);
        expect(result).toMatchObject({ code: 0, dest: 'project://build/wechatgame', custom: { upload: uploadResult } });
    });

    it('rejects an upload to a different platform before overriding the build metadata', async () => {
        const { executeBuildStageTask } = await import('../index');
        mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'upload', hook: 'upload' });
        mockReadJSONSync.mockReturnValue({ platform: 'wechatgame' });
        const result = await executeBuildStageTask('task-id', 'upload', { dest: 'build', platform: 'alipay-mini-game' });
        expect(result).toMatchObject({ code: 34, reason: expect.stringContaining('does not match') });
    });

    it('only exposes the current Taobao token to the upload hook', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { getUploadStageOptions } = await import('../share/platforms-options');
        const platform = 'taobao-mini-game';
        mockReadJSONSync.mockImplementation(() => ({ platform, packages: { [platform]: { accessToken: 'stale' } } }));
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: [platform], infos: { [platform]: { path: 'taobao/hooks', internal: true } },
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'upload', hook: 'upload' });
        for (const token of ['current-token', undefined]) {
            const runtime = getUploadStageOptions(platform, token, { appId: '123', version: '1.0.0' });
            expect(JSON.stringify(runtime)).not.toContain('current-token');
            mockRequireFile.mockReturnValue({
                upload(this: { buildExitRes: { custom: Record<string, unknown> } }, _root: string, options: any) {
                    expect(options.packages[platform].accessToken).toBe(token);
                    expect(JSON.stringify(options)).not.toMatch(/stale|current-token/);
                    this.buildExitRes.custom.upload = { platform };
                },
            });
            const result = await executeBuildStageTask('upload', 'upload', { dest: 'build', platform, ...runtime });
            expect(result.code).toBe(0);
        }
    });

    it('keeps Douyin login fields out of serialized options and isolates the selected target', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { getUploadStageOptions } = await import('../share/platforms-options');
        const platform = 'bytedance-mini-game';
        const input = { version: '1.0.0', email: 'test@example.org', password: 'test-secret' };
        const runtime = getUploadStageOptions(platform, undefined, input);
        expect(JSON.stringify(runtime)).not.toMatch(/test-secret|test@example/);
        mockReadJSONSync.mockReturnValue({ platform, subTaskPlatforms: ['wechatgame'] });
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: [platform], infos: { [platform]: { path: 'douyin/hooks', internal: true } },
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'upload', hook: 'upload' });
        const upload = jest.fn(async function (this: { buildExitRes: { custom: Record<string, unknown> } }, _root, options) {
            expect(options.packages[platform].password).toBe(input.password);
            expect(options.packages[platform].email).toBe(input.email);
            expect(JSON.stringify(options)).not.toMatch(/test-secret|test@example/);
            this.buildExitRes.custom.upload = { platform, version: input.version };
        });
        mockRequireFile.mockReturnValue({ throwError: true, upload });
        const { default: utils } = await import('../../base/utils');
        jest.mocked(utils.Path.resolveToUrl).mockReturnValueOnce('');
        const result = await executeBuildStageTask('task-id', 'upload', { dest: 'build', platform, ...runtime });
        expect(result).toMatchObject({ code: 0, dest: 'build' });
        expect(upload).toHaveBeenCalledTimes(1);
        upload.mockRejectedValueOnce(new Error(input.email + ' ' + input.password));
        const failed = await executeBuildStageTask('task-id', 'upload', { dest: 'build', platform, ...runtime });
        expect(failed).toMatchObject({ code: 34, reason: '[redacted] [redacted]' });
    });

    it('uses current stage log destination for non-web stages by default', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { newConsole } = await import('../../base/console');
        let receivedOptions: any;
        const uploadHookModule = {
            throwError: true,
            upload: jest.fn(async (_root: string, options: any) => {
                receivedOptions = options;
            }),
        };
        mockReadJSONSync.mockReturnValue({
            platform: 'openpaas',
            logDest: 'temp/builder/log/build-log.log',
            packages: {
                openpaas: {},
            },
        });
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: ['openpaas'],
            infos: {
                openpaas: {
                    path: 'openpaas/hooks',
                    internal: true,
                },
            },
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'upload',
            hook: 'upload',
            displayName: 'Upload',
            parallelism: 'all',
        });
        mockRequireFile.mockReturnValue(uploadHookModule);

        await executeBuildStageTask('task-id', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
        });

        expect(newConsole.record).toHaveBeenCalledTimes(1);
        const logDest = (newConsole.record as jest.Mock).mock.calls[0][0];
        expect(logDest).toMatch(/temp[\\/]builder[\\/]log[\\/]openpaas-upload-/);
        expect(logDest).toMatch(/\.log$/);
        expect(receivedOptions.logDest).toBe(logDest);
    });

    it('uses current stage log destination for web stages', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { newConsole } = await import('../../base/console');

        await executeBuildStageTask('task-id', 'run', {
            dest: 'build/web-desktop',
            platform: 'web-desktop',
        });

        expect(newConsole.record).toHaveBeenCalledTimes(1);
        const logDest = (newConsole.record as jest.Mock).mock.calls[0][0];
        expect(logDest).toMatch(/temp[\\/]builder[\\/]log[\\/]web-desktop-run-/);
        expect(logDest).toMatch(/\.log$/);
        expect(hookModule.run).toHaveBeenCalledWith('build/web-desktop', expect.objectContaining({
            platform: 'web-desktop',
            logDest,
        }));
    });

    it('cascades parent stage execution to built sub platforms with their own compile options', async () => {
        const { executeBuildStageTask } = await import('../index');
        const calls: Array<{ root: string; platform: string; token?: string }> = [];
        const uploadHookModule = {
            throwError: true,
            upload: jest.fn(async (root: string, options: any) => {
                calls.push({
                    root,
                    platform: options.platform,
                    token: options.packages?.[options.platform]?.bridgeBuildToken,
                });
            }),
        };
        const persistedOptions: Record<string, any> = {
            'build/openpaas/cocos.compile.config.json': {
                platform: 'openpaas',
                packages: {
                    openpaas: {},
                },
                subTaskPlatforms: ['web-desktop', 'web-mobile'],
                childTaskIds: ['parent:web-desktop', 'parent:web-mobile'],
                subTaskBuildOutputs: {
                    'web-desktop': {
                        platform: 'web-desktop',
                        dest: 'build/openpaas/web-desktop',
                        buildPath: 'build/openpaas',
                        outputName: 'web-desktop',
                        taskId: 'parent:web-desktop',
                        parentTaskId: 'parent',
                    },
                    'web-mobile': {
                        platform: 'web-mobile',
                        dest: 'build/openpaas/web-mobile',
                        buildPath: 'build/openpaas',
                        outputName: 'web-mobile',
                        taskId: 'parent:web-mobile',
                        parentTaskId: 'parent',
                    },
                },
            },
            'build/openpaas/web-desktop/cocos.compile.config.json': {
                platform: 'web-desktop',
                parentTaskId: 'parent',
                packages: {
                    'web-desktop': {
                        bridgeBuildToken: 'desktop-token',
                    },
                },
            },
            'build/openpaas/web-mobile/cocos.compile.config.json': {
                platform: 'web-mobile',
                parentTaskId: 'parent',
                packages: {
                    'web-mobile': {
                        bridgeBuildToken: 'mobile-token',
                    },
                },
            },
        };
        mockReadJSONSync.mockImplementation((file: string) => persistedOptions[file.replace(/\\/g, '/')]);
        mockGetBuildStageWithHookTasks.mockImplementation((platform: string, taskName: string) => {
            if (taskName === 'upload') {
                return {
                    name: 'upload',
                    hook: 'upload',
                    displayName: `Upload ${platform}`,
                    parallelism: 'all',
                };
            }
            return null;
        });
        mockGetHooksInfo.mockImplementation((platform: string) => ({
            pkgNameOrder: [platform],
            infos: {
                [platform]: {
                    path: `${platform}/hooks`,
                    internal: true,
                },
            },
        }));
        mockRequireFile.mockReturnValue(uploadHookModule);

        const result = await executeBuildStageTask('parent', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
        });

        expect(result.code).toBe(0);
        expect(calls).toEqual([{
            root: 'build/openpaas',
            platform: 'openpaas',
        }, {
            root: 'build/openpaas/web-desktop',
            platform: 'web-desktop',
            token: 'desktop-token',
        }, {
            root: 'build/openpaas/web-mobile',
            platform: 'web-mobile',
            token: 'mobile-token',
        }]);
        expect((result as any).custom.stageResults.upload).toEqual({
            openpaas: {},
            'web-desktop': {},
            'web-mobile': {},
        });
    });

    it('cascades stage execution and skips sub platforms that do not support the stage at run time', async () => {
        const { executeBuildStageTask } = await import('../index');
        const calls: Array<{ root: string; platform: string }> = [];
        const makeHookModule = {
            throwError: true,
            make: jest.fn(async (root: string, options: any) => {
                calls.push({
                    root,
                    platform: options.platform,
                });
            }),
        };
        const persistedOptions: Record<string, any> = {
            'build/openpaas/cocos.compile.config.json': {
                platform: 'openpaas',
                packages: {
                    openpaas: {},
                },
                subTaskPlatforms: ['web-desktop', 'web-mobile'],
                subTaskBuildOutputs: {
                    'web-desktop': {
                        platform: 'web-desktop',
                        dest: 'build/openpaas/web-desktop',
                    },
                    'web-mobile': {
                        platform: 'web-mobile',
                        dest: 'build/openpaas/web-mobile',
                    },
                },
            },
            'build/openpaas/web-desktop/cocos.compile.config.json': {
                platform: 'web-desktop',
                parentTaskId: 'parent',
                packages: {
                    'web-desktop': {},
                },
            },
            'build/openpaas/web-mobile/cocos.compile.config.json': {
                platform: 'web-mobile',
                parentTaskId: 'parent',
                packages: {
                    'web-mobile': {},
                },
            },
        };
        mockReadJSONSync.mockImplementation((file: string) => persistedOptions[file.replace(/\\/g, '/')]);
        mockGetBuildStageWithHookTasks.mockImplementation((platform: string, taskName: string) => {
            if (platform === 'openpaas' && taskName === 'make') {
                return {
                    name: 'make',
                    hook: 'make',
                    displayName: 'Make',
                    parallelism: 'all',
                };
            }
            return null;
        });
        mockGetHooksInfo.mockImplementation((platform: string) => ({
            pkgNameOrder: [platform],
            infos: {
                [platform]: {
                    path: `${platform}/hooks`,
                    internal: true,
                },
            },
        }));
        mockRequireFile.mockReturnValue(makeHookModule);

        const result = await executeBuildStageTask('parent', 'make', {
            dest: 'build/openpaas',
            platform: 'openpaas',
        });

        expect(result.code).toBe(0);
        expect(calls).toEqual([{
            root: 'build/openpaas',
            platform: 'openpaas',
        }]);
        expect(mockRequireFile).toHaveBeenCalledWith('openpaas/hooks');
        expect(mockRequireFile).not.toHaveBeenCalledWith('web-desktop/hooks');
        expect(mockRequireFile).not.toHaveBeenCalledWith('web-mobile/hooks');
        expect((result as any).custom.stageResults.make).toEqual({
            openpaas: {},
            'web-desktop': {
                skipped: true,
            },
            'web-mobile': {
                skipped: true,
            },
        });
    });

    it('logs cascade stage failures before returning failed results', async () => {
        const { executeBuildStageTask } = await import('../index');
        mockReadJSONSync.mockReturnValue({
            platform: 'openpaas',
            packages: {
                openpaas: {},
            },
            subTaskPlatforms: ['web-desktop'],
            subTaskBuildOutputs: {},
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'make',
            hook: 'make',
            displayName: 'Make',
            parallelism: 'all',
        });

        const result = await executeBuildStageTask('parent', 'make', {
            dest: 'build/openpaas',
            platform: 'openpaas',
        });

        expect(result).toEqual({
            code: 34,
            reason: 'Missing build output for stage platform web-desktop',
        });
        expect(consoleError).toHaveBeenCalledWith('Missing build output for stage platform web-desktop');
    });

    it('lets explicit stage log destination override persisted build log destination', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { newConsole } = await import('../../base/console');
        const uploadHookModule = {
            throwError: true,
            upload: jest.fn(),
        };
        mockReadJSONSync.mockReturnValue({
            platform: 'openpaas',
            logDest: 'temp/builder/log/build-log.log',
            packages: {
                openpaas: {},
            },
        });
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: ['openpaas'],
            infos: {
                openpaas: {
                    path: 'openpaas/hooks',
                    internal: true,
                },
            },
        });
        mockGetBuildStageWithHookTasks.mockReturnValue({
            name: 'upload',
            hook: 'upload',
            displayName: 'Upload',
            parallelism: 'all',
        });
        mockRequireFile.mockReturnValue(uploadHookModule);

        await executeBuildStageTask('task-id', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
            logDest: 'custom-log',
        });

        expect(newConsole.record).toHaveBeenCalledWith(join('project-root', 'custom-log.log'));
    });

    it('opens a stage log sink before reading persisted build options', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { newConsole } = await import('../../base/console');
        mockReadJSONSync.mockImplementationOnce(() => {
            throw new Error('missing build options');
        });

        const result = await executeBuildStageTask('task-id', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
        });

        const firstLogDest = (newConsole.record as jest.Mock).mock.calls[0][0];
        expect(firstLogDest).toContain('openpaas-upload-');
        expect(firstLogDest).toMatch(/\.log$/);
        expect(result).toEqual({
            code: 34,
            reason: 'missing build options',
        });
    });

    it('uses build as action label when taskName equals platform', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { newConsole } = await import('../../base/console');

        await executeBuildStageTask('task-id', 'run', {
            dest: 'build/web-desktop',
            platform: 'web-desktop',
            taskName: 'web-desktop',
        });

        const logDest = (newConsole.record as jest.Mock).mock.calls[0][0];
        expect(logDest).toMatch(/temp[\\/]builder[\\/]log[\\/]web-desktop-build-/);
        expect(logDest).toMatch(/\.log$/);
    });

    it('includes platform prefix in log filename for mini-game platforms', async () => {
        const { executeBuildStageTask } = await import('../index');
        const { newConsole } = await import('../../base/console');
        mockGetHooksInfo.mockReturnValue({
            pkgNameOrder: ['wechatgame'],
            infos: { wechatgame: { path: 'wechatgame/hooks', internal: true } },
        });

        await executeBuildStageTask('task-id', 'run', {
            dest: 'build/wechatgame',
            platform: 'wechatgame',
        });

        const logDest = (newConsole.record as jest.Mock).mock.calls[0][0];
        expect(logDest).toMatch(/temp[\\/]builder[\\/]log[\\/]wechatgame-run-/);
        expect(logDest).toMatch(/\.log$/);
    });
});
