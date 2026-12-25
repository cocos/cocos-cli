import { isPerfSwitchEnabled, refreshPerfSwitchCache, PERF_SWITCH_DEFINITIONS } from '../../../../base/perf-switches';
import { applyPreviewSplashTotalTimeGuard, resolvePreviewSplashMinTotalTimeMs, PREVIEW_SPLASH_TOTAL_TIME_ENV, DEFAULT_PREVIEW_SPLASH_MIN_TOTAL_TIME } from '../splash-guard';

describe('preview splash logo totalTime guard', () => {
    const switchEnv = PERF_SWITCH_DEFINITIONS.previewSplashLogoRestore.key;
    const savedSwitch = process.env[switchEnv];
    const savedTime = process.env[PREVIEW_SPLASH_TOTAL_TIME_ENV];

    afterEach(() => {
        if (savedSwitch === undefined) delete process.env[switchEnv];
        else process.env[switchEnv] = savedSwitch;
        if (savedTime === undefined) delete process.env[PREVIEW_SPLASH_TOTAL_TIME_ENV];
        else process.env[PREVIEW_SPLASH_TOTAL_TIME_ENV] = savedTime;
        refreshPerfSwitchCache();
    });

    test('switch is centrally registered and defaultEnabled true, falsy values disable it', () => {
        expect(PERF_SWITCH_DEFINITIONS.previewSplashLogoRestore.key).toBe('COCOS_PERF_PREVIEW_SPLASH_LOGO_RESTORE');
        expect(PERF_SWITCH_DEFINITIONS.previewSplashLogoRestore.defaultEnabled).toBe(true);
        for (const falsy of ['0', 'false', 'off', 'no']) {
            process.env[switchEnv] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('previewSplashLogoRestore')).toBe(false);
        }
        delete process.env[switchEnv];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('previewSplashLogoRestore')).toBe(true);
    });

    test('clamps extension 50ms overwrite to 2000ms while keeping JSON.stringify plain numeric output', () => {
        const settings = { splashScreen: { totalTime: 2000, logo: { type: 'default' } } };
        expect(applyPreviewSplashTotalTimeGuard(settings)).toBe(true);
        const sp = settings.splashScreen as any;
        sp.totalTime = 50; // 模拟扩展硬编码覆写
        expect(sp.totalTime).toBe(2000);
        expect(JSON.parse(JSON.stringify(settings)).splashScreen.totalTime).toBe(2000);
        // 更长赋值原样接受
        sp.totalTime = 2600;
        expect(sp.totalTime).toBe(2600);
        sp.totalTime = 50;
        expect(sp.totalTime).toBe(2000);
    });

    test('honors COCOS_PERF_PREVIEW_SPLASH_TOTAL_TIME custom minimum', () => {
        process.env[PREVIEW_SPLASH_TOTAL_TIME_ENV] = '1500';
        expect(resolvePreviewSplashMinTotalTimeMs()).toBe(1500);
        expect(DEFAULT_PREVIEW_SPLASH_MIN_TOTAL_TIME).toBe(2000);
        const settings = { splashScreen: { totalTime: 300, logo: { type: 'default' } } };
        applyPreviewSplashTotalTimeGuard(settings);
        expect(JSON.parse(JSON.stringify(settings)).splashScreen.totalTime).toBe(1500);
    });

    test('guards safely when splashScreen absent', () => {
        expect(applyPreviewSplashTotalTimeGuard({})).toBe(false);
        expect(applyPreviewSplashTotalTimeGuard(null)).toBe(false);
    });
});
