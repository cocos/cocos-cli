import { tryHasPurelyTransparentPixelWasm, tryInvertGreenChannelWasm } from '../asset-handler/assets/image/wasm-image-byte-ops';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

function refScan(img: Buffer): boolean {
    for (let index = 0; index < img.length; index += 4) {
        if (img[index + 3] === 0) return true;
    }
    return false;
}

function refInvert(buffer: Buffer, channels: number): Buffer {
    const out = Buffer.from(buffer);
    for (let index = 1; index < out.length; index = channels + index) out[index] = 255 - out[index];
    return out;
}

describe('wasm image byte ops (alpha scan & green invert)', () => {
    afterEach(() => {
        delete process.env.COCOS_PERF_WASM_IMAGE_BYTE_OPS;
        refreshPerfSwitchCache();
    });

    it('matches JS loops byte-for-byte across sizes, channels and alpha positions', () => {
        process.env.COCOS_PERF_WASM_IMAGE_BYTE_OPS = '1';
        refreshPerfSwitchCache();
        let seed = 246813579;
        const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
        for (let t = 0; t < 300; t++) {
            const len = t < 20 ? t : rnd() % 20000;
            const b = Buffer.alloc(len);
            for (let i = 0; i < len; i++) b[i] = (t % 3 === 0 && i % 4 === 3) ? 255 : rnd() % 256;
            if (t % 7 === 0 && len >= 8) b[len - 4] = 0;
            if (t % 11 === 0 && len >= 64) b[67] = 0;
            const got = tryHasPurelyTransparentPixelWasm(b);
            expect(got).not.toBeNull();
            expect(got).toBe(refScan(b));

            const channels = [1, 2, 3, 4, 5][t % 5];
            const expected = refInvert(b, channels);
            expect(tryInvertGreenChannelWasm(b, channels)).toBe(true);
            expect(b.equals(expected)).toBe(true);
        }
    });

    it('returns fallback markers when switch is disabled', () => {
        process.env.COCOS_PERF_WASM_IMAGE_BYTE_OPS = '0';
        refreshPerfSwitchCache();
        const b = Buffer.from([1, 2, 3, 255, 4, 5, 6, 0]);
        expect(tryHasPurelyTransparentPixelWasm(b)).toBeNull();
        expect(tryInvertGreenChannelWasm(b, 4)).toBe(false);
    });
});
