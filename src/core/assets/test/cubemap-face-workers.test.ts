import sharp from 'sharp';
import { equirectToCubemapFaces, InterpolationType } from '../asset-handler/assets/utils/equirect-cubemap-faces';
import { disposeCubemapFacePool, getCubemapFacePoolStats } from '../asset-handler/assets/utils/cubemap-face-pool';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('cubemap face worker pool', () => {
    const key = 'COCOS_PERF_CUBEMAP_FACE_WORKERS';
    const powKey = 'COCOS_PERF_CUBEMAP_POW_LUT';
    let savedFace: string | undefined;
    let savedPow: string | undefined;

    beforeEach(() => {
        savedFace = process.env[key];
        savedPow = process.env[powKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedFace === undefined) delete process.env[key];
        else process.env[key] = savedFace;
        if (savedPow === undefined) delete process.env[powKey];
        else process.env[powKey] = savedPow;
        refreshPerfSwitchCache();
    });

    afterAll(async () => {
        await disposeCubemapFacePool();
    });

    it('is enabled by default and obeys COCOS_PERF_* falsy values', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('cubemapFaceWorkers')).toBe(true);
        for (const raw of ['0', 'false', 'off', 'no']) {
            process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('cubemapFaceWorkers')).toBe(false);
        }
    });

    it('produces byte-identical faces to serial path across option matrix and real pool execution', async () => {
        for (const [w, h, ch] of [[96, 48, 3], [128, 64, 4]] as const) {
            const raw = Buffer.alloc(w * h * ch);
            for (let i = 0; i < raw.length; i++) raw[i] = (i * 131 + 37) & 0xff;
            const src = () => sharp(raw, { raw: { width: w, height: h, channels: ch } });

            for (const isRGBE of [false, true]) {
                for (const interpolation of [InterpolationType.BILINEAR, InterpolationType.NEAREST]) {
                    for (const flipTheta of [false, true]) {
                        for (const powLut of ['0', '1']) {
                            process.env[powKey] = powLut;
                            process.env[key] = '0';
                            refreshPerfSwitchCache();
                            const serial = await equirectToCubemapFaces(src(), 16, { isRGBE, interpolation, flipTheta });
                            process.env[key] = '1';
                            refreshPerfSwitchCache();
                            const parallel = await equirectToCubemapFaces(src(), 16, { isRGBE, interpolation, flipTheta });
                            expect(parallel.length).toBe(6);
                            for (let f = 0; f < 6; f++) {
                                expect(parallel[f].width).toBe(serial[f].width);
                                expect(parallel[f].height).toBe(serial[f].height);
                                expect(Buffer.compare(Buffer.from(parallel[f].data), Buffer.from(serial[f].data))).toBe(0);
                            }
                        }
                    }
                }
            }
        }
        const st = getCubemapFacePoolStats();
        expect(st.completedWorkerJobs).toBeGreaterThan(0);
        expect(st.serialFallbacks).toBe(0);
    }, 60000);

    it('isolates concurrent overlapping caller calls in FIFO queue', async () => {
        const mk = (seed: number) => {
            const w = 128, h = 64;
            const raw = Buffer.alloc(w * h * 4);
            for (let i = 0; i < raw.length; i++) raw[i] = (i * seed + 7) & 0xff;
            return sharp(raw, { raw: { width: w, height: h, channels: 4 } });
        };
        process.env[powKey] = '0';
        process.env[key] = '0';
        refreshPerfSwitchCache();
        const s1 = await equirectToCubemapFaces(mk(11), 24, { isRGBE: true });
        const s2 = await equirectToCubemapFaces(mk(29), 24, { isRGBE: true });

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const [p1, p2] = await Promise.all([
            equirectToCubemapFaces(mk(11), 24, { isRGBE: true }),
            equirectToCubemapFaces(mk(29), 24, { isRGBE: true }),
        ]);
        for (let f = 0; f < 6; f++) {
            expect(Buffer.compare(Buffer.from(p1[f].data), Buffer.from(s1[f].data))).toBe(0);
            expect(Buffer.compare(Buffer.from(p2[f].data), Buffer.from(s2[f].data))).toBe(0);
        }
    }, 30000);
});
