import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Asset } from '@cocos/asset-db';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    __resetEarliestFbxPreconvertStartedForTest,
    collectSmallFbxFiles,
    getSmallFbxPreconvertConcurrency,
    getSmallFbxPreconvertPromise,
    isSmallFbxPreconvertEnabled,
    MIN_EARLIEST_FBX_BYTES,
    startSmallFbxPreconvertIfEnabled,
} from '../manager/fbx-earliest-preconvert';
import { isFbxMainOffloadActive } from '../asset-handler/assets/utils/fbx-converter';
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

describe('fbxPreconvertThenDistribute switch, small preconvert pool and worker routing', () => {
    const envKey = 'COCOS_PERF_FBX_PRECONVERT_THEN_DISTRIBUTE';
    const concKey = 'COCOS_PERF_SMALL_FBX_PRECONVERT_CONCURRENCY';
    const fastKey = 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT';
    const legacyKey = 'COCOS_PERF_DISTRIBUTED_IMPORT';
    const offloadKey = 'COCOS_PERF_FBX_MAIN_OFFLOAD';
    const workerEnvKey = 'COCOS_DISTRIBUTED_IMPORT_WORKER';
    const pipelineKey = 'COCOS_PERF_FBX_META_PIPELINE';
    const keys = [pipelineKey, envKey, concKey, fastKey, legacyKey, offloadKey, workerEnvKey];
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
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fbx-pre-test-'));
        tmpDirs.push(d);
        return d;
    }

    function writeFbx(dir: string, name: string, sizeBytes: number, uuid: string, legacy = false): string {
        const p = path.join(dir, name);
        fs.writeFileSync(p, 'x');
        fs.truncateSync(p, sizeBytes);
        fs.writeFileSync(p + '.meta', JSON.stringify({ uuid, userData: legacy ? { legacyFbxImporter: true } : {} }), 'utf8');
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

    it('switch defaults to true after Wave 75 and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('fbxPreconvertThenDistribute')).toBe(true);
        expect(isSmallFbxPreconvertEnabled()).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxPreconvertThenDistribute')).toBe(false);
        }
        process.env[envKey] = '1';
        process.env[fastKey] = '0';
        refreshPerfSwitchCache();
        expect(isSmallFbxPreconvertEnabled()).toBe(false);
        process.env[fastKey] = '1';
        refreshPerfSwitchCache();
        expect(isSmallFbxPreconvertEnabled()).toBe(true);
        process.env[legacyKey] = '1';
        refreshPerfSwitchCache();
        expect(isSmallFbxPreconvertEnabled()).toBe(false);
    });

    it('getSmallFbxPreconvertConcurrency defaults to 8 and clamps 1..32', () => {
        expect(getSmallFbxPreconvertConcurrency(undefined)).toBe(8);
        expect(getSmallFbxPreconvertConcurrency('')).toBe(8);
        expect(getSmallFbxPreconvertConcurrency('bad')).toBe(8);
        expect(getSmallFbxPreconvertConcurrency('0')).toBe(8);
        expect(getSmallFbxPreconvertConcurrency('3')).toBe(3);
        expect(getSmallFbxPreconvertConcurrency('100')).toBe(32);
    });

    it('collectSmallFbxFiles selects only <4MB files sorted descending and skips >=4MB', () => {
        const dir = makeTmp();
        writeFbx(dir, 'big.fbx', MIN_EARLIEST_FBX_BYTES, 'u-big');
        writeFbx(dir, 'mid.fbx', 1024 * 1024, 'u-mid');
        writeFbx(dir, 'tiny.fbx', 100, 'u-tiny');
        const picked = collectSmallFbxFiles(dir, MIN_EARLIEST_FBX_BYTES);
        expect(picked.map(p => path.basename(p.file))).toEqual(['mid.fbx', 'tiny.fbx']);
        expect(picked[0].size).toBe(1024 * 1024);
    });

    it('startSmallFbxPreconvertIfEnabled preconverts small non-legacy fbx with bounded concurrency and resolves per-uuid promises', async () => {
        const target = makeTmp();
        const temp = makeTmp();
        writeFbx(target, 'giant.fbx', MIN_EARLIEST_FBX_BYTES + 10, 'u-giant');
        writeFbx(target, 'legacy.fbx', 1024, 'u-legacy', true);
        const expectedUuids = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
        const expectedFiles = expectedUuids.map((u, i) => writeFbx(target, `m${i}.fbx`, (i + 1) * 10000, u));

        let active = 0;
        let maxActive = 0;
        mockPreConvert.mockImplementation(async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise(r => setTimeout(r, 15));
            active--;
        });

        process.env[envKey] = '1';
        process.env[fastKey] = '1';
        process.env[concKey] = '2';
        refreshPerfSwitchCache();

        const db = fakeDb(target, temp);
        startSmallFbxPreconvertIfEnabled(db as never);
        const promises = expectedFiles.map(f => getSmallFbxPreconvertPromise(f));
        expect(promises.every(p => p instanceof Promise)).toBe(true);
        expect(getSmallFbxPreconvertPromise(path.join(target, 'giant.fbx'))).toBeUndefined();
        expect(getSmallFbxPreconvertPromise(path.join(target, 'legacy.fbx'))).toBeInstanceOf(Promise);

        await Promise.all(promises.map(p => p!));
        expect(maxActive).toBeLessThanOrEqual(2);
        expect(maxActive).toBe(2);
        expect(mockPreConvert).toHaveBeenCalledTimes(6);
        for (const call of mockPreConvert.mock.calls) {
            expect(call[1]).toBe(db);
        }
    });

    it('pipelines small FBX without releasing a blocked source or repeating the pre-start', async () => {
        process.env[pipelineKey] = '1';
        process.env[concKey] = '2';
        const dir = makeTmp();
        const slow = writeFbx(dir, 'slow.fbx', 300, 'slow');
        const fast = writeFbx(dir, 'fast.fbx', 200, 'fast');
        const legacy = writeFbx(dir, 'legacy.fbx', 100, 'legacy', true);
        const db = fakeDb(dir, makeTmp());
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const extra: typeof import('fs-extra') = jest.requireActual('fs-extra');
        const original = extra.readJson;
        jest.spyOn(extra, 'readJson').mockImplementationOnce(async () => {
            await gate;
            return original(slow + '.meta');
        });
        startSmallFbxPreconvertIfEnabled(db as never);
        startSmallFbxPreconvertIfEnabled(db as never);
        let slowReady = false;
        const done = getSmallFbxPreconvertPromise(slow)!.then(() => { slowReady = true; });
        try {
            await Promise.all([getSmallFbxPreconvertPromise(fast), getSmallFbxPreconvertPromise(legacy)]);
            expect(slowReady).toBe(false);
            expect(mockPreConvert.mock.calls.map(call => call[0].uuid)).toEqual(['fast']);
        } finally {
            release();
            await done;
        }
        expect(mockPreConvert.mock.calls.map(call => call[0].uuid)).toEqual(['fast', 'slow']);
    });

    it('isFbxMainOffloadActive disables nested offload only inside distributed import worker', () => {
        process.env[offloadKey] = '1';
        delete process.env[workerEnvKey];
        refreshPerfSwitchCache();
        expect(isFbxMainOffloadActive()).toBe(true);
        process.env[workerEnvKey] = '1';
        expect(isFbxMainOffloadActive()).toBe(false);
        delete process.env[workerEnvKey];
        expect(isFbxMainOffloadActive()).toBe(true);
        process.env[offloadKey] = '0';
        refreshPerfSwitchCache();
        expect(isFbxMainOffloadActive()).toBe(false);
    });

    it('handler awaits preconvert promise before pool.runJob for small fbx, keeps giant fbx local, and bypasses when off', async () => {
        const target = makeTmp();
        const temp = makeTmp();
        const smallPath = writeFbx(target, 'small.fbx', 50 * 1024, 'u-small');
        const giantPath = writeFbx(target, 'giant.fbx', MIN_EARLIEST_FBX_BYTES + 100, 'u-giant');

        let releasePre!: () => void;
        mockPreConvert.mockImplementation(() => new Promise<void>((r) => { releasePre = r; }));

        process.env[envKey] = '1';
        process.env[fastKey] = '1';
        process.env[concKey] = '4';
        refreshPerfSwitchCache();

        const bootDb = fakeDb(target, temp);
        startSmallFbxPreconvertIfEnabled(bootDb as never);
        const preP = getSmallFbxPreconvertPromise(smallPath);
        expect(preP).toBeInstanceOf(Promise);
        await new Promise(r => setTimeout(r, 10));
        expect(mockPreConvert).toHaveBeenCalledTimes(1);

        let handler: any = null;
        jest.spyOn(require('@cocos/asset-db'), 'setDistributedImportExecHandler').mockImplementation((h: unknown) => {
            handler = h;
        });
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'log').mockImplementation(() => {});

        startDistributedImport({ assetDBMap: { assets: fakeDb(target, temp) } });
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        poolInstance.runJob.mockResolvedValue({
            ok: true,
            dirty: true,
            root: { uuid: 'u-small', meta: { name: 'm', id: '0', uuid: 'u-small', subMetas: {} }, imported: true, invalid: false, versionCode: 1, init: true, action: 0, importError: null, children: [] },
            depCalls: [],
            events: [],
        });

        const db = fakeDb(target, temp);
        const delegatePromise = handler(db, fakeAsset(smallPath, 'u-small'), { name: 'fbx' }, true);
        await new Promise(r => setTimeout(r, 20));
        expect(poolInstance.runJob).not.toHaveBeenCalled();

        releasePre();
        const delegated = await delegatePromise;
        expect(delegated).toBe(true);
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);
        expect(poolInstance.runJob.mock.calls[0][0].importerName).toBe('fbx');

        const giantRes = await handler(db, fakeAsset(giantPath, 'u-giant'), { name: 'fbx' }, true);
        expect(giantRes).toBeUndefined();
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);

        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const offRes = await handler(db, fakeAsset(smallPath, 'u-small'), { name: 'fbx' }, true);
        expect(offRes).toBeUndefined();
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);
    });
});
