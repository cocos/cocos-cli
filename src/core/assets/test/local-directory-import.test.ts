import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { Asset } from '@cocos/asset-db';
import { isImporterExcludedFromDistributed, startDistributedImport, stopDistributedImport } from '../distributed/manager';
import { DistributedImportPool } from '../distributed/pool';

jest.mock('../distributed/pool', () => ({
    DistributedImportPool: jest.fn().mockImplementation(() => ({
        start: jest.fn(),
        runJob: jest.fn(),
        dispose: jest.fn().mockResolvedValue(undefined),
    })),
}));
jest.mock('../../project', () => ({ __esModule: true, default: { path: '/tmp/proj' } }));

describe('localDirectoryImport switch and directory routing', () => {
    const envKey = 'COCOS_PERF_LOCAL_DIRECTORY_IMPORT';
    const fastKey = 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT';
    let savedLocal: string | undefined;
    let savedFast: string | undefined;

    beforeEach(() => {
        savedLocal = process.env[envKey];
        savedFast = process.env[fastKey];
        delete process.env[envKey];
        delete process.env[fastKey];
        refreshPerfSwitchCache();
    });

    afterEach(async () => {
        await stopDistributedImport();
        if (savedLocal === undefined) delete process.env[envKey];
        else process.env[envKey] = savedLocal;
        if (savedFast === undefined) delete process.env[fastKey];
        else process.env[fastKey] = savedFast;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    function fakeDb() {
        return {
            options: { name: 'assets', target: '/tmp/proj/assets', library: '/tmp/lib', temp: '/tmp/temp' },
            dataManager: { dataMap: {} as Record<string, Record<string, unknown>> },
            dependencyManager: { add: jest.fn(), remove: jest.fn() },
            emit: jest.fn(),
        };
    }

    function fakeDirAsset(source: string): Asset {
        const a = Object.create(Asset.prototype) as Asset;
        a.meta = { name: 'd', id: '', uuid: 'u-dir-1', subMetas: {} } as never;
        a.imported = false;
        a.invalid = false;
        a.versionCode = 0;
        (a as unknown as { subAssets: Record<string, unknown> }).subAssets = {};
        a.action = 0;
        (a as unknown as { _source: string })._source = source;
        return a;
    }

    it('switch defaults to false before A/B and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('localDirectoryImport')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('localDirectoryImport')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('localDirectoryImport')).toBe(true);
    });

    it('exclusion helper only excludes directory when localDirectory flag set and keeps other importer rules intact', () => {
        expect(isImporterExcludedFromDistributed('directory', true)).toBe(false);
        expect(isImporterExcludedFromDistributed('directory', true, false)).toBe(false);
        expect(isImporterExcludedFromDistributed('directory', true, true)).toBe(true);
        expect(isImporterExcludedFromDistributed('directory', false, true)).toBe(true);
        for (const keep of ['image', 'gltf', 'material', 'prefab', 'scene']) {
            expect(isImporterExcludedFromDistributed(keep, true, true)).toBe(false);
        }
        expect(isImporterExcludedFromDistributed('typescript', true, true)).toBe(true);
        expect(isImporterExcludedFromDistributed('effect', true, true)).toBe(true);
    });

    it('handler keeps directory local when switch on and delegates when switch off', async () => {
        process.env[fastKey] = '1';
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        let handler: any = null;
        jest.spyOn(require('@cocos/asset-db'), 'setDistributedImportExecHandler').mockImplementation((h: unknown) => {
            handler = h;
        });
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'log').mockImplementation(() => {});

        startDistributedImport({ assetDBMap: { assets: fakeDb() } });
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        poolInstance.runJob.mockResolvedValue({
            ok: true, dirty: true,
            root: { uuid: 'u-dir-1', meta: { name: 'd', uuid: 'u-dir-1', subMetas: {} }, imported: true, invalid: false, versionCode: 1, init: true, action: 0, importError: null, children: [] },
            depCalls: [], events: [],
        });

        const db = fakeDb();
        const localRes = await handler(db, fakeDirAsset('/tmp/proj/assets/somedir'), { name: 'directory' }, true);
        expect(localRes).toBeUndefined();
        expect(poolInstance.runJob).not.toHaveBeenCalled();

        const imgRes = await handler(db, fakeDirAsset('/tmp/proj/assets/pic.png'), { name: 'image' }, true);
        expect(imgRes).toBe(true);
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);

        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const delRes = await handler(db, fakeDirAsset('/tmp/proj/assets/somedir'), { name: 'directory' }, true);
        expect(delRes).toBe(true);
        expect(poolInstance.runJob).toHaveBeenCalledTimes(2);
    });
});
