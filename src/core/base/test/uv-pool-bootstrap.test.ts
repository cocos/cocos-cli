import { applyUvPoolEnv, applyUvPoolBootstrap, UV_POOL_THREADS, UV_POOL_THREADS_WIDE } from '../uv-pool-bootstrap';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../perf-switches';

describe('uv threadpool bootstrap', () => {
    const origVal = process.env.UV_THREADPOOL_SIZE;
    const origSwitch = process.env.COCOS_PERF_UV_THREADPOOL_16;
    const origWideSwitch = process.env.COCOS_PERF_UV_THREADPOOL_32;

    afterEach(() => {
        if (origVal === undefined) delete process.env.UV_THREADPOOL_SIZE;
        else process.env.UV_THREADPOOL_SIZE = origVal;
        if (origSwitch === undefined) delete process.env.COCOS_PERF_UV_THREADPOOL_16;
        else process.env.COCOS_PERF_UV_THREADPOOL_16 = origSwitch;
        if (origWideSwitch === undefined) delete process.env.COCOS_PERF_UV_THREADPOOL_32;
        else process.env.COCOS_PERF_UV_THREADPOOL_32 = origWideSwitch;
        refreshPerfSwitchCache();
    });

    it('sets UV_THREADPOOL_SIZE to 16 only when enabled and not already set by user', () => {
        const env1: Record<string, string | undefined> = {};
        applyUvPoolEnv(env1, true);
        expect(env1.UV_THREADPOOL_SIZE).toBe(String(UV_POOL_THREADS));
        expect(UV_POOL_THREADS).toBe(16);

        const env2: Record<string, string | undefined> = { UV_THREADPOOL_SIZE: '8' };
        applyUvPoolEnv(env2, true);
        expect(env2.UV_THREADPOOL_SIZE).toBe('8');

        const env3: Record<string, string | undefined> = {};
        applyUvPoolEnv(env3, false);
        expect(env3.UV_THREADPOOL_SIZE).toBeUndefined();
    });

    it('bootstrap reads unified switch', () => {
        process.env.COCOS_PERF_UV_THREADPOOL_32 = '0';
        refreshPerfSwitchCache();
        delete process.env.UV_THREADPOOL_SIZE;
        process.env.COCOS_PERF_UV_THREADPOOL_16 = '1';
        refreshPerfSwitchCache();
        applyUvPoolBootstrap();
        expect(process.env.UV_THREADPOOL_SIZE).toBe('16');

        delete process.env.UV_THREADPOOL_SIZE;
        process.env.COCOS_PERF_UV_THREADPOOL_16 = '0';
        refreshPerfSwitchCache();
        applyUvPoolBootstrap();
        expect(process.env.UV_THREADPOOL_SIZE).toBeUndefined();
    });

    it('defaults to enabled in central governance and sets UV_THREADPOOL_SIZE to 32 when base switch on', () => {
        expect(isPerfSwitchEnabled('uvThreadpool32')).toBe(true);
        delete process.env.UV_THREADPOOL_SIZE;
        process.env.COCOS_PERF_UV_THREADPOOL_16 = '1';
        delete process.env.COCOS_PERF_UV_THREADPOOL_32;
        refreshPerfSwitchCache();
        expect(UV_POOL_THREADS_WIDE).toBe(32);
        applyUvPoolBootstrap();
        expect(process.env.UV_THREADPOOL_SIZE).toBe('32');
    });

    it('explicit COCOS_PERF_UV_THREADPOOL_32=0 keeps 16 and respects user preset UV_THREADPOOL_SIZE', () => {
        process.env.COCOS_PERF_UV_THREADPOOL_32 = '0';
        process.env.COCOS_PERF_UV_THREADPOOL_16 = '1';
        refreshPerfSwitchCache();
        delete process.env.UV_THREADPOOL_SIZE;
        applyUvPoolBootstrap();
        expect(process.env.UV_THREADPOOL_SIZE).toBe('16');

        process.env.COCOS_PERF_UV_THREADPOOL_32 = '1';
        process.env.UV_THREADPOOL_SIZE = '24';
        refreshPerfSwitchCache();
        applyUvPoolBootstrap();
        expect(process.env.UV_THREADPOOL_SIZE).toBe('24');
    });
});
