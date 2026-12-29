import { tryInterleaveAttributesWasm } from '../asset-handler/assets/utils/wasm-vertex-interleave';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

function referenceInterleave(attrs: ArrayBufferView[], vertexCount: number, vertexStride: number, elemBytesList: number[]): ArrayBuffer {
    const buf = new ArrayBuffer(vertexCount * vertexStride);
    const u8 = new Uint8Array(buf);
    let curOff = 0;
    for (let a = 0; a < attrs.length; a++) {
        const view = attrs[a];
        const src = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        const eb = elemBytesList[a];
        for (let v = 0; v < vertexCount; v++) {
            for (let b = 0; b < eb; b++) {
                u8[curOff + v * vertexStride + b] = src[v * eb + b];
            }
        }
        curOff += eb;
    }
    return buf;
}

describe('wasm vertex interleave byte packing', () => {
    afterEach(() => {
        delete process.env.COCOS_PERF_WASM_VERTEX_INTERLEAVE;
        refreshPerfSwitchCache();
    });

    it('produces byte-identical interleaved buffers to reference strided copy across types and strides', () => {
        const counts = [1, 2, 3, 17, 257];
        const configs: Array<Array<{ Ctor: any; comps: number; bpe: number }>> = [
            [{ Ctor: Float32Array, comps: 3, bpe: 4 }, { Ctor: Float32Array, comps: 2, bpe: 4 }],
            [{ Ctor: Float32Array, comps: 4, bpe: 4 }, { Ctor: Uint16Array, comps: 4, bpe: 2 }, { Ctor: Float32Array, comps: 3, bpe: 4 }],
            [{ Ctor: Uint8Array, comps: 3, bpe: 1 }, { Ctor: Float32Array, comps: 2, bpe: 4 }, { Ctor: Int32Array, comps: 1, bpe: 4 }],
            [{ Ctor: Uint8Array, comps: 1, bpe: 1 }, { Ctor: Int16Array, comps: 5, bpe: 2 }, { Ctor: Float32Array, comps: 12, bpe: 4 }],
        ];
        for (const list of configs) {
            for (const count of counts) {
                const attrs: ArrayBufferView[] = [];
                const elemBytesList: number[] = [];
                for (let a = 0; a < list.length; a++) {
                    const { Ctor, comps, bpe } = list[a];
                    const totalBytes = count * comps * bpe + 64;
                    const backing = new ArrayBuffer(16 + (count * comps + (a % 2 === 0 ? 40 : 0)) * bpe + 16);
                    const extra = a % 2 === 0 ? 40 : 0; // oversized backing TypedArray (more elements than vertexCount * components)
                    const ta = new Ctor(backing, 16, count * comps + extra);
                    for (let i = 0; i < ta.length; i++) ta[i] = ((i * 37 + a * 11 + count) % 200) - 50 + i * 0.25;
                    attrs.push(ta);
                    elemBytesList.push(comps * bpe);
                }
                const stride = elemBytesList.reduce((s, x) => s + x, 0);
                const expected = referenceInterleave(attrs, count, stride, elemBytesList);

                process.env.COCOS_PERF_WASM_VERTEX_INTERLEAVE = '1';
                refreshPerfSwitchCache();
                const got = new ArrayBuffer(count * stride);
                const used = tryInterleaveAttributesWasm(attrs, elemBytesList, count, stride, got);
                expect(used).toBe(true);
                expect(Buffer.from(got).equals(Buffer.from(expected))).toBe(true);

                process.env.COCOS_PERF_WASM_VERTEX_INTERLEAVE = '0';
                refreshPerfSwitchCache();
                expect(tryInterleaveAttributesWasm(attrs, elemBytesList, count, stride, new ArrayBuffer(count * stride))).toBe(false);
            }
        }
    });
});
