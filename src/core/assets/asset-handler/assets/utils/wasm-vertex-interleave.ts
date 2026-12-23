import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import pathMod from 'path';

interface VertexPackWasmModule {
    interleaveAttributeBuffers: (
        attributeViews: ArrayBufferView[],
        vertexCount: number,
        vertexStride: number,
        outArrayBuffer: ArrayBuffer,
    ) => ArrayBuffer;
}

let cachedModule: VertexPackWasmModule | null | undefined;
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function resolveVertexPackWasm(): VertexPackWasmModule | null {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = null;
    const candidates: string[] = [];
    try { candidates.push(require.resolve('@cocos/gltf-vertex-pack-wasm')); } catch (err) { console.warn(`[wasm-vertex-pack] require.resolve failed, using workspace path: ${(err as Error)?.message || err}`); }
    candidates.push(pathMod.resolve(__dirname, '../../../../../../../gltf-vertex-pack-wasm'));
    for (const c of candidates) {
        try {
            const m = require(c) as VertexPackWasmModule;
            if (m && typeof m.interleaveAttributeBuffers === 'function') { cachedModule = m; return m; }
        } catch (err) {
            console.warn(`[wasm-vertex-pack] failed loading ${c}: ${(err as Error)?.message || err}`);
        }
    }
    return null;
}

/**
 * Packs attribute bytes per vertex into outArrayBuffer via WASM byte copy.
 * Returns false when disabled or unavailable so caller runs original DataView loop.
 */
export function tryInterleaveAttributesWasm(
    attributeDataList: ReadonlyArray<ArrayBufferView>,
    elemBytesList: ReadonlyArray<number>,
    vertexCount: number,
    vertexStride: number,
    outArrayBuffer: ArrayBuffer,
): boolean {
    if (!isPerfSwitchEnabled('wasmVertexInterleave') || !HOST_LITTLE_ENDIAN || attributeDataList.length === 0 || vertexCount === 0) {
        return false;
    }
    if (outArrayBuffer.byteLength < vertexCount * vertexStride) {
        console.warn(`[wasm-vertex-pack] outArrayBuffer too small (${outArrayBuffer.byteLength} < ${vertexCount * vertexStride}), falling back to DataView loop`);
        return false;
    }
    try {
        const mod = resolveVertexPackWasm();
        if (!mod) {
            console.warn('[wasm-vertex-pack] module unavailable, falling back to DataView loop');
            return false;
        }
        const exactViews: Uint8Array[] = new Array(attributeDataList.length);
        for (let i = 0; i < attributeDataList.length; i++) {
            const v = attributeDataList[i];
            const neededBytes = elemBytesList[i] * vertexCount;
            if (v.byteLength < neededBytes || neededBytes <= 0) {
                console.warn(`[wasm-vertex-pack] attribute ${i} byteLength ${v.byteLength} smaller than needed ${neededBytes}, falling back to DataView loop`);
                return false;
            }
            exactViews[i] = new Uint8Array(v.buffer, v.byteOffset, neededBytes);
        }
        mod.interleaveAttributeBuffers(exactViews, vertexCount, vertexStride, outArrayBuffer);
        return true;
    } catch (err) {
        console.warn(`[wasm-vertex-pack] interleave failed, falling back to DataView loop: ${(err as Error)?.message || err}`);
        return false;
    }
}
