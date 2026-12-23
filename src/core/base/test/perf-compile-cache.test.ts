import { refreshPerfSwitchCache } from '../perf-switches';
import { enablePerfCompileCache, flushPerfCompileCache, getPerfCompileCacheDirectory } from '../perf-compile-cache';

describe('perf compile cache switch', () => {
    const prevEnv = process.env.NODE_COMPILE_CACHE;

    afterEach(() => {
        delete process.env.COCOS_PERF_NODE_COMPILE_CACHE;
        refreshPerfSwitchCache();
        if (prevEnv === undefined) delete process.env.NODE_COMPILE_CACHE;
        else process.env.NODE_COMPILE_CACHE = prevEnv;
    });

    it('enables Node compile cache and sets NODE_COMPILE_CACHE for child processes when on', () => {
        process.env.COCOS_PERF_NODE_COMPILE_CACHE = '1';
        refreshPerfSwitchCache();
        const calls: string[] = [];
        const fakeEnable = ((dir?: string) => {
            calls.push(dir || '');
            return { status: 1, directory: dir || '' };
        }) as any;
        const ok = enablePerfCompileCache(fakeEnable);
        expect(ok).toBe(true);
        expect(calls).toEqual([getPerfCompileCacheDirectory()]);
        expect(process.env.NODE_COMPILE_CACHE).toBe(getPerfCompileCacheDirectory());
    });

    it('does nothing when COCOS_PERF_NODE_COMPILE_CACHE=0', () => {
        process.env.COCOS_PERF_NODE_COMPILE_CACHE = '0';
        refreshPerfSwitchCache();
        const original = process.env.NODE_COMPILE_CACHE;
        const fakeEnable = jest.fn(() => ({ status: 1, directory: '' })) as any;
        const ok = enablePerfCompileCache(fakeEnable);
        expect(ok).toBe(false);
        expect(fakeEnable).not.toHaveBeenCalled();
        expect(process.env.NODE_COMPILE_CACHE).toBe(original);
    });

    it('flushes compile cache only when switch enabled', () => {
        const fakeFlush = jest.fn();
        process.env.COCOS_PERF_NODE_COMPILE_CACHE = '1';
        refreshPerfSwitchCache();
        flushPerfCompileCache(fakeFlush as any);
        expect(fakeFlush).toHaveBeenCalledTimes(1);
        process.env.COCOS_PERF_NODE_COMPILE_CACHE = '0';
        refreshPerfSwitchCache();
        flushPerfCompileCache(fakeFlush as any);
        expect(fakeFlush).toHaveBeenCalledTimes(1);
    });

    it('is default disabled in central governance', () => {
        delete process.env.COCOS_PERF_NODE_COMPILE_CACHE;
        refreshPerfSwitchCache();
        const fakeEnable = jest.fn(() => ({ status: 1, directory: '' })) as any;
        expect(enablePerfCompileCache(fakeEnable)).toBe(false);
        expect(fakeEnable).not.toHaveBeenCalled();
    });
});
