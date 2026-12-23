import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { murmurHash2Uint8 } from '../../base/fast-hash';
import { readAccessorComponents } from '../asset-handler/assets/utils/accessor-reader';

describe('WASM mesh byte ops', () => {
    const key = 'COCOS_PERF_WASM_MESH_BYTE_OPS';
    let saved: Record<string, string | undefined>;

    beforeEach(() => {
        saved = {
            [key]: process.env[key],
            fastMurmurImul: process.env['COCOS_PERF_FAST_MURMUR_IMUL'],
            accessorRowCopy: process.env['COCOS_PERF_ACCESSOR_ROW_COPY'],
            gltfFast: process.env['COCOS_PERF_GLTF_ACCESSOR_FASTPATH'],
            rowPack: process.env['COCOS_PERF_ACCESSOR_WASM_ROW_PACK'],
        };
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
        refreshPerfSwitchCache();
    });

    it('wasmMeshByteOps default is true and accessorWasmRowPack stays opt-in false; falsy values parsed', () => {
        delete process.env[key];
        delete process.env['COCOS_PERF_ACCESSOR_WASM_ROW_PACK'];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('wasmMeshByteOps')).toBe(true);
        expect(isPerfSwitchEnabled('accessorWasmRowPack')).toBe(false);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('wasmMeshByteOps')).toBe(false);
        }
    });

    it('murmurHash2Uint8 matches Legacy and Imul JS paths bit-exactly across seeds, lengths and offsets', () => {
        let s = 13579;
        const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s; };
        const seeds = [0, 1, 666, 0x7fffffff, 0x80000000, 0xffffffff];
        for (let t = 0; t < 80; t++) {
            const len = t < 24 ? t : rnd() % 50000;
            const off = t % 11;
            const buf = new Uint8Array(off + len + 16);
            for (let i = 0; i < buf.length; i++) buf[i] = rnd() & 0xff;
            const view = new Uint8Array(buf.buffer, off, len);
            const seed = t % 3 === 0 ? seeds[t % seeds.length] : rnd();

            process.env['COCOS_PERF_FAST_MURMUR_IMUL'] = '0';
            process.env[key] = '0';
            refreshPerfSwitchCache();
            const legacy = murmurHash2Uint8(view, seed);

            process.env['COCOS_PERF_FAST_MURMUR_IMUL'] = '1';
            refreshPerfSwitchCache();
            const imul = murmurHash2Uint8(view, seed);
            expect(imul).toBe(legacy);

            process.env[key] = '1';
            refreshPerfSwitchCache();
            const wasm = murmurHash2Uint8(view, seed);
            expect(wasm).toBe(legacy);
            expect(Number.isInteger(wasm) && wasm >= 0 && wasm <= 0xffffffff).toBe(true);
        }
    });

    it('tight float32 bulk byte copy matches float32 loop for non-NaN and NaN-containing patterns via fallback', () => {
        process.env['COCOS_PERF_GLTF_ACCESSOR_FASTPATH'] = '1';
        process.env[key] = '0';
        refreshPerfSwitchCache();

        const reader = (dv: DataView, off: number) => dv.getFloat32(off, true);
        const writer = (dv: DataView, off: number, v: number) => dv.setFloat32(off, v, true);

        for (const [cc, count] of [[3, 4000], [4, 1500], [2, 800], [16, 120], [1, 9000]] as const) {
            for (const allowNaN of [false, true]) {
                const elem = cc * 4;
                const spanBytes = count * elem;
                const src = new Uint8Array(8 + spanBytes + 16);
                const srcDv = new DataView(src.buffer);
                let written = 0;
                let state = 0x31415926;
                while (written < spanBytes) {
                    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
                    srcDv.setUint32(8 + written, state, true);
                    if (!allowNaN) {
                        const f = srcDv.getFloat32(8 + written, true);
                        if (Number.isNaN(f)) srcDv.setUint32(8 + written, 0x3f800000, true);
                    }
                    written += 4;
                }
                const dstA = new Uint8Array(8 + spanBytes + 16);
                const dstB = new Uint8Array(8 + spanBytes + 16);
                for (let i = 0; i < dstA.length; i++) { dstA[i] = 0xaa; dstB[i] = 0xaa; }

                readAccessorComponents(new DataView(src.buffer, 8, spanBytes), new DataView(dstA.buffer, 8, spanBytes), elem, elem, count, cc, 4, reader, writer, true);

                process.env[key] = '1';
                refreshPerfSwitchCache();
                readAccessorComponents(new DataView(src.buffer, 8, spanBytes), new DataView(dstB.buffer, 8, spanBytes), elem, elem, count, cc, 4, reader, writer, true);
                expect(Buffer.compare(Buffer.from(dstA.buffer), Buffer.from(dstB.buffer))).toBe(0);

                process.env[key] = '0';
                refreshPerfSwitchCache();
            }
        }

        // Strided float32 still uses original loop on both paths
        const inS = 32, outS = 16, count = 500, cc = 3, elem = 12;
        const src = new Uint8Array(inS * count);
        for (let i = 0; i < src.length; i++) src[i] = (i * 19) & 0xff;
        const d1 = new Uint8Array(outS * count + 16);
        const d2 = new Uint8Array(outS * count + 16);
        process.env[key] = '0';
        refreshPerfSwitchCache();
        readAccessorComponents(new DataView(src.buffer), new DataView(d1.buffer), inS, outS, count, cc, 4, reader, writer, true);
        process.env[key] = '1';
        refreshPerfSwitchCache();
        readAccessorComponents(new DataView(src.buffer), new DataView(d2.buffer), inS, outS, count, cc, 4, reader, writer, true);
        expect(Buffer.compare(Buffer.from(d1.buffer), Buffer.from(d2.buffer))).toBe(0);
    });
});
