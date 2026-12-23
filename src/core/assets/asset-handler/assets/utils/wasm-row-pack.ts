import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import pathMod from 'path';

interface RowPackWasmModule {
    copyStridedRowsIntoView: (
        srcBuffer: ArrayBufferLike,
        srcByteOffset: number,
        srcStride: number,
        dstBuffer: ArrayBufferLike,
        dstByteOffset: number,
        dstStride: number,
        elemBytes: number,
        count: number,
    ) => void;
}

let cachedModule: RowPackWasmModule | null | undefined;
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function resolveRowPackWasm(): RowPackWasmModule | null {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = null;
    const candidates: string[] = [];
    try { candidates.push(require.resolve('accessor-row-pack-wasm')); } catch (err) { console.warn(`[wasm-row-pack] require.resolve failed, using workspace path: ${(err as Error)?.message || err}`); }
    candidates.push(pathMod.resolve(__dirname, '../../../../../../../accessor-row-pack-wasm'));
    for (const c of candidates) {
        try {
            const m = require(c) as RowPackWasmModule;
            if (m && typeof m.copyStridedRowsIntoView === 'function') { cachedModule = m; return m; }
        } catch (err) {
            console.warn(`[wasm-row-pack] failed loading ${c}: ${(err as Error)?.message || err}`);
        }
    }
    return null;
}

/**
 * Runs non-float strided byte-row copy in Rust+SIMD WASM reusing pinned WASM linear memory buffers.
 * Returns false when switch is off, module unavailable, span out of bounds, or copy fails so caller
 * executes the original JS subarray loop.
 */
export function tryCopyAccessorRowsWasm(
    inputBuffer: DataView,
    outputBuffer: DataView,
    inputStride: number,
    outputStride: number,
    count: number,
    elementBytes: number,
): boolean {
    if (!isPerfSwitchEnabled('accessorWasmRowPack') || !HOST_LITTLE_ENDIAN || count <= 0 || elementBytes <= 0) {
        return false;
    }
    const spanIn = (count - 1) * inputStride + elementBytes;
    const spanOut = (count - 1) * outputStride + elementBytes;
    if (inputBuffer.byteOffset + spanIn > inputBuffer.buffer.byteLength || outputBuffer.byteOffset + spanOut > outputBuffer.buffer.byteLength) {
        console.warn(`[wasm-row-pack] span exceeds underlying ArrayBuffer, falling back to JS loop: spanIn=${spanIn} spanOut=${spanOut}`);
        return false;
    }
    try {
        const mod = resolveRowPackWasm();
        if (!mod) {
            console.warn('[wasm-row-pack] module unavailable, falling back to JS loop');
            return false;
        }
        mod.copyStridedRowsIntoView(inputBuffer.buffer, inputBuffer.byteOffset, inputStride, outputBuffer.buffer, outputBuffer.byteOffset, outputStride, elementBytes, count);
        return true;
    } catch (err) {
        console.warn(`[wasm-row-pack] copy failed, falling back to JS loop: ${(err as Error)?.message || err}`);
        return false;
    }
}
