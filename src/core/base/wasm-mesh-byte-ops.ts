import { isPerfSwitchEnabled } from './perf-switches';
import pathMod from 'path';

interface MeshByteOpsWasmModule {
    murmurHash2FromView: (srcBuffer: ArrayBufferLike, srcByteOffset: number, byteLength: number, seed: number) => number;
    packTightFloat32IntoView: (srcBuffer: ArrayBufferLike, srcByteOffset: number, dstBuffer: ArrayBufferLike, dstByteOffset: number, byteLength: number) => boolean;
}

let cachedModule: MeshByteOpsWasmModule | null | undefined;

function resolveMeshByteOpsWasm(): MeshByteOpsWasmModule | null {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = null;
    const candidates: string[] = [];
    try { candidates.push(require.resolve('accessor-row-pack-wasm')); } catch (err) { console.warn(`[wasm-mesh-byte-ops] require.resolve failed, using workspace path: ${(err as Error)?.message || err}`); }
    candidates.push(pathMod.resolve(__dirname, '../../../../accessor-row-pack-wasm'));
    for (const c of candidates) {
        try {
            const m = require(c) as MeshByteOpsWasmModule;
            if (m && typeof m.murmurHash2FromView === 'function' && typeof m.packTightFloat32IntoView === 'function') {
                cachedModule = m;
                return m;
            }
        } catch (err) {
            console.warn(`[wasm-mesh-byte-ops] failed loading ${c}: ${(err as Error)?.message || err}`);
        }
    }
    return null;
}

export function tryWasmMurmurHash2(input: Uint8Array, seed: number): number | null {
    if (input.byteOffset + input.byteLength > input.buffer.byteLength) {
        console.warn(`[wasm-mesh-byte-ops] hash span exceeds ArrayBuffer, falling back to JS hash: off=${input.byteOffset} len=${input.byteLength}`);
        return null;
    }
    try {
        const mod = resolveMeshByteOpsWasm();
        if (!mod) {
            console.warn('[wasm-mesh-byte-ops] module unavailable, falling back to JS hash');
            return null;
        }
        return mod.murmurHash2FromView(input.buffer, input.byteOffset, input.byteLength, seed);
    } catch (err) {
        console.warn(`[wasm-mesh-byte-ops] WASM hash failed, falling back to JS hash: ${(err as Error)?.message || err}`);
        return null;
    }
}

/**
 * Tight float32 byte copy guarded by WASM SIMD NaN scan. Returns true only when input span has zero
 * NaNs and dst span has been fully written via native TypedArray.set. Returns false with dst untouched
 * when switch is off, any NaN exists, span invalid, or WASM unavailable — so caller runs exact loop.
 */
export function tryWasmTightFloat32Copy(inputBuffer: DataView, outputBuffer: DataView, byteLength: number): boolean {
    if (!isPerfSwitchEnabled('wasmMeshByteOps')) {
        return false;
    }
    if (byteLength < 0 || byteLength % 4 !== 0 || byteLength > inputBuffer.byteLength || byteLength > outputBuffer.byteLength) {
        console.warn(`[wasm-mesh-byte-ops] invalid float32 byteLength=${byteLength} for views (${inputBuffer.byteLength}, ${outputBuffer.byteLength}), using JS loop`);
        return false;
    }
    if (byteLength === 0) {
        return true;
    }
    try {
        const mod = resolveMeshByteOpsWasm();
        if (!mod) {
            console.warn('[wasm-mesh-byte-ops] module unavailable, using JS float32 loop');
            return false;
        }
        return mod.packTightFloat32IntoView(inputBuffer.buffer, inputBuffer.byteOffset, outputBuffer.buffer, outputBuffer.byteOffset, byteLength);
    } catch (err) {
        console.warn(`[wasm-mesh-byte-ops] WASM float32 copy failed, using JS loop: ${(err as Error)?.message || err}`);
        return false;
    }
}
