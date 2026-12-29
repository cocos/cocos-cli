import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Asset } from '@cocos/asset-db';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    __resetEarliestFbxPreconvertStartedForTest,
    getEarliestFbxPreconvertPromise,
    isGiantFbxWorkerImportEnabled,
    MIN_EARLIEST_FBX_BYTES,
    startEarliestFbxPreconvertIfEnabled,
} from '../manager/fbx-earliest-preconvert';
import { startDistributedImport, stopDistributedImport } from '../distributed/manager';
import { DistributedImportPool } from '../distributed/pool';

const mockPreConvert = jest.fn();

jest.mock('../asset-handler/assets/gltf/reader-manager', () => ({
    preConvertFbxAsset: (...args: unknown[]) => mockPreConvert(...args),
}));
jest.mock('../distributed/pool', () => ({
    DistributedImportPool: jest.fn().mockImplementation(() => ({
        start: jest.fn(),
        runJob: jest.fn(),
        dispose: jest.fn().mockResolvedValue(undefined),
    })),
}));
jest.mock('../../project', () => ({ __esModule: true, default: { path: '/tmp/proj' } }));

describe('giantFbxWorkerImport switch and giant fbx worker delegation after preconvert', () => {
    const envKey = 'COCOS_PERF_GIANT_FBX_WORKER_IMPORT';
    const fastKey = 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT';
    const legacyKey = 'COCOS_PERF_DISTRIBUTED_IMPORT';
    const preKey = 'COCOS_PERF_FBX_EARLIEST_PRECONVERT';
    const smallKey = 'COCOS_PERF_FBX_PRECONVERT_THEN_DISTRIBUTE';
    const keys = [envKey, fastKey, legacyKey, preKey, smallKey];
    let saved: Record<string, string | undefined> = {};
    let tmpDirs: string[] = [];

    beforeEach(() => {
        saved = {};
        for (const k of keys) {
            saved[k] = process.env[k];
            delete process.env[k];
        }
        refreshPerfSwitchCache();
        __resetEarliestFbxPreconvertStartedForTest();
        mockPreConvert.mockReset();
        mockPreConvert.mockResolvedValue(undefined);
    });

    afterEach(async () => {
        await stopDistributedImport();
        __resetEarliestFbxPreconvertStartedForTest();
        for (const k of keys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        refreshPerfSwitchCache();
        for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
        tmpDirs = [];
        jest.restoreAllMocks();
    });

    function makeTmp(): string {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'giant-fbx-test-'));
        tmpDirs.push(d);
        return d;
    }

    function writeFbx(dir: string, name: string, sizeBytes: number, uuid: string): string {
        const p = path.join(dir, name);
        fs.writeFileSync(p, 'x');
        fs.truncateSync(p, sizeBytes);
        fs.writeFileSync(p + '.meta', JSON.stringify({ uuid, userData: {} }), 'utf8');
        return p;
    }

    function fakeDb(target: string, temp: string) {
        return {
            options: { name: 'assets', target, library: path.join(temp, 'lib'), temp },
            dataManager: { dataMap: {} as Record<string, Record<string, unknown>> },
            dependencyManager: { add: jest.fn(), remove: jest.fn() },
            emit: jest.fn(),
        };
    }

    function fakeAsset(source: string, uuid: string): Asset {
        const a = Object.create(Asset.prototype) as Asset;
        a.meta = { name: 'm', id: '0', uuid, subMetas: {} } as never;
        a.imported = false;
        a.invalid = false;
        a.versionCode = 0;
        (a as unknown as { subAssets: Record<string, unknown> }).subAssets = {};
        a.action = 0;
        (a as unknown as { _source: string })._source = source;
        return a;
    }

    it('switch defaults to true after Wave 110 default-on commit and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('giantFbxWorkerImport')).toBe(true);
        expect(isGiantFbxWorkerImportEnabled()).toBe(true);
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isGiantFbxWorkerImportEnabled()).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isGiantFbxWorkerImportEnabled()).toBe(false);
        }
        process.env[envKey] = '1';
        process.env[preKey] = '0';
        refreshPerfSwitchCache();
        expect(isGiantFbxWorkerImportEnabled()).toBe(false);
        process.env[preKey] = '1';
        process.env[legacyKey] = '1';
        refreshPerfSwitchCache();
        expect(isGiantFbxWorkerImportEnabled()).toBe(false);
    });

    it('startEarliestFbxPreconvertIfEnabled synchronously pre-registers per-file promise that resolves when preconvert finishes', async () => {
        const target = makeTmp();
        const temp = makeTmp();
        const giant = writeFbx(target, 'giant.fbx', MIN_EARLIEST_FBX_BYTES + 1024, 'u-giant');

        let release!: () => void;
        mockPreConvert.mockImplementation(() => new Promise<void>(r => { release = r; }));

        process.env[fastKey] = '1';
        process.env[preKey] = '1';
        refreshPerfSwitchCache();

        startEarliestFbxPreconvertIfEnabled(fakeDb(target, temp) as never);
        const p = getEarliestFbxPreconvertPromise(giant);
        expect(p).toBeInstanceOf(Promise);

        let resolved = false;
        p!.then(() => { resolved = true; });
        await new Promise(r => setTimeout(r, 20));
        expect(resolved).toBe(false);

        release();
        await p;
        expect(resolved).toBe(true);
        expect(mockPreConvert).toHaveBeenCalledTimes(1);
    });

    it('handler delegates giant fbx after giant preconvert promise resolves when switch on, keeps giant local when off, and small fbx local when small switch off', async () => {
        const target = makeTmp();
        const temp = makeTmp();
        const giantPath = writeFbx(target, 'giant.fbx', MIN_EARLIEST_FBX_BYTES + 100, 'u-giant');
        const smallPath = writeFbx(target, 'small.fbx', 10 * 1024, 'u-small');

        let releaseGiant!: () => void;
        mockPreConvert.mockImplementation(() => new Promise<void>(r => { releaseGiant = r; }));

        process.env[envKey] = '1';
        process.env[fastKey] = '1';
        process.env[preKey] = '1';
        process.env[smallKey] = '0';
        refreshPerfSwitchCache();

        startEarliestFbxPreconvertIfEnabled(fakeDb(target, temp) as never);
        await new Promise(r => setTimeout(r, 10));

        let handler: any = null;
        jest.spyOn(require('@cocos/asset-db'), 'setDistributedImportExecHandler').mockImplementation((h: unknown) => {
            handler = h;
        });
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        startDistributedImport({ assetDBMap: { assets: fakeDb(target, temp) } });
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        poolInstance.runJob.mockResolvedValue({
            ok: true, dirty: true,
            root: { uuid: 'u-giant', meta: { name: 'm', uuid: 'u-giant', subMetas: {} }, imported: true, invalid: false, versionCode: 1, init: true, action: 0, importError: null, children: [] },
            depCalls: [], events: [],
        });

        const db = fakeDb(target, temp);
        const gp = handler(db, fakeAsset(giantPath, 'u-giant'), { name: 'fbx' }, true);
        await new Promise(r => setTimeout(r, 20));
        expect(poolInstance.runJob).not.toHaveBeenCalled();

        releaseGiant();
        const gRes = await gp;
        expect(gRes).toBe(true);
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);
        expect(poolInstance.runJob.mock.calls[0][0].importerName).toBe('fbx');

        const smallRes = await handler(db, fakeAsset(smallPath, 'u-small'), { name: 'fbx' }, true);
        expect(smallRes).toBeUndefined();
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);

        // With switch off (before stopping pool so handler stays registered), giant stays local
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const offGiant = await handler(db, fakeAsset(giantPath, 'u-giant'), { name: 'fbx' }, true);
        expect(offGiant).toBeUndefined();
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        await stopDistributedImport();
        const giantLogs = logSpy.mock.calls.map(c => String(c[0])).filter(s => s.startsWith('[giant-fbx-worker] {'));
        expect(giantLogs.length).toBe(1);
        expect(JSON.parse(giantLogs[0].slice('[giant-fbx-worker] '.length)).delegated).toBe(1);
    });
});
