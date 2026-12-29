import { CUSTOM_PIPELINE_NAME_KEY, PREVIEW_CUSTOM_PIPELINE_NAME_ENV } from '../graphics-config';

describe('applyPreviewPipelineOverride', () => {
    const ENV_KEYS = [CUSTOM_PIPELINE_NAME_KEY_ENV(), PREVIEW_CUSTOM_PIPELINE_NAME_ENV] as const;
    let savedEnv: Record<string, string | undefined>;
    let warnSpy: jest.SpyInstance;

    function CUSTOM_PIPELINE_NAME_KEY_ENV(): string {
        return 'COCOS_PERF_PREVIEW_CUSTOM_PIPELINE_FALLBACK';
    }

    beforeEach(() => {
        savedEnv = {};
        for (const k of ENV_KEYS) {
            savedEnv[k] = process.env[k];
            delete process.env[k];
        }
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.resetModules();
    });

    afterEach(() => {
        for (const k of ENV_KEYS) {
            if (savedEnv[k] === undefined) {
                delete process.env[k];
            } else {
                process.env[k] = savedEnv[k];
            }
        }
        warnSpy.mockRestore();
        jest.resetModules();
    });

    function loadFn() {
        return require('../graphics-config').applyPreviewPipelineOverride as (target: any) => void;
    }

    function createTarget(customPipeline = true, name: unknown = 'Deferred') {
        return {
            rendering: { customPipeline, effectSettingsPath: '/x/effect-settings' },
            engine: { macros: { [CUSTOM_PIPELINE_NAME_KEY]: name } },
        };
    }

    it('falls back from legacy Deferred to Builtin for custom pipeline preview by default', () => {
        const apply = loadFn();
        const target = createTarget(true, 'Deferred');
        apply(target);
        expect(target.rendering.customPipeline).toBe(true);
        expect((target.engine.macros as any)[CUSTOM_PIPELINE_NAME_KEY]).toBe('Builtin');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0][0])).toContain('Builtin');
    });

    it('keeps Builtin and Forward custom pipeline names untouched', () => {
        const apply = loadFn();
        for (const name of ['Builtin', 'Forward', 'Custom']) {
            const target = createTarget(true, name);
            apply(target);
            expect((target.engine.macros as any)[CUSTOM_PIPELINE_NAME_KEY]).toBe(name);
        }
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('respects COCOS_PERF_PREVIEW_CUSTOM_PIPELINE_FALLBACK=0', () => {
        process.env[CUSTOM_PIPELINE_NAME_KEY_ENV()] = '0';
        jest.resetModules();
        const apply = loadFn();
        const target = createTarget(true, 'Deferred');
        apply(target);
        expect((target.engine.macros as any)[CUSTOM_PIPELINE_NAME_KEY]).toBe('Deferred');
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('respects explicit COCOS_PREVIEW_CUSTOM_PIPELINE_NAME over project config', () => {
        process.env[PREVIEW_CUSTOM_PIPELINE_NAME_ENV] = 'Builtin';
        jest.resetModules();
        const apply = loadFn();
        const target = createTarget(true, 'Deferred');
        apply(target);
        expect((target.engine.macros as any)[CUSTOM_PIPELINE_NAME_KEY]).toBe('Builtin');
        expect(target.rendering.customPipeline).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('does not mutate shared macroConfig input objects', () => {
        const apply = loadFn();
        const sharedMacros = { [CUSTOM_PIPELINE_NAME_KEY]: 'Deferred' };
        const target = { rendering: { customPipeline: true }, engine: { macros: sharedMacros } };
        apply(target);
        expect(sharedMacros[CUSTOM_PIPELINE_NAME_KEY]).toBe('Deferred');
        expect(target.engine.macros).not.toBe(sharedMacros);
        expect((target.engine.macros as any)[CUSTOM_PIPELINE_NAME_KEY]).toBe('Builtin');
    });

    it('handles missing rendering or engine sections safely', () => {
        const apply = loadFn();
        expect(() => apply(undefined)).not.toThrow();
        expect(() => apply({})).not.toThrow();
        expect(() => apply({ rendering: { customPipeline: true } })).not.toThrow();
        expect(warnSpy).not.toHaveBeenCalled();
    });
});
