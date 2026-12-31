import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { SceneProcessEventTag, SceneReadyChannel } from '../common';
import { SceneWorker } from '../main-process/scene-worker';

const mockFork = jest.fn();
const mockSpawnSync = jest.fn((..._args: any[]) => ({ status: 0, stdout: '', stderr: '' }));
const mockRpcStartup = jest.fn();
const mockHasCustomProvider = jest.fn(() => false);
const mockProviderRegistrationDispose = jest.fn();
const mockListenModuleMessages = jest.fn();
const mockEnsureModuleMessages = jest.fn();
const mockDisposeModuleMessages = jest.fn();
const mockGetAvailablePort = jest.fn(async (_port: number) => 9230);

jest.mock('child_process', () => ({
    fork: (...args: any[]) => mockFork(...args),
    spawnSync: (...args: any[]) => mockSpawnSync(...args),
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
        attachWorker: (...args: any[]) => mockRpcStartup(...args),
        hasCustomProvider: () => mockHasCustomProvider(),
        publishSceneEvent: jest.fn(),
    },
}));

jest.mock('../main-process/messages', () => ({
    disposeModuleMessages: (...args: any[]) => mockDisposeModuleMessages(...args),
    ensureModuleMessages: (...args: any[]) => mockEnsureModuleMessages(...args),
    listenModuleMessages: (...args: any[]) => mockListenModuleMessages(...args),
}));

class MockChildProcess extends EventEmitter {
    pid = 4242;
    exitCode: number | null = null;
    signalCode: string | null = null;
    connected = true;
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

/** Starts a worker on a mock process and resolves once it reports ready. */
async function startWorker(worker: SceneWorker, child: MockChildProcess): Promise<void> {
    mockFork.mockReturnValueOnce(child);
    const started = worker.start('/engine', '/project');
    await new Promise(resolve => setImmediate(resolve));
    child.emit('message', SceneReadyChannel);
    await expect(started).resolves.toBe(true);
}

describe('SceneWorker', () => {
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        mockGetAvailablePort.mockResolvedValue(9230);
        mockRpcStartup.mockReturnValue({
            dispose: mockProviderRegistrationDispose,
        });
        mockListenModuleMessages.mockResolvedValue(undefined);
        mockEnsureModuleMessages.mockResolvedValue(undefined);
        mockHasCustomProvider.mockReturnValue(false);
        mockSpawnSync.mockImplementation(() => ({ status: 0, stdout: '', stderr: '' }));
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        jest.useRealTimers();
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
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

    it('force-kills a worker that does not exit in time and reports the stop once the exit is confirmed', async () => {
        jest.useFakeTimers();
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        (worker as any)._process = child as unknown as ChildProcess;
        const killed = () => {
            child.exitCode = 1;
            setTimeout(() => child.emit('exit', 1, null), 0);
        };
        child.kill.mockImplementation(killed);
        mockSpawnSync.mockImplementation(() => { killed(); return { status: 0, stdout: '', stderr: '' }; });

        const stopped = worker.stop();
        await jest.advanceTimersByTimeAsync(9999);
        expect(child.kill).not.toHaveBeenCalled();
        expect(mockSpawnSync).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        await jest.advanceTimersByTimeAsync(10);

        await expect(stopped).resolves.toBe(true);
        if (process.platform === 'win32') {
            expect(mockSpawnSync).toHaveBeenCalledWith('taskkill', ['/PID', '4242', '/T', '/F'], expect.anything());
        } else {
            expect(child.kill).toHaveBeenCalledWith('SIGKILL');
        }
        expect(worker.pid).toBeNull();
    });

    it('retains the worker when forced shutdown cannot confirm exit', async () => {
        jest.useFakeTimers();
        // Signal 0 succeeding means the process still exists.
        const alive = jest.spyOn(process, 'kill').mockImplementation(() => true);
        try {
            const worker = new SceneWorker();
            const child = new MockChildProcess();
            (worker as any)._process = child as unknown as ChildProcess;
            worker.autoRestart = false;
            worker.exitHook = jest.fn();
            await worker.registerListener();

            const stopped = worker.stop();
            await jest.advanceTimersByTimeAsync(10000);
            await jest.advanceTimersByTimeAsync(5000);

            await expect(stopped).resolves.toBe(false);
            expect(alive).toHaveBeenCalledWith(4242, 0);
            expect((worker as any)._process).toBe(child);
            expect(worker.pid).toBe(4242);
            expect(mockEnsureModuleMessages).toHaveBeenCalledTimes(1);
            child.emit('exit', 1, null);
            expect(worker.exitHook).toHaveBeenCalledWith(expect.objectContaining({ crash: true }));
        } finally {
            alive.mockRestore();
        }
    });

    it('accepts a vanished pid as proof of exit when the exit event never arrives', async () => {
        jest.useFakeTimers();
        const gone = jest.spyOn(process, 'kill').mockImplementation(() => {
            throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        });
        try {
            const worker = new SceneWorker();
            const child = new MockChildProcess();
            (worker as any)._process = child as unknown as ChildProcess;
            const stopped = worker.stop();
            await jest.advanceTimersByTimeAsync(15000);
            await expect(stopped).resolves.toBe(true);
            expect(worker.pid).toBeNull();
        } finally {
            gone.mockRestore();
        }
    });

    it('waits for confirmed exit after a synchronous send failure', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        child.send.mockImplementation(() => { throw createEpipeError(); });
        (worker as any)._process = child;
        const stopped = worker.stop();
        expect((worker as any)._process).toBe(child);
        await new Promise(resolve => setTimeout(resolve, 20));
        // The exit message never left: the process is killed at once rather than after the grace period.
        if (process.platform !== 'win32') expect(child.kill).toHaveBeenCalledWith('SIGKILL');
        child.emit('exit', 0, null);
        await expect(stopped).resolves.toBe(true);
    });

    it('resolves immediately for a process that has already exited', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        child.exitCode = 0;
        (worker as any)._process = child;
        await expect(worker.stop()).resolves.toBe(true);
        expect(child.kill).not.toHaveBeenCalled();
        expect(worker.pid).toBeNull();
    });

