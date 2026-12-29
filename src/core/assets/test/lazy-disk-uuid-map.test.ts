import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractRootUuidFromMetaText, LazyDiskPathMap, LazyDiskStats, LazyDiskUuidMap } from '../distributed/lazy-disk-prescan';
import { buildLazyUuidSourceIndex, writeLazyUuidSourceIndexAtomic } from '../distributed/lazy-uuid-index';

const nodeFs = require('fs') as typeof fs;

describe('workerLazyDiskPrescan Wave 109 prebuilt-index correctness', () => {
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
                ver: '1.0.0',
                uuid,
                name: `asset_${i}`,
                importer: 'image',
                imported: true,
                invalid: false,
                files: ['.json'],
                subMetas: { '6c48a': { uuid: `${uuid}@6c48a`, name: 'tex', id: '6c48a', importer: 'texture', subMetas: {}, userData: {} } },
                userData: { wrapMode: 'repeat' },
            };
            // 混合 pretty 2 空格 JSON 与紧凑单行 JSON 两种格式验证正则兼容性
            fs.writeFileSync(src + '.meta', i % 2 === 0 ? JSON.stringify(meta, null, 2) : JSON.stringify(meta), 'utf8');
            sources.push(src);
        }
        return { dir, sources, uuids };
    }

    function makePairFromMap(dir: string, sources: string[], uuidToSource: Map<string, string>) {
        const stats: LazyDiskStats = { lazyMetaLoads: 0, lazyMetaReadMs: 0, lazyMetaMisses: 0, fullMaterializeCalls: 0 };
        const db = { options: { name: 'assets', target: dir }, dataManager: { get: () => 0, dataMap: {} } };
        const uuidMap = new LazyDiskUuidMap(uuidToSource);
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

    it('buildLazyUuidSourceIndex builds complete per-DB uuid->source map in one pass and LazyDiskUuidMap resolves all uuids with O(1) lookup and zero extra meta scans', async () => {
        const { dir, sources, uuids } = setupTempMetas(6);
        try {
            const indexData = await buildLazyUuidSourceIndex([{ name: 'assets', target: dir }]);
            expect(Object.keys(indexData.dbs)).toEqual(['assets']);
            const dbMap = indexData.dbs['assets'];
            for (let i = 0; i < uuids.length; i++) {
                expect(dbMap[uuids[i]].replace(/\\/g, '/')).toBe(sources[i].replace(/\\/g, '/'));
            }

            const outFile = path.join(dir, 'uuid-index.json');
            await writeLazyUuidSourceIndexAtomic(outFile, indexData);
            expect(fs.existsSync(outFile)).toBe(true);
            expect(fs.existsSync(outFile + '.tmp')).toBe(false);

            const readSpy = jest.spyOn(nodeFs, 'readFileSync');
            try {
                const prebuilt = new Map<string, string>(Object.entries(dbMap));
                const { stats, uuidMap, pathMap } = makePairFromMap(dir, sources, prebuilt);
                expect(readSpy).not.toHaveBeenCalled();

                const aLast = uuidMap.get(uuids[5])!;
                expect(aLast).toBeDefined();
                expect(aLast.uuid).toBe(uuids[5]);
                // 预建索引查询后只读取被物化的那 1 个 .meta，不做任何全库 .meta 扫描
                expect(readSpy).toHaveBeenCalledTimes(1);
                expect(String(readSpy.mock.calls[0][0]).replace(/\\/g, '/')).toBe((sources[5] + '.meta').replace(/\\/g, '/'));

                expect(uuidMap.get(uuids[0])!.uuid).toBe(uuids[0]);
                expect(readSpy).toHaveBeenCalledTimes(2);
                expect(stats.lazyMetaLoads).toBe(2);
                expect(pathMap.get(sources[5])).toBe(aLast);
                expect(uuidMap.get(uuids[5])).toBe(aLast);

                expect(uuidMap.has(uuids[3])).toBe(true);
                expect(uuidMap.has('not-exist-uuid')).toBe(false);
                expect(uuidMap.get('not-exist-uuid')).toBeUndefined();
                expect(uuidMap.size).toBe(6);
                expect([...uuidMap.values()].length).toBe(6);
            } finally {
                readSpy.mockRestore();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('keeps Asset.subAssets / subMetas intact for root uuid lookups from uuid2asset', () => {
        const { dir, sources, uuids } = setupTempMetas(2);
        try {
            const idx = new Map<string, string>(uuids.map((u, i) => [u, sources[i]]));
            const { uuidMap, pathMap } = makePairFromMap(dir, sources, idx);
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
            const idx = new Map<string, string>([[uuids[0], sources[0]]]);
            const { stats, pathMap, uuidMap } = makePairFromMap(dir, sources, idx);
            const a = uuidMap.get(uuids[0]);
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

    it('negative-caches permanently corrupt or missing meta after bounded retries without throwing or repeat warn spam', () => {
        const { dir } = setupTempMetas(1);
        const bad = path.join(dir, 'bad.png');
        const missing = path.join(dir, 'missing.png');
        fs.writeFileSync(bad + '.meta', '{bad json', 'utf8');
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { stats, pathMap } = makePairFromMap(dir, [bad, missing], new Map());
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
