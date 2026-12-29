import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { DistributedImportPool, getPreImportDirectoryScheduleScore } from '../distributed/pool';
import { estimateDistributedJobMs } from '../distributed/estimate-job-ms';

describe('preImportDirectoryPriority switch and pool ordering', () => {
    const envKey = 'COCOS_PERF_PREIMPORT_DIRECTORY_PRIORITY';
    let saved: string | undefined;

    beforeEach(() => {
        saved = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[envKey];
        else process.env[envKey] = saved;
        refreshPerfSwitchCache();
    });

    it('defaults to false and honors env values with cache refresh', () => {
        expect(isPerfSwitchEnabled('preImportDirectoryPriority')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('preImportDirectoryPriority')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('preImportDirectoryPriority')).toBe(true);
        for (const f of ['0', 'false', 'OFF', 'no']) {
            process.env[envKey] = f;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('preImportDirectoryPriority')).toBe(false);
        }
    });

    it('directory schedule score is high constant above normal image/fbx scores', () => {
        const s = getPreImportDirectoryScheduleScore();
        expect(s).toBe(1_000_000);
        expect(s).toBeGreaterThan(estimateDistributedJobMs({ importerName: 'fbx', size: 1024 * 1024 }));
        expect(s).toBeGreaterThan(estimateDistributedJobMs({ importerName: 'image', size: 1024 * 1024 }));
    });

    it('boosted directory estimatedMs sorts to front of pool.queue while non-directory relative order is unchanged', () => {
        const pool = new DistributedImportPool(1, 1, 60000);
        const sent: string[] = [];
        const slot = { broken: false, active: new Map<number, unknown>() };
        (pool as unknown as { slots: unknown[] }).slots = [slot];
        (pool as unknown as { sendToSlot: (s: typeof slot, pending: { job: { id: number; importerName: string } }) => void }).sendToSlot = (s, pending) => {
            sent.push(pending.job.importerName);
            s.active.set(pending.job.id, pending);
        };

        const runJob = (id: number, importerName: string, estimatedMs: number) => {
            void pool.runJob({ id, importerName, estimatedMs, size: 0, source: '', dbName: 'assets', meta: {}, imported: false, invalid: false, versionCode: 1, init: false, action: 1, dirty: true } as never).catch(() => {});
        };

        runJob(1, 'image', 40);
        runJob(2, 'gltf', 50);
        expect(sent).toEqual(['image']);
        runJob(3, 'material', 8);
        runJob(4, 'image', 30);

        const queueBeforeBoost = (pool as unknown as { queue: Array<{ job: { id: number } }> }).queue.map((q) => q.job.id);
        expect(queueBeforeBoost).toEqual([2, 4, 3]);

        runJob(5, 'directory', estimateDistributedJobMs({ importerName: 'directory', size: 0 }));
        const queueWithNormalDir = (pool as unknown as { queue: Array<{ job: { id: number } }> }).queue.map((q) => q.job.id);
        expect(queueWithNormalDir).toEqual([2, 4, 3, 5]);

        runJob(6, 'directory', getPreImportDirectoryScheduleScore());
        const queueAfterBoost = (pool as unknown as { queue: Array<{ job: { id: number; importerName: string } }> }).queue.map((q) => q.job);
        expect(queueAfterBoost[0].id).toBe(6);
        expect(queueAfterBoost.slice(1).map((j) => j.id)).toEqual([2, 4, 3, 5]);
    });
});
