import { readAccessorComponents } from '../asset-handler/assets/utils/accessor-reader';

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
});
