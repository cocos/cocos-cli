const mockSetCommandProvider = jest.fn();
const mockResetCommandProvider = jest.fn();
const mockStartHost = jest.fn();
const mockIsConnect = jest.fn((): boolean | undefined => undefined);
const mockCanStartWorker = jest.fn(() => false);
const mockEnsureOwnership = jest.fn(async (_project: string) => ({ publish: jest.fn(async () => undefined) }));
const mockEnsureSession = jest.fn(async (_options: unknown) => ({ descriptor: { protocol: 1 }, close: jest.fn() }));
const mockWorkerState = { pid: null as number | null, startResult: true, starts: 0 };
const mockWorker = {
    get pid(): number | null { return mockWorkerState.pid; },
    restarting: false,
    autoRestart: true,
    exitHook: null as unknown,
    start: jest.fn(async (_enginePath: string, _projectPath: string): Promise<boolean> => {
        if (mockWorkerState.startResult) mockWorkerState.pid = 5000 + ++mockWorkerState.starts;
        return mockWorkerState.startResult;
    }),
    stop: jest.fn(async (): Promise<boolean> => { mockWorkerState.pid = null; return true; }),
};

jest.mock('../src/core/scene', () => ({
    init: jest.fn(),
}));

jest.mock('../src/core/scene/main-process/rpc', () => ({
    Rpc: {
        setCommandProvider: (provider: unknown) => mockSetCommandProvider(provider),
        resetCommandProvider: () => mockResetCommandProvider(),
        startHost: () => mockStartHost(),
        isConnect: () => mockIsConnect(),
        canStartWorker: () => mockCanStartWorker(),
        setWorkerGate: jest.fn(),
        detachWorker: jest.fn(),
        hasCustomProvider: () => false,
        requestWorker: jest.fn(async () => undefined),
    },
    WorkerSceneCommandProvider: class WorkerSceneCommandProvider {},
}));

jest.mock('../src/core/scene/main-process/scene-worker', () => ({ sceneWorker: mockWorker }));
jest.mock('../src/core/project-backend/ownership', () => ({
    ensureProjectOwnership: (project: string) => mockEnsureOwnership(project),
    currentProjectOwnership: async () => mockEnsureOwnership('current'),
}));
jest.mock('../src/core/scene/session/owned-session', () => ({
    ensureOwnedSceneSession: (options: unknown) => mockEnsureSession(options),
}));

jest.mock('../src/global', () => ({
    GlobalPaths: {
        enginePath: '/engine',
    },
}));

import type { ISceneCommandProvider } from '../src/lib/scene/scene';
import {
    resetCommandProvider,
    setCommandProvider,
    startSessionServer,
    startupWorker,
    WorkerSceneCommandProvider,
} from '../src/lib/scene/scene';
import { ensureSceneWorkerLifecycle } from '../src/core/scene/main-process/lifecycle';
import { disposeSceneWorkerLifecycle, getSceneWorkerLifecycle } from '../src/core/scene/main-process/lifecycle-registry';

describe('Scene library command Provider entry', () => {
    beforeEach(() => {
        mockSetCommandProvider.mockReset();
        mockResetCommandProvider.mockReset();
    });

    it('forwards the typed Provider and returns its identity-bound registration', () => {
        const provider: ISceneCommandProvider = {
            request: jest.fn(),
        };
        const registration = { dispose: jest.fn() };
        mockSetCommandProvider.mockReturnValue(registration);

        expect(setCommandProvider(provider)).toBe(registration);
        expect(mockSetCommandProvider).toHaveBeenCalledWith(provider);
    });

    it('forwards reset to the core Rpc owner', () => {
        resetCommandProvider();

        expect(mockResetCommandProvider).toHaveBeenCalledTimes(1);
    });

    it('exports the standalone Worker Provider', () => {
        expect(typeof WorkerSceneCommandProvider).toBe('function');
    });
});

