import { installWasmPngFilter } from '../asset-handler/assets/utils/wasm-png-filter';
import { refreshPerfSwitchCache } from '../../base/perf-switches';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PNG } = require('pngjs');

installWasmPngFilter();

function makePixels(len: number, seed: number): Buffer {
    const b = Buffer.alloc(len);
    let s = seed >>> 0;
    for (let i = 0; i < len; i++) { s = (s * 1664525 + 1013904223) >>> 0; b[i] = s >>> 24; }
    return b;
}

async function encode(w: number, h: number, colorType: number, bitDepth: number, filterType: number, data: Buffer): Promise<Buffer> {
    const png = new PNG({ width: w, height: h, colorType, bitDepth, filterType });
    png.data = Buffer.from(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    return new Promise<Buffer>((res, rej) => { const ch: Buffer[] = []; png.on('data', (d: Buffer) => ch.push(d)); png.on('end', () => res(Buffer.concat(ch))); png.on('error', rej); png.pack(); });
}

describe('wasm PNG filter V2 SIMD128 three-way equivalence', () => {
    afterEach(() => {
        delete process.env.COCOS_PERF_WASM_PNG_FILTER;
        delete process.env.COCOS_PERF_WASM_PNG_FILTER_V2;
        refreshPerfSwitchCache();
    });

    it('matches original pngjs and V1 WASM byte-for-byte across sizes, color types, bit depths and forced filters', async () => {
        const cases: Array<{ w: number; h: number; colorType: number; bitDepth: number; filterType: number }> = [
            { w: 1, h: 1, colorType: 6, bitDepth: 8, filterType: -1 },
            { w: 2, h: 3, colorType: 6, bitDepth: 8, filterType: -1 },
            { w: 65, h: 33, colorType: 6, bitDepth: 8, filterType: 0 },
            { w: 65, h: 33, colorType: 6, bitDepth: 8, filterType: 1 },
            { w: 65, h: 33, colorType: 6, bitDepth: 8, filterType: 2 },
            { w: 65, h: 33, colorType: 6, bitDepth: 8, filterType: 3 },
            { w: 65, h: 33, colorType: 6, bitDepth: 8, filterType: 4 },
            { w: 37, h: 23, colorType: 2, bitDepth: 8, filterType: -1 },
            { w: 19, h: 21, colorType: 0, bitDepth: 8, filterType: -1 },
            { w: 11, h: 13, colorType: 4, bitDepth: 8, filterType: -1 },
            { w: 17, h: 19, colorType: 6, bitDepth: 16, filterType: -1 },
            { w: 17, h: 19, colorType: 2, bitDepth: 16, filterType: 4 },
        ];
        for (const c of cases) {
            const bpp = (c.colorType === 6 ? 4 : c.colorType === 2 ? 3 : c.colorType === 4 ? 2 : 1) * (c.bitDepth === 16 ? 2 : 1);
            const data = makePixels(c.w * c.h * bpp, c.w * 97 + c.h * 13 + c.filterType);
            process.env.COCOS_PERF_WASM_PNG_FILTER = '0';
            refreshPerfSwitchCache();
            const jsBuf = await encode(c.w, c.h, c.colorType, c.bitDepth, c.filterType, data);

            process.env.COCOS_PERF_WASM_PNG_FILTER = '1';
            process.env.COCOS_PERF_WASM_PNG_FILTER_V2 = '0';
            refreshPerfSwitchCache();
            const v1Buf = await encode(c.w, c.h, c.colorType, c.bitDepth, c.filterType, data);

            process.env.COCOS_PERF_WASM_PNG_FILTER_V2 = '1';
            refreshPerfSwitchCache();
            const v2Buf = await encode(c.w, c.h, c.colorType, c.bitDepth, c.filterType, data);

            expect(v1Buf.equals(jsBuf)).toBe(true);
            expect(v2Buf.equals(jsBuf)).toBe(true);
        }
    });
});
