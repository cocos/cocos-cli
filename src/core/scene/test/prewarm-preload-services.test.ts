import { EventEmitter } from 'events';
import { runPrewarmGateWithPreload, waitForPrewarmGate, GateProcessLike } from '../common/prewarm-gate';
import {
    isPerfSwitchEnabled,
    PERF_SWITCH_DEFINITIONS,
    refreshPerfSwitchCache,
} from '../../base/perf-switches';

class FakeGateProc extends EventEmitter implements GateProcessLike {
    sent: unknown[] = [];
    send(msg: unknown): boolean {
        this.sent.push(msg);
        return true;
    }
}

describe('scenePrewarmPreloadServices parallel gate preload', () => {
    const switchKey = PERF_SWITCH_DEFINITIONS.scenePrewarmPreloadServices.key;
    const prevEnv = process.env[switchKey];

    afterEach(() => {
        if (prevEnv === undefined) {
            delete process.env[switchKey];
        } else {
            process.env[switchKey] = prevEnv;
        }
        refreshPerfSwitchCache();
    });

    it('defines central COCOS_PERF switch with defaultEnabled true and falsy parsing', () => {
        expect(switchKey).toBe('COCOS_PERF_SCENE_PREWARM_PRELOAD_SERVICES');
        expect(PERF_SWITCH_DEFINITIONS.scenePrewarmPreloadServices.defaultEnabled).toBe(true);

        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('scenePrewarmPreloadServices')).toBe(true);

        for (const falsy of ['0', 'false', 'off', 'no', ' OFF ']) {
            process.env[switchKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('scenePrewarmPreloadServices')).toBe(false);
        }
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('scenePrewarmPreloadServices')).toBe(true);
    });

    it('does not invoke preload when disabled and resolves only with gate', async () => {
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const preload = jest.fn(async () => undefined);

        let done = false;
        const p = runPrewarmGateWithPreload(gate, preload, false).then(() => { done = true; });
        await Promise.resolve();
        expect(preload).not.toHaveBeenCalled();
        expect(done).toBe(false);

        releaseGate();
        await p;
        expect(done).toBe(true);
        expect(preload).not.toHaveBeenCalled();
    });

    it('starts preload immediately in parallel but never resolves before gate release', async () => {
        let releaseGate!: () => void;
        let finishPreload!: () => void;
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const preloadTask = new Promise<void>((resolve) => { finishPreload = resolve; });
        const preload = jest.fn(() => preloadTask);

        let done = false;
        const p = runPrewarmGateWithPreload(gate, preload, true).then(() => { done = true; });
        await Promise.resolve();
        expect(preload).toHaveBeenCalledTimes(1);

        finishPreload();
        await new Promise(r => setTimeout(r, 20));
        expect(done).toBe(false);

        releaseGate();
        await p;
        expect(done).toBe(true);
    });

    it('waits for preload completion even if gate resolves first', async () => {
        let finishPreload!: () => void;
        const gate = Promise.resolve();
        const preloadTask = new Promise<void>((resolve) => { finishPreload = resolve; });
        const preload = jest.fn(() => preloadTask);

        let done = false;
        const p = runPrewarmGateWithPreload(gate, preload, true).then(() => { done = true; });
        await new Promise(r => setTimeout(r, 20));
        expect(done).toBe(false);

        finishPreload();
        await p;
        expect(done).toBe(true);
    });

    it('propagates preload and gate rejections without swallowing errors', async () => {
        const preloadErr = new Error('service load failed');
        await expect(runPrewarmGateWithPreload(
            new Promise<void>(() => undefined),
            () => Promise.reject(preloadErr),
            true,
        )).rejects.toBe(preloadErr);

        const gateErr = new Error('gate failed');
        await expect(runPrewarmGateWithPreload(
            Promise.reject(gateErr),
            () => Promise.resolve(),
            true,
        )).rejects.toBe(gateErr);
    });

    it('keeps real IPC prewarm gate release semantics when combined', async () => {
        const proc = new FakeGateProc();
        const preload = jest.fn(async () => 'loaded');
        const p = runPrewarmGateWithPreload(waitForPrewarmGate(proc, 5000), preload, true);
        expect(proc.sent).toContain('scene-process:prewarm-waiting');
        proc.emit('message', 'scene-process:resume-prewarm');
        await expect(p).resolves.toBeUndefined();
        expect(preload).toHaveBeenCalledTimes(1);
        expect(proc.listenerCount('message')).toBe(0);
    });
});
