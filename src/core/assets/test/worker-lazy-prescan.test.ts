import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { LazyPathMap, LazyUuidMap } from '../distributed/lazy-prescan';
import { PrescanDbEntry } from '../distributed/prescan-snapshot';
import { toPathKey } from '@cocos/asset-db/dist/libs/path-identity';
import { getMapStoredPathKey } from '@cocos/asset-db/dist/libs/path-identity';
import { Asset } from '@cocos/asset-db';

describe('workerLazyPrescanIndex switch and lazy prescan maps', () => {
    const envKey = 'COCOS_PERF_WORKER_LAZY_PRESCAN_INDEX';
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

    it('defaults to false and honors env override with cache refresh', () => {
        expect(isPerfSwitchEnabled('workerLazyPrescanIndex')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('workerLazyPrescanIndex')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('workerLazyPrescanIndex')).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'no']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('workerLazyPrescanIndex')).toBe(false);
        }
    });

    function makeEntry(source: string, uuid: string, extraName = 'a'): PrescanDbEntry {
        return {
            source,
            meta: {
                uuid,
                name: extraName,
                id: uuid.slice(0, 8),
                importer: 'image',
                imported: false,
                invalid: false,
                subMetas: {},
                userData: {},
            },
        };
    }

    function makeMockDb(target: string) {
        return {
            options: { name: 'assets', target },
            dataManager: { get: () => 0 },
        };
    }

    it('LazyPathMap matches eager PathMap on get/has/getStoredKey/case-insensitive lookup and lazy materialization', () => {
        const target = process.platform === 'win32' ? 'C:/proj/assets' : '/proj/assets';
        const db = makeMockDb(target);
        const e1 = makeEntry(target + '/sub/a.png', '11111111-1111-4111-8111-111111111111');
        const e2 = makeEntry(target + '/sub/b.png', '22222222-2222-4222-8222-222222222222');
        const lazyMap = new LazyPathMap(db);
        const eagerMap = new Map<string, Asset>();
        lazyMap.load([e1, e2]);
        const a1 = new Asset(e1.source, e1.meta as never, db as never);
        const a2 = new Asset(e2.source, e2.meta as never, db as never);
        eagerMap.set(e1.source, a1);
        eagerMap.set(e2.source, a2);

        expect(lazyMap.size).toBe(2);
        expect(lazyMap.get(e1.source)!.uuid).toBe(a1.uuid);
        expect(lazyMap.size).toBe(2);
        expect(lazyMap.has(e2.source)).toBe(true);
        expect(lazyMap.get(e2.source.toUpperCase().replace('SUB', 'sub'))?.uuid).toBe(a2.uuid);
        expect(lazyMap.getStoredKey(e2.source)).toBe(e2.source);
        expect(getMapStoredPathKey(lazyMap as unknown as Map<string, Asset>, e1.source)).toBe(e1.source);
        expect(lazyMap.get(target + '/missing.png')).toBeUndefined();
        expect(lazyMap.has(target + '/missing.png')).toBe(false);
    });

    it('set/delete on unmaterialized keys never resurrect stale lazy entries', () => {
        const target = process.platform === 'win32' ? 'C:/proj/assets' : '/proj/assets';
        const db = makeMockDb(target);
        const e1 = makeEntry(target + '/sub/a.png', '11111111-1111-4111-8111-111111111111');
        const e2 = makeEntry(target + '/sub/b.png', '22222222-2222-4222-8222-222222222222');
        const lazyPath = new LazyPathMap(db);
        const lazyUuid = new LazyUuidMap(db);
        lazyPath.load([e1, e2]);
        lazyUuid.load([e1, e2]);

        const replacementMeta = { ...e1.meta!, name: 'updated' };
        const replacement = new Asset(e1.source, replacementMeta as never, db as never);
        lazyPath.set(e1.source, replacement);
        lazyUuid.set(e1.meta!.uuid as string, replacement);

        expect(lazyPath.get(e1.source)).toBe(replacement);
        expect(lazyUuid.get(e1.meta!.uuid as string)).toBe(replacement);
        expect(replacement.meta.name).toBe('updated');

        expect(lazyPath.delete(e1.source)).toBe(true);
        expect(lazyUuid.delete(e1.meta!.uuid as string)).toBe(true);
        expect(lazyPath.get(e1.source)).toBeUndefined();
        expect(lazyUuid.get(e1.meta!.uuid as string)).toBeUndefined();
        expect(lazyPath.has(e1.source)).toBe(false);
        expect(lazyUuid.has(e1.meta!.uuid as string)).toBe(false);
        expect(lazyPath.size).toBe(1);
        expect(lazyUuid.size).toBe(1);

        const visited: string[] = [];
        lazyPath.forEach((a) => visited.push(a.source));
        expect(visited.sort()).toEqual([e2.source].sort());
        expect(lazyPath.size).toBe(1);
        lazyPath.clear();
        lazyUuid.clear();
        expect(lazyPath.size).toBe(0);
        expect(lazyPath.get(e2.source)).toBeUndefined();
    });

    it('iteration materializes all remaining entries in snapshot order', () => {
        const target = process.platform === 'win32' ? 'C:/proj/assets' : '/proj/assets';
        const db = makeMockDb(target);
        const entries = [
            makeEntry(target + '/z.png', '33333333-3333-4333-8333-333333333333'),
            makeEntry(target + '/a.png', '11111111-1111-4111-8111-111111111111'),
            makeEntry(target + '/m.png', '22222222-2222-4222-8222-222222222222'),
        ];
        const lazyPath = new LazyPathMap(db);
        lazyPath.load(entries);
        expect(Array.from(lazyPath.keys())).toEqual(entries.map((e) => e.source));
        expect(Array.from(lazyPath.entries()).length).toBe(3);
        expect(Array.from(lazyPath.values()).every((a) => a instanceof Asset)).toBe(true);
        expect(lazyPath.get(entries[0].source)?.uuid).toBe(entries[0].meta!.uuid);
        expect(toPathKey(target)).toBeTruthy();
    });
});
