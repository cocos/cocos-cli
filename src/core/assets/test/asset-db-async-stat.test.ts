import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    AssetDB,
    isAssetDbAsyncStatEnabled,
    ASSET_DB_ASYNC_STAT_DEFAULT,
} from '@cocos/asset-db/dist/libs/asset-db';

const switchKey = 'COCOS_PERF_ASSET_DB_ASYNC_STAT';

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

function spyAllLoadedFsExtraStatSync() {
    const seen = new Set<unknown>();
    const spies: jest.SpyInstance[] = [];
    for (const key of Object.keys(require.cache)) {
        if (key.replace(/\\/g, '/').endsWith('node_modules/fs-extra/lib/index.js')) {
            const mod = require.cache[key] as { exports?: Record<string, unknown> } | undefined;
            if (mod && mod.exports && typeof mod.exports.statSync === 'function' && !seen.has(mod.exports)) {
                seen.add(mod.exports);
                spies.push(jest.spyOn(mod.exports as { statSync: (...args: unknown[]) => unknown }, 'statSync'));
            }
        }
    }
    return {
        instanceCount: spies.length,
        count: () => spies.reduce((acc, s) => acc + s.mock.calls.length, 0),
        restore: () => spies.forEach(s => s.mockRestore()),
    };
}

function buildMockDb(tmpDir: string, addFiles: string[], starting: boolean) {
    const infoMap = new Map<string, number>();
    addFiles.forEach((f, i) => {
        const metaFile = f + '.meta';
        if (fs.existsSync(f)) {
            const realFileM = fs.statSync(f).mtimeMs;
            infoMap.set(f, i % 2 === 0 ? realFileM : realFileM - 777);
        }
        if (fs.existsSync(metaFile)) {
            const realMetaM = fs.statSync(metaFile).mtimeMs;
            if (i % 3 !== 0) infoMap.set(metaFile, i % 2 === 1 ? realMetaM : realMetaM - 888);
        }
    });

    const taskManager = { addTask: jest.fn(() => ({ task: true })) };
    const emit = jest.fn();
    const infoManager = {
        add: (p: string, mtime: number) => { infoMap.set(p, mtime); },
        get: (p: string) => (infoMap.has(p) ? { mtime: infoMap.get(p) } : undefined),
        compare: (p: string, mtime: number) => infoMap.get(p) === mtime,
        remove: (p: string) => { infoMap.delete(p); },
    };
    const metaManager = {
        prefetch: jest.fn(async () => ({})),
        get: jest.fn(async (metaFile: string) => ({ json: JSON.parse(fs.readFileSync(metaFile, 'utf8')) })),
        read: jest.fn(() => ({})),
        remove: jest.fn(async () => undefined),
    };
    return {
        flag: { starting },
        options: { name: 'assets', target: tmpDir },
        path2asset: new Map(),
        uuid2asset: new Map(),
        infoManager,
        metaManager,
        dataManager: { get: () => 0, has: (asset: { uuid: string }) => asset.uuid.charCodeAt(asset.uuid.length - 1) % 2 === 0 },
        taskManager,
        emit,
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
        emits: mockDb.emit.mock.calls.map(c => [c[0], (c[1] as { source?: string })?.source]),
    };
}

async function runCase(addFiles: string[], starting: boolean, envVal: string) {
    process.env[switchKey] = envVal;
    refreshPerfSwitchCache();
    const tmpDir = path.dirname(addFiles[0]);
    const mockDb = buildMockDb(tmpDir, addFiles, starting);
    const spyBag = spyAllLoadedFsExtraStatSync();
    const fn = Object.getOwnPropertyDescriptor(AssetDB.prototype, '_checkAssetsStatSync')!.value as Function;
    let errorCode: string | undefined;
    let statSyncCalls = 0;
    try {
        await fn.call(mockDb, addFiles, [], new Set<string>());
    } catch (err) {
        errorCode = (err as NodeJS.ErrnoException)?.code || String(err);
    } finally {
        statSyncCalls = spyBag.count();
        spyBag.restore();
    }
    return { state: snapshotState(mockDb), statSyncCalls, errorCode };
}

describe('assetDbAsyncStat batched stat prefetch', () => {
    let tmpDir: string;
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[switchKey];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-db-astat-'));
        for (let i = 0; i < 40; i++) {
            const f = path.join(tmpDir, `src_${i}.png`);
            fs.writeFileSync(f, Buffer.from([i & 0xff, 7]));
            fs.writeFileSync(f + '.meta', JSON.stringify(makeMetaJson(i)), 'utf8');
        }
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[switchKey];
        else process.env[switchKey] = savedEnv;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('is defaultEnabled: true in central governance and asset-db local helper matches central falsy parsing', () => {
        expect(ASSET_DB_ASYNC_STAT_DEFAULT).toBe(true);
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', '1', 'true', 'random'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[switchKey];
            else process.env[switchKey] = raw;
            refreshPerfSwitchCache();
            expect(isAssetDbAsyncStatEnabled()).toBe(isPerfSwitchEnabled('assetDbAsyncStat'));
        }
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isAssetDbAsyncStatEnabled()).toBe(true);
    });

    it('starting=true: ON eliminates statSync and produces identical asset/task/info state to OFF', async () => {
        const addFiles = Array.from({ length: 40 }, (_, i) => path.join(tmpDir, `src_${i}.png`));
        const off = await runCase(addFiles, true, '0');
        const on = await runCase(addFiles, true, '1');
        expect(on.errorCode).toBeUndefined();
        expect(off.errorCode).toBeUndefined();
        expect(off.statSyncCalls).toBeGreaterThan(0);
        expect(on.statSyncCalls).toBe(0);
        expect(on.state).toEqual(off.state);
    });

    it('starting=false: ON eliminates statSync and produces identical asset/task/emit state to OFF', async () => {
        const addFiles = Array.from({ length: 40 }, (_, i) => path.join(tmpDir, `src_${i}.png`));
        const off = await runCase(addFiles, false, '0');
        const on = await runCase(addFiles, false, '1');
        expect(on.errorCode).toBeUndefined();
        expect(off.errorCode).toBeUndefined();
        expect(off.statSyncCalls).toBeGreaterThan(0);
        expect(on.statSyncCalls).toBe(0);
        expect(on.state).toEqual(off.state);
    });

    it('missing source file rejects with ENOENT in both ON and OFF (no swallowed error)', async () => {
        const missing = path.join(tmpDir, 'missing-source.png');
        const fn = Object.getOwnPropertyDescriptor(AssetDB.prototype, '_checkAssetsStatSync')!.value as Function;
        for (const envVal of ['0', '1']) {
            process.env[switchKey] = envVal;
            refreshPerfSwitchCache();
            const mockDb = buildMockDb(tmpDir, [], true);
            (mockDb.metaManager.get as jest.Mock).mockImplementation(async () => ({
                json: { ...makeMetaJson(999), uuid: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
            }));
            await expect(fn.call(mockDb, [missing], [], new Set<string>())).rejects.toMatchObject({ code: 'ENOENT' });
        }
    });
});
