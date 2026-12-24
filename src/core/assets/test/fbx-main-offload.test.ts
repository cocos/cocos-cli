import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { Worker } from 'worker_threads';
import { EventEmitter } from 'events';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    FbxMainOffloadPool,
    isOffloadTransportError,
    __setFbxMainOffloadWorkerFactoryForTest,
    __resetSharedFbxMainOffloadPoolForTest,
    WorkerLike,
} from '../asset-handler/assets/utils/fbx-main-offload-pool';
import {
    getCachedLogicalCpuCount,
    __resetLogicalCpuCountCacheForTest,
} from '../asset-handler/assets/utils/fbx-parallel-stack-converter';

class FakeWorker implements WorkerLike {
    ee = new EventEmitter();
    sent: any[] = [];
    refCount = 0;
    unrefCount = 0;
    terminated = false;

    postMessage(msg: unknown): void {
        this.sent.push(msg);
    }
    on(event: 'message' | 'error' | 'exit', cb: (arg: unknown) => void): this {
        this.ee.on(event, cb);
        return this;
    }
    ref(): void { this.refCount++; }
    unref(): void { this.unrefCount++; }
    terminate(): Promise<number> {
        this.terminated = true;
        return Promise.resolve(0);
    }
    emitMsg(m: unknown): void { this.ee.emit('message', m); }
    emitErr(e: Error): void { this.ee.emit('error', e); }
}

