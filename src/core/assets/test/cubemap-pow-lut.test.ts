import sharp from 'sharp';
import { equirectToCubemapFaces, InterpolationType } from '../asset-handler/assets/utils/equirect-cubemap-faces';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

describe('equirectToCubemapFaces power LUT bit-exact fast path', () => {
    const key = 'COCOS_PERF_CUBEMAP_POW_LUT';
    let saved: string | undefined;

    beforeEach(() => {
        saved = process.env[key];
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
        refreshPerfSwitchCache();
    });

    it('defaults to disabled (opt-in) when env is unset', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        let enabled = false;
        jest.isolateModules(() => {
            enabled = require('../../base/perf-switches').isPerfSwitchEnabled('cubemapPowLut');
        });
        expect(enabled).toBe(false);
    });

    it('matches legacy non-LUT output byte-for-byte across RGB/RGBA, RGBE, interpolation and flipTheta', async () => {
        for (const [w, h, channels] of [[64, 32, 3], [130, 66, 4]] as const) {
            const raw = Buffer.alloc(w * h * channels);
            for (let i = 0; i < raw.length; i++) raw[i] = (i * 97 + 13) & 0xff;
            for (let i = 3; i < raw.length; i += 17) raw[i] = 0;

            for (const faceSize of [12, 24]) {
                for (const isRGBE of [false, true]) {
                    for (const interpolation of [InterpolationType.BILINEAR, InterpolationType.NEAREST]) {
                        for (const flipTheta of [false, true]) {
                            process.env[key] = '0';
                            refreshPerfSwitchCache();
                            const offFaces = await equirectToCubemapFaces(
                                sharp(raw, { raw: { width: w, height: h, channels } }), faceSize,
                                { isRGBE, interpolation, flipTheta },
                            );
                            process.env[key] = '1';
                            refreshPerfSwitchCache();
                            const onFaces = await equirectToCubemapFaces(
                                sharp(raw, { raw: { width: w, height: h, channels } }), faceSize,
                                { isRGBE, interpolation, flipTheta },
                            );
                            expect(onFaces.length).toBe(6);
                            for (let f = 0; f < 6; f++) {
                                expect(onFaces[f].width).toBe(faceSize);
                                expect(onFaces[f].height).toBe(faceSize);
                                expect(Buffer.from(onFaces[f].data)).toEqual(Buffer.from(offFaces[f].data));
                            }
                        }
                    }
                }
            }
        }
    });
});
