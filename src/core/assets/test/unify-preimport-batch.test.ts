import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { getStartupPreImporterHandler } from '../manager/asset-db';

describe('unifyPreImportBatch switch and startup preImporterHandler selection', () => {
    const envKey = 'COCOS_PERF_UNIFY_PREIMPORT_BATCH';
    let saved: string | undefined;

    beforeEach(() => {
        saved = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[envKey];
        else process.env[envKey] = saved;
        refreshPerfSwitchCache();
    });

    it('defaults to false before A/B and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('unifyPreImportBatch')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('unifyPreImportBatch')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('unifyPreImportBatch')).toBe(true);
    });

    it('returns undefined (single addFiles batch) when switch on, original preImport filter when off', () => {
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const offHandler = getStartupPreImporterHandler(['.ts', '.effect']);
        expect(typeof offHandler).toBe('function');
        expect(offHandler!('C:/proj/assets/a.ts')).toBe(true);
        expect(offHandler!('C:/proj/assets/a.chunk')).toBe(true);
        expect(offHandler!('C:/proj/assets/a.effect')).toBe(true);
        expect(offHandler!('C:/proj/assets/dir-no-ext')).toBe(true);
        expect(offHandler!('C:/proj/assets/a.png')).toBe(false);
        expect(offHandler!('C:/proj/assets/a.fbx')).toBe(false);

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(getStartupPreImporterHandler(['.ts', '.effect'])).toBeUndefined();
        expect(getStartupPreImporterHandler(undefined)).toBeUndefined();
        expect(getStartupPreImporterHandler([])).toBeUndefined();
    });
});
