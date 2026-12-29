import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Asset, VirtualAsset } from '@cocos/asset-db';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { Project } from '../../project/script';
import { ConfigurationManager } from '../../configuration/script/manager';
import {
    getFastDistributedPoolConcurrency,
    getFastDistributedWorkerCount,
    isImporterExcludedFromDistributed,
    startDistributedImport,
    stopDistributedImport,
} from '../distributed/manager';
import { DistributedImportPool } from '../distributed/pool';
import { estimateDistributedJobMs } from '../distributed/estimate-job-ms';

jest.mock('../distributed/pool', () => ({
    DistributedImportPool: jest.fn().mockImplementation(() => ({
        start: jest.fn(),
        runJob: jest.fn(),
        dispose: jest.fn().mockResolvedValue(undefined),
    })),
}));
jest.mock('../../project', () => ({ __esModule: true, default: { path: '/tmp/proj' } }));

describe('fastDistributedImport switch, worker sizing, read-only boot and routing', () => {
    const envKey = 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT';
    let savedFast: string | undefined;
    let savedLegacy: string | undefined;
    let tmpDirs: string[] = [];

    beforeEach(() => {
        savedFast = process.env[envKey];
        savedLegacy = process.env.COCOS_PERF_DISTRIBUTED_IMPORT;
        delete process.env[envKey];
        delete process.env.COCOS_PERF_DISTRIBUTED_IMPORT;
        refreshPerfSwitchCache();
    });

    afterEach(async () => {
        await stopDistributedImport();
        if (savedFast === undefined) delete process.env[envKey];
        else process.env[envKey] = savedFast;
        if (savedLegacy === undefined) delete process.env.COCOS_PERF_DISTRIBUTED_IMPORT;
        else process.env.COCOS_PERF_DISTRIBUTED_IMPORT = savedLegacy;
        refreshPerfSwitchCache();
        for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
        tmpDirs = [];
        jest.restoreAllMocks();
    });

    function mkTmp(): string {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-dist-test-'));
        tmpDirs.push(d);
        return d;
    }

    function fakeDb() {
        return {
            options: { name: 'assets', target: '/tmp/proj/assets', library: '/tmp/lib', temp: '/tmp/temp' },
            dataManager: { dataMap: {} as Record<string, Record<string, unknown>> },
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

    it('switch defaults to enabled after Wave 72 and honors 0/false/off/no', () => {
        expect(isPerfSwitchEnabled('fastDistributedImport')).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fastDistributedImport')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fastDistributedImport')).toBe(true);
    });

    it('worker count scales up to 8 on large core counts and importer exclusions keep fbx on main only in fast mode', () => {
        expect(getFastDistributedWorkerCount(32)).toBe(8);
        expect(getFastDistributedWorkerCount(16)).toBe(8);
        expect(getFastDistributedWorkerCount(8)).toBe(4);
        expect(getFastDistributedWorkerCount(4)).toBe(2);
        expect(getFastDistributedWorkerCount(2)).toBe(1);
        expect(getFastDistributedWorkerCount(1)).toBe(1);

        expect(getFastDistributedPoolConcurrency(undefined)).toBe(1);
        expect(getFastDistributedPoolConcurrency('')).toBe(1);
        expect(getFastDistributedPoolConcurrency('1')).toBe(1);
        expect(getFastDistributedPoolConcurrency('3')).toBe(3);
        expect(getFastDistributedPoolConcurrency('9')).toBe(4);
        expect(getFastDistributedPoolConcurrency('0')).toBe(1);
        expect(getFastDistributedPoolConcurrency('abc')).toBe(1);

        expect(isImporterExcludedFromDistributed('fbx', true)).toBe(true);
        expect(isImporterExcludedFromDistributed('fbx', false)).toBe(false);
        for (const alwaysSkip of ['javascript', 'typescript', 'effect', 'effect-header']) {
            expect(isImporterExcludedFromDistributed(alwaysSkip, true)).toBe(true);
            expect(isImporterExcludedFromDistributed(alwaysSkip, false)).toBe(true);
        }
        for (const workerOk of ['material', 'image', 'texture', 'gltf', 'prefab', 'scene']) {
            expect(isImporterExcludedFromDistributed(workerOk, true)).toBe(false);
        }
    });

    it('fast mode starts pull-based pool with readOnlyBoot, 1-in-flight slots, 60s timeout and delegates fbx roots', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        let handler: any = null;
        const spy = jest.spyOn(require('@cocos/asset-db'), 'setDistributedImportExecHandler').mockImplementation((h: unknown) => {
            handler = h;
        });
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        startDistributedImport({ assetDBMap: { assets: fakeDb() } });
        expect(handler).toBeTruthy();
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        const expectedWorkers = getFastDistributedWorkerCount(os.cpus().length);
        expect(MockPool).toHaveBeenCalledWith(expectedWorkers, 1, 60_000);
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        expect(poolInstance.start).toHaveBeenCalledTimes(1);
        const payload = poolInstance.start.mock.calls[0][0];
        expect(payload.readOnlyBoot).toBe(true);
        expect(payload.poolConcurrency).toBe(1);
        expect(payload.sharpConcurrency).toBe(Math.max(1, Math.min(8, Math.floor(os.cpus().length / expectedWorkers))));

        const rootResult = {
            uuid: 'u1', meta: { name: 'a', id: '0', uuid: 'u1', subMetas: {}, imported: true },
            imported: true, invalid: false, versionCode: 1, init: false, action: 0, importError: null, dataEntry: undefined, children: [],
        };
        poolInstance.runJob.mockResolvedValue({ ok: true, dirty: true, root: rootResult, depCalls: [], events: [] });

        const db = fakeDb();
        const a = fakeAsset({ name: 'a', id: '0', uuid: 'u1', subMetas: {} });
        (a as unknown as { _source: string })._source = path.join(os.tmpdir(), 'nonexistent-mat-for-unit-test.mtl');
        a.action = 0;

        // fbx stays on main process (async native overlap + earliest/parallel preconvert) in fast mode
        const fbxRes = await handler(db, a, { name: 'fbx' }, true);
        expect(fbxRes).toBeUndefined();
        expect(poolInstance.runJob).not.toHaveBeenCalled();

        // material is delegated to pool
        const matRes = await handler(db, a, { name: 'material' }, true);
        expect(matRes).toBe(true);
        expect(poolInstance.runJob).toHaveBeenCalledTimes(1);

        // pool failure warns and falls back (returns undefined)
        poolInstance.runJob.mockRejectedValueOnce(new Error('simulated pool failure'));
        const failRes = await handler(db, a, { name: 'material' }, true);
        expect(failRes).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('simulated pool failure'));

        await stopDistributedImport();
        expect(spy).toHaveBeenLastCalledWith(null);
    });

    it('legacy distributedImport mode is unchanged when fast switch is off (fbx allowed, readOnlyBoot false)', async () => {
        process.env[envKey] = '0';
        process.env.COCOS_PERF_DISTRIBUTED_IMPORT = '1';
        refreshPerfSwitchCache();
        let handler: any = null;
        jest.spyOn(require('@cocos/asset-db'), 'setDistributedImportExecHandler').mockImplementation((h: unknown) => {
            handler = h;
        });
        startDistributedImport({ assetDBMap: { assets: fakeDb() } });
        const MockPool = DistributedImportPool as unknown as jest.Mock;
        expect(MockPool).toHaveBeenCalledWith(expect.any(Number), 4, undefined);
        const poolInstance = MockPool.mock.results[MockPool.mock.results.length - 1].value;
        expect(poolInstance.start.mock.calls[0][0].readOnlyBoot).toBe(false);
        expect(isImporterExcludedFromDistributed('fbx', false)).toBe(false);
        expect(handler).toBeTruthy();
        await stopDistributedImport();
    });

    it('Project.open readOnly loads info into memory without rewriting package.json', async () => {
        const dir = mkTmp();
        const pkgPath = path.join(dir, 'package.json');
        const pkgRaw = JSON.stringify({ name: 'ro-proj', type: '3d', version: '1.2.3', creator: { version: '4.0.0' } }, null, 2);
        fs.writeFileSync(pkgPath, pkgRaw, 'utf8');
        const beforeStat = fs.statSync(pkgPath);

        const p = new Project();
        const ok = await p.open(dir, { readOnly: true });
        expect(ok).toBe(true);
        expect(p.getInfo('name')).toBe('ro-proj');
        expect(p.getInfo('version')).toBe('1.2.3');
        expect(fs.readFileSync(pkgPath, 'utf8')).toBe(pkgRaw);
        expect(fs.statSync(pkgPath).mtimeMs).toBe(beforeStat.mtimeMs);

        // Default open still performs normal in-memory + persist flow without error
        const p2 = new Project();
        const ok2 = await p2.open(dir);
        expect(ok2).toBe(true);
        expect(p2.getInfo('name')).toBe('ro-proj');
        expect(() => JSON.parse(fs.readFileSync(pkgPath, 'utf8'))).not.toThrow();
    });

    it('ConfigurationManager.initialize readOnly skips schema copy, migration and legacy relocation writes', async () => {
        const dir = mkTmp();
        fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true });
        const cfgPath = path.join(dir, 'settings', 'cocos.config.json');
        const cfgRaw = JSON.stringify({ version: '1.0.0', customMod: { enabled: true, ratio: 2 } });
        fs.writeFileSync(cfgPath, cfgRaw, 'utf8');
        const legacyPath = path.join(dir, 'cocos.config.json');
        const legacyRaw = JSON.stringify({ legacyMod: { old: true } });
        fs.writeFileSync(legacyPath, legacyRaw, 'utf8');

        const mgr = new ConfigurationManager();
        await mgr.initialize(dir, { readOnly: true });
        expect(fs.existsSync(path.join(dir, 'temp', 'cocos.config.schema.json'))).toBe(false);
        expect(fs.existsSync(legacyPath)).toBe(true);
        expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyRaw);
        expect(fs.readFileSync(cfgPath, 'utf8')).toBe(cfgRaw);
        expect((mgr as unknown as { projectConfig: Record<string, unknown> }).projectConfig.customMod).toEqual({ enabled: true, ratio: 2 });
    });

    it('real DistributedImportPool with maxInFlightPerWorker=1 dispatches only to idle workers on result', async () => {
        const EventEmitter = require('events').EventEmitter;
        const cp = require('child_process');
        const { DistributedImportPool: RealPool } = jest.requireActual('../distributed/pool');
        const children: any[] = [];
        const forkSpy = jest.spyOn(cp, 'fork').mockImplementation(() => {
            const c: any = new EventEmitter();
            c.sent = [];
            c.send = jest.fn((msg: any, cb?: (err?: Error) => void) => { c.sent.push(msg); if (cb) cb(); });
            c.kill = jest.fn(() => { c.emit('exit', 0); });
            children.push(c);
            return c;
        });

        const pool = new RealPool(2, 1, 60_000);
        pool.start({ projectPath: '/tmp/p', dbs: [] } as any);
        expect(children.length).toBe(2);
        // Simulate both workers ready
        for (const c of children) c.emit('message', { type: 'ready' });
        await new Promise(r => setTimeout(r, 5));

        const jobIds = [11, 12, 13, 14, 15, 16];
        const promises = jobIds.map(id => pool.runJob({ id, size: 100 - id } as any));
        await new Promise(r => setTimeout(r, 5));

        const countJobSends = (c: any) => c.sent.filter((m: any) => m.type === 'job').length;
        // Initially each idle worker receives exactly 1 job; no extra jobs pushed to busy workers
        expect(countJobSends(children[0])).toBe(1);
        expect(countJobSends(children[1])).toBe(1);

        // Only worker 0 finishes its job -> only worker 0 gets a new job; worker 1 stays at 1 in-flight
        const firstC0Id = children[0].sent.find((m: any) => m.type === 'job').job.id;
        children[0].emit('message', { type: 'result', id: firstC0Id, result: { ok: true } });
        await new Promise(r => setTimeout(r, 5));
        expect(countJobSends(children[0])).toBe(2);
        expect(countJobSends(children[1])).toBe(1);

        // Worker 1 finishes -> worker 1 gets next job
        const firstC1Id = children[1].sent.find((m: any) => m.type === 'job').job.id;
        children[1].emit('message', { type: 'result', id: firstC1Id, result: { ok: true } });
        await new Promise(r => setTimeout(r, 5));
        expect(countJobSends(children[1])).toBe(2);

        // Drain remaining queued jobs by completing in-flight ones
        for (let step = 0; step < 6; step++) {
            for (const c of children) {
                const inflightIds = c.sent.filter((m: any) => m.type === 'job').map((m: any) => m.job.id);
                // Emit results for all sent ids that haven't been answered yet is safe (pool ignores unknown active id)
                for (const jid of inflightIds) {
                    // Only emit the currently active ones to advance pump cleanly:
                }
            }
            // Respond to currently active jobs via runJob's pending promises not needed for assert; dispose rejects leftovers
            break;
        }
        await pool.dispose();
        expect(children[0].kill).toHaveBeenCalled();
        forkSpy.mockRestore();
        await Promise.allSettled(promises);
    });

    it('estimateDistributedJobMs orders heavy FBX/HDR/large image ahead of simple tasks and handles bad sizes', () => {
        const giantFbx = estimateDistributedJobMs({ importerName: 'fbx', size: 40 * 1024 * 1024, source: 'a.fbx' });
        const hdr = estimateDistributedJobMs({ importerName: 'image', size: 4 * 1024 * 1024, source: 'sky.HDR' });
        const bigPng = estimateDistributedJobMs({ importerName: 'image', size: 4 * 1024 * 1024, source: 'big.png' });
        const smallFbx = estimateDistributedJobMs({ importerName: 'fbx', size: 200 * 1024, source: 'small.fbx' });
        const mat = estimateDistributedJobMs({ importerName: 'material', size: 4 * 1024, source: 'a.mtl' });
        const dir = estimateDistributedJobMs({ importerName: 'directory', size: 0, source: 'dir' });
        expect(giantFbx).toBeGreaterThan(hdr);
        expect(hdr).toBeGreaterThan(bigPng);
        expect(bigPng).toBeGreaterThan(mat);
        expect(mat).toBeGreaterThan(dir);
        expect(smallFbx).toBeGreaterThan(mat);
        expect(estimateDistributedJobMs({ importerName: 'image', size: -100, source: 'x.png' })).toBeGreaterThan(0);
        expect(estimateDistributedJobMs({ importerName: 'image', size: NaN, source: 'x.png' })).toBeGreaterThan(0);
    });

    it('real pool LPT: never queues >1 on busy worker and dispatches longest estimatedMs first with FIFO ties', async () => {
        const EventEmitter = require('events').EventEmitter;
        const cp = require('child_process');
        const { DistributedImportPool: RealPool } = jest.requireActual('../distributed/pool');
        const children: any[] = [];
        const forkSpy = jest.spyOn(cp, 'fork').mockImplementation(() => {
            const c: any = new EventEmitter();
            c.sent = [];
            c.send = jest.fn((msg: any, cb?: (err?: Error) => void) => { c.sent.push(msg); if (cb) cb(); });
            c.kill = jest.fn(() => { c.emit('exit', 0); });
            children.push(c);
            return c;
        });

        const pool = new RealPool(1, 1, 60_000);
        pool.start({ projectPath: '/tmp/p', dbs: [] } as any);
        children[0].emit('message', { type: 'ready' });
        await new Promise(r => setTimeout(r, 5));

        const sentJobIds = () => children[0].sent.filter((m: any) => m.type === 'job').map((m: any) => m.job.id);
        const finishLastSent = async () => {
            const ids = sentJobIds();
            children[0].emit('message', { type: 'result', id: ids[ids.length - 1], result: { ok: true } });
            await new Promise(r => setTimeout(r, 5));
        };

        const pBlocker = pool.runJob({ id: 100, size: 10, estimatedMs: 10 } as any);
        await new Promise(r => setTimeout(r, 5));
        const p1 = pool.runJob({ id: 1, size: 100000, estimatedMs: 10 } as any);
        const p2 = pool.runJob({ id: 2, size: 10, estimatedMs: 2000 } as any);
        const p3 = pool.runJob({ id: 3, size: 500, estimatedMs: 500 } as any);
        const p4 = pool.runJob({ id: 4, size: 500, estimatedMs: 500 } as any);
        await new Promise(r => setTimeout(r, 5));

        expect(sentJobIds()).toEqual([100]);
        await finishLastSent();
        expect(sentJobIds()).toEqual([100, 2]);
        await finishLastSent();
        expect(sentJobIds()).toEqual([100, 2, 3]);
        await finishLastSent();
        expect(sentJobIds()).toEqual([100, 2, 3, 4]);
        await finishLastSent();
        expect(sentJobIds()).toEqual([100, 2, 3, 4, 1]);
        children[0].emit('message', { type: 'result', id: 1, result: { ok: true } });

        await Promise.all([pBlocker, p1, p2, p3, p4]);
        await pool.dispose();
        forkSpy.mockRestore();
    });
});
