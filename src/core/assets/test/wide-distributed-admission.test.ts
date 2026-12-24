import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    DEFAULT_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY,
    getWideDistributedImportConcurrency,
    patchAssetDBInfo,
} from '../manager/asset-db';

jest.mock('../asset-config', () => ({
    __esModule: true,
    default: { data: { globList: [] } },
}));

describe('wideDistributedAdmission switch and importConcurrency configuration', () => {
    const keys = [
        'COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION',
        'COCOS_PERF_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY',
        'COCOS_PERF_FAST_DISTRIBUTED_IMPORT',
        'COCOS_PERF_DISTRIBUTED_IMPORT',
        'COCOS_PERF_HIGH_IMPORT_CONCURRENCY',
        'COCOS_PERF_IMPORT_CONCURRENCY_16',
    ];
    let saved: Record<string, string | undefined> = {};

    beforeEach(() => {
        saved = {};
        for (const k of keys) {
            saved[k] = process.env[k];
            delete process.env[k];
        }
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        for (const k of keys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    function makeInfo(name = 'assets'): any {
        return { name, target: `/tmp/${name}`, library: `/tmp/lib-${name}`, temp: `/tmp/tmp-${name}`, readonly: false, visible: true };
    }

    it('switch defaults to false and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('wideDistributedAdmission')).toBe(false);
        process.env['COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION'] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('wideDistributedAdmission')).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env['COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION'] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('wideDistributedAdmission')).toBe(false);
        }
    });

    it('parses numeric env override with default 1024, min 32 fallback warn and max 4096 clamp', () => {
        expect(getWideDistributedImportConcurrency(undefined)).toBe(1024);
        expect(getWideDistributedImportConcurrency('')).toBe(1024);
        expect(DEFAULT_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY).toBe(1024);
        expect(getWideDistributedImportConcurrency('768')).toBe(768);
        expect(getWideDistributedImportConcurrency('32')).toBe(32);
        expect(getWideDistributedImportConcurrency('9999')).toBe(4096);

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        expect(getWideDistributedImportConcurrency('abc')).toBe(1024);
        expect(getWideDistributedImportConcurrency('16')).toBe(1024);
        expect(getWideDistributedImportConcurrency('0')).toBe(1024);
        expect(warnSpy).toHaveBeenCalledTimes(3);
    });

    it('patchAssetDBInfo uses 256 when off and wide value when on in fast mode, and leaves non-fast modes unchanged', () => {
        process.env['COCOS_PERF_FAST_DISTRIBUTED_IMPORT'] = '1';
        process.env['COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION'] = '0';
        refreshPerfSwitchCache();
        expect(patchAssetDBInfo(makeInfo('assets')).importConcurrency).toBe(256);

        process.env['COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION'] = '1';
        refreshPerfSwitchCache();
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        expect(patchAssetDBInfo(makeInfo('internal')).importConcurrency).toBe(1024);
        expect(logSpy.mock.calls.filter(c => String(c[0]).includes('[wide-distributed-admission]')).length).toBe(1);

        process.env['COCOS_PERF_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY'] = '1536';
        refreshPerfSwitchCache();
        expect(patchAssetDBInfo(makeInfo('assets')).importConcurrency).toBe(1536);

        process.env['COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION'] = '0';
        refreshPerfSwitchCache();
        expect(patchAssetDBInfo(makeInfo('assets')).importConcurrency).toBe(256);

        process.env['COCOS_PERF_FAST_DISTRIBUTED_IMPORT'] = '0';
        process.env['COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION'] = '1';
        process.env['COCOS_PERF_DISTRIBUTED_IMPORT'] = '1';
        refreshPerfSwitchCache();
        expect(patchAssetDBInfo(makeInfo('assets')).importConcurrency).toBe(128);
    });
});
