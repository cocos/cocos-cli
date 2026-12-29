import { parentPort } from 'worker_threads';
import type { AnimationHashWorkerRequest, TrackHashInput } from './animation-hash-worker-pool';

// 与引擎 bundled/index.js 中 floatArrayToHashString / floatToHashString 完全相同的表达式，
// 传入的 values 由 structured clone 保留 Float32Array / Array 原类型，因此 .map 的 species 行为一致。
function floatsToHashString(values: Float32Array | number[]): string {
    return values.map((v) => Number.parseFloat(v.toPrecision(2))).join(' ');
}

function trackToHashString(track: TrackHashInput | null): string {
    if (!track) {
        return '';
    }
    // ExoticVectorLikeTrackValues.toHashString: `${isQuantized} ${...}`（此处 isQuantized 恒为 false）
    const valuesHashStr = `false ${floatsToHashString(track.values)}`;
    // ExoticTrack.toHashString: `times: ${...}; values: ${...}`
    return `times: ${floatsToHashString(track.times)}; values: ${valuesHashStr}`;
}

// 逐行复刻引擎 murmurhash2_32_gc 对 string 输入的计算（getUint8ForString = String.prototype.charCodeAt）
function murmurHash2String(input: string, seed: number): number {
    let l = input.length;
    let h = seed ^ l;
    let i = 0;
    const getUint8 = String.prototype.charCodeAt;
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
        // eslint-disable-next-line no-fallthrough
        case 2:
            h ^= (getUint8.call(input, i + 1) & 0xff) << 8;
        // eslint-disable-next-line no-fallthrough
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

export function computeExoticClipHash(payload: AnimationHashWorkerRequest['payload']): number {
    const nodeStrings = payload.nodes.map((node) => {
        const posStr = trackToHashString(node.position);
        const scaleStr = trackToHashString(node.scale);
        const rotStr = trackToHashString(node.rotation);
        return `${node.path}\n${posStr}${scaleStr}${rotStr}`;
    });
    const animHashString = nodeStrings.join('\n');
    const hashString = `Exotic:${animHashString}`;
    return murmurHash2String(hashString, 666);
}

if (parentPort) {
    parentPort.on('message', (msg: AnimationHashWorkerRequest) => {
        try {
            const hash = computeExoticClipHash(msg.payload);
            parentPort?.postMessage({ id: msg.id, hash });
        } catch (error) {
            const message = error instanceof Error ? (error.message || error.stack || String(error)) : String(error);
            parentPort?.postMessage({ id: msg.id, error: message });
        }
    });
}
