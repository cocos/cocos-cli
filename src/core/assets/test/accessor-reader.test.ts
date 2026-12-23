import { readAccessorComponents } from '../asset-handler/assets/utils/accessor-reader';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

describe('readAccessorComponents byte-identical copy', () => {
    const readers = {
        int8: (b: DataView, o: number) => b.getInt8(o),
        uint8: (b: DataView, o: number) => b.getUint8(o),
        int16: (b: DataView, o: number) => b.getInt16(o, true),
        uint16: (b: DataView, o: number) => b.getUint16(o, true),
        uint32: (b: DataView, o: number) => b.getUint32(o, true),
        float32: (b: DataView, o: number) => b.getFloat32(o, true),
    };
    const writers = {
        int8: (b: DataView, o: number, v: number) => b.setInt8(o, v),
        uint8: (b: DataView, o: number, v: number) => b.setUint8(o, v),
        int16: (b: DataView, o: number, v: number) => b.setInt16(o, v, true),
        uint16: (b: DataView, o: number, v: number) => b.setUint16(o, v, true),
        uint32: (b: DataView, o: number, v: number) => b.setUint32(o, v, true),
        float32: (b: DataView, o: number, v: number) => b.setFloat32(o, v, true),
    };

    it('copies tightly packed float32 at unaligned byte offsets bit-for-bit', () => {
        const src = new ArrayBuffer(1024);
        new Uint8Array(src).fill(0xab, 0, 1024);
        const values = [1.25, -3.5, 42, 0.1, -0, 1e-38, 3.4e38, NaN];
        const u16 = [1, 65535, 42, 256, 32768, 65530, 7, 1024]; u16.forEach((v, i) => new DataView(src).setUint16(3 + i * 2, v, true));
        const input = new DataView(src, 3);
        const outBuf = new ArrayBuffer(256);
        new Uint8Array(outBuf).fill(0xcd);
        const output = new DataView(outBuf, 0);
        const reader = jest.fn(readers.float32);
        const writer = jest.fn(writers.float32);

        readAccessorComponents(input, output, 2, 2, u16.length, 1, 2, readers.uint16, writers.uint16, false, true);
        expect(reader).not.toHaveBeenCalled();
        expect(writer).not.toHaveBeenCalled();
        expect(new Uint8Array(outBuf).slice(0, 16)).toEqual(new Uint8Array(src).slice(3, 19));
        expect(new Uint8Array(outBuf)[16]).toBe(0xcd);
    });

    it('matches legacy per-element DataView loop across random strides, offsets and types', () => {
        const kinds: Array<keyof typeof readers> = ['int8', 'uint8', 'int16', 'uint16', 'uint32', 'float32'];
        const sizes = { int8: 1, uint8: 1, int16: 2, uint16: 2, uint32: 4, float32: 4 };
        let seed = 12345;
        const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 0xffffffff;

        for (let iter = 0; iter < 100; iter++) {
            const kind = kinds[Math.floor(rand() * kinds.length)];
            const bpe = sizes[kind];
            const comps = 1 + Math.floor(rand() * 16);
            const count = Math.floor(rand() * 80);
            const elementBytes = comps * bpe;
            const inputStride = iter % 2 === 0 ? elementBytes : elementBytes + 4;
            const inputStart = Math.floor(rand() * 7);
            const src = new ArrayBuffer(inputStart + inputStride * (count + 4));
            for (let i = 0; i < src.byteLength; i++) new Uint8Array(src)[i] = Math.floor(rand() * 256);

            const outLegacyBuf = new ArrayBuffer(elementBytes * (count + 1) + 16);
            const outFastBuf = new ArrayBuffer(outLegacyBuf.byteLength);
            new Uint8Array(outLegacyBuf).fill(0x5a);
            new Uint8Array(outFastBuf).fill(0x5a);
            const outStride = elementBytes;
            const outputStart = 2;
            const inputView = new DataView(src, 0);

            readAccessorComponents(
                inputView, new DataView(outLegacyBuf, outputStart), inputStride, outStride,
                count, comps, bpe, readers[kind], writers[kind], kind === 'float32', false,
            );
            readAccessorComponents(
                inputView, new DataView(outFastBuf, outputStart), inputStride, outStride,
                count, comps, bpe, readers[kind], writers[kind], kind === 'float32', true,
            );
            expect(new Uint8Array(outFastBuf)).toEqual(new Uint8Array(outLegacyBuf));
        }
    });


    it('strided integer row copy skips component callbacks and matches legacy bytes', () => {
        const key = 'COCOS_PERF_ACCESSOR_ROW_COPY';
        const saved = process.env[key];
        const typedReaders: Record<string, (b: DataView, o: number) => number> = readers;
        const typedWriters: Record<string, (b: DataView, o: number, v: number) => void> = writers;
        try {
            const intPairs: Array<[keyof typeof readers, number]> = [
                ['int8', 1], ['uint8', 1], ['int16', 2], ['uint16', 2], ['uint32', 4],
            ];
            for (const [kind, bpe] of intPairs) {
                for (const [inStrideMul, outStrideMul] of [[2, 1], [1, 3], [3, 2]]) {
                    const comps = 3;
                    const elementBytes = comps * bpe;
                    const inStride = elementBytes * inStrideMul + (inStrideMul === 2 ? 1 : 0);
                    const count = 37;
                    const srcBuf = new ArrayBuffer(4096);
                    for (let i = 0; i < srcBuf.byteLength; i++) new Uint8Array(srcBuf)[i] = (i * 73 + 19) & 255;
                    const outRefBuf = new ArrayBuffer(4096);
                    const outRowBuf = new ArrayBuffer(4096);
                    new Uint8Array(outRefBuf).fill(0x66);
                    new Uint8Array(outRowBuf).fill(0x66);
                    const input = new DataView(srcBuf, 5);
                    const outStride = elementBytes * outStrideMul + 2;

                    process.env[key] = '0';
                    refreshPerfSwitchCache();
                    readAccessorComponents(input, new DataView(outRefBuf, 7), inStride, outStride, count, comps, bpe, typedReaders[kind], typedWriters[kind], false, true);

                    process.env[key] = '1';
                    refreshPerfSwitchCache();
                    let readCalls = 0;
                    let writeCalls = 0;
                    const rowReader = (b: DataView, o: number): number => { readCalls++; return typedReaders[kind](b, o); };
                    const rowWriter = (b: DataView, o: number, v: number): void => { writeCalls++; typedWriters[kind](b, o, v); };
                    readAccessorComponents(input, new DataView(outRowBuf, 7), inStride, outStride, count, comps, bpe, rowReader, rowWriter, false, true);

                    expect(readCalls).toBe(0);
                    expect(writeCalls).toBe(0);
                    expect(new Uint8Array(outRowBuf)).toEqual(new Uint8Array(outRefBuf));
                }
            }
        } finally {
            if (saved === undefined) delete process.env[key];
            else process.env[key] = saved;
            refreshPerfSwitchCache();
        }
    });

    it('float32 strided path still uses component callbacks bit-for-bit', () => {
        const key = 'COCOS_PERF_ACCESSOR_ROW_COPY';
        const saved = process.env[key];
        try {
            process.env[key] = '1';
            refreshPerfSwitchCache();
            const srcBuf = new ArrayBuffer(2048);
            for (let i = 0; i < srcBuf.byteLength; i++) new Uint8Array(srcBuf)[i] = (i * 29 + 3) & 255;
            const a = new ArrayBuffer(1024);
            const b = new ArrayBuffer(1024);
            const input = new DataView(srcBuf, 2);
            let readCalls = 0;
            let writeCalls = 0;
            const floatReader = (dv: DataView, o: number): number => { readCalls++; return readers.float32(dv, o); };
            const floatWriter = (dv: DataView, o: number, v: number): void => { writeCalls++; writers.float32(dv, o, v); };
            readAccessorComponents(input, new DataView(a, 1), 20, 12, 20, 3, 4, floatReader, floatWriter, true, true);
            expect(readCalls).toBe(60);
            expect(writeCalls).toBe(60);
            readAccessorComponents(input, new DataView(b, 1), 20, 12, 20, 3, 4, readers.float32, writers.float32, true, true);
            expect(new Uint8Array(a)).toEqual(new Uint8Array(b));
        } finally {
            if (saved === undefined) delete process.env[key];
            else process.env[key] = saved;
            refreshPerfSwitchCache();
        }
    });
    it('defaults: row copy enabled and fastMurmurImul disabled when env unset', () => {
        const savedA = process.env.COCOS_PERF_ACCESSOR_ROW_COPY;
        const savedM = process.env.COCOS_PERF_FAST_MURMUR_IMUL;
        try {
            delete process.env.COCOS_PERF_ACCESSOR_ROW_COPY;
            delete process.env.COCOS_PERF_FAST_MURMUR_IMUL;
            jest.isolateModules(() => {
                const ps = require('../../base/perf-switches');
                ps.refreshPerfSwitchCache();
                expect(ps.isPerfSwitchEnabled('accessorRowCopy')).toBe(true);
                expect(ps.isPerfSwitchEnabled('fastMurmurImul')).toBe(false);
            });
        } finally {
            if (savedA === undefined) delete process.env.COCOS_PERF_ACCESSOR_ROW_COPY;
            else process.env.COCOS_PERF_ACCESSOR_ROW_COPY = savedA;
            if (savedM === undefined) delete process.env.COCOS_PERF_FAST_MURMUR_IMUL;
            else process.env.COCOS_PERF_FAST_MURMUR_IMUL = savedM;
            refreshPerfSwitchCache();
        }
    });
});
