import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { estimateCalibratedDistributedJobMs, estimateDistributedJobMs } from '../distributed/estimate-job-ms';

describe('lptCalibratedEstimate switch and calibrated LPT weights', () => {
    const envKey = 'COCOS_PERF_LPT_CALIBRATED_ESTIMATE';
    let saved: string | undefined;

    beforeEach(() => {
        saved = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[envKey];
        else process.env[envKey] = saved;
        refreshPerfSwitchCache();
    });

    it('defaults to false before A/B and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('lptCalibratedEstimate')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('lptCalibratedEstimate')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('lptCalibratedEstimate')).toBe(true);
    });

    it('ranks typical image above median gltf and gltf above material/json/directory (true LPT by measured execMs)', () => {
        const medianGltf = estimateCalibratedDistributedJobMs({ importerName: 'gltf', size: 0.047 * 1024 * 1024, source: 'a.gltf' });
        const medianPng = estimateCalibratedDistributedJobMs({ importerName: 'image', size: 0.224 * 1024 * 1024, source: 'b.png' });
        const tgaLarge = estimateCalibratedDistributedJobMs({ importerName: 'image', size: 1.74 * 1024 * 1024, source: 'c.tga' });
        const hdr = estimateCalibratedDistributedJobMs({ importerName: 'image', size: 0.476 * 1024 * 1024, source: '0.hdr' });
        const mat = estimateCalibratedDistributedJobMs({ importerName: 'material', size: 1024, source: 'a.mtl' });
        const json = estimateCalibratedDistributedJobMs({ importerName: 'json', size: 1024 });
        const dir = estimateCalibratedDistributedJobMs({ importerName: 'directory', size: 0 });

        expect(hdr).toBeGreaterThan(tgaLarge);
        expect(tgaLarge).toBeGreaterThan(medianPng);
        expect(medianPng).toBeGreaterThan(medianGltf);
        expect(medianGltf).toBeGreaterThan(mat);
        expect(mat).toBeGreaterThan(json);
        expect(json).toBeGreaterThan(dir);

        const legacyGltf = estimateDistributedJobMs({ importerName: 'gltf', size: 0.047 * 1024 * 1024, source: 'a.gltf' });
        const legacyPng = estimateDistributedJobMs({ importerName: 'image', size: 0.224 * 1024 * 1024, source: 'b.png' });
        expect(legacyGltf).toBeGreaterThan(legacyPng);
        expect(medianGltf).toBeLessThan(20);
    });

    it('handles bad sizes and unknown importers deterministically without changing legacy estimator', () => {
        for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
            const v = estimateCalibratedDistributedJobMs({ importerName: 'unknown', size: bad, source: 'x' });
            expect(Number.isFinite(v)).toBe(true);
            expect(v).toBe(8);
        }
        expect(estimateCalibratedDistributedJobMs({ importerName: 'fbx', size: 10 * 1024 * 1024 })).toBe(
            estimateDistributedJobMs({ importerName: 'fbx', size: 10 * 1024 * 1024 }),
        );
    });
});
