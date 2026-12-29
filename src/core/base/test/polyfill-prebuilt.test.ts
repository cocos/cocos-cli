import path from 'node:path';
import {
    computePolyfillPrebuiltKey,
    getPolyfillPrebuiltDir,
    sha256Text,
} from '../polyfill-prebuilt';
import { isPerfSwitchEnabled, refreshPerfSwitchCache, PERF_SWITCH_DEFINITIONS } from '../perf-switches';

describe('polyfill prebuilt helpers and switch', () => {
    const switchKey = PERF_SWITCH_DEFINITIONS.bundlePrebuiltPolyfills.key;
    const savedSwitch = process.env[switchKey];
    const savedDistRoot = (globalThis as { __COCOS_DIST_ROOT__?: string }).__COCOS_DIST_ROOT__;

    afterEach(() => {
        if (savedSwitch === undefined) delete process.env[switchKey];
        else process.env[switchKey] = savedSwitch;
        if (savedDistRoot === undefined) delete (globalThis as { __COCOS_DIST_ROOT__?: string }).__COCOS_DIST_ROOT__;
        else (globalThis as { __COCOS_DIST_ROOT__?: string }).__COCOS_DIST_ROOT__ = savedDistRoot;
        refreshPerfSwitchCache();
    });

    test('bundlePrebuiltPolyfills switch is centrally registered, defaultEnabled true, falsy env disables it', () => {
        expect(PERF_SWITCH_DEFINITIONS.bundlePrebuiltPolyfills.defaultEnabled).toBe(true);
        expect(switchKey).toBe('COCOS_PERF_BUNDLE_PREBUILT_POLYFILLS');
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('bundlePrebuiltPolyfills')).toBe(true);
        for (const falsy of ['0', 'false', 'off', 'no']) {
            process.env[switchKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('bundlePrebuiltPolyfills')).toBe(false);
        }
    });

    test('computePolyfillPrebuiltKey normalizes undefined/null targets identically and separates configs', () => {
        const baseCoreJs = { modules: ['es.global-this'], blacklist: [] };
        const k1 = computePolyfillPrebuiltKey({ ...baseCoreJs, targets: undefined }, false, false);
        const k2 = computePolyfillPrebuiltKey({ ...baseCoreJs, targets: null }, false, false);
        const k3 = computePolyfillPrebuiltKey({ ...baseCoreJs, targets: '' }, false, false);
        const k4 = computePolyfillPrebuiltKey({ ...baseCoreJs, targets: '   ' }, false, false);
        expect(k1).toMatch(/^[a-f0-9]{64}$/);
        expect(k1).toBe(k2);
        expect(k1).toBe(k3);
        expect(k1).toBe(k4);

        const fullEs = computePolyfillPrebuiltKey({ modules: ['es'], blacklist: [], targets: undefined }, false, false);
        const asyncOn = computePolyfillPrebuiltKey({ ...baseCoreJs, targets: undefined }, true, false);
        const targetOn = computePolyfillPrebuiltKey({ ...baseCoreJs, targets: '> 0.5%' }, false, false);
        expect(new Set([k1, fullEs, asyncOn, targetOn]).size).toBe(4);
    });

    test('sha256Text and getPolyfillPrebuiltDir resolve under bundle dist root', () => {
        expect(sha256Text('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
        (globalThis as { __COCOS_DIST_ROOT__?: string }).__COCOS_DIST_ROOT__ = path.join(path.sep, 'sdk-test', 'dist');
        expect(getPolyfillPrebuiltDir()).toBe(path.join(path.sep, 'sdk-test', 'dist', 'standalone', 'vendor', 'polyfills'));
    });
});