describe('Scene library worker entry', () => {
    let logSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        mockWorkerState.pid = null;
        mockWorkerState.startResult = true;
        mockWorker.autoRestart = true;
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(async () => {
        await disposeSceneWorkerLifecycle();
        logSpy.mockRestore();
        errorSpy.mockRestore();
    });

    it('startupWorker owns the project, starts the host modules and an always-on worker', async () => {
        await startupWorker('/project');
        expect(mockEnsureOwnership).toHaveBeenCalledWith('/project');
        expect(mockStartHost).toHaveBeenCalledTimes(1);
        expect(mockWorker.start).toHaveBeenCalledWith('/engine', '/project');
        const lifecycle = getSceneWorkerLifecycle()!;
        expect(lifecycle.passThrough).toBe(true);
        expect(lifecycle.status()).toMatchObject({ requested: 'eager', mode: 'eager', idleMs: 0, state: 'ready', starts: 1 });
        expect(mockWorker.autoRestart).toBe(true);

        // Asking again keeps the worker that already runs.
        await startupWorker('/project');
        expect(mockWorker.start).toHaveBeenCalledTimes(1);
        expect(mockWorker.stop).not.toHaveBeenCalled();
    });

    it('startupWorker ignores COCOS_SCENE_WORKER: an explicit start is always eager', async () => {
        const previous = process.env.COCOS_SCENE_WORKER;
        process.env.COCOS_SCENE_WORKER = 'lazy';
        try {
            await startupWorker('/project');
            expect(mockWorker.start).toHaveBeenCalledTimes(1);
            expect(getSceneWorkerLifecycle()!.passThrough).toBe(true);
        } finally {
            if (previous === undefined) delete process.env.COCOS_SCENE_WORKER; else process.env.COCOS_SCENE_WORKER = previous;
        }
    });

    it('startupWorker promotes a worker that was started on demand instead of replacing it', async () => {
        const lazy = ensureSceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode: 'lazy', idleMs: 180000, requested: 'auto' });
        await lazy.use(async () => undefined);
        const pid = mockWorker.pid;
        expect(mockWorker.autoRestart).toBe(false);

        await startupWorker('/project');
        expect(getSceneWorkerLifecycle()).toBe(lazy);
        expect(lazy.passThrough).toBe(true);
        expect(mockWorker.pid).toBe(pid);
        expect(mockWorker.start).toHaveBeenCalledTimes(1);
        expect(mockWorker.stop).not.toHaveBeenCalled();
        expect(mockWorker.autoRestart).toBe(true);
    });

    it('startupWorker starts a lifecycle that was waiting for its first call', async () => {
        const lazy = ensureSceneWorkerLifecycle({ enginePath: '/engine', projectPath: '/project', mode: 'lazy', idleMs: 180000 });
        expect(mockWorker.start).not.toHaveBeenCalled();
        await startupWorker('/project');
        expect(mockWorker.start).toHaveBeenCalledTimes(1);
        expect(lazy.state).toBe('ready');
    });

    it('startupWorker reports a failed start as before', async () => {
        mockWorkerState.startResult = false;
        await expect(startupWorker('/project')).rejects.toThrow('Scene worker startup failed');
        mockWorkerState.startResult = true;
        await expect(startupWorker('/project')).resolves.toBeUndefined();
    });

    it('startSessionServer needs a worker that runs or can be started on demand', async () => {
        await expect(startSessionServer({ project: '/project' })).rejects.toThrow('Start the authoritative scene worker');
        expect(mockEnsureSession).not.toHaveBeenCalled();

        mockCanStartWorker.mockReturnValueOnce(true);
        await expect(startSessionServer({ project: '/project' })).resolves.toMatchObject({ descriptor: { protocol: 1 } });
        expect(mockEnsureSession).toHaveBeenCalledWith({ project: '/project' });

        mockIsConnect.mockReturnValueOnce(true);
        await startSessionServer({ project: '/project' });
        expect(mockEnsureSession).toHaveBeenCalledTimes(2);
    });
});
