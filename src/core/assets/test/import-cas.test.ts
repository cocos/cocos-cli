import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { cachedBake, importCache, pruneImportCache } from '../distributed/import-cas';
import { prepareBakedFacesBounded, prepareBakedFacesParallel } from '../asset-handler/assets/utils/cubemap-face-encode';

describe('isolated import CAS', () => {
    const saved = process.env.COCOS_PERF_CAS_DIR;
    let root: string;
    let source: string;
    let prefix: string;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'import-cas-'));
        source = join(root, 'source.hdr');
        prefix = join(root, 'bake');
        writeFileSync(source, 'source');
        process.env.COCOS_PERF_CAS_DIR = root;
    });
    afterEach(() => {
        if (saved === undefined) delete process.env.COCOS_PERF_CAS_DIR;
        else process.env.COCOS_PERF_CAS_DIR = saved;
        rmSync(root, { recursive: true, force: true });
    });

    it('defaults off and bypasses relative directories', () => {
        for (const dir of ['', 'relative']) {
            process.env.COCOS_PERF_CAS_DIR = dir;
            expect(importCache('png', [source], {}, 1)).toBeUndefined();
        }
    });

    it('restores all six faces, handles corruption, changed flags, source, tool and eviction', async () => {
        const tool = join(root, 'tool');
        writeFileSync(tool, 'v1');
        const args = ['--input', source, '--output0', prefix];
        const face = (i: number) => prefix + '_' + i + '.png';
        const produce = jest.fn(async () => {
            for (let i = 0; i < 6; i++) writeFileSync(face(i), String(i));
        });
        const run = () => cachedBake(tool, args, produce);
        await run();
        const dir = join(root, 'cocos-import-v1');
        const file = join(dir, readdirSync(dir)[0]);
        for (let i = 0; i < 6; i++) rmSync(face(i));
        await run();
        expect(produce).toHaveBeenCalledTimes(1);
        for (let i = 0; i < 6; i++) expect(readFileSync(face(i), 'utf8')).toBe(String(i));
        writeFileSync(file, 'broken');
        await run();
        await run();
        expect(produce).toHaveBeenCalledTimes(2);
        args.push('--rgbm');
        await run();
        writeFileSync(source, 'changed');
        await run();
        writeFileSync(tool, 'v2');
        await run();
        expect(produce).toHaveBeenCalledTimes(5);
        writeFileSync(join(dir, 'unknown'), 'keep');
        pruneImportCache(0);
        expect(readdirSync(dir)).toEqual(['unknown']);
    });

    it('does not swallow producer errors or cache a changed source', async () => {
        const args = ['--input', source, '--output0', prefix];
        await expect(cachedBake(source, args, async () => { throw Error('producer'); })).rejects.toThrow('producer');
        await cachedBake(source, args, async () => {
            for (let i = 0; i < 6; i++) writeFileSync(prefix + '_' + i + '.png', 'output');
            writeFileSync(source, 'changed');
        });
        expect(readdirSync(root)).not.toContain('cocos-import-v1');
    });

    it.each(['bounded', 'parallel'])('preserves %s sharp outputs', async (mode) => {
        const names = ['a', 'b', 'c', 'd', 'e', 'f'];
        for (let i = 0; i < 6; i++) {
            await sharp({ create: { width: 2 + i, height: 4, channels: 3, background: '#123456' } })
                .png().toFile(prefix + '_' + i + '.png');
        }
        const encode = () => mode === 'bounded' ? prepareBakedFacesBounded(prefix) : prepareBakedFacesParallel(prefix, names);
        const original = await encode();
        expect(await encode()).toEqual(original);
    });
});
