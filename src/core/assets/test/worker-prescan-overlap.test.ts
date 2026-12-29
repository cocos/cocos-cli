import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('workerPrescanOverlap switch', () => {
    const envKey = 'COCOS_PERF_WORKER_PRESCAN_OVERLAP';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('defaults to false and honors 0/false/off/no and 1/true', () => {
        expect(isPerfSwitchEnabled('workerPrescanOverlap')).toBe(false);
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('workerPrescanOverlap')).toBe(false);
        }
        for (const truthy of ['1', 'true']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('workerPrescanOverlap')).toBe(true);
        }
    });
});
