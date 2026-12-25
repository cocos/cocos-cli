import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractRootUuidFromMetaText, LazyDiskPathMap, LazyDiskStats, LazyDiskUuidMap } from '../distributed/lazy-disk-prescan';

const nodeFs = require('fs') as typeof fs;

describe('workerLazyDiskPrescan Wave 109 correctness fixes', () => {
    function setupTempMetas(count = 4) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w109-lazy-uuid-'));
        const sources: string[] = [];
        const uuids: string[] = [];
        for (let i = 0; i < count; i++) {
            const src = path.join(dir, `sub${i % 2}`, `asset_${i}.png`);
            fs.mkdirSync(path.dirname(src), { recursive: true });
            const uuid = `0000000${i}-1111-4222-8333-44444444444${i}`;
            uuids.push(uuid);
            const meta = {
                uuid,
                name: `asset_${i}`,
                importer: 'image',
                imported: true,
                invalid: false,
                files: ['.json'],
                subMetas: { '6c48a': { uuid: `${uuid}@6c48a`, name: 'tex', id: '6c48a', importer: 'texture', subMetas: {}, userData: {} } },
                userData: { wrapMode: 'repeat' },
            };
            fs.writeFileSync(src + '.meta', JSON.stringify(meta, null, 2), 'utf8');
            sources.push(src);
        }
        return { dir, sources, uuids };
    }

    function makePair(dir: string, sources: string[]) {
        const stats: LazyDiskStats = { lazyMetaLoads: 0, lazyMetaReadMs: 0, lazyMetaMisses: 0, fullMaterializeCalls: 0 };
        const db = { options: { name: 'assets', target: dir }, dataManager: { get: () => 0, dataMap: {} } };
        const uuidMap = new LazyDiskUuidMap(stats);
        const pathMap = new LazyDiskPathMap(db, uuidMap, stats);
        uuidMap.bindPathMap(pathMap);
        pathMap.loadSources(sources);
        return { db, stats, uuidMap, pathMap };
    }

    it('extractRootUuidFromMetaText reads root uuid from pretty, CRLF and compact meta without matching subMetas uuids', () => {
        const pretty = '{\n  "ver": "1.0.0",\n  "uuid": "root-uuid-1",\n  "subMetas": {\n    "a": {\n      "uuid": "child-uuid-1"\n    }\n  }\n}';
        const crlf = pretty.replace(/\n/g, '\r\n');
        const compact = '{"ver":"1.0.0","uuid":"root-uuid-2","subMetas":{"a":{"uuid":"child-uuid-2"}}}';
        expect(extractRootUuidFromMetaText(pretty)).toBe('root-uuid-1');
        expect(extractRootUuidFromMetaText(crlf)).toBe('root-uuid-1');
        expect(extractRootUuidFromMetaText(compact)).toBe('root-uuid-2');
        expect(extractRootUuidFromMetaText('{"ver":"1.0.0"')).toBeUndefined();
    });

    it('resolves arbitrary uuids on demand via uuid2asset.get/has without any boot meta reads and shares Asset instance with path2asset', () => {
        const { dir, sources, uuids } = setupTempMetas(5);
        const readSpy = jest.spyOn(nodeFs, 'readFileSync');
        try {
            const { stats, uuidMap, pathMap } = makePair(dir, sources);
            expect(readSpy).not.toHaveBeenCalled();
            expect(stats.lazyMetaLoads).toBe(0);

            const lastUuid = uuids[4];
            const aLast = uuidMap.get(lastUuid);
            expect(aLast).toBeDefined();
            expect(aLast!.uuid).toBe(lastUuid);
            expect(stats.lazyMetaLoads).toBe(1);
            expect(stats.lazyUuidIndexBuilds).toBe(1);
            expect(pathMap.get(sources[4])).toBe(aLast);
            expect(pathMap.get(sources[0])).toBeDefined();
            expect(stats.lazyMetaLoads).toBe(2);

            const firstAsset = uuidMap.get(uuids[0])!;
            expect(pathMap.get(sources[0])).toBe(firstAsset);
            expect(uuidMap.has(uuids[0])).toBe(true);
            expect(uuidMap.has('nonexistent-uuid')).toBe(false);
            expect(uuidMap.get('nonexistent-uuid')).toBeUndefined();

            expect(uuidMap.size).toBe(5);
            expect(pathMap.size).toBe(5);
            expect(stats.lazyUuidIndexBuilds).toBe(1);

            const iterCount = [...uuidMap.values()].length;
            expect(iterCount).toBe(5);
            expect(uuidMap.size).toBe(5);
        } finally {
            readSpy.mockRestore();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('keeps Asset.subAssets / subMetas intact for root uuid lookups from uuid2asset', () => {
        const { dir, sources, uuids } = setupTempMetas(2);
        try {
            const { uuidMap, pathMap } = makePair(dir, sources);
            const a = uuidMap.get(uuids[1])!;
            expect(a).toBeDefined();
            expect(a.subAssets).toBeDefined();
            expect(Object.keys(a.subAssets)).toContain('6c48a');
            expect(pathMap.get(sources[1])).toBe(a);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('recovers from transient partial .meta write during concurrent rewrite and never drops lazy path entry on retry success', () => {
        const { dir, sources, uuids } = setupTempMetas(2);
        const origRead = nodeFs.readFileSync.bind(nodeFs);
        let partialRemaining = 3;
        const spy = jest.spyOn(nodeFs, 'readFileSync').mockImplementation(((p: any, ...rest: any[]) => {
            if (String(p) === sources[0] + '.meta' && partialRemaining > 0) {
                partialRemaining--;
                return '{"uuid": "0000' as any;
            }
            return (origRead as any)(p, ...rest);
        }) as any);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { stats, pathMap, uuidMap } = makePair(dir, sources);
            const a = pathMap.get(sources[0]);
            expect(a).toBeDefined();
            expect(a!.uuid).toBe(uuids[0]);
            expect(stats.lazyMetaLoads).toBe(1);
            expect(stats.lazyMetaMisses).toBe(0);
            expect(stats.lazyMetaRetries).toBe(3);
            expect(partialRemaining).toBe(0);
            expect(warnSpy).not.toHaveBeenCalled();
            expect(pathMap.has(sources[0])).toBe(true);
            expect(uuidMap.get(uuids[0])).toBe(a);
        } finally {
            spy.mockRestore();
            warnSpy.mockRestore();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('also retries partial .meta reads encountered during lazy uuid index build', () => {
        const { dir, sources, uuids } = setupTempMetas(3);
        const origRead = nodeFs.readFileSync.bind(nodeFs);
        let corruptedOnce = false;
        const spy = jest.spyOn(nodeFs, 'readFileSync').mockImplementation(((p: any, ...rest: any[]) => {
            if (String(p) === sources[2] + '.meta' && !corruptedOnce) {
                corruptedOnce = true;
                return '{"importer":' as any;
            }
            return (origRead as any)(p, ...rest);
        }) as any);
        try {
            const { stats, uuidMap } = makePair(dir, sources);
            const a = uuidMap.get(uuids[2]);
            expect(a).toBeDefined();
            expect(a!.uuid).toBe(uuids[2]);
            expect(corruptedOnce).toBe(true);
            expect(stats.lazyMetaMisses).toBe(0);
            expect((stats.lazyMetaRetries || 0)).toBeGreaterThanOrEqual(1);
        } finally {
            spy.mockRestore();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('negative-caches permanently corrupt or missing meta after bounded retries without throwing or repeat warn spam', () => {
        const { dir } = setupTempMetas(1);
        const bad = path.join(dir, 'bad.png');
        const missing = path.join(dir, 'missing.png');
        fs.writeFileSync(bad + '.meta', '{bad json', 'utf8');
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { stats, pathMap } = makePair(dir, [bad, missing]);
            expect(pathMap.get(bad)).toBeUndefined();
            expect(pathMap.get(missing)).toBeUndefined();
            expect(pathMap.has(missing)).toBe(false);
            expect(stats.lazyMetaMisses).toBe(2);
            const warnCount = warnSpy.mock.calls.length;
            expect(warnCount).toBe(2);
            expect(pathMap.get(missing)).toBeUndefined();
            expect(pathMap.get(bad)).toBeUndefined();
            expect(warnSpy.mock.calls.length).toBe(warnCount);
            expect(pathMap.size).toBe(0);
        } finally {
            warnSpy.mockRestore();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
