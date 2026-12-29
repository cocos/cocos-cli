import { PERF_SWITCH_DEFINITIONS, refreshPerfSwitchCache } from '../perf-switches';
import {
    DEFAULT_SCRIPT_PREBUILD_SETTLE_MS,
    FAST_SCRIPT_PREBUILD_SETTLE_MS,
    getScriptPrebuildSettleMs,
    scheduleScriptPrebuildSettle,
} from '../script-prebuild-settle';

describe('scriptPrebuildFastSettle switch and scheduler (Wave 122)', () => {
    const ENV_KEY = PERF_SWITCH_DEFINITIONS.scriptPrebuildFastSettle.key;
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[ENV_KEY];
        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
        jest.useFakeTimers();
    });

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[ENV_KEY];
        } else {
            process.env[ENV_KEY] = savedEnv;
        }
        refreshPerfSwitchCache();
        jest.useRealTimers();
    });

    it('defaults to true after Wave 122 default-on commit and resolves fast settle by default', () => {
        expect(PERF_SWITCH_DEFINITIONS.scriptPrebuildFastSettle.defaultEnabled).toBe(true);
        expect(getScriptPrebuildSettleMs()).toBe(FAST_SCRIPT_PREBUILD_SETTLE_MS);

        const cb = jest.fn();
        const { timer, settleMs } = scheduleScriptPrebuildSettle(cb);
        expect(settleMs).toBe(250);
        jest.advanceTimersByTime(249);
        expect(cb).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(cb).toHaveBeenCalledTimes(1);
        clearTimeout(timer);
    });

    it('resolves 250ms settle when enabled and fires once at 250ms', () => {
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        expect(getScriptPrebuildSettleMs()).toBe(FAST_SCRIPT_PREBUILD_SETTLE_MS);

        const cb = jest.fn();
        const { timer, settleMs } = scheduleScriptPrebuildSettle(cb);
        expect(settleMs).toBe(250);
        jest.advanceTimersByTime(249);
        expect(cb).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(cb).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(2000);
        expect(cb).toHaveBeenCalledTimes(1);
        clearTimeout(timer);
    });

    it('honors falsy env values and cancel prevents firing', () => {
        for (const falsy of ['0', 'false', 'off', 'no']) {
            process.env[ENV_KEY] = falsy;
            refreshPerfSwitchCache();
            expect(getScriptPrebuildSettleMs()).toBe(1500);
        }
        process.env[ENV_KEY] = 'yes';
        refreshPerfSwitchCache();
        expect(getScriptPrebuildSettleMs()).toBe(250);

        const cb = jest.fn();
        const { timer } = scheduleScriptPrebuildSettle(cb);
        clearTimeout(timer);
        jest.advanceTimersByTime(5000);
        expect(cb).not.toHaveBeenCalled();
    });
});
