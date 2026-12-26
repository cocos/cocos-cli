import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { DistributedImportPool, getSerialPipelineInflightDepth } from '../distributed/pool';

describe('fastDistributedSerialPipeline switch and depth resolution', () => {
    const envKey = 'COCOS_PERF_FAST_DISTRIBUTED_SERIAL_PIPELINE';
    const depthKey = 'COCOS_PERF_FAST_DISTRIBUTED_SERIAL_PIPELINE_DEPTH';
    let savedEnv: string | undefined;
    let savedDepth: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        savedDepth = process.env[depthKey];
        delete process.env[envKey];
        delete process.env[depthKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        if (savedDepth === undefined) delete process.env[depthKey];
        else process.env[depthKey] = savedDepth;
        refreshPerfSwitchCache();
    });

    it('defaults to false when env unset and caches value until refreshPerfSwitchCache', () => {
        expect(isPerfSwitchEnabled('fastDistributedSerialPipeline')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('fastDistributedSerialPipeline')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fastDistributedSerialPipeline')).toBe(true);
    });

    it('honors falsy values case-insensitively and truthy values', () => {
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'False', 'NO']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fastDistributedSerialPipeline')).toBe(false);
        }
        for (const truthy of ['1', 'true', 'TRUE', 'yes']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fastDistributedSerialPipeline')).toBe(true);
        }
    });

    it('resolves inflight depth default, clamp bounds and invalid fallback', () => {
        expect(getSerialPipelineInflightDepth(undefined)).toBe(4);
        expect(getSerialPipelineInflightDepth('')).toBe(4);
        expect(getSerialPipelineInflightDepth('   ')).toBe(4);
        expect(getSerialPipelineInflightDepth('1')).toBe(1);
        expect(getSerialPipelineInflightDepth('6')).toBe(6);
        expect(getSerialPipelineInflightDepth('16')).toBe(16);
        expect(getSerialPipelineInflightDepth('99')).toBe(16);
        expect(getSerialPipelineInflightDepth('0')).toBe(4);
        expect(getSerialPipelineInflightDepth('-3')).toBe(4);
        expect(getSerialPipelineInflightDepth('abc')).toBe(4);
    });

    it('pool effectiveMaxInFlight uses constructor value when OFF and depth env when ON', () => {
        const pool = new DistributedImportPool(2, 1, 60000);
        const effective = () => (pool as unknown as { effectiveMaxInFlight(): number }).effectiveMaxInFlight();
        expect(effective()).toBe(1);

        process.env[depthKey] = '6';
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(effective()).toBe(6);

        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        expect(effective()).toBe(1);
    });
});
