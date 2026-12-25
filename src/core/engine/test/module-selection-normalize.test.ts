import { normalizeLegacyModuleList, resolveLegacyEngineModuleSettings } from '../module-selection-normalize';

const FEATURES: Record<string, unknown> = {
    base: { label: 'base' },
    '3d': { label: '3d' },
    spine: {
        label: 'spine',
        options: {
            'spine-3.8': { default: true },
            'spine-4.2': { default: false },
        },
    },
    physics: {
        label: 'physics',
        options: {
            'physics-ammo': { default: true },
            'physics-physx': { default: false },
        },
    },
};

describe('module-selection-normalize', () => {
    it('expands group feature ids to default leaf options and preserves leaf module ids and order', () => {
        expect(normalizeLegacyModuleList(
            ['base', 'spine', 'physics-physx', '3d'],
            { spine: { _value: true } },
            FEATURES,
        )).toEqual(['base', 'spine-3.8', 'physics-physx', '3d']);
    });

    it('prefers cache[group]._option when valid and falls back to default:true or first option', () => {
        expect(normalizeLegacyModuleList(
            ['spine', 'physics'],
            { spine: { _value: true, _option: 'spine-4.2' }, physics: { _value: true, _option: 'missing-option' } },
            FEATURES,
        )).toEqual(['spine-4.2', 'physics-ammo']);
    });

    it('skips disabled group cache entries and deduplicates resolved ids preserving first occurrence', () => {
        expect(normalizeLegacyModuleList(
            ['spine', 'spine-3.8', 'spine-3.8', 'physics'],
            { spine: { _value: true }, physics: { _value: false } },
            FEATURES,
        )).toEqual(['spine-3.8']);
        expect(normalizeLegacyModuleList(['spine'], { spine: { _value: true } }, undefined)).toEqual(['spine']);
    });

    it('ignores non-array input, non-string items, and empty strings', () => {
        expect(normalizeLegacyModuleList(undefined, undefined, FEATURES)).toEqual([]);
        expect(normalizeLegacyModuleList('spine', undefined, FEATURES)).toEqual([]);
        expect(normalizeLegacyModuleList(['base', '', 1, null, 'base'], undefined, FEATURES)).toEqual(['base']);
    });

    it('resolveLegacyEngineModuleSettings extracts normalized includeModules and boolean/number flags only', () => {
        const res = resolveLegacyEngineModuleSettings({
            modules: {
                includeModules: ['2d', 'spine', 'ui'],
                cache: { spine: { _value: true } },
                flags: { LOAD_SPINE_MANUALLY: false, MAX_VALUE: 2, BAD: 'x' },
            },
        }, FEATURES);
        expect(res.includeModules).toEqual(['2d', 'spine-3.8', 'ui']);
        expect(res.flags).toEqual({ LOAD_SPINE_MANUALLY: false, MAX_VALUE: 2 });
    });

    it('resolveLegacyEngineModuleSettings omits empty or malformed fields', () => {
        expect(resolveLegacyEngineModuleSettings(null, FEATURES)).toEqual({});
        expect(resolveLegacyEngineModuleSettings({ modules: { includeModules: [], flags: {} } }, FEATURES)).toEqual({});
        expect(resolveLegacyEngineModuleSettings({ modules: { includeModules: ['base'], flags: { BAD: 'x' } } }, FEATURES))
            .toEqual({ includeModules: ['base'] });
    });
});
