import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import pathMod from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Packer = require('pngjs/lib/packer');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pngConstants = require('pngjs/lib/constants');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const bitPacker = require('pngjs/lib/bitpacker');

let installed = false;
let originalFilterData: (data: Buffer, width: number, height: number) => Buffer;
type PngFilterFn = (data: Buffer, w: number, h: number, ft: number, bd: number, bpp: number) => Buffer;
interface PngFilterWasmModule { pngFilterBuffer: PngFilterFn; pngFilterFastBuffer?: PngFilterFn }
let cachedWasmModule: PngFilterWasmModule | null | undefined;

function resolvePngFilterWasm(): PngFilterWasmModule | null {
    if (cachedWasmModule !== undefined) return cachedWasmModule;
    cachedWasmModule = null;
    const candidates: string[] = [];
    try { candidates.push(require.resolve('@cocos/png-filter-wasm')); } catch (err) { console.warn(`[wasm-png-filter] require.resolve failed, using workspace path: ${(err as Error)?.message || err}`); }
    candidates.push(pathMod.resolve(__dirname, '../../../../../../../png-filter-wasm'));
    for (const c of candidates) {
        try {
            const m = require(c);
            if (m && typeof m.pngFilterBuffer === 'function') { cachedWasmModule = m; return m; }
        } catch (err) {
            console.warn(`[wasm-png-filter] failed loading ${c}: ${(err as Error)?.message || err}`);
        }
    }
    return null;
}

export function installWasmPngFilter(): void {
    if (installed) return;
    installed = true;
    originalFilterData = Packer.prototype.filterData;

    Packer.prototype.filterData = function (data: Buffer, width: number, height: number): Buffer {
        if (isPerfSwitchEnabled('wasmPngFilter')) {
            const opts = this._options || {};
            const ft = (typeof opts.filterType === 'number') ? opts.filterType : -2;
            const bpp = pngConstants.COLORTYPE_TO_BPP_MAP[opts.colorType];
            try {
                const mod = resolvePngFilterWasm();
                if (mod) {
                    const packedData = bitPacker(data, width, height, opts);
                    const bitDepth = opts.bitDepth || 8;
                    if (isPerfSwitchEnabled('wasmPngFilterV2')) {
                        if (typeof mod.pngFilterFastBuffer === 'function') {
                            return mod.pngFilterFastBuffer(packedData, width, height, ft, bitDepth, bpp);
                        }
                        console.warn('[wasm-png-filter] pngFilterFastBuffer unavailable, falling back to V1 WASM');
                    }
                    return mod.pngFilterBuffer(packedData, width, height, ft, bitDepth, bpp);
                }
                console.warn('[wasm-png-filter] module unavailable, falling back to original filterData');
            } catch (err) {
                console.warn(`[wasm-png-filter] filter failed, falling back to original: ${(err as Error)?.message || err}`);
            }
        }
        return originalFilterData.call(this, data, width, height);
    };
}
