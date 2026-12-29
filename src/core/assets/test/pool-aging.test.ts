import { EventEmitter } from 'events';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { computeAgingScore, DEFAULT_POOL_AGING_FACTOR, getPoolAgingFactor, pickAgingQueueIndex } from '../distributed/pool-aging';

describe('poolAging switch, aging math and real pool dispatch behavior', () => {
    const envKey = 'COCOS_PERF_POOL_AGING';
    const factorKey = 'COCOS_PERF_POOL_AGING_FACTOR';
    let savedEnv: string | undefined;
    let savedFactor: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        savedFactor = process.env[envKey.replace('POOL_AGING', 'POOL_AGING_FACTOR')];
        delete process.env[envKey];
        delete process.env[factorKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        if (savedFactor === undefined) delete process.env[factorKey];
        else process.env[factorKey] = savedFactor;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('switch defaults to false before A/B and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('poolAging')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('poolAging')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('poolAging')).toBe(true);
    });

    it('getPoolAgingFactor and computeAgingScore handle defaults and bounds deterministically', () => {
        expect(DEFAULT_POOL_AGING_FACTOR).toBe(0.2);
        expect(getPoolAgingFactor(undefined)).toBe(0.2);
        expect(getPoolAgingFactor('')).toBe(0.2);
        expect(getPoolAgingFactor('bad')).toBe(0.2);
        expect(getPoolAgingFactor('-1')).toBe(0.2);
        expect(getPoolAgingFactor('0')).toBe(0);
        expect(getPoolAgingFactor('0.5')).toBe(0.5);
        expect(getPoolAgingFactor('50')).toBe(10);
        expect(computeAgingScore(3, 1000, 0.2)).toBeCloseTo(203, 6);
        expect(computeAgingScore(3, -50, 0.2)).toBe(3);
        expect(computeAgingScore(3, Number.NaN, 0.2)).toBe(3);
    });

    it('pickAgingQueueIndex prefers LPT on fresh items and promotes aged small items without starving FIFO ties', () => {
        const now = 10_000;
        const items = [
            { job: { estimatedMs: 3, size: 10 }, enqueuedAt: now - 2000, seq: 1 },
            { job: { estimatedMs: 50, size: 10 }, enqueuedAt: now - 5, seq: 2 },
            { job: { estimatedMs: 50, size: 10 }, enqueuedAt: now - 10, seq: 3 },
        ];
        const agedPick = pickAgingQueueIndex(items, now, 0.2);
        expect(agedPick).toBe(0);
        const freshPick = pickAgingQueueIndex(items, now, 0);
        expect(freshPick).toBe(1);
        const diffScorePick = pickAgingQueueIndex([{ job: { estimatedMs: 50, size: 10 }, enqueuedAt: now, seq: 1 }, { job: { estimatedMs: 80, size: 10 }, enqueuedAt: now, seq: 2 }], now, 0);
        expect(diffScorePick).toBe(1);
        expect(pickAgingQueueIndex([], now, 0.2)).toBe(-1);
    });

    function setupFakePool(maxInFlight = 1) {
        const cp = require('child_process');
        const children: any[] = [];
        jest.spyOn(cp, 'fork').mockImplementation(() => {
            const c: any = new EventEmitter();
            c.sent = [];
            c.send = jest.fn((msg: any, cb?: (err?: Error) => void) => { c.sent.push(msg); if (cb) cb(); });
            c.kill = jest.fn(() => { c.emit('exit', 0); });
            children.push(c);
            return c;
        });
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { DistributedImportPool: RealPool } = jest.requireActual('../distributed/pool');
        const pool = new RealPool(1, maxInFlight, 60_000);
        pool.start({ projectPath: '/tmp/p', dbs: [] } as any);
        children[0].emit('message', { type: 'ready' });
        return { pool, children };
    }

    function sentJobIds(child: any): number[] {
        return child.sent.filter((m: any) => m.type === 'job').map((m: any) => m.job.id);
    }

    it('when poolAging=1, aged small job overtakes a later-arriving higher-score job, and logs [pool-aging]', async () => {
        process.env[envKey] = '1';
        process.env[factorKey] = '1';
        refreshPerfSwitchCache();
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const { pool, children } = setupFakePool(1);

        const smallP = pool.runJob({ id: 1, size: 1, estimatedMs: 2 } as any);
        await new Promise(r => setTimeout(r, 5));
        expect(sentJobIds(children[0])).toEqual([1]);

        const agedSmallP = pool.runJob({ id: 2, size: 1, estimatedMs: 30 } as any);
        await new Promise(r => setTimeout(r, 600));
        const freshBigP = pool.runJob({ id: 3, size: 1, estimatedMs: 100 } as any);
        await new Promise(r => setTimeout(r, 10));

        children[0].emit('message', { type: 'result', id: 1, result: { ok: true } });
        await new Promise(r => setTimeout(r, 10));
        expect(sentJobIds(children[0])).toEqual([1, 2]);

        children[0].emit('message', { type: 'result', id: 2, result: { ok: true } });
        await new Promise(r => setTimeout(r, 10));
        expect(sentJobIds(children[0])).toEqual([1, 2, 3]);

        children[0].emit('message', { type: 'result', id: 3, result: { ok: true } });
        await Promise.all([smallP, agedSmallP, freshBigP]);

        await pool.dispose();
        const agingLogs = logSpy.mock.calls.map(c => String(c[0])).filter(s => s.startsWith('[pool-aging] '));
        expect(agingLogs.length).toBe(1);
        const parsed = JSON.parse(agingLogs[0].slice('[pool-aging] '.length));
        expect(parsed.dispatched).toBe(3);
        expect(typeof parsed.maxWaitMs).toBe('number');
        expect(parsed.maxWaitMs).toBeGreaterThan(400);
    });

    it('when poolAging=0 (off), preserves static LPT order (fresh big beats older small) and emits no [pool-aging] log', async () => {
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const { pool, children } = setupFakePool(1);

        const p1 = pool.runJob({ id: 11, size: 1, estimatedMs: 2 } as any);
        await new Promise(r => setTimeout(r, 5));
        const p2 = pool.runJob({ id: 12, size: 1, estimatedMs: 30 } as any);
        await new Promise(r => setTimeout(r, 600));
        const p3 = pool.runJob({ id: 13, size: 1, estimatedMs: 100 } as any);
        await new Promise(r => setTimeout(r, 10));

        children[0].emit('message', { type: 'result', id: 11, result: { ok: true } });
        await new Promise(r => setTimeout(r, 5));
        children[0].emit('message', { type: 'result', id: 13, result: { ok: true } });
        await new Promise(r => setTimeout(r, 5));
        children[0].emit('message', { type: 'result', id: 12, result: { ok: true } });
        await Promise.all([p1, p2, p3]);

        expect(sentJobIds(children[0])).toEqual([11, 13, 12]);
        await pool.dispose();
        expect(logSpy.mock.calls.some(c => String(c[0]).startsWith('[pool-aging] '))).toBe(false);
    });
});
