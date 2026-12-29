import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { startDistributedImport, stopDistributedImport, triggerDeferredLazyUuidIndex } from '../distributed/manager';
import { DistributedImportPool } from '../distributed/pool';

const mockPoolInstances: Array<{ start: jest.Mock; runJob: jest.Mock; dispose: jest.Mock; sendControlToAll: jest.Mock; requestTimings: jest.Mock }> = [];

jest.mock('../distributed/pool', () => ({
    DistributedImportPool: jest.fn().mockImplementation(() => {
        const inst = {
            start: jest.fn(),
            runJob: jest.fn(),
            dispose: jest.fn().mockResolvedValue(undefined),
            sendControlToAll: jest.fn(),
            requestTimings: jest.fn().mockResolvedValue(new Map()),
        };
        mockPoolInstances.push(inst);
        return inst;
    }),
}));

jest.mock('../../project', () => {
    const fsMod = require('fs');
    const osMod = require('os');
    const pathMod = require('path');
    const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'w114-lazy-gate-proj-'));
    return { __esModule: true, default: { path: dir } };
});

describe('lazyUuidIndexAfterPreStat deferred index gate', () => {
    const envKey = 'COCOS_PERF_LAZY_UUID_INDEX_AFTER_PRESTAT';
    const managedKeys = [
        envKey,
        'COCOS_PERF_FAST_DISTRIBUTED_IMPORT',
        'COCOS_PERF_DISTRIBUTED_IMPORT',
        'COCOS_PERF_WORKER_LAZY_DISK_PRESCAN',
        'COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_IO',
        'COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_CONCURRENCY',
        'COCOS_PERF_EARLY_WORKER_POOL_BOOTSTRAP',
        'COCOS_PERF_MACRO_PRECOMPUTED_FOR_WORKERS',
    ];
    let saved: Record<string, string | undefined> = {};
    let tmpDirs: string[] = [];

    const Project = require('../../project').default as { path: string };

    beforeEach(() => {
        saved = {};
        for (const k of managedKeys) {
            saved[k] = process.env[k];
            delete process.env[k];
        }
        process.env.COCOS_PERF_FAST_DISTRIBUTED_IMPORT = '1';
        process.env.COCOS_PERF_DISTRIBUTED_IMPORT = '0';
        process.env.COCOS_PERF_WORKER_LAZY_DISK_PRESCAN = '1';
        process.env.COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_IO = '0';
        process.env.COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_CONCURRENCY = '0';
        process.env.COCOS_PERF_EARLY_WORKER_POOL_BOOTSTRAP = '0';
        process.env.COCOS_PERF_MACRO_PRECOMPUTED_FOR_WORKERS = '0';
        refreshPerfSwitchCache();
        mockPoolInstances.length = 0;
        tmpDirs = [];
        jest.restoreAllMocks();
    });

    afterEach(async () => {
        await stopDistributedImport();
        for (const k of managedKeys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        refreshPerfSwitchCache();
        for (const d of tmpDirs) {
            try {
                fs.rmSync(d, { recursive: true, force: true });
            } catch (err) {
                console.warn('cleanup tmpDir failed:', (err as Error)?.message || err);
            }
        }
        try { fs.rmSync(Project.path, { recursive: true, force: true }); } catch (err) { console.warn('cleanup Project.path temp failed:', (err as Error)?.message || err); }
        jest.restoreAllMocks();
    });

    afterAll(() => {
        try { fs.rmSync(Project.path, { recursive: true, force: true }); } catch (err) { console.warn('afterAll cleanup failed:', (err as Error)?.message || err); }
    });

    function makeFixtureDb(): { db: any; expected: Record<string, string> } {
        const target = fs.mkdtempSync(path.join(os.tmpdir(), 'w114-lazy-gate-assets-'));
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'w114-lazy-gate-temp-'));
        tmpDirs.push(target, temp);
        fs.mkdirSync(path.join(target, 'sub'), { recursive: true });
        const expected: Record<string, string> = {};
        for (let i = 0; i < 6; i++) {
            const abs = i % 2 === 0 ? path.join(target, `tex${i}.png`) : path.join(target, 'sub', `tex${i}.png`);
            fs.writeFileSync(abs, 'x', 'utf8');
            const uuid = `u-w114-${i}`;
            fs.writeFileSync(abs + '.meta', JSON.stringify({ uuid }), 'utf8');
            expected[uuid] = abs.replace(/\\/g, '/');
        }
        const db = {
            options: { name: 'assets', target, library: path.join(temp, 'lib'), temp },
            dataManager: { dataMap: {} },
            dependencyManager: { add: jest.fn(), remove: jest.fn() },
            emit: jest.fn(),
        };
        return { db, expected };
    }

    function lastPool() {
        const inst = mockPoolInstances[mockPoolInstances.length - 1];
        expect(inst).toBeDefined();
        return inst;
    }

    function lazyIndexMessages(pool: { sendControlToAll: jest.Mock }): Array<{ type: string; path: string }> {
        return pool.sendControlToAll.mock.calls
            .map(c => c[0] as { type: string; path: string })
            .filter(m => m && m.type === 'lazy-uuid-index');
    }

    async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
        const t0 = Date.now();
        while (!cond()) {
            if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timed out');
            await new Promise(r => setTimeout(r, 15));
        }
    }

    it('defaults to false and honors case-insensitive falsy values with cache refresh', () => {
        expect(isPerfSwitchEnabled('lazyUuidIndexAfterPreStat')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('lazyUuidIndexAfterPreStat')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('lazyUuidIndexAfterPreStat')).toBe(true);
        for (const f of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = f;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('lazyUuidIndexAfterPreStat')).toBe(false);
        }
    });

    it('OFF builds and notifies index immediately without waiting for triggerDeferredLazyUuidIndex, and manual trigger is no-op', async () => {
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const { db, expected } = makeFixtureDb();

        startDistributedImport({ assetDBMap: { assets: db } });
        const pool = lastPool();
        await waitFor(() => lazyIndexMessages(pool).length >= 1);

        const msgs = lazyIndexMessages(pool);
        expect(msgs.length).toBe(1);
        expect(msgs[0].path.length).toBeGreaterThan(0);
        const written = JSON.parse(fs.readFileSync(msgs[0].path, 'utf8'));
        for (const [uuid, src] of Object.entries(expected)) {
            expect(written.dbs.assets[uuid]).toBe(src);
        }

        triggerDeferredLazyUuidIndex('manual-after-off');
        await new Promise(r => setTimeout(r, 40));
        expect(lazyIndexMessages(pool).length).toBe(1);

        await stopDistributedImport();
        expect(fs.existsSync(msgs[0].path)).toBe(false);
    });

    it('ON defers index build until triggerDeferredLazyUuidIndex fires once, then notifies workers and cleans up', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const { db, expected } = makeFixtureDb();
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        startDistributedImport({ assetDBMap: { assets: db } });
        const pool = lastPool();
        await new Promise(r => setTimeout(r, 60));

        expect(lazyIndexMessages(pool).length).toBe(0);

        triggerDeferredLazyUuidIndex('preStat:assets');
        await waitFor(() => lazyIndexMessages(pool).length >= 1);
        const msgs = lazyIndexMessages(pool);
        expect(msgs.length).toBe(1);
        const written = JSON.parse(fs.readFileSync(msgs[0].path, 'utf8'));
        for (const [uuid, src] of Object.entries(expected)) {
            expect(written.dbs.assets[uuid]).toBe(src);
        }
        const deferredLogs = logSpy.mock.calls.map(c => String(c[0])).filter(s => s.includes('[lazy-uuid-index] after-preStat deferred index ready'));
        expect(deferredLogs.length).toBe(1);
        expect(deferredLogs[0]).toContain('reason=preStat:assets');
        expect(deferredLogs[0]).toContain('triggerDelayMs=');

        triggerDeferredLazyUuidIndex('preStat:internal');
        await new Promise(r => setTimeout(r, 40));
        expect(lazyIndexMessages(pool).length).toBe(1);

        await stopDistributedImport();
        expect(fs.existsSync(msgs[0].path)).toBe(false);
    });

    it('ON flushes pending index build on stopDistributedImport even if preStat hook never fired (never hangs)', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const { db } = makeFixtureDb();

        startDistributedImport({ assetDBMap: { assets: db } });
        const pool = lastPool();
        await new Promise(r => setTimeout(r, 30));
        expect(lazyIndexMessages(pool).length).toBe(0);

        await stopDistributedImport();
        expect(lazyIndexMessages(pool).length).toBe(1);
        expect(lazyIndexMessages(pool)[0].path.length).toBeGreaterThan(0);
    });
});
