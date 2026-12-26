import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildDistributedPoolPayload, getDistributedPoolSizing } from '../distributed/manager';

describe('earlyWorkerPoolBootstrap (Wave 108)', () => {
    const envKey = 'COCOS_PERF_EARLY_WORKER_BOOTSTRAP';
    const fastEnv = 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT';
    const legacyEnv = 'COCOS_PERF_DISTRIBUTED_IMPORT';
    let saved: Record<string, string | undefined>;

    beforeEach(() => {
        saved = { [envKey]: process.env[envKey], [fastEnv]: process.env[fastEnv], [legacyEnv]: process.env[legacyEnv] };
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        for (const k of [envKey, fastEnv, legacyEnv]) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        refreshPerfSwitchCache();
    });

    it('defaults to disabled and respects 0/false/off/no and 1 after refreshPerfSwitchCache', () => {
        expect(isPerfSwitchEnabled('earlyWorkerPoolBootstrap')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('earlyWorkerPoolBootstrap')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('earlyWorkerPoolBootstrap')).toBe(true);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[envKey] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('earlyWorkerPoolBootstrap')).toBe(false);
        }
    });

    it('early and normal payloads share identical sizing and engine/pool fields while early defers dbs', () => {
        const sizing = getDistributedPoolSizing(true, 32);
        expect(sizing.workerCount).toBe(8);
        expect(sizing.poolConcurrency).toBe(1);
        expect(sizing.maxInFlightPerWorker).toBe(1);
        expect(sizing.serialPipeline).toBe(false);

        const dbs = [{ name: 'assets', options: { target: 'C:/proj/assets' } }];
        const early = buildDistributedPoolPayload(true, 'C:/proj', 'D:/engine', [], sizing, { deferDbSetup: true });
        const normal = buildDistributedPoolPayload(true, 'C:/proj', 'D:/engine', dbs, sizing);

        expect(early.deferDbSetup).toBe(true);
        expect(early.dbs).toEqual([]);
        expect(normal.deferDbSetup).toBeUndefined();
        expect(normal.dbs).toEqual(dbs);

        expect(early.projectPath).toBe(normal.projectPath);
        expect(early.enginePath).toBe(normal.enginePath);
        expect(early.readOnlyBoot).toBe(true);
        expect(early.readOnlyBoot).toBe(normal.readOnlyBoot);
        expect(early.sharpConcurrency).toBe(normal.sharpConcurrency);
        expect(early.poolConcurrency).toBe(normal.poolConcurrency);
    });

    it('legacy (non-fast) sizing keeps poolConcurrency 4 and maxInFlight 4 without deferDbSetup', () => {
        const sizing = getDistributedPoolSizing(false, 32);
        expect(sizing.poolConcurrency).toBe(4);
        expect(sizing.maxInFlightPerWorker).toBe(4);
        const p = buildDistributedPoolPayload(false, 'C:/proj', undefined, [], sizing);
        expect(p.readOnlyBoot).toBe(false);
        expect(p.poolConcurrency).toBeUndefined();
        expect(p.sharpConcurrency).toBeUndefined();
        expect(p.deferDbSetup).toBeUndefined();
    });
});