describe('fbxMainOffload switch and worker offload pool', () => {
    const envKey = 'COCOS_PERF_FBX_MAIN_OFFLOAD';
    let savedEnv: string | undefined;
    let pools: FbxMainOffloadPool[] = [];

    beforeEach(() => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
        __setFbxMainOffloadWorkerFactoryForTest(null);
        __resetLogicalCpuCountCacheForTest();
    });

    afterEach(() => {
        __setFbxMainOffloadWorkerFactoryForTest(null);
        __resetSharedFbxMainOffloadPoolForTest();
        for (const p of pools) p.dispose();
        pools = [];
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        __resetLogicalCpuCountCacheForTest();
        jest.restoreAllMocks();
    });

    it('switch defaults to disabled initially and honors 0/false/off/no and 1', () => {
        delete process.env[envKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxMainOffload')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxMainOffload')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxMainOffload')).toBe(true);
    });

    it('caches os.cpus() logical count once and resets cleanly for test', () => {
        __resetLogicalCpuCountCacheForTest();
        const spy = jest.spyOn(require('os'), 'cpus');
        const a = getCachedLogicalCpuCount();
        const b = getCachedLogicalCpuCount();
        const c = getCachedLogicalCpuCount();
        expect(a).toBeGreaterThanOrEqual(1);
        expect(b).toBe(a);
        expect(c).toBe(a);
        expect(spy).toHaveBeenCalledTimes(1);
        __resetLogicalCpuCountCacheForTest();
        getCachedLogicalCpuCount();
        expect(spy).toHaveBeenCalledTimes(2);
    });

    it('offloads spawn jobs to least-busy worker, resolves results, and manages ref/unref lifecycle', async () => {
        const workers: FakeWorker[] = [];
        const pool = new FbxMainOffloadPool(2, () => {
            const w = new FakeWorker();
            workers.push(w);
            return w;
        });
        pools.push(pool);

        const p1 = pool.spawnInWorker('C:/tools/FBX.exe', ['a.fbx'], 'C:/tmp/w1', true);
        expect(workers.length).toBe(1);
        const unrefAfterDispatchW0 = workers[0].unrefCount;
        expect(workers[0].refCount).toBeGreaterThanOrEqual(1);
        expect(workers[0].sent.length).toBe(1);
        expect(workers[0].sent[0].type).toBe('spawn');
        expect(workers[0].sent[0].highPriority).toBe(true);

        // Second job should go to idle worker 1 (created lazily on pickSlot second slot)
        const p2 = pool.spawnInWorker('C:/tools/FBX.exe', ['b.fbx'], 'C:/tmp/w2', false);
        expect(workers.length).toBe(2);
        expect(workers[1].sent.length).toBe(1);

        // Respond on worker 1 first
        workers[1].emitMsg({ type: 'spawn-result', id: workers[1].sent[0].id, code: 0, output: 'ok2', errOutput: '' });
        const r2 = await p2;
        expect(r2).toEqual({ code: 0, output: 'ok2', errOutput: '' });
        expect(workers[1].unrefCount).toBeGreaterThan(1);

        workers[0].emitMsg({ type: 'spawn-result', id: workers[0].sent[0].id, code: 1, output: '', errOutput: 'err1' });
        const r1 = await p1;
        expect(r1).toEqual({ code: 1, output: '', errOutput: 'err1' });
        expect(workers[0].unrefCount).toBeGreaterThan(unrefAfterDispatchW0);
    });

    it('distinguishes child spawn-error (non-transport rejection) from transport failures (worker crash / timeout)', async () => {
        const settle = <T,>(p: Promise<T>) => p.then(v => ({ ok: true as const, v }), e => ({ ok: false as const, e }));
        const workers: FakeWorker[] = [];
        const pool = new FbxMainOffloadPool(1, () => {
            const w = new FakeWorker();
            workers.push(w);
            return w;
        });
        pools.push(pool);

        const ps = settle(pool.spawnInWorker('C:/missing.exe', [], 'C:/tmp', false));
        expect(workers[0].sent.length).toBe(1);
        workers[0].emitMsg({ type: 'spawn-error', id: workers[0].sent[0].id, errorMessage: 'spawn ENOENT' });
        const rs = await ps;
        expect(rs.ok).toBe(false);
        if (!rs.ok) {
            expect(isOffloadTransportError(rs.e)).toBe(false);
            expect((rs.e as Error).message).toBe('spawn ENOENT');
        }

        const pw = settle(pool.parallelFbxInWorker({ tool: 't', commonArgs: [], source: 's', outputDir: 'o' }));
        workers[0].emitErr(new Error('worker crashed'));
        const rw = await pw;
        expect(!rw.ok && isOffloadTransportError(rw.e)).toBe(true);

        // Timeout -> sends cancel and rejects with transport error (handler attached synchronously at creation)
        const pt = settle(pool.spawnInWorker('C:/slow.exe', [], 'C:/tmp', false, 30));
        const rt = await pt;
        expect(!rt.ok && isOffloadTransportError(rt.e)).toBe(true);
        expect(workers.some(w => w.sent.some(m => m.type === 'cancel'))).toBe(true);
    });

    it('returns parallel conversion result object unchanged via worker protocol', async () => {
        const workers: FakeWorker[] = [];
        const pool = new FbxMainOffloadPool(2, () => {
            const w = new FakeWorker();
            workers.push(w);
            return w;
        });
        pools.push(pool);
        const p = pool.parallelFbxInWorker({ tool: 't.exe', commonArgs: ['--x'], source: 's.fbx', outputDir: 'o' });
        // Picks slot 0 (both idle)
        expect(workers.length).toBe(1);
        expect(workers[0].sent[0].type).toBe('parallel-fbx');
        const expected = { ok: true, groups: 8, stackCount: 66, totalMs: 3020 };
        workers[0].emitMsg({ type: 'parallel-result', id: workers[0].sent[0].id, result: expected });
        await expect(p).resolves.toEqual(expected);
    });

    it('end-to-end with real worker_threads and compiled dist worker entry passes stdout/stderr/exit code faithfully', async () => {
        const entry = path.resolve(process.cwd(), 'dist/core/assets/asset-handler/assets/utils/fbx-main-offload-worker-entry.js');
        expect(fs.existsSync(entry)).toBe(true);
        const pool = new FbxMainOffloadPool(1, () => new Worker(entry) as unknown as WorkerLike);
        pools.push(pool);

        const r0 = await pool.spawnInWorker(process.execPath, ['-e', 'process.stdout.write("hello-stdout"); process.stderr.write("hello-stderr"); process.exit(0);'], os.tmpdir(), true, 20000);
        expect(r0.code).toBe(0);
        expect(r0.output).toBe('hello-stdout');
        expect(r0.errOutput).toContain('hello-stderr');

        const r1 = await pool.spawnInWorker(process.execPath, ['-e', 'process.exit(1);'], os.tmpdir(), true, 20000);
        expect(r1.code).toBe(1);
        pool.dispose();
    });
});
