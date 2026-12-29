import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { LazyDiskPathMap, LazyDiskStats } from '../distributed/lazy-disk-prescan';
import { getMapStoredPathKey } from '@cocos/asset-db/dist/libs/path-identity';

describe('workerLazyDiskPrescan (Wave 105)', () => {
    const envKey = 'COCOS_PERF_WORKER_LAZY_DISK_PRESCAN';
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

    it('defaults to enabled after Wave 105 default-on commit and honors falsy env values after refreshPerfSwitchCache', () => {
        delete process.env[envKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('workerLazyDiskPrescan')).toBe(true);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[envKey] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('workerLazyDiskPrescan')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('workerLazyDiskPrescan')).toBe(true);
    });

    function setupTempMetas() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w105-lazydisk-'));
        const s1 = path.join(dir, 'sub', 'a.png');
        const s2 = path.join(dir, 'sub', 'b.png');
        const s3 = path.join(dir, 'c.png');
        fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
        const mkMeta = (uuid: string, name: string) => JSON.stringify({ uuid, name, importer: 'image', imported: false, invalid: false, subMetas: {}, userData: {} });
        fs.writeFileSync(s1 + '.meta', mkMeta('11111111-1111-4111-8111-111111111111', 'a'), 'utf8');
        fs.writeFileSync(s2 + '.meta', mkMeta('22222222-2222-4222-8222-222222222222', 'b'), 'utf8');
        fs.writeFileSync(s3 + '.meta', mkMeta('33333333-3333-4333-8333-333333333333', 'c'), 'utf8');
        return { dir, sources: [s1, s2, s3] };
    }

    function mockDb(target: string) {
        return { options: { name: 'assets', target }, dataManager: { get: () => 0 } } as any;
    }

    it('does zero meta content reads before query, materializes on get with shared uuidMap instance and no repeat read', () => {
        const { dir, sources } = setupTempMetas();
        try {
            const db = mockDb(dir);
            const uuidMap = new Map<string, any>();
            const stats: LazyDiskStats = { lazyMetaLoads: 0, lazyMetaReadMs: 0, lazyMetaMisses: 0, fullMaterializeCalls: 0 };
            const map = new LazyDiskPathMap(db, uuidMap, stats);
            map.loadSources(sources);

            expect(stats.lazyMetaLoads).toBe(0);
            expect(map.size).toBe(3);
            expect(uuidMap.size).toBe(0);

            const a1 = map.get(sources[0])!;
            expect(a1.uuid).toBe('11111111-1111-4111-8111-111111111111');
            expect(stats.lazyMetaLoads).toBe(1);
            expect(uuidMap.get(a1.uuid)).toBe(a1);
            expect(map.get(sources[0])).toBe(a1);
            expect(stats.lazyMetaLoads).toBe(1);
            expect(uuidMap.size).toBe(1);

            expect(getMapStoredPathKey(map as any, sources[1] as any)).toBeDefined();
            expect(stats.lazyMetaLoads).toBe(2);

            map.set(sources[2], a1 as any);
            expect(map.size).toBe(3);
            map.delete(sources[2]);
            expect(map.size).toBe(2);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('warns and skips corrupt or missing meta without throwing and negative-caches failed loads', () => {
        const { dir } = setupTempMetas();
        const bad = path.join(dir, 'bad.png');
        const missing = path.join(dir, 'missing.png');
        fs.writeFileSync(bad + '.meta', '{bad json', 'utf8');
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const uuidMap = new Map<string, any>();
            const stats: LazyDiskStats = { lazyMetaLoads: 0, lazyMetaReadMs: 0, lazyMetaMisses: 0, fullMaterializeCalls: 0 };
            const map = new LazyDiskPathMap(mockDb(dir), uuidMap, stats);
            map.loadSources([bad, missing]);

            expect(map.get(bad)).toBeUndefined();
            expect(map.get(missing)).toBeUndefined();
            expect(map.has(missing)).toBe(false);
            expect(stats.lazyMetaMisses).toBe(2);
            const warnCalls = warnSpy.mock.calls.length;
            expect(warnCalls).toBe(2);
            expect(map.get(missing)).toBeUndefined();
            expect(warnSpy.mock.calls.length).toBe(warnCalls);
        } finally {
            warnSpy.mockRestore();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('materializes full iteration in original source order matching eager Asset creation', () => {
        const { dir, sources } = setupTempMetas();
        try {
            const uuidMap = new Map<string, any>();
            const stats: LazyDiskStats = { lazyMetaLoads: 0, lazyMetaReadMs: 0, lazyMetaMisses: 0, fullMaterializeCalls: 0 };
            const map = new LazyDiskPathMap(mockDb(dir), uuidMap, stats);
            map.loadSources(sources);

            const iteratedSources: string[] = [];
            map.forEach((a) => iteratedSources.push(a.source));
            expect(iteratedSources).toEqual(sources);
            expect(uuidMap.size).toBe(3);
            expect(map.size).toBe(3);
            expect(stats.lazyMetaLoads).toBe(3);
            expect(stats.fullMaterializeCalls).toBe(1);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
