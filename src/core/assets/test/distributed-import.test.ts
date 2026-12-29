import { Asset, VirtualAsset } from '@cocos/asset-db';
import { refreshPerfSwitchCache } from '../../base/perf-switches';
import { applyTreeToMain, startDistributedImport, stopDistributedImport } from '../distributed/manager';
import { DistributedImportPool } from '../distributed/pool';

jest.mock('../distributed/pool', () => ({
    DistributedImportPool: jest.fn().mockImplementation(() => ({
        start: jest.fn(),
        runJob: jest.fn(),
        dispose: jest.fn().mockResolvedValue(undefined),
    })),
}));
jest.mock('../../project', () => ({ __esModule: true, default: { path: '/tmp/proj' } }));

describe('distributed multi-process import manager', () => {
    afterEach(async () => {
        await stopDistributedImport();
        delete process.env.COCOS_PERF_DISTRIBUTED_IMPORT;
        refreshPerfSwitchCache();
    });

    function fakeDb() {
        return {
            options: { name: 'assets', target: '/tmp/proj/assets', library: '/tmp/lib', temp: '/tmp/temp' },
            dataManager: { dataMap: {} as Record<string, Record<string, unknown>>, get: jest.fn(() => null), getValue: jest.fn(() => undefined), setValue: jest.fn(), update: jest.fn(), empty: jest.fn() },
            dependencyManager: { add: jest.fn(), remove: jest.fn() },
            emit: jest.fn(),
        };
    }

    function fakeAsset(meta: Record<string, unknown>) {
        const a = Object.create(Asset.prototype) as Asset;
        a.meta = meta as never;
        a.imported = false;
        a.invalid = false;
        a.versionCode = 0;
        (a as unknown as { subAssets: Record<string, VirtualAsset> }).subAssets = {};
        return a;
    }

    it('applies serialized tree into main asset, sub-assets and dataMap', async () => {
        const db = fakeDb();
        const root = fakeAsset({ name: 'root', id: '0', uuid: 'u-root', subMetas: {}, files: [] });
        (root.meta as { subMetas: Record<string, unknown> }).subMetas = {
            gone: { name: 'gone', id: 'gone', uuid: 'u-gone' },
            kept: { name: 'kept', id: 'kept', uuid: 'u-kept' },
        };
        const keptOld = Object.create(VirtualAsset.prototype) as VirtualAsset;
        keptOld.meta = (root.meta as { subMetas: Record<string, { name: string }> }).subMetas.kept as never;
        (root.subAssets as Record<string, VirtualAsset>).kept = keptOld;
        (root.subAssets as Record<string, VirtualAsset>).gone = Object.create(VirtualAsset.prototype) as VirtualAsset;

        const tree = {
            uuid: 'u-root',
            meta: { name: 'root', id: '0', uuid: 'u-root', subMetas: { kept: { name: 'kept' }, newsub: { name: 'newsub' } }, files: ['.json'] },
            imported: true, invalid: false, versionCode: 3, init: false, action: 0, importError: null,
            dataEntry: { value: { depends: ['a'] } },
            children: [
                ['kept', { uuid: 'u-kept', meta: { name: 'kept', uuid: 'u-kept' }, imported: true, invalid: false, versionCode: 1, init: false, action: 0, importError: null, dataEntry: { value: { x: 1 } }, children: [] }],
                ['newsub', { uuid: 'u-new', meta: { name: 'newsub', id: 'newsub', uuid: 'u-new' }, imported: true, invalid: false, versionCode: 1, init: false, action: 0, importError: null, dataEntry: undefined, children: [] }],
            ],
        };
        await applyTreeToMain(db, root, tree as never);
        expect(root.meta.imported).toBe(true);
        expect(root.meta.files).toEqual(['.json']);
        expect(root.meta.subMetas.kept).toBe((root.subAssets as Record<string, VirtualAsset>).kept.meta);
        expect(root.meta.subMetas.kept.imported).toBe(true);
        expect(Object.keys(root.subAssets).sort()).toEqual(['kept', 'newsub']);
        expect((root.subAssets as Record<string, VirtualAsset>).kept).toBe(keptOld);
        expect(db.dataManager.dataMap['u-root'].value).toEqual({ depends: ['a'] });
        expect(db.dataManager.dataMap['u-kept'].value).toEqual({ x: 1 });
    });

    it('delegates eligible non-script assets to pool and falls back for scripts or pool failure', async () => {
        process.env.COCOS_PERF_DISTRIBUTED_IMPORT = '1';
        refreshPerfSwitchCache();
        let handler: any = null;
        const spy = jest.spyOn(require('@cocos/asset-db'), 'setDistributedImportExecHandler').mockImplementation((h: unknown) => {
            handler = h;
        });

        const mgr = { assetDBMap: { assets: fakeDb() } };
        startDistributedImport(mgr);
        expect(handler).toBeTruthy();
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        const rootResult = {
            uuid: 'u1',
            meta: { name: 'a', id: '0', uuid: 'u1', subMetas: {} },
            imported: true, invalid: false, versionCode: 1, init: false, action: 0, importError: null, dataEntry: undefined, children: [],
        };
        poolInstance.runJob.mockResolvedValue({ ok: true, dirty: true, root: rootResult, depCalls: [{ method: 'add', args: ['uuid', '/src', 'dep1'] }], events: [{ event: 'added', targetUuid: 'u1' }] });

        const db = fakeDb();
        const a = fakeAsset({ name: 'a', id: '0', uuid: 'u1', subMetas: {} });
        a.action = 0; // AssetActionEnum.add = 0
        const res = await handler(db, a, { name: 'image' }, true);
        expect(res).toBe(true);
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);
        expect(a.meta.imported).toBe(true);
        expect(db.dependencyManager.add).toHaveBeenCalledWith('uuid', '/src', 'dep1');
        expect(db.emit).toHaveBeenCalledWith('added', a);

        // script importer skipped locally
        const scriptRes = await handler(db, a, { name: 'javascript' }, true);
        expect(scriptRes).toBeUndefined();
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);

        poolInstance.runJob.mockRejectedValueOnce(new Error('worker down'));
        const fallbackRes = await handler(db, a, { name: 'image' }, true);
        expect(fallbackRes).toBeUndefined();

        await stopDistributedImport();
        expect(spy).toHaveBeenLastCalledWith(null);
        expect(poolInstance.dispose).toHaveBeenCalled();
        spy.mockRestore();
    });
});