    it('keeps event subscribers across a stop, so a later worker reaches them', async () => {
        const worker = new SceneWorker();
        const seen: string[] = [];
        worker.on('editor:open', (name: string) => seen.push(name));

        const first = new MockChildProcess();
        await startWorker(worker, first);
        first.emit('message', { type: SceneProcessEventTag, event: 'editor:open', args: ['first'] });
        const stopped = worker.stop();
        first.emit('exit', 0, null);
        await expect(stopped).resolves.toBe(true);

        const second = new MockChildProcess();
        second.pid = 4243;
        await startWorker(worker, second);
        second.emit('message', { type: SceneProcessEventTag, event: 'editor:open', args: ['second'] });
        expect(seen).toEqual(['first', 'second']);
        expect(worker.pid).toBe(4243);

        // clear() remains the explicit way to drop them.
        worker.clear();
        second.emit('message', { type: SceneProcessEventTag, event: 'editor:open', args: ['third'] });
        expect(seen).toEqual(['first', 'second']);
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
        expect(mockRpcStartup).toHaveBeenCalledWith(process, false);
        expect(mockListenModuleMessages).toHaveBeenCalledTimes(1);
    });

    it('ignores a timed-out worker exiting after its replacement is ready', async () => {
        jest.useFakeTimers();
        const worker = new SceneWorker();
        worker.exitHook = jest.fn();
        const first = new MockChildProcess();
        const firstDispose = jest.fn();
        mockRpcStartup.mockReturnValueOnce({ dispose: firstDispose });
        mockFork.mockReturnValueOnce(first);
        const started = worker.start('/engine', '/project');
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(30000);
        await expect(started).resolves.toBe(false);
        expect(firstDispose).toHaveBeenCalledTimes(1);
        expect(mockDisposeModuleMessages).toHaveBeenCalledTimes(1);
        expect(worker.pid).toBeNull();

        jest.useRealTimers();
        const second = new MockChildProcess();
        second.pid = 4243;
        await startWorker(worker, second);
        mockDisposeModuleMessages.mockClear();
        first.emit('exit', null, 'SIGKILL');
        expect(mockDisposeModuleMessages).not.toHaveBeenCalled();
        expect(mockProviderRegistrationDispose).not.toHaveBeenCalled();
        expect(worker.exitHook).not.toHaveBeenCalled();
        expect(worker.pid).toBe(second.pid);
        expect(worker.restarting).toBe(false);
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

    it('attaches the worker to the Rpc without restarting the Rpc host', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        await startWorker(worker, child);
        expect(mockRpcStartup).toHaveBeenCalledTimes(1);
        expect(mockRpcStartup).toHaveBeenCalledWith(child, false);
        expect(worker.pid).toBe(4242);
        expect(worker.restarting).toBe(false);
    });

    it('reports a requested stop to the exit hook as neither a crash nor a restart', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        const exits: any[] = [];
        worker.exitHook = exit => exits.push(exit);
        await startWorker(worker, child);

        const stopped = worker.stop();
        child.emit('exit', 0, null);
        await expect(stopped).resolves.toBe(true);
        expect(exits).toEqual([{ code: 0, signal: null, crash: false, willRestart: false }]);
        expect(worker.pid).toBeNull();
    });

