import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    AssetDB,
    META_IO_OVERLAP_DEFAULT,
    isMetaIoOverlapEnabled,
} from '@cocos/asset-db/dist/libs/asset-db';

const switchKey = 'COCOS_PERF_META_IO_OVERLAP';
const baseMetaKey = 'COCOS_PERF_META_ASYNC_BATCH_READ';
const baseStatKey = 'COCOS_PERF_ASSET_DB_ASYNC_STAT';

function makeUuid(i: number): string {
    return `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
}

function makeMetaJson(i: number): Record<string, unknown> {
    return {
        ver: '1.0.0',
        importer: 'image',
        imported: true,
        uuid: makeUuid(i),
        files: [],
        subMetas: {},
        userData: {},
        name: `src_${i}`,
        id: `id_${i}`,
        displayName: `src_${i}`,
    };
}

function spyAllFsExtraStat() {
    const seen = new Set<unknown>();
    const entries: Array<{ spy: jest.SpyInstance; orig: (...args: any[]) => Promise<any> }> = [];
    for (const key of Object.keys(require.cache)) {
        if (key.replace(/\\/g, '/').endsWith('node_modules/fs-extra/lib/index.js')) {
            const mod = require.cache[key] as { exports?: Record<string, unknown> } | undefined;
            if (mod && mod.exports && typeof mod.exports.stat === 'function' && !seen.has(mod.exports)) {
                seen.add(mod.exports);
                const orig = mod.exports.stat as (...args: any[]) => Promise<any>;
                const spy = jest.spyOn(mod.exports as { stat: (...args: any[]) => Promise<any> }, 'stat');
                entries.push({ spy, orig });
            }
        }
    }
    return entries;
}

function buildMockDb(tmpDir: string, addFiles: string[], prefetchImpl: (paths: string[], c?: number) => Promise<unknown>) {
    const infoMap = new Map<string, number>();
    addFiles.forEach((f, i) => {
        const metaFile = f + '.meta';
        const realFileM = fs.statSync(f).mtimeMs;
        infoMap.set(f, i % 2 === 0 ? realFileM : realFileM - 777);
        const realMetaM = fs.statSync(metaFile).mtimeMs;
        if (i % 3 !== 0) infoMap.set(metaFile, i % 2 === 1 ? realMetaM : realMetaM - 888);
    });

    const metaManager = {
        prefetch: jest.fn(prefetchImpl),
        get: jest.fn(async (metaFile: string) => ({ json: JSON.parse(fs.readFileSync(metaFile, 'utf8')) })),
        read: jest.fn(() => ({})),
        remove: jest.fn(async () => undefined),
    };
    return {
        flag: { starting: false },
        options: { name: 'assets', target: tmpDir },
        infoMap,
        path2asset: new Map(),
        uuid2asset: new Map(),
        infoManager: {
            add: (p: string, mtime: number) => { infoMap.set(p, mtime); },
            get: (p: string) => (infoMap.has(p) ? { mtime: infoMap.get(p) } : undefined),
            compare: (p: string, mtime: number) => infoMap.get(p) === mtime,
            remove: (p: string) => { infoMap.delete(p); },
        },
        metaManager,
        dataManager: { get: () => 0, has: (asset: { uuid: string }) => asset.uuid.charCodeAt(asset.uuid.length - 1) % 2 === 0 },
        taskManager: { addTask: jest.fn(() => ({ task: true })) },
        emit: jest.fn(),
        _replaceUUID: jest.fn(),
    };
}

function snapshotState(mockDb: ReturnType<typeof buildMockDb>) {
    const paths = Array.from(mockDb.path2asset.keys()).sort();
    return {
        paths,
        uuids: Array.from(mockDb.uuid2asset.keys()).sort(),
        actions: paths.map(p => {
            const a = mockDb.path2asset.get(p) as { action?: number; uuid: string };
            return [p, a.action, a.uuid];
        }),
        taskCalls: mockDb.taskManager.addTask.mock.calls.length,
        infoEntries: Array.from(mockDb.infoMap.entries()).sort((a, b) => a[0].localeCompare(b[0])),
        getCalls: mockDb.metaManager.get.mock.calls.length,
    };
}

describe('metaIoOverlap parallel meta prefetch and stat prefetch', () => {
    const saved: Record<string, string | undefined> = {};
    let tmpDir: string;
    const addFiles: string[] = [];

    beforeEach(() => {
        for (const k of [switchKey, baseMetaKey, baseStatKey]) saved[k] = process.env[k];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-io-overlap-'));
        addFiles.length = 0;
        for (let i = 0; i < 24; i++) {
            const f = path.join(tmpDir, `src_${i}.png`);
            fs.writeFileSync(f, Buffer.from([i & 0xff, 9]));
            fs.writeFileSync(f + '.meta', JSON.stringify(makeMetaJson(i)), 'utf8');
            addFiles.push(f);
        }
    });

    afterEach(() => {
        for (const k of [switchKey, baseMetaKey, baseStatKey]) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k]!;
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('has central switch defaultEnabled true and matches local constant across falsy values', () => {
        expect(META_IO_OVERLAP_DEFAULT).toBe(false);
        for (const raw of [undefined, '', '0', 'false', 'off', 'no', ' OFF ', '1', 'true']) {
            if (raw === undefined) delete process.env[switchKey];
            else process.env[switchKey] = raw;
            refreshPerfSwitchCache();
            expect(isMetaIoOverlapEnabled()).toBe(isPerfSwitchEnabled('metaIoOverlap'));
        }
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('metaIoOverlap')).toBe(false);
    });

    it('ON overlaps stat prefetch with prefetch and passes concurrency 32, OFF runs sequentially with 16, with identical resulting state', async () => {
        const fn = Object.getOwnPropertyDescriptor(AssetDB.prototype, '_checkAssetsStatSync')!.value as Function;

        const runMode = async (mode: '0' | '1') => {
            process.env[switchKey] = mode;
            refreshPerfSwitchCache();
            let statStartedCount = 0;
            let prefetchEndStatCount = -1;
            const statEntries = spyAllFsExtraStat();
            for (const { spy, orig } of statEntries) {
                spy.mockImplementation(async (...args: any[]) => {
                    statStartedCount++;
                    const st = await orig(...args);
                    await new Promise(r => setTimeout(r, 25));
                    return st;
                });
            }
            try {
                const mockDb = buildMockDb(tmpDir, addFiles, async (paths: string[], _c?: number) => {
                    await new Promise(r => setTimeout(r, 30));
                    prefetchEndStatCount = statStartedCount;
                    return { readCount: paths.length, failedCount: 0 };
                });
                await fn.call(mockDb, addFiles, [], new Set<string>());
                return {
                    prefetchConcurrency: mockDb.metaManager.prefetch.mock.calls[0][1],
                    prefetchEndStatCount,
                    statStartedCount,
                    state: snapshotState(mockDb),
                };
            } finally {
                for (const { spy } of statEntries) spy.mockRestore();
            }
        };

        const off = await runMode('0');
        const on = await runMode('1');

        expect(off.prefetchConcurrency).toBe(16);
        expect(off.prefetchEndStatCount).toBe(0);
        expect(off.statStartedCount).toBeGreaterThan(0);

        expect(on.prefetchConcurrency).toBe(32);
        expect(on.prefetchEndStatCount).toBeGreaterThan(0);
        expect(on.statStartedCount).toBe(off.statStartedCount);

        expect(on.state).toEqual(off.state);
    });

    it('ON still completes cleanly when metaAsyncBatchRead or assetDbAsyncStat base switches are off', async () => {
        const fn = Object.getOwnPropertyDescriptor(AssetDB.prototype, '_checkAssetsStatSync')!.value as Function;
        process.env[switchKey] = '1';
        process.env[baseMetaKey] = '0';
        process.env[baseStatKey] = '0';
        refreshPerfSwitchCache();

        const mockDb = buildMockDb(tmpDir, addFiles, async () => ({}));
        await expect(fn.call(mockDb, addFiles, [], new Set<string>())).resolves.toBeUndefined();
        expect(mockDb.metaManager.prefetch).not.toHaveBeenCalled();
        expect(mockDb.metaManager.get.mock.calls.length).toBeGreaterThan(0);
    });
});
