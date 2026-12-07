/**
 * PinK 不走 build() / executeBuildStageTask()：它调 createBuildTask()、createBuildStageTask()，
 * 拿到 task 后自己 run()。所以引擎分包要在这些工厂里准备好，而不是只在命令行那几条路径上。
 */
const events: string[] = [];
const mockEnsureEnginePlatform = jest.fn(async (platform: string) => {
    events.push(`ensure:${platform}`);
    return [] as string[];
});

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: mockEnsureEnginePlatform }));

jest.mock('fs-extra', () => ({
    readJSONSync: jest.fn(() => ({ platform: 'android', packages: {} })),
}));

jest.mock('../manager/plugin', () => ({
    pluginManager: {
        getOptionsByPlatform: jest.fn(async () => ({})),
        checkPlatform: jest.fn((platform: string) => platform !== 'unsupported'),
        checkOptions: jest.fn(async (options: object) => options),
        getBuildStageWithHookTasks: jest.fn(() => ({ name: 'run', hook: 'run' })),
        getHooksInfo: jest.fn(() => ({ pkgNameOrder: [], infos: {} })),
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
        record: jest.fn(),
        createLogSinkRestorer: jest.fn(() => jest.fn()),
    },
}));

jest.mock('../../base/utils', () => ({
    __esModule: true,
    default: {
        Path: {
            resolveToRaw: jest.fn((path: string) => path),
            resolveToUrl: jest.fn((path: string) => path),
        },
    },
}));

// 真正的任务类很重，这里只关心：创建它之前、run() 之前，分包有没有准备好
jest.mock('../worker/builder', () => ({
    BuildTask: class {
        constructor(public id: string, public options: { platform: string }) {
            events.push(`construct-build-task:${options.platform}`);
        }
        async run() {
            events.push(`run-build-task:${this.options.platform}`);
            return true;
        }
    },
}));

jest.mock('../worker/builder/stage-task-manager', () => ({
    BuildStageTask: class {
        constructor(public id: string, public options: { buildTaskOptions: { platform: string } }) {
            events.push(`construct-stage-task:${options.buildTaskOptions.platform}`);
        }
        async run() {
            events.push(`run-stage-task:${this.options.buildTaskOptions.platform}`);
            return true;
        }
    },
}));

jest.mock('../worker/builder/asset-handler/bundle', () => ({
    BundleManager: {
        create: jest.fn(async (options: { platform: string }) => {
            events.push(`create-bundle-task:${options.platform}`);
            return { run: async () => true };
        }),
    },
}));

describe('task factories prepare engine parts', () => {
    beforeEach(() => {
        events.length = 0;
        mockEnsureEnginePlatform.mockReset();
        mockEnsureEnginePlatform.mockImplementation(async (platform: string) => {
            events.push(`ensure:${platform}`);
            return [] as string[];
        });
        jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('createBuildTask prepares the platform before the task exists, so run() already has its parts', async () => {
        const { createBuildTask } = await import('../index');

        const task = await createBuildTask('android' as any, { skipCheck: true } as any);
        await task.run();

        expect(events).toEqual(['ensure:android', 'construct-build-task:android', 'run-build-task:android']);
    });

    it('createBuildTask does not download anything for a platform it will refuse', async () => {
        const { createBuildTask } = await import('../index');

        await expect(createBuildTask('unsupported' as any, {} as any)).rejects.toThrow(/Unsupported platform/);

        expect(mockEnsureEnginePlatform).not.toHaveBeenCalled();
    });

    it('createBuildTask fails before creating a task when the parts cannot be prepared', async () => {
        const { createBuildTask } = await import('../index');
        mockEnsureEnginePlatform.mockRejectedValueOnce(new Error('Engine registry has no part native-android'));

        await expect(createBuildTask('android' as any, { skipCheck: true } as any)).rejects.toThrow('no part native-android');

        expect(events).toEqual([]);
    });

    it('createBuildStageTask prepares the platform before the task exists, so run() already has its parts', async () => {
        const { createBuildStageTask } = await import('../index');

        const task = await createBuildStageTask('task-id', 'run', { dest: 'build/android', platform: 'android' } as any);
        await task.run();

        expect(events).toEqual(['ensure:android', 'construct-stage-task:android', 'run-stage-task:android']);
    });

    it('createBuildStageTask fails before creating a task when the parts cannot be prepared', async () => {
        const { createBuildStageTask } = await import('../index');
        mockEnsureEnginePlatform.mockRejectedValueOnce(new Error('Engine registry has no part native-android'));

        await expect(createBuildStageTask('task-id', 'run', { dest: 'build/android', platform: 'android' } as any)).rejects.toThrow('no part native-android');

        expect(events).toEqual([]);
    });

    it('createBundleBuildTask prepares the platform before the bundle task exists', async () => {
        const { createBundleBuildTask } = await import('../index');

        await createBundleBuildTask({ buildTaskOptions: { platform: 'android' } } as any);

        expect(events).toEqual(['ensure:android', 'create-bundle-task:android']);
    });
});
