import { applyUvPoolEnv, applyUvPoolBootstrap, UV_POOL_THREADS } from '../uv-pool-bootstrap';
import { refreshPerfSwitchCache } from '../perf-switches';

describe('uv threadpool bootstrap', () => {
    const origVal = process.env.UV_THREADPOOL_SIZE;
    const origSwitch = process.env.COCOS_PERF_UV_THREADPOOL_16;

    afterEach(() => {
        if (origVal === undefined) delete process.env.UV_THREADPOOL_SIZE;
        else process.env.UV_THREADPOOL_SIZE = origVal;
        if (origSwitch === undefined) delete process.env.COCOS_PERF_UV_THREADPOOL_16;
        else process.env.COCOS_PERF_UV_THREADPOOL_16 = origSwitch;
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
});
