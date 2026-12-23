import { isPerfSwitchEnabled } from './perf-switches';
import { tryWasmMurmurHash2 } from './wasm-mesh-byte-ops';

/**
 * 与引擎 `murmurhash2_32_gc` 在 `Uint8Array` 输入下完全等价的直接下标实现。
 * 引擎版本通过 `getUint8.call(input, i)` 逐字节间接调用，大网格缓冲上间接调用开销显著；
 * 本实现保持完全相同的乘法/移位/掩码运算，保证返回的 32 位哈希值逐位一致。
 */
export function murmurHash2Uint8(input: Uint8Array, seed: number): number {
    if (isPerfSwitchEnabled('wasmMeshByteOps')) {
        const wh = tryWasmMurmurHash2(input, seed);
        if (wh !== null) {
            return wh;
        }
    }
    if (!isPerfSwitchEnabled('fastMurmurImul')) {
        return murmurHash2Uint8Legacy(input, seed);
    }
    let l = input.length;
    let h = (seed ^ l) | 0;
    let i = 0;
    while (l >= 4) {
        let k = input[i] | (input[i + 1] << 8) | (input[i + 2] << 16) | (input[i + 3] << 24);
        i += 4;
        k = Math.imul(k, 0x5bd1e995);
        k ^= k >>> 24;
        k = Math.imul(k, 0x5bd1e995);
        h = Math.imul(h, 0x5bd1e995) ^ k;
        l -= 4;
    }
    switch (l) {
        case 3:
            h ^= input[i + 2] << 16;
        // fallthrough
        case 2:
            h ^= input[i + 1] << 8;
        // fallthrough
        case 1:
            h ^= input[i];
            h = Math.imul(h, 0x5bd1e995);
            break;
        default:
            break;
    }
    h ^= h >>> 13;
    h = Math.imul(h, 0x5bd1e995);
    h ^= h >>> 15;
    return h >>> 0;
}

function murmurHash2Uint8Legacy(input: Uint8Array, seed: number): number {
    let l = input.length;
    let h = seed ^ l;
    let i = 0;
    while (l >= 4) {
        let k = (input[i] & 0xff) | ((input[i + 1] & 0xff) << 8) | ((input[i + 2] & 0xff) << 16) | ((input[i + 3] & 0xff) << 24);
        i += 4;
        k = (k & 0xffff) * 0x5bd1e995 + (((k >>> 16) * 0x5bd1e995 & 0xffff) << 16);
        k ^= k >>> 24;
        k = (k & 0xffff) * 0x5bd1e995 + (((k >>> 16) * 0x5bd1e995 & 0xffff) << 16);
        h = (h & 0xffff) * 0x5bd1e995 + (((h >>> 16) * 0x5bd1e995 & 0xffff) << 16) ^ k;
        l -= 4;
    }
    switch (l) {
        case 3:
            h ^= (input[i + 2] & 0xff) << 16;
        // fallthrough
        case 2:
            h ^= (input[i + 1] & 0xff) << 8;
        // fallthrough
        case 1:
            h ^= input[i] & 0xff;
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
