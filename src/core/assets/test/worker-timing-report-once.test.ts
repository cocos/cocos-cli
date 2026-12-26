import { EventEmitter } from 'node:events';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { DistributedImportPool } from '../distributed/pool';

describe('workerTimingReportOnce switch and one-shot timing collection', () => {
    const envKey = 'COCOS_PERF_WORKER_TIMING_REPORT_ONCE';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    it('defaults to false when env unset and caches value until refreshPerfSwitchCache', () => {
        expect(isPerfSwitchEnabled('workerTimingReportOnce')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('workerTimingReportOnce')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('workerTimingReportOnce')).toBe(true);
    });

    it('honors falsy values case-insensitively and truthy values', () => {
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'False', 'NO']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('workerTimingReportOnce')).toBe(false);
        }
        for (const truthy of ['1', 'true', 'TRUE', 'yes']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('workerTimingReportOnce')).toBe(true);
        }
    });

    it('requestTimings collects one-shot timing-report keyed by slot index regardless of switch state or reply order', async () => {
        const cp = require('child_process') as typeof import('child_process');
        const children: any[] = [];
        const forkSpy = jest.spyOn(cp, 'fork').mockImplementation(() => {
            const c: any = new EventEmitter();
            c.sent = [];
            c.send = jest.fn((msg: any, cb?: (err?: Error) => void) => {
                c.sent.push(msg);
                if (cb) cb();
            });
            c.kill = jest.fn(() => { c.emit('exit', 0); });
            children.push(c);
            return c;
        });

        for (const switchVal of ['0', '1']) {
            process.env[envKey] = switchVal;
            refreshPerfSwitchCache();
            children.length = 0;
            const pool = new DistributedImportPool(2, 1, 60_000);
            try {
                pool.start({ projectPath: '/tmp/p', dbs: [] } as any);
                for (const c of children) c.emit('message', { type: 'ready' });

                const pending = pool.requestTimings(1000);
                // Reply in reverse slot order; map keys must still be slot indices.
                children[1].emit('message', { type: 'timing-report', timing: { jobs: 7, execMs: 70, byImporter: {}, slowestExec: [] } });
                children[0].emit('message', { type: 'timing-report', timing: { jobs: 4, execMs: 40, byImporter: {}, slowestExec: [] } });
                const map = await pending;
                expect(map.size).toBe(2);
                expect(map.get(0)?.jobs).toBe(4);
                expect(map.get(1)?.jobs).toBe(7);
                expect(children.every(c => c.sent.some((m: any) => m.type === 'get-timing'))).toBe(true);
            } finally {
                await pool.dispose();
            }
        }
        expect(forkSpy).toHaveBeenCalled();
    });

    it('requestTimings warns via console.warn and resolves on timeout instead of hanging or swallowing errors silently', async () => {
        const cp = require('child_process') as typeof import('child_process');
        jest.spyOn(cp, 'fork').mockImplementation(() => {
            const c: any = new EventEmitter();
            c.sent = [];
            c.send = jest.fn(() => {});
            c.kill = jest.fn(() => { c.emit('exit', 0); });
            return c;
        });
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        const pool = new DistributedImportPool(1, 1, 60_000);
        try {
            pool.start({ projectPath: '/tmp/p', dbs: [] } as any);
            const map = await pool.requestTimings(30);
            expect(map.size).toBe(0);
            expect(warnSpy).toHaveBeenCalled();
            const msgs = warnSpy.mock.calls.map(args => String(args[0])).join('\n');
            expect(msgs).toContain('timing-report timed out');
        } finally {
            await pool.dispose();
        }
    });
});
