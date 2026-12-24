import { withBuildObserver } from '../../base/build-observer';

const mockEnsureEnginePlatform = jest.fn(async (_platform: string) => [] as string[]);
const mockBuildTask = jest.fn();
const mockCheckPlatform = jest.fn(() => true);

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: mockEnsureEnginePlatform }));

jest.mock('fs-extra', () => ({}));

jest.mock('../manager/plugin', () => ({
    pluginManager: {
        platformConfig: { 'web-mobile': { name: 'Web Mobile' } },
        ensurePlatform: jest.fn(async () => true),
        usePlatformKey: jest.fn(async () => undefined),
        getOptionsByPlatform: jest.fn(async () => ({})),
        checkPlatform: mockCheckPlatform,
        checkOptions: jest.fn(async (options: object) => options),
    },
}));

jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: { projectRoot: 'project-root', projectTempDir: 'project-root/temp' },
}));

jest.mock('../share/common-options-validator', () => ({ fillIncludeModulesFromProjectConfig: jest.fn() }));

jest.mock('../../base/console', () => ({
    newConsole: {
        createLogSinkRestorer: jest.fn(() => jest.fn()),
        record: jest.fn(),
        buildStart: jest.fn(),
        buildComplete: jest.fn(),
        progress: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock('../../base/utils', () => ({
    __esModule: true,
    default: { Path: { resolveToRaw: jest.fn((path: string) => path), resolveToUrl: jest.fn((path: string) => `project://${path}`) } },
}));

jest.mock('../../assets/manager/asset', () => ({ __esModule: true, default: { queryAsset: jest.fn() } }));

jest.mock('../worker/builder', () => ({
    BuildTask: jest.fn().mockImplementation((id: string, options: object) => {
        const buildTemplate = mockBuildTask(id, options);
        return { id, options, buildTemplate, on: jest.fn(), run: jest.fn(async () => true), error: undefined, buildExitRes: { code: 0, dest: 'build/android', custom: {} } };
    }),
}));

describe('createBuildTask', () => {
    let consoleDebug: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        mockCheckPlatform.mockReturnValue(true);
        consoleDebug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    });

    afterEach(() => { consoleDebug.mockRestore(); });

    it('exposes the actual prepared options before running the build, including the skipCheck path', async () => {
        const { build } = await import('../index');
        const { pluginManager } = await import('../manager/plugin');
        const { newConsole } = await import('../../base/console');
        const merged = { platform: 'web-mobile', engineInfo: { typescript: { path: '/compiler' } } };
        (pluginManager.checkOptions as jest.Mock).mockResolvedValueOnce(merged);
        const seen = jest.fn(async () => {});
        await build('web-mobile', withBuildObserver({}, seen));
        expect(seen).toHaveBeenCalledWith(merged);
        expect(newConsole.buildStart).toHaveBeenCalledWith('Web Mobile (web-mobile)');
        expect(seen.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(newConsole.buildStart).mock.invocationCallOrder[0]);
        expect(mockBuildTask.mock.calls[0][1]).toBe(merged);
        const raw = withBuildObserver({ skipCheck: true }, seen);
        await build('web-mobile', raw);
        expect(seen).toHaveBeenLastCalledWith(raw);
        expect(pluginManager.checkOptions).toHaveBeenCalledTimes(1);
    });

    it('observes the template directory registered on the prepared build task', async () => {
        const { build } = await import('../index');
        mockBuildTask.mockReturnValueOnce({ config: { dirname: 'shared-web' } });
        const seen = jest.fn(async () => {});
        const request = withBuildObserver({ skipCheck: true }, seen);
        await build('web-mobile', request);
        expect(seen).toHaveBeenCalledWith(request, 'shared-web');
    });

    it('observes only the requested build, once, without serializing the callback', async () => {
        const { build } = await import('../index');
        const seen = jest.fn(async () => {});
        const plain = { skipCheck: true };
        const request = withBuildObserver(plain, seen);
        expect(Reflect.ownKeys(request)).toEqual(Reflect.ownKeys(plain));
        await build('web-mobile', plain);
        expect(seen).not.toHaveBeenCalled();
        await build('web-mobile', request);
        await build('web-mobile', request);
        expect(seen).toHaveBeenCalledTimes(1);
    });

    it('installs the engine parts of the platform before the task exists, for callers that run the task themselves', async () => {
        const { createBuildTask } = await import('../index');

        const task = await createBuildTask('android' as any);
        expect(task.id).toEqual(expect.any(String));
        expect(mockEnsureEnginePlatform.mock.calls).toEqual([['android']]);
        expect(mockEnsureEnginePlatform.mock.invocationCallOrder[0]).toBeLessThan(mockBuildTask.mock.invocationCallOrder[0]);

        // 分包装不上：不创建任务
        jest.clearAllMocks();
        mockEnsureEnginePlatform.mockRejectedValueOnce(new Error('Engine registry has no part native-android'));
        await expect(createBuildTask('android' as any)).rejects.toThrow('Engine registry has no part native-android');
        expect(mockBuildTask).not.toHaveBeenCalled();
    });

    it('checks once when build() creates the task, and reports a failed install as a failed build', async () => {
        const { build } = await import('../index');

        expect(await build('android' as any)).toMatchObject({ code: 0 });
        expect(mockEnsureEnginePlatform.mock.calls).toEqual([['android']]);

        jest.clearAllMocks();
        mockEnsureEnginePlatform.mockRejectedValueOnce(new Error('Engine registry has no part native-android'));
        expect(await build('android' as any)).toEqual({ code: 34, reason: 'Engine registry has no part native-android' });
        expect(mockBuildTask).not.toHaveBeenCalled();
    });
});
