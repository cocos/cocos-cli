import { murmurHash2Uint8 } from '../fast-hash';
import { refreshPerfSwitchCache } from '../perf-switches';

function referenceMurmurHash2(input: Uint8Array, seed: number): number {
    const getUint8ForArray = function (this: Uint8Array, idx: number): number { return this[idx]; };
    const getUint8ForString = function (this: string, idx: number): number { return this.charCodeAt(idx); };
    void getUint8ForString;
    let l = input.length;
    let h = seed ^ l;
    let i = 0;
    const getUint8 = getUint8ForArray;
    while (l >= 4) {
        let k = getUint8.call(input, i) & 0xff | (getUint8.call(input, ++i) & 0xff) << 8 | (getUint8.call(input, ++i) & 0xff) << 16 | (getUint8.call(input, ++i) & 0xff) << 24;
        k = (k & 0xffff) * 0x5bd1e995 + (((k >>> 16) * 0x5bd1e995 & 0xffff) << 16);
        k ^= k >>> 24;
        k = (k & 0xffff) * 0x5bd1e995 + (((k >>> 16) * 0x5bd1e995 & 0xffff) << 16);
        h = (h & 0xffff) * 0x5bd1e995 + (((h >>> 16) * 0x5bd1e995 & 0xffff) << 16) ^ k;
        l -= 4;
        ++i;
    }
    switch (l) {
        case 3:
            h ^= (getUint8.call(input, i + 2) & 0xff) << 16;
        case 2:
            h ^= (getUint8.call(input, i + 1) & 0xff) << 8;
        case 1:
            h ^= getUint8.call(input, i) & 0xff;
            h = (h & 0xffff) * 0x5bd1e995 + (((h >>> 16) * 0x5bd1e995 & 0xffff) << 16);
            break;
        default:
            break;
    }
    h ^= h >>> 13;
    h = (h & 0xffff) * 0x5bd1e995 + (((h >>> 16) * 0x5bd1e995 & 0xffff) << 16);
    h ^= h >>> 15;
    return h >>> 0;
}

describe('fast MurmurHash2 Uint8 equivalence and speed', () => {

    it('matches engine reference hash bit-for-bit across 10,000 varied inputs', () => {
        let state = 123456789;
        const rand = () => { state = (state * 1103515245 + 12345) >>> 0; return state >>> 24; };
        for (let n = 0; n < 10000; n++) {
            const len = n < 256 ? n : (n * 7919) % 65536;
            const arr = new Uint8Array(len);
            for (let i = 0; i < len; i++) arr[i] = rand();
            const seed = (n % 7 === 0) ? 666 : ((rand() | 0) ^ len);
            expect(murmurHash2Uint8(arr, seed)).toBe(referenceMurmurHash2(arr, seed));
        }
    });

    it('matches reference hash on large multi-megabyte buffers', () => {
        const big = new Uint8Array(8 * 1024 * 1024 + 3);
        for (let i = 0; i < big.length; i++) big[i] = (i * 37) & 255;
        expect(murmurHash2Uint8(big, 666)).toBe(referenceMurmurHash2(big, 666));
    });

    it('Math.imul path matches legacy partial-product path bit-for-bit across switch 0/1', () => {
        const key = 'COCOS_PERF_FAST_MURMUR_IMUL';
        const saved = process.env[key];
        try {
            let state = 987654321;
            const rand = () => { state = (state * 1664525 + 1013904223) >>> 0; return state; };
            process.env[key] = '0';
            refreshPerfSwitchCache();
            const legacyResults: number[] = [];
            const cases: Array<{ arr: Uint8Array; seed: number }> = [];
            for (let n = 0; n < 500; n++) {
                const len = n < 16 ? n : (n * 3571) % 32768;
                const arr = new Uint8Array(len);
                for (let i = 0; i < len; i++) arr[i] = rand() & 255;
                const seed = n % 3 === 0 ? -123456 : (rand() | 0);
                cases.push({ arr, seed });
                legacyResults.push(murmurHash2Uint8(arr, seed));
            }
            process.env[key] = '1';
            refreshPerfSwitchCache();
            cases.forEach(({ arr, seed }, idx) => {
                expect(murmurHash2Uint8(arr, seed)).toBe(legacyResults[idx]);
            });
        } finally {
            if (saved === undefined) delete process.env[key];
            else process.env[key] = saved;
            refreshPerfSwitchCache();
        }
    });
});
