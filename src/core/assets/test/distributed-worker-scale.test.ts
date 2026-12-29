import os from 'node:os';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    getFastDistributedWorkerCount,
    getScaledFastDistributedWorkerCount,
    startDistributedImport,
    stopDistributedImport,
} from '../distributed/manager';
import { DistributedImportPool } from '../distributed/pool';

jest.mock('../distributed/pool', () => ({
    DistributedImportPool: jest.fn().mockImplementation(() => ({
        start: jest.fn(),
        runJob: jest.fn(),
        dispose: jest.fn().mockResolvedValue(undefined),
    })),
}));
jest.mock('../../project', () => ({ __esModule: true, default: { path: '/tmp/proj' } }));

describe('distributedWorkerScale switch and scaled worker pool sizing', () => {
    const envKey = 'COCOS_PERF_DISTRIBUTED_WORKER_SCALE';
    const fastKey = 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT';
    let savedScale: string | undefined;
    let savedFast: string | undefined;

    beforeEach(() => {
        savedScale = process.env[envKey];
        savedFast = process.env[fastKey];
        delete process.env[envKey];
        process.env[fastKey] = '1';
        refreshPerfSwitchCache();
        jest.spyOn(os, 'cpus').mockReturnValue(
            Array.from({ length: 32 }, () => ({ model: 'mock-cpu', speed: 3000, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } })),
        );
    });

    afterEach(async () => {
        await stopDistributedImport();
        if (savedScale === undefined) delete process.env[envKey];
        else process.env[envKey] = savedScale;
        if (savedFast === undefined) delete process.env[fastKey];
        else process.env[fastKey] = savedFast;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    function fakeDb() {
        return {
            options: { name: 'assets', target: '/tmp/proj/assets', library: '/tmp/lib', temp: '/tmp/temp' },
            dataManager: { dataMap: {} as Record<string, Record<string, unknown>> },
            dependencyManager: { add: jest.fn(), remove: jest.fn() },
            emit: jest.fn(),
        };
    }

    it('switch defaults to false and honors falsy strings', () => {
        expect(isPerfSwitchEnabled('distributedWorkerScale')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('distributedWorkerScale')).toBe(false);
        }
        for (const truthy of ['1', 'true']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('distributedWorkerScale')).toBe(true);
        }
    });

    it('computes scaled worker count capped at 24 without changing default worker count helper', () => {
        expect(getScaledFastDistributedWorkerCount(64)).toBe(24);
        expect(getScaledFastDistributedWorkerCount(48)).toBe(24);
        expect(getScaledFastDistributedWorkerCount(32)).toBe(16);
        expect(getScaledFastDistributedWorkerCount(24)).toBe(12);
        expect(getScaledFastDistributedWorkerCount(16)).toBe(8);
        expect(getScaledFastDistributedWorkerCount(8)).toBe(4);
        expect(getScaledFastDistributedWorkerCount(2)).toBe(1);
        expect(getScaledFastDistributedWorkerCount(1)).toBe(1);
        expect(getScaledFastDistributedWorkerCount(0)).toBe(1);
        expect(getScaledFastDistributedWorkerCount(Number.NaN)).toBe(1);
        expect(getFastDistributedWorkerCount(32)).toBe(8);
    });

    it('keeps default 8-worker pool and silent marker log when switch is off', () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        startDistributedImport({ assetDBMap: { assets: fakeDb() } });
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        expect(MockPool).toHaveBeenLastCalledWith(8, 1, 60_000);
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        const payload = poolInstance.start.mock.calls[0][0];
        expect(payload.poolConcurrency).toBe(1);
        expect(payload.sharpConcurrency).toBe(4);
        expect(logSpy.mock.calls.some(c => String(c[0]).includes('[distributed-worker-scale]'))).toBe(false);
    });

    it('uses 16 workers with strict poolConcurrency=1 and scaled sharpConcurrency when switch is on in fast mode', () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        startDistributedImport({ assetDBMap: { assets: fakeDb() } });
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        expect(MockPool).toHaveBeenLastCalledWith(16, 1, 60_000);
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        const payload = poolInstance.start.mock.calls[0][0];
        expect(payload.poolConcurrency).toBe(1);
        expect(payload.sharpConcurrency).toBe(2);
        expect(logSpy.mock.calls.some(c => String(c[0]).includes('[distributed-worker-scale] workerCount=16 poolConcurrency=1 sharpConcurrency=2'))).toBe(true);
    });
});
