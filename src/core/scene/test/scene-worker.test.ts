import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';

import { SceneReadyChannel } from '../common';
import { SceneWorker } from '../main-process/scene-worker';

const mockFork = jest.fn();
const mockRpcStartup = jest.fn();
const mockProviderRegistrationDispose = jest.fn();
const mockListenModuleMessages = jest.fn();
const mockDisposeModuleMessages = jest.fn();
const mockGetAvailablePort = jest.fn(async (_port: number) => 9230);

jest.mock('child_process', () => ({
    fork: (...args: any[]) => mockFork(...args),
}));

// start 先装场景要读的引擎分包；这里只测进程的启停，分包那一步在 scene-worker-engine-parts.test.ts 里测
jest.mock('../../engine/parts', () => ({
    ensureEngineParts: jest.fn(async () => []),
}));

jest.mock('../../../server', () => ({
    getServerUrl: jest.fn(() => 'http://localhost:7456'),
}));

jest.mock('../../../server/utils', () => ({
    getAvailablePort: (port: number) => mockGetAvailablePort(port),
}));

jest.mock('../main-process/rpc', () => ({
    Rpc: {
        startup: (...args: any[]) => mockRpcStartup(...args),
    },
}));

jest.mock('../main-process/messages', () => ({
    disposeModuleMessages: (...args: any[]) => mockDisposeModuleMessages(...args),
    listenModuleMessages: (...args: any[]) => mockListenModuleMessages(...args),
}));

class MockChildProcess extends EventEmitter {
    send = jest.fn();
    kill = jest.fn();
    stdout = new EventEmitter();
    stderr = new EventEmitter();
}

// start 在 fork 之前要等引擎分包和端口，等的步数不固定：等到 fork 过了，再替场景进程发消息
async function untilForked(): Promise<void> {
    while (!mockFork.mock.calls.length) await new Promise(resolve => setImmediate(resolve));
}

function createEpipeError(): NodeJS.ErrnoException {
    const error = new Error('write EPIPE') as NodeJS.ErrnoException;
    error.code = 'EPIPE';
    return error;
}

describe('SceneWorker', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockGetAvailablePort.mockResolvedValue(9230);
        mockRpcStartup.mockReturnValue({
            dispose: mockProviderRegistrationDispose,
        });
        mockListenModuleMessages.mockResolvedValue(undefined);
    });

    it('returns true when stop gets EPIPE before exit during manual shutdown', async () => {
        const worker = new SceneWorker();
        const process = new MockChildProcess();
        (worker as any)._process = process as unknown as ChildProcess;

        const stopPromise = worker.stop();

        process.emit('error', createEpipeError());
        process.emit('exit', 0, null);

        await expect(stopPromise).resolves.toBe(true);
        expect(process.send).toHaveBeenCalledWith(SceneWorker.ExitWorkerEvent);
        expect(mockDisposeModuleMessages).toHaveBeenCalledTimes(2);
    });

    it('retains the worker when forced shutdown cannot confirm exit', async () => {
        jest.useFakeTimers();
        try {
            const worker = new SceneWorker();
            const process = new MockChildProcess();
            (worker as any)._process = process;
            const stopped = worker.stop();
            jest.advanceTimersByTime(10000);
            expect(process.kill).toHaveBeenCalledWith('SIGTERM');
            jest.advanceTimersByTime(5000);
            await expect(stopped).resolves.toBe(false);
            expect((worker as any)._process).toBe(process);
        } finally { jest.useRealTimers(); }
    });

    it('waits for confirmed exit after a synchronous send failure', async () => {
        const worker = new SceneWorker();
        const process = new MockChildProcess();
        process.send.mockImplementation(() => { throw createEpipeError(); });
        (worker as any)._process = process;
        const stopped = worker.stop();
        expect(process.kill).toHaveBeenCalledWith('SIGTERM');
        expect((worker as any)._process).toBe(process);
        process.emit('exit', 0, null);
        await expect(stopped).resolves.toBe(true);
    });

    it('waits for module message listeners before resolving startup', async () => {
        const worker = new SceneWorker();
        const process = new MockChildProcess();
        mockFork.mockReturnValue(process);

        let resolveListeners!: () => void;
        mockListenModuleMessages.mockReturnValue(new Promise<void>((resolve) => {
            resolveListeners = resolve;
        }));

        const startPromise = worker.start('/engine', '/project');
        await untilForked();

        process.emit('message', SceneReadyChannel);

        let settled = false;
        startPromise.then(() => {
            settled = true;
        });
        await Promise.resolve();

        expect(settled).toBe(false);

        resolveListeners();

        await expect(startPromise).resolves.toBe(true);
        expect(mockRpcStartup).toHaveBeenCalledWith(process);
        expect(mockListenModuleMessages).toHaveBeenCalledTimes(1);
    });

    it('releases its Provider registration when the Worker exits', async () => {
        const worker = new SceneWorker();
        const process = new MockChildProcess();
        mockFork.mockReturnValue(process);

        const startPromise = worker.start('/engine', '/project');
        await untilForked();
        process.emit('message', SceneReadyChannel);
        await expect(startPromise).resolves.toBe(true);

        process.emit('exit', 0, null);

        expect(mockProviderRegistrationDispose).toHaveBeenCalledTimes(1);
    });
});
