import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildSharedInDataView, disposeCubemapFacePool, getCubemapFacePoolStats, runCubemapFacesInWorkers } from '../asset-handler/assets/utils/cubemap-face-pool';
import { encodeEquirectFacesParallel, prepareBakedFacesParallel } from '../asset-handler/assets/utils/cubemap-face-encode';

describe('cubemapFaceParallel (Wave 104)', () => {
    const key = 'COCOS_PERF_CUBEMAP_FACE_PARALLEL';
    const faceWorkersKey = 'COCOS_PERF_CUBEMAP_FACE_WORKERS';
    let savedKey: string | undefined;
    let savedFaceWorkers: string | undefined;

    beforeEach(() => {
        savedKey = process.env[key];
        savedFaceWorkers = process.env[faceWorkersKey];
        process.env[faceWorkersKey] = '1';
        refreshPerfSwitchCache();
    });

    afterEach(async () => {
        if (savedKey === undefined) delete process.env[key];
        else process.env[key] = savedKey;
        if (savedFaceWorkers === undefined) delete process.env[faceWorkersKey];
        else process.env[faceWorkersKey] = savedFaceWorkers;
        refreshPerfSwitchCache();
        await disposeCubemapFacePool();
    });

    afterAll(async () => {
        await disposeCubemapFacePool();
    });

    it('defaults to disabled and obeys falsy/truthy env values', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('cubemapFaceParallel')).toBe(false);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('cubemapFaceParallel')).toBe(false);
        }
        for (const v of ['1', 'true', 'on', 'yes']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('cubemapFaceParallel')).toBe(true);
        }
    });

    it('buildSharedInDataView copies into SharedArrayBuffer without aliasing caller buffer', () => {
        const src = new Uint8Array(4096);
        for (let i = 0; i < src.length; i++) src[i] = (i * 17 + 3) & 0xff;
        const view = buildSharedInDataView(src)!;
        expect(view).toBeDefined();
        expect(view.buffer).toBeInstanceOf(SharedArrayBuffer);
        expect(view.byteLength).toBe(src.byteLength);
        expect(Buffer.compare(Buffer.from(view), Buffer.from(src))).toBe(0);
        view[0] = 255;
        expect(src[0]).not.toBe(255);
    });

    it('runCubemapFacesInWorkers SAB path matches clone path byte-for-byte via real worker threads with zero serial fallbacks', async () => {
        const w = 256, h = 128;
        const raw = new Uint8Array(w * h * 4);
        for (let i = 0; i < raw.length; i++) raw[i] = (i * 31 + (i >> 5)) & 0xff;

        const inPixels = { width: w, height: h, data: raw };
        process.env[key] = '0';
        refreshPerfSwitchCache();
        await disposeCubemapFacePool();
        const before = getCubemapFacePoolStats();
        const offFaces = await runCubemapFacesInWorkers(inPixels, 32, { isRGBE: true, interpolation: 'bilinear', flipTheta: false }, false);
        const midStats = getCubemapFacePoolStats();

        process.env[key] = '1';
        refreshPerfSwitchCache();
        await disposeCubemapFacePool();
        const onFaces = await runCubemapFacesInWorkers(inPixels, 32, { isRGBE: true, interpolation: 'bilinear', flipTheta: false }, false);
        const after = getCubemapFacePoolStats();

        expect(midStats.serialFallbacks).toBe(before.serialFallbacks);
        expect(after.serialFallbacks).toBe(midStats.serialFallbacks);
        expect(midStats.completedWorkerJobs - before.completedWorkerJobs).toBe(6);
        expect(after.completedWorkerJobs - midStats.completedWorkerJobs).toBe(6);

        expect(onFaces.length).toBe(6);
        for (let f = 0; f < 6; f++) {
            expect(onFaces[f].width).toBe(offFaces[f].width);
            expect(onFaces[f].height).toBe(offFaces[f].height);
            expect(Buffer.compare(Buffer.from(onFaces[f].data), Buffer.from(offFaces[f].data))).toBe(0);
        }
    }, 30000);

    it('encodeEquirectFacesParallel outputs byte-identical PNG buffers and identical key order to serial path', async () => {
        const faceSize = 24;
        const faceArray = Array.from({ length: 6 }, (_, f) => {
            const data = new Uint8Array(faceSize * faceSize * 4);
            for (let i = 0; i < data.length; i++) data[i] = (i * 13 + f * 29) & 0xff;
            return { data };
        });

        const serialKeys = ['right', 'left', 'top', 'bottom', 'front', 'back'] as const;
        const expectedMap: Record<string, Buffer> = {};
        for (let i = 0; i < 6; i++) {
            expectedMap[serialKeys[i]] = await sharp(Buffer.from(faceArray[i].data), { raw: { width: faceSize, height: faceSize, channels: 4 } })
                .toFormat('png')
                .toBuffer();
        }

        for (const fmt of ['png', undefined] as const) {
            const got = await encodeEquirectFacesParallel(faceArray, faceSize, fmt);
            expect(Object.keys(got)).toEqual(['right', 'left', 'top', 'bottom', 'front', 'back']);
            for (const k of serialKeys) {
                expect(Buffer.compare(got[k], expectedMap[k])).toBe(0);
            }
        }

        await expect(encodeEquirectFacesParallel(faceArray.slice(0, 5), faceSize, 'png')).rejects.toThrow('Failed to resolve equirectangular projection image.');
    }, 30000);

    it('prepareBakedFacesParallel matches sequential per-face sharp metadata and png encoding byte-for-byte', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w104-baked-'));
        const outWithoutExtname = path.join(dir, 'mipmap');
        const faces = ['right', 'left', 'top', 'bottom', 'front', 'back'];
        try {
            const sizes = [64, 32, 16, 8, 4, 2];
            for (let i = 0; i < 6; i++) {
                const s = sizes[i];
                const raw = Buffer.alloc(s * s * 4);
                for (let j = 0; j < raw.length; j++) raw[j] = (j * 7 + i * 41) & 0xff;
                await sharp(raw, { raw: { width: s, height: s, channels: 4 } }).png().toFile(`${outWithoutExtname}_${i}.png`);
            }

            const expected = [];
            for (let i = 0; i < 6; i++) {
                const imageFace = sharp(`${outWithoutExtname}_${i}.png`);
                const meta = await imageFace.metadata();
                const width = meta.width!;
                const faceImageData = await imageFace.toFormat(sharp.format.png).toBuffer();
                expected.push({ width, faceImageData });
            }

            const got = await prepareBakedFacesParallel(outWithoutExtname, faces);
            expect(got.length).toBe(6);
            for (let i = 0; i < 6; i++) {
                expect(got[i].width).toBe(expected[i].width);
                expect(Buffer.compare(got[i].faceImageData, expected[i].faceImageData)).toBe(0);
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 30000);
});
