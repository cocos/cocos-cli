import { EventEmitter } from 'events';
import { fork } from 'child_process';
import { SceneWorker } from '../main-process/scene-worker';
import { SceneReadyChannel } from '../common';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

jest.mock('child_process', () => ({ fork: jest.fn() }));
jest.mock('../../packs', () => ({ packEngineParts: jest.fn(() => []) }));
jest.mock('../../engine/parts', () => ({ ensureEngineParts: jest.fn(async () => undefined) }));
jest.mock('../../../server', () => ({ getServerUrl: jest.fn(() => 'http://127.0.0.1:19999') }));
jest.mock('../../../server/utils', () => ({ getAvailablePort: jest.fn(async () => 19230) }));
jest.mock('../main-process/messages', () => ({
    disposeModuleMessages: jest.fn(),
    listenModuleMessages: jest.fn(async () => undefined),
}));
jest.mock('../main-process/rpc', () => ({
    Rpc: { startup: jest.fn(() => ({ dispose: jest.fn() })) },
}));

function makeFakeChild() {
    const ee = new EventEmitter() as EventEmitter & Record<string, unknown>;
    ee.stdout = new EventEmitter();
    ee.stderr = new EventEmitter();
    ee.kill = jest.fn(() => true);
    ee.send = jest.fn(() => true);
    return ee;
}

async function flushMicrotasks(rounds = 12): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
    }
}

describe('SceneWorker prewarm startup timer budget', () => {
    const key = 'COCOS_PERF_SCENE_PREWARM_GATE_TIMER';
    let savedEnv: string | undefined;
    let forkMock: jest.Mock;
    let lastChild: ReturnType<typeof makeFakeChild>;

    beforeEach(() => {
        jest.useFakeTimers();
        savedEnv = process.env[key];
        lastChild = makeFakeChild();
        forkMock = fork as unknown as jest.Mock;
        forkMock.mockReset();
        forkMock.mockImplementation(() => {
            lastChild = makeFakeChild();
            return lastChild;
        });
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        if (savedEnv === undefined) delete process.env[key];
        else process.env[key] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('switch on: 30s startup timer does not fire while parked at prewarm gate and arms on release', async () => {
        process.env[key] = '1';
        refreshPerfSwitchCache();
        const worker = new SceneWorker();
        let result: boolean | undefined;
        const startP = worker.start('eng', 'proj', { prewarmGate: true }).then(r => { result = r; return r; });
        await flushMicrotasks();

        jest.advanceTimersByTime(120000);
        await flushMicrotasks();
        expect((lastChild.kill as jest.Mock).mock.calls.length).toBe(0);
        expect(result).toBeUndefined();

        worker.releasePrewarmGate();
        expect(lastChild.send).toHaveBeenCalledWith('scene-process:resume-prewarm');
        jest.advanceTimersByTime(29000);
        await flushMicrotasks();
        expect(result).toBeUndefined();

        lastChild.emit('message', SceneReadyChannel);
        await flushMicrotasks();
        expect(result).toBe(true);
        await startP;
    });

    it('switch on: after gate release, timeout still kills child and marks manual stop so crash auto-restart is skipped', async () => {
        process.env[key] = '1';
        refreshPerfSwitchCache();
        const worker = new SceneWorker();
        const restartSpy = jest.spyOn(worker as unknown as { restart: () => Promise<void> }, 'restart').mockResolvedValue(undefined);
        let result: boolean | undefined;
        void worker.start('eng', 'proj', { prewarmGate: true }).then(r => { result = r; });
        await flushMicrotasks();
        const child = lastChild;

        jest.advanceTimersByTime(60000);
        worker.releasePrewarmGate();
        jest.advanceTimersByTime(30001);
        await flushMicrotasks();

        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
        expect(result).toBe(false);
        child.emit('exit', null, 'SIGTERM');
        await flushMicrotasks();
        jest.advanceTimersByTime(10000);
        await flushMicrotasks();
        expect(restartSpy).not.toHaveBeenCalled();
    });

    it('switch off: restores 30s timer from fork even while prewarm gate is held', async () => {
        process.env[key] = '0';
        refreshPerfSwitchCache();
        const worker = new SceneWorker();
        let result: boolean | undefined;
        void worker.start('eng', 'proj', { prewarmGate: true }).then(r => { result = r; });
        await flushMicrotasks();
        const child = lastChild;

        jest.advanceTimersByTime(30001);
        await flushMicrotasks();
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
        expect(result).toBe(false);
    });

    it('non-gated start arms 30s timer immediately regardless of prewarm timer switch', async () => {
        process.env[key] = '1';
        refreshPerfSwitchCache();
        const worker = new SceneWorker();
        void worker.start('eng', 'proj').then(() => undefined);
        await flushMicrotasks();
        const child = lastChild;

        jest.advanceTimersByTime(30001);
        await flushMicrotasks();
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    });
});
