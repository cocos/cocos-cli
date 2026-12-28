import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    AddFilesLptAdmissionBuffer,
    createHdrFbxAdmissionScore,
    computeAddFilesLptScore,
    sortScoredLptEntries,
} from '../distributed/add-files-lpt';

describe('HDR admission alongside the largest FBX', () => {
    function replay(files: string[]): string[] {
        const admitted: string[] = [];
        const target = { addTask: (task: unknown) => admitted.push((task as { source: string }).source) };
        const buffer = new AddFilesLptAdmissionBuffer(target, createHdrFbxAdmissionScore());
        const tasks = files.map(source => ({ source, task: -1 }));
        buffer.install();
        for (const task of tasks) target.addTask(task);
        buffer.flushAndRestore();
        expect(tasks.map(task => admitted[task.task - 1])).toEqual(files);
        return admitted;
    }

    it('preserves the prefix, all FBX ordering and the remaining tasks', () => {
        const files = ['dir', 'a.chunk', 'a.effect', 'big.FBX', 'mid.fbx', 'tex.png', 'first.HDR', 'small.fbx', 'second.hdr'];
        expect(replay(files)).toEqual(['dir', 'a.chunk', 'a.effect', 'big.FBX', 'first.HDR', 'mid.fbx', 'tex.png', 'small.fbx', 'second.hdr']);
    });

    it('leaves batches without both asset types in their original order', () => {
        for (const files of [['a.png', 'a.hdr'], ['a.fbx', 'b.fbx', 'a.hdr.meta'], ['a.fbx.meta', 'a.png', 'b.hdr']]) {
            expect(replay(files)).toEqual(files);
        }
    });
});

describe('addFilesLptAdmission (Wave 107)', () => {
    const envKey = 'COCOS_PERF_ADD_FILES_LPT_ADMISSION';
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
    });

    it('defaults to disabled before default-on decision and honors 0/false/off/no and 1 after cache refresh', () => {
        expect(isPerfSwitchEnabled('addFilesLptAdmission')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('addFilesLptAdmission')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('addFilesLptAdmission')).toBe(true);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[envKey] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('addFilesLptAdmission')).toBe(false);
        }
    });

    it('sortScoredLptEntries sorts descending score with FIFO tie break and does not mutate input', () => {
        const input = [
            { task: 'a', order: 0, score: 10 },
            { task: 'b', order: 1, score: 40 },
            { task: 'c', order: 2, score: 10 },
            { task: 'd', order: 3, score: NaN },
            { task: 'e', order: 4, score: 1500 },
        ];
        const sorted = sortScoredLptEntries(input);
        expect(sorted.map(s => s.task)).toEqual(['e', 'b', 'a', 'c', 'd']);
        expect(input.map(s => s.task)).toEqual(['a', 'b', 'c', 'd', 'e']);
        expect(sorted[3].score).toBe(10);
        expect(sorted[4].score).toBe(0);
    });

    it('computeAddFilesLptScore uses default vs calibrated weights consistently with estimate-job-ms', () => {
        const hdr = { source: 'D:/proj/a/sky.hdr', meta: { importer: 'image' } };
        const mat = { source: 'D:/proj/a/m.mtl', meta: { importer: 'material' } };
        expect(computeAddFilesLptScore(hdr, 4 * 1024 * 1024, false)).toBeGreaterThan(1500);
        expect(computeAddFilesLptScore(hdr, 4 * 1024 * 1024, true)).toBeGreaterThan(2000);
        expect(computeAddFilesLptScore(mat, 1024, false)).toBeGreaterThan(8);
        expect(computeAddFilesLptScore(mat, 1024, true)).toBe(4);
        expect(computeAddFilesLptScore({}, NaN, false)).toBe(10);
    });

    it('buffers all addTask calls between install and flush, restores original method and assigns real IDs in LPT order', () => {
        const admitted: string[] = [];
        let nextId = 0;
        const target = {
            addTask: (obj: unknown): number => {
                const id = ++nextId;
                admitted.push((obj as { name: string }).name);
                return id;
            },
        };
        const originalFn = target.addTask;
        target.addTask({ name: 'preImportTask' });
        expect(admitted).toEqual(['preImportTask']);

        const buf = new AddFilesLptAdmissionBuffer(target, (t) => (t as { score: number }).score);
        buf.install();
        expect(buf.isBuffering()).toBe(true);
        expect(target.addTask).not.toBe(originalFn);
        const p1 = target.addTask({ name: 'light', score: 3 }) as number;
        target.addTask({ name: 'heavy', score: 1500 });
        target.addTask({ name: 'mid', score: 20 });
        const p2 = target.addTask({ name: 'low', score: 8 });
        expect(p1).toBe(-1);
        expect(p2).toBe(-1);
        expect(admitted).toEqual(['preImportTask']);
        expect(buf.isBuffering()).toBe(true);

        const stats = buf.flushAndRestore();
        expect(stats.count).toBe(4);
        expect(buf.isBuffering()).toBe(false);
        expect(target.addTask).toBe(originalFn);
        expect(admitted).toEqual(['preImportTask', 'heavy', 'mid', 'low', 'light']);

        target.addTask({ name: 'postFlush' });
        expect(admitted[admitted.length - 1]).toBe('postFlush');
        expect(buf.flushAndRestore().count).toBe(0);
    });

    it('restores real task IDs on replayed task objects and keeps caller path2asset insertion order independent', () => {
        const waitQueue = new Map<number, { name: string; task?: number }>();
        let incId = 0;
        const target = {
            addTask: (obj: unknown): number => {
                const id = ++incId;
                waitQueue.set(id, obj as { name: string; task?: number });
                return id;
            },
        };
        const path2asset = new Map<string, string>();
        const filesOrder = ['c.json', 'a.hdr', 'b.mtl'];
        for (const f of filesOrder) path2asset.set(f, f);

        const scores: Record<string, number> = { 'c.json': 3, 'a.hdr': 1500, 'b.mtl': 8 };
        const buf = new AddFilesLptAdmissionBuffer(
            target,
            (t) => scores[(t as { name: string }).name] ?? 0,
        );
        buf.install();
        const items = filesOrder.map(name => ({ name, task: -99 }));
        for (const item of items) {
            item.task = target.addTask(item);
        }
        expect(waitQueue.size).toBe(0);
        buf.flushAndRestore();

        expect(Array.from(path2asset.keys())).toEqual(filesOrder);
        const orderedKeys = Array.from(waitQueue.keys()).sort((a, b) => a - b);
        expect(orderedKeys.map(k => waitQueue.get(k)!.name)).toEqual(['a.hdr', 'b.mtl', 'c.json']);
        for (const k of orderedKeys) {
            expect(waitQueue.get(k)!.task).toBe(k);
        }
    });

    it('restoreMethodOnly restores original addTask when startup aborts before flush', () => {
        const calls: string[] = [];
        const target = {
            addTask: (obj: unknown): number => {
                calls.push((obj as { name: string }).name);
                return 1;
            },
        };
        const orig = target.addTask;
        const buf = new AddFilesLptAdmissionBuffer(target, () => 1);
        buf.install();
        target.addTask({ name: 'neverFlushed' });
        expect(calls).toEqual([]);
        buf.restoreMethodOnly();
        expect(target.addTask).toBe(orig);
        expect(buf.flushAndRestore().count).toBe(0);
        target.addTask({ name: 'afterAbortRestore' });
        expect(calls).toEqual(['afterAbortRestore']);
    });
});
