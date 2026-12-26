import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { readAccessorComponents } from '../asset-handler/assets/utils/accessor-reader';
import { tryCopyAccessorRowsWasm } from '../asset-handler/assets/utils/wasm-row-pack';

describe('WASM accessor row pack', () => {
    const key = 'COCOS_PERF_ACCESSOR_WASM_ROW_PACK';
    let savedRowPack: string | undefined;
    let savedFastPath: string | undefined;
    let savedRowCopy: string | undefined;

    beforeEach(() => {
        savedRowPack = process.env[key];
        savedFastPath = process.env['COCOS_PERF_GLTF_ACCESSOR_FASTPATH'];
        savedRowCopy = process.env['COCOS_PERF_ACCESSOR_ROW_COPY'];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedRowPack === undefined) delete process.env[key]; else process.env[key] = savedRowPack;
        if (savedFastPath === undefined) delete process.env['COCOS_PERF_GLTF_ACCESSOR_FASTPATH']; else process.env['COCOS_PERF_GLTF_ACCESSOR_FASTPATH'] = savedFastPath;
        if (savedRowCopy === undefined) delete process.env['COCOS_PERF_ACCESSOR_ROW_COPY']; else process.env['COCOS_PERF_ACCESSOR_ROW_COPY'] = savedRowCopy;
        refreshPerfSwitchCache();
    });

    it('defaults to off (opt-in; cold-start rowCopy branch has zero calls on cyberpunk) and honors falsy values', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('accessorWasmRowPack')).toBe(false);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('accessorWasmRowPack')).toBe(false);
        }
    });

    it('copyStridedRows via tryCopyAccessorRowsWasm matches JS rowCopy byte-for-byte including sentinel padding', () => {
        process.env[key] = '1';
        process.env['COCOS_PERF_GLTF_ACCESSOR_FASTPATH'] = '1';
        process.env['COCOS_PERF_ACCESSOR_ROW_COPY'] = '1';
        refreshPerfSwitchCache();

        for (const [elem, inS, outS, count, srcOff, dstOff] of [
            [12, 32, 12, 500, 16, 8],
            [12, 16, 16, 333, 7, 13],
            [16, 32, 16, 1024, 3, 5],
            [6, 16, 6, 257, 9, 11],
            [24, 32, 24, 128, 1, 3],
            [32, 48, 32, 77, 5, 2],
            [4, 16, 4, 1025, 17, 19],
        ] as const) {
            const src = new Uint8Array(srcOff + count * inS + 64);
            for (let i = 0; i < src.length; i++) src[i] = (i * 73 + count) & 0xff;
            const dstA = new Uint8Array(dstOff + count * outS + 64);
            const dstB = new Uint8Array(dstOff + count * outS + 64);
            for (let i = 0; i < dstA.length; i++) { const v = (i * 37 + 11) & 0xff; dstA[i] = v; dstB[i] = v; }

            const inDv = new DataView(src.buffer, srcOff, src.length - srcOff);
            const outDv = new DataView(dstB.buffer, dstOff, dstB.length - dstOff);
            const ok = tryCopyAccessorRowsWasm(inDv, outDv, inS, outS, count, elem);
            expect(ok).toBe(true);

            const refBytes = new Uint8Array(dstA.buffer);
            const srcBytes = new Uint8Array(src.buffer);
            for (let i = 0; i < count; i++) {
                const s = srcOff + i * inS;
                refBytes.set(srcBytes.subarray(s, s + elem), dstOff + i * outS);
            }
            expect(Buffer.compare(Buffer.from(dstA.buffer), Buffer.from(dstB.buffer))).toBe(0);
        }
    });

    it('readAccessorComponents produces byte-identical padded output between switch OFF and ON across random matrix', () => {
        process.env['COCOS_PERF_GLTF_ACCESSOR_FASTPATH'] = '1';
        process.env['COCOS_PERF_ACCESSOR_ROW_COPY'] = '1';

        let seed = 987654321;
        const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed; };
        const u16Reader = (dv: DataView, off: number) => dv.getUint16(off, true);
        const u16Writer = (dv: DataView, off: number, v: number) => dv.setUint16(off, v, true);
        const u8Reader = (dv: DataView, off: number) => dv.getUint8(off);
        const u8Writer = (dv: DataView, off: number, v: number) => dv.setUint8(off, v);

        for (let t = 0; t < 48; t++) {
            const bpe = t % 2 === 0 ? 2 : 1;
            const cc = [1, 2, 3, 4][t % 4];
            const elem = bpe * cc;
            const inS = elem + (t % 3) * 4;
            const outS = elem + ((t + 1) % 4) * 4;
            const count = (rnd() % 1500) + 1;
            const srcOff = 8 + (t % 7);
            const dstOff = 16 + (t % 5) * 2;
            const src = new Uint8Array(srcOff + count * inS + 32);
            for (let i = 0; i < src.length; i++) src[i] = rnd() & 0xff;
            const dst1 = new Uint8Array(dstOff + count * outS + 32);
            const dst2 = new Uint8Array(dstOff + count * outS + 32);
            for (let i = 0; i < dst1.length; i++) { const v = rnd() & 0xff; dst1[i] = v; dst2[i] = v; }

            const inView1 = new DataView(src.buffer, srcOff, src.length - srcOff);
            const inView2 = new DataView(src.buffer, srcOff, src.length - srcOff);

            process.env[key] = '0';
            refreshPerfSwitchCache();
            readAccessorComponents(inView1, new DataView(dst1.buffer, dstOff, dst1.length - dstOff), inS, outS, count, cc, bpe,
                bpe === 2 ? u16Reader : u8Reader, bpe === 2 ? u16Writer : u8Writer, false);

            process.env[key] = '1';
            refreshPerfSwitchCache();
            readAccessorComponents(inView2, new DataView(dst2.buffer, dstOff, dst2.length - dstOff), inS, outS, count, cc, bpe,
                bpe === 2 ? u16Reader : u8Reader, bpe === 2 ? u16Writer : u8Writer, false);

            expect(Buffer.compare(Buffer.from(dst1.buffer), Buffer.from(dst2.buffer))).toBe(0);
        }
    });

    it('falls back cleanly with a logged warning when span or switch requires JS path', () => {
        process.env[key] = '1';
        refreshPerfSwitchCache();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const small = new Uint8Array(64);
            const inDv = new DataView(small.buffer);
            const outDv = new DataView(small.buffer);
            // count * stride exceeds underlying buffer: helper returns false with console.warn
            const r = tryCopyAccessorRowsWasm(inDv, outDv, 32, 32, 100, 12);
            expect(r).toBe(false);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[wasm-row-pack]'));

            // Switch off returns false without invoking WASM
            warnSpy.mockClear();
            process.env[key] = '0';
            refreshPerfSwitchCache();
            expect(tryCopyAccessorRowsWasm(inDv, outDv, 4, 4, 2, 4)).toBe(false);
        } finally {
            warnSpy.mockRestore();
        }
    });
});
