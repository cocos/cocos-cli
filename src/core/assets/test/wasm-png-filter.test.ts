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

describe('wasm PNG filter equivalence', () => {
    afterEach(() => { delete process.env.COCOS_PERF_WASM_PNG_FILTER; refreshPerfSwitchCache(); });

    it('produces byte-identical PNG output across color types, filter types and bit depths', async () => {
        const cases: Array<{ w: number; h: number; colorType: number; bitDepth: number; filterType: number }> = [
            { w: 64, h: 48, colorType: 6, bitDepth: 8, filterType: -1 },
            { w: 37, h: 23, colorType: 6, bitDepth: 8, filterType: 1 },
            { w: 32, h: 32, colorType: 2, bitDepth: 8, filterType: -1 },
            { w: 19, h: 21, colorType: 0, bitDepth: 8, filterType: -1 },
            { w: 11, h: 13, colorType: 4, bitDepth: 8, filterType: -1 },
            { w: 16, h: 17, colorType: 6, bitDepth: 16, filterType: -1 },
        ];
        for (const c of cases) {
            const rgbaBytes = c.bitDepth === 16 ? 2 : 1;
            const data = makePixels(c.w * c.h * (c.colorType === 6 ? 4 : c.colorType === 2 ? 3 : c.colorType === 4 ? 2 : 1) * rgbaBytes, c.w * 31 + c.h);
            process.env.COCOS_PERF_WASM_PNG_FILTER = '0';
            refreshPerfSwitchCache();
            const offPng = new PNG({ width: c.w, height: c.h, colorType: c.colorType, bitDepth: c.bitDepth, filterType: c.filterType });
            offPng.data = Buffer.from(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
            const offBuf = await new Promise<Buffer>((res, rej) => { const ch: Buffer[] = []; offPng.on('data', (d: Buffer) => ch.push(d)); offPng.on('end', () => res(Buffer.concat(ch))); offPng.on('error', rej); offPng.pack(); });

            process.env.COCOS_PERF_WASM_PNG_FILTER = '1';
            refreshPerfSwitchCache();
            const onPng = new PNG({ width: c.w, height: c.h, colorType: c.colorType, bitDepth: c.bitDepth, filterType: c.filterType });
            onPng.data = Buffer.from(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
            const onBuf = await new Promise<Buffer>((res, rej) => { const ch: Buffer[] = []; onPng.on('data', (d: Buffer) => ch.push(d)); onPng.on('end', () => res(Buffer.concat(ch))); onPng.on('error', rej); onPng.pack(); });

            expect(onBuf.equals(offBuf)).toBe(true);
        }
    });
});
