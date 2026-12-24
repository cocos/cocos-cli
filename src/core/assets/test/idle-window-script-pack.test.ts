import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { nextIdleStreakMs, startIdleWindowScriptPackWatch } from '../manager/idle-window-script-pack';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('idleWindowScriptPack switch and continuous idle streak watch', () => {
    const envKey = 'COCOS_PERF_IDLE_WINDOW_SCRIPT_PACK';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('defaults to disabled in implementation commit and honors 0/false/off/no', () => {
        expect(isPerfSwitchEnabled('idleWindowScriptPack')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('idleWindowScriptPack')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('idleWindowScriptPack')).toBe(true);
    });

    it('nextIdleStreakMs accumulates on empty queues and resets on non-empty queues', () => {
        expect(nextIdleStreakMs(0, false, 200)).toBe(0);
        expect(nextIdleStreakMs(0, true, 200)).toBe(200);
        expect(nextIdleStreakMs(400, true, 200)).toBe(600);
        expect(nextIdleStreakMs(600, false, 200)).toBe(0);
    });

    it('watch triggers only after continuous idle threshold, fires once, and stop() is idempotent', () => {
        jest.useFakeTimers();
        try {
            let empty = false;
            const triggers: number[] = [];
            const stop = startIdleWindowScriptPackWatch({
                isQueuesEmpty: () => empty,
                onTrigger: (streak) => triggers.push(streak),
                stepMs: 10,
                thresholdMs: 50,
            });
            jest.advanceTimersByTime(30);
            expect(triggers).toHaveLength(0);
            empty = true;
            jest.advanceTimersByTime(30);
            expect(triggers).toHaveLength(0);
            empty = false;
            jest.advanceTimersByTime(10);
            expect(triggers).toHaveLength(0);
            empty = true;
            jest.advanceTimersByTime(40);
            expect(triggers).toHaveLength(0);
            jest.advanceTimersByTime(10);
            expect(triggers).toEqual([50]);
            jest.advanceTimersByTime(200);
            expect(triggers).toEqual([50]);
            stop();
            stop();

            const t2: number[] = [];
            const stop2 = startIdleWindowScriptPackWatch({
                isQueuesEmpty: () => true,
                onTrigger: s => t2.push(s),
                stepMs: 10,
                thresholdMs: 50,
            });
            stop2();
            jest.advanceTimersByTime(200);
            expect(t2).toHaveLength(0);
        } finally {
            jest.useRealTimers();
        }
    });
});