    it('with autoRestart off a crash only reports the exit and forgets the process', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        worker.autoRestart = false;
        const exits: any[] = [];
        worker.exitHook = exit => exits.push(exit);
        await startWorker(worker, child);

        child.emit('exit', 3, null);
        expect(exits).toEqual([{ code: 3, signal: null, crash: true, willRestart: false }]);
        expect(worker.pid).toBeNull();
        expect(mockFork).toHaveBeenCalledTimes(1);

        // The next start forks again instead of refusing a "duplicate" start.
        const next = new MockChildProcess();
        next.pid = 4243;
        await startWorker(worker, next);
        expect(mockFork).toHaveBeenCalledTimes(2);
        expect(worker.pid).toBe(4243);
    });

    it('with autoRestart on a crash restarts the worker and says so to the exit hook', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        const exits: any[] = [];
        worker.exitHook = exit => exits.push(exit);
        await startWorker(worker, child);

        jest.useFakeTimers();
        const next = new MockChildProcess();
        next.pid = 4243;
        mockFork.mockReturnValueOnce(next);
        child.emit('exit', 1, 'SIGSEGV');
        expect(exits).toEqual([{ code: 1, signal: 'SIGSEGV', crash: true, willRestart: true }]);
        expect(worker.restarting).toBe(true);
        await jest.advanceTimersByTimeAsync(2000);
        next.emit('message', SceneReadyChannel);
        await jest.advanceTimersByTimeAsync(0);
        expect(worker.restarting).toBe(false);
        expect(worker.pid).toBe(4243);
        expect(mockFork).toHaveBeenCalledTimes(2);
        // Only the worker that replaces a crashed one is attached as restarted: its shared session starts over.
        expect(mockRpcStartup.mock.calls).toEqual([[child, false], [next, true]]);

        // A start that somebody asks for afterwards is an ordinary one again.
        jest.useRealTimers();
        const stopped = worker.stop();
        next.emit('exit', 0, null);
        await expect(stopped).resolves.toBe(true);
        const third = new MockChildProcess();
        await startWorker(worker, third);
        expect(mockRpcStartup).toHaveBeenLastCalledWith(third, false);
    });

    it('leaves host listeners intact when the host takes over before the worker attaches', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        mockHasCustomProvider.mockReturnValue(true);
        await startWorker(worker, child);
        expect(mockListenModuleMessages).not.toHaveBeenCalled();
        expect(mockEnsureModuleMessages).toHaveBeenCalledTimes(1);
        const stopped = worker.stop();
        child.emit('exit', 0, null);
        await expect(stopped).resolves.toBe(true);
        expect(mockDisposeModuleMessages).not.toHaveBeenCalled();
    });

    it('keeps the AssetDB and script listeners when the worker it stops was displaced by a host scene runtime', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        await startWorker(worker, child);
        mockDisposeModuleMessages.mockClear();

        // The host installed its own provider: the listeners now forward to it.
        mockHasCustomProvider.mockReturnValue(true);
        const stopped = worker.stop();
        child.emit('exit', 0, null);
        await expect(stopped).resolves.toBe(true);
        expect(worker.pid).toBeNull();
        expect(mockDisposeModuleMessages).not.toHaveBeenCalled();

        // Without a host runtime nobody is left to notify, on a requested stop and on a crash alike.
        mockHasCustomProvider.mockReturnValue(false);
        const next = new MockChildProcess();
        await startWorker(worker, next);
        const again = worker.stop();
        next.emit('exit', 0, null);
        await expect(again).resolves.toBe(true);
        expect(mockDisposeModuleMessages).toHaveBeenCalled();

        mockDisposeModuleMessages.mockClear();
        const crashing = new MockChildProcess();
        worker.autoRestart = false;
        await startWorker(worker, crashing);
        crashing.emit('exit', 1, null);
        expect(mockDisposeModuleMessages).toHaveBeenCalledTimes(1);

        // A displaced worker that dies on its own leaves them alone as well.
        mockDisposeModuleMessages.mockClear();
        const displaced = new MockChildProcess();
        await startWorker(worker, displaced);
        mockHasCustomProvider.mockReturnValue(true);
        displaced.emit('exit', 1, null);
        expect(mockDisposeModuleMessages).not.toHaveBeenCalled();
    });

    it('reports no restart once the restart attempts are used up, and forgets the process', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        const exits: any[] = [];
        const restarts: boolean[] = [];
        worker.exitHook = exit => exits.push(exit);
        worker.on('restart', (ok: boolean) => restarts.push(ok));
        await startWorker(worker, child);
        (worker as any).currentRestartCount = (worker as any).maxRestartAttempts;

        child.emit('exit', 1, null);
        expect(exits).toEqual([{ code: 1, signal: null, crash: true, willRestart: false }]);
        expect(restarts).toEqual([false]);
        expect(worker.restarting).toBe(false);
        expect(worker.pid).toBeNull();
        expect(mockFork).toHaveBeenCalledTimes(1);
    });

    it('forgets a worker that exits cleanly on its own', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        const exits: any[] = [];
        worker.exitHook = exit => exits.push(exit);
        await startWorker(worker, child);
        child.emit('exit', 0, null);
        expect(exits).toEqual([{ code: 0, signal: null, crash: false, willRestart: false }]);
        expect(worker.pid).toBeNull();
    });

    it('survives a failing exit hook', async () => {
        const worker = new SceneWorker();
        const child = new MockChildProcess();
        worker.autoRestart = false;
        worker.exitHook = () => { throw new Error('hook failed'); };
        await startWorker(worker, child);
        expect(() => child.emit('exit', 1, null)).not.toThrow();
        expect(worker.pid).toBeNull();
    });

    it('records every fork and exit, also in COCOS_SCENE_WORKER_EVENT_LOG', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-scene-worker-events-'));
        const file = join(directory, 'events.log');
        const previous = process.env.COCOS_SCENE_WORKER_EVENT_LOG;
        process.env.COCOS_SCENE_WORKER_EVENT_LOG = file;
        try {
            const worker = new SceneWorker();
            worker.autoRestart = false;
            const child = new MockChildProcess();
            await startWorker(worker, child);
            child.emit('exit', 0, null);

            const lines = readFileSync(file, 'utf8').trim().split('\n');
            expect(lines).toHaveLength(2);
            const events = lines.map(line => {
                expect(line.startsWith('[SceneWorkerEvent] ')).toBe(true);
                return JSON.parse(line.slice('[SceneWorkerEvent] '.length));
            });
            expect(events[0]).toMatchObject({ event: 'fork', pid: 4242, ownerPid: process.pid });
            expect(events[1]).toMatchObject({ event: 'exit', pid: 4242, code: 0, signal: null, ownerPid: process.pid });
            expect(typeof events[0].at).toBe('number');
            // The same lines reach the server log.
            expect(logSpy.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('[SceneWorkerEvent] '))).toEqual(lines);
        } finally {
            if (previous === undefined) delete process.env.COCOS_SCENE_WORKER_EVENT_LOG; else process.env.COCOS_SCENE_WORKER_EVENT_LOG = previous;
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('keeps running when the event log cannot be written', async () => {
        const previous = process.env.COCOS_SCENE_WORKER_EVENT_LOG;
        process.env.COCOS_SCENE_WORKER_EVENT_LOG = join(tmpdir(), 'cocos-missing-directory', 'nested', 'events.log');
        try {
            const worker = new SceneWorker();
            await startWorker(worker, new MockChildProcess());
            expect(worker.pid).toBe(4242);
            expect(warnSpy).toHaveBeenCalledWith('[SceneWorkerEventLogError]', expect.any(String));
        } finally {
            if (previous === undefined) delete process.env.COCOS_SCENE_WORKER_EVENT_LOG; else process.env.COCOS_SCENE_WORKER_EVENT_LOG = previous;
        }
    });
});
