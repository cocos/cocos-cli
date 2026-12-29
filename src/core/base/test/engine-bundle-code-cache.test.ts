import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PERF_SWITCH_DEFINITIONS, refreshPerfSwitchCache } from '../perf-switches';
import { installEngineBundleCodeCacheHook } from '../engine-bundle-code-cache';

describe('engineBundleCodeCache hook (Wave 123)', () => {
    const ENV_KEY = PERF_SWITCH_DEFINITIONS.engineBundleCodeCache.key;
    let savedEnv: string | undefined;
    let tmpDir: string;

    beforeEach(() => {
        savedEnv = process.env[ENV_KEY];
        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w123-eng-cc-test-'));
    });

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[ENV_KEY];
        } else {
            process.env[ENV_KEY] = savedEnv;
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (err) {
            console.warn('[engine-code-cache test] cleanup failed:', (err as Error)?.message || String(err));
        }
    });

    function makeBigBody(extraExpr: string): string {
        const pad = '/*' + 'a'.repeat(5 * 1024 * 1024 + 64) + '*/\n';
        return `${pad}System.register([], function(exports) { exports({ value: ${extraExpr} }); return {}; });\n//# sourceURL=fake-bundle-${Buffer.byteLength(extraExpr)}.js`;
    }

    function runBodyWithFakeSystem(body: string): any {
        let captured: any = null;
        const fakeSystem = {
            register(deps: string[], declare: (e: any) => any) {
                const ex = (vals: any) => { captured = vals; };
                const res = declare(ex);
                if (res && typeof res.execute === 'function') res.execute();
            },
        };
        const fn = new Function('System', body);
        fn(fakeSystem);
        return { captured, fnLength: fn.length, isInstance: typeof fn === 'function' };
    }

    it('defaults to false and off switch leaves globalThis.Function untouched', () => {
        expect(PERF_SWITCH_DEFINITIONS.engineBundleCodeCache.defaultEnabled).toBe(false);
        const orig = globalThis.Function;
        const restore = installEngineBundleCodeCacheHook({ cacheDir: tmpDir });
        expect(globalThis.Function).toBe(orig);
        restore();
        expect(globalThis.Function).toBe(orig);
    });

    it('intercepted bundle produces identical execution result, hit mode on second run, and restores Function in finally', () => {
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        const body = makeBigBody('({ answer: 40 + 2, list: [1, 2, 3], nested: { ok: true } })');
        const nativeRes = runBodyWithFakeSystem(body);

        const origFn = globalThis.Function;
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        const restore1 = installEngineBundleCodeCacheHook({ cacheDir: tmpDir });
        expect(globalThis.Function).not.toBe(origFn);
        let first: any;
        try {
            first = runBodyWithFakeSystem(body);
            const small = new Function('a', 'b', 'return a + b') as (a: number, b: number) => number;
            expect(small(3, 4)).toBe(7);
        } finally {
            restore1();
        }
        expect(globalThis.Function).toBe(origFn);

        const restore2 = installEngineBundleCodeCacheHook({ cacheDir: tmpDir });
        let second: any;
        try {
            second = runBodyWithFakeSystem(body);
        } finally {
            restore2();
        }
        expect(globalThis.Function).toBe(origFn);

        const expectedVal = { answer: 42, list: [1, 2, 3], nested: { ok: true } };
        expect(nativeRes.captured).toEqual({ value: expectedVal });
        expect(first.captured).toEqual({ value: expectedVal });
        expect(second.captured).toEqual({ value: expectedVal });
        expect(first.fnLength).toBe(1);
        expect(second.isInstance).toBe(true);

        const logs = logSpy.mock.calls.map(c => String(c[0]));
        expect(logs.some(l => l.includes('mode=generated'))).toBe(true);
        expect(logs.some(l => l.includes('mode=hit'))).toBe(true);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('recovers safely with console.warn and native fallback when cachedData is corrupt', () => {
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        const origFn = globalThis.Function;
        const extra = '({ corruptCheck: "ok-123" })';
        const body = makeBigBody(extra);

        const restore1 = installEngineBundleCodeCacheHook({ cacheDir: tmpDir });
        try {
            runBodyWithFakeSystem(body);
        } finally {
            restore1();
        }
        const bins = fs.readdirSync(tmpDir).filter(f => f.endsWith('.bin'));
        expect(bins.length).toBe(1);
        fs.writeFileSync(path.join(tmpDir, bins[0]), Buffer.from([1, 2, 3, 4, 5]));

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'log').mockImplementation(() => {});
        const restore2 = installEngineBundleCodeCacheHook({ cacheDir: tmpDir });
        let out: any;
        try {
            out = runBodyWithFakeSystem(body);
        } finally {
            restore2();
        }
        expect(out.captured).toEqual({ value: { corruptCheck: 'ok-123' } });
        expect(globalThis.Function).toBe(origFn);
        expect(warnSpy).toHaveBeenCalled();
        const afterBins = fs.readdirSync(tmpDir).filter(f => f.endsWith('.bin'));
        expect(afterBins.length).toBe(1);
        expect(fs.readFileSync(path.join(tmpDir, afterBins[0])).length).toBeGreaterThan(100);
    });
});
