import { promises, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    buildLazyUuidSourceIndex, buildLazyUuidSourceIndexBounded, buildLazyUuidSourceIndexInWorker,
    readNotifiedUuidIndex, resolveWorkerUuidMap, writeLazyUuidSourceIndexAtomic,
} from '../distributed/lazy-uuid-index';

// The read-order and transient-error tests inject Node fs calls on all platforms.
const previousVooya = process.env.COCOS_PERF_VOOYA_META_FS;
beforeAll(() => {
    process.env.COCOS_PERF_VOOYA_META_FS = '0';
    refreshPerfSwitchCache();
});
afterAll(() => {
    if (previousVooya === undefined) delete process.env.COCOS_PERF_VOOYA_META_FS;
    else process.env.COCOS_PERF_VOOYA_META_FS = previousVooya;
    refreshPerfSwitchCache();
});

it('reconstructs a missing DB before publishing UUID lookup to importers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'index-recovery-'));
    try {
        writeFileSync(join(root, 'hero.png.meta'), '{"uuid":"hero"}');
        const expected = { hero: join(root, 'hero.png').replace(/\\/g, '/') };
        await expect(resolveWorkerUuidMap(null, 'assets', root)).resolves.toEqual(expected);
        await expect(resolveWorkerUuidMap({ version: 1, dbs: { internal: {} } }, 'assets', root)).resolves.toEqual(expected);
        const empty = {};
        await expect(resolveWorkerUuidMap({ version: 1, dbs: { assets: empty } }, 'assets', root)).resolves.toBe(empty);
    } finally {
        rmSync(root, { force: true, recursive: true });
    }
});

describe('shared UUID notification and ordered merge', () => {
    let root: string;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'uuid-publication-'));
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    it('ignores a late notification after the worker has chosen to rebuild', async () => {
        jest.useFakeTimers();
        let notify!: (path: string) => void;
        const result = readNotifiedUuidIndex(new Promise<string>(resolve => { notify = resolve; }));
        await jest.advanceTimersByTimeAsync(15000);
        notify(join(root, 'stale.json'));
        await expect(result).resolves.toBeNull();
        expect(jest.getTimerCount()).toBe(0);
    });

    it('accepts the atomically published snapshot and clears its deadline', async () => {
        const snapshot = { version: 1 as const, dbs: { assets: {} } };
        const path = join(root, 'shared.json');
        await writeLazyUuidSourceIndexAtomic(path, snapshot);
        jest.useFakeTimers();
        await expect(readNotifiedUuidIndex(Promise.resolve(path))).resolves.toEqual(snapshot);
        expect(jest.getTimerCount()).toBe(0);
    });

    it.each([undefined, '{', 'null', '{"version":2,"dbs":{}}', '{"version":1,"dbs":[]}'])(
        'rebuilds from this project after a missing or malformed snapshot (%p)', async contents => {
            const path = join(root, 'shared.json');
            if (contents) writeFileSync(path, contents);
            writeFileSync(join(root, 'hero.png.meta'), '{"uuid":"hero"}');
            const data = await readNotifiedUuidIndex(Promise.resolve(path));
            expect(data).toBeNull();
            await expect(resolveWorkerUuidMap(data, 'assets', root)).resolves.toEqual({
                hero: join(root, 'hero.png').replace(/\\/g, '/'),
            });
        },
    );

    it.each([
        ['main', buildLazyUuidSourceIndex],
        ['worker', buildLazyUuidSourceIndexInWorker],
        ['bounded', buildLazyUuidSourceIndexBounded],
    ] as const)('keeps the first listed duplicate even when its read finishes last (%s)', async (_label, build) => {
        for (const file of ['a.meta', 'b.meta']) writeFileSync(join(root, file), '{"uuid":"shared"}');
        const read = jest.spyOn(promises, 'readFile');
        // Release the first read only after the second has resolved, without depending on directory ordering.
        let finish!: (value: string) => void;
        read.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
        read.mockImplementationOnce(async () => {
            setImmediate(() => finish('{"uuid":"shared"}'));
            return '{"uuid":"shared"}';
        });
        const result = await build([{ name: 'assets', target: root }]);
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.dbs.assets.shared).toBe(String(read.mock.calls[0][0]).slice(0, -5));
    });
});

describe('index reads during a concurrent metadata rewrite', () => {
    it.each(['', '{"uu', 'ENOENT'])('retries transient read %p before publishing', async first => {
        const root = mkdtempSync(join(tmpdir(), 'uuid-race-'));
        try {
            const path = join(root, 'pipeline.meta');
            writeFileSync(path, '{"uuid":"pipeline"}');
            const read = jest.spyOn(promises, 'readFile');
            if (first === 'ENOENT') read.mockRejectedValueOnce(Object.assign(new Error('moving'), { code: 'ENOENT' }));
            else read.mockResolvedValueOnce(first);
            const data = await buildLazyUuidSourceIndex([{ name: 'pipeline', target: root }], true);
            expect(read).toHaveBeenCalledTimes(2);
            expect(data.dbs.pipeline.pipeline).toBe(join(root, 'pipeline').replace(/\\/g, '/'));
        } finally {
            jest.restoreAllMocks();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('recovers when the writer outlasts the first four reads', async () => {
        const root = mkdtempSync(join(tmpdir(), 'uuid-late-'));
        try {
            writeFileSync(join(root, 'late.meta'), '{"uuid":"late"}');
            const read = jest.spyOn(promises, 'readFile');
            for (let i = 0; i < 4; i++) read.mockResolvedValueOnce('');
            const data = await buildLazyUuidSourceIndex([{ name: 'assets', target: root }], true);
            expect(data.dbs.assets.late).toBe(join(root, 'late').replace(/\\/g, '/'));
            expect(read).toHaveBeenCalledTimes(5);
        } finally {
            jest.restoreAllMocks();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('rejects an incomplete thread snapshot after bounded retries', async () => {
        const root = mkdtempSync(join(tmpdir(), 'uuid-unavailable-'));
        try {
            writeFileSync(join(root, 'empty.meta'), '');
            const read = jest.spyOn(promises, 'readFile');
            await expect(buildLazyUuidSourceIndex([{ name: 'pipeline', target: root }], true))
                .rejects.toThrow('missing UUID after bounded retries');
            expect(read).toHaveBeenCalledTimes(6);
        } finally {
            jest.restoreAllMocks();
            rmSync(root, { recursive: true, force: true });
        }
    });
});
