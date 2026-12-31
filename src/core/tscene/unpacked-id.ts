/**
 * Zero-dependency deterministic fileId derivation and chain-folding helpers for
 * Prefab Unpack. Must remain free of Node built-in imports (`node:crypto`, `Buffer`)
 * so it can be bundled directly into the browser `dist/scene-runtime` bundle.
 */

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8Bytes(input: string): Uint8Array {
    // Note: lone UTF-16 surrogates are encoded consistently as 3-byte sequences by both producer and decoder.
    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
        let cp = input.charCodeAt(i);
        if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
            const low = input.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) {
                cp = ((cp - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
                i++;
            }
        }
        if (cp < 0x80) {
            out.push(cp);
        } else if (cp < 0x800) {
            out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
        } else if (cp < 0x10000) {
            out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
            out.push(
                0xf0 | (cp >> 18),
                0x80 | ((cp >> 12) & 0x3f),
                0x80 | ((cp >> 6) & 0x3f),
                0x80 | (cp & 0x3f),
            );
        }
    }
    return new Uint8Array(out);
}

function sha256Bytes(bytes: Uint8Array): Uint8Array {
    const bitLenHi = Math.floor(bytes.length / 0x20000000);
    const bitLenLo = (bytes.length << 3) >>> 0;
    const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, bitLenHi, false);
    view.setUint32(paddedLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);
    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const w15 = w[i - 15];
            const w2 = w[i - 2];
            const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
            const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }

        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;
        let f = h5;
        let g = h6;
        let h = h7;

        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;

            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }

        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }

    const digest = new Uint8Array(32);
    const dv = new DataView(digest.buffer);
    dv.setUint32(0, h0, false);
    dv.setUint32(4, h1, false);
    dv.setUint32(8, h2, false);
    dv.setUint32(12, h3, false);
    dv.setUint32(16, h4, false);
    dv.setUint32(20, h5, false);
    dv.setUint32(24, h6, false);
    dv.setUint32(28, h7, false);
    return digest;
}

function encodeBase64Prefix22(bytes: Uint8Array): string {
    // 22 base64 chars come from the first 132 bits; 6 full 3-byte triplets (18 bytes) produce 24 chars, then slice(0, 22).
    let out = '';
    for (let i = 0; i < 18; i += 3) {
        const b0 = bytes[i];
        const b1 = bytes[i + 1];
        const b2 = bytes[i + 2];
        out += BASE64_ALPHABET[(b0 >> 2) & 0x3f];
        out += BASE64_ALPHABET[((b0 & 0x03) << 4) | ((b1 >> 4) & 0x0f)];
        out += BASE64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 >> 6) & 0x03)];
        out += BASE64_ALPHABET[b2 & 0x3f];
    }
    return out.slice(0, 22);
}

/**
 * Deterministic 22-char fileId for an unpacked prefab object:
 * `base64(sha256("unpack\0" + instFileId + "\0" + oldLocalId)).slice(0, 22)`.
 * Domain-tagged so it never collides with `derivedChainedNodeFileId(a, b)` (`"${a}\0${b}"`).
 */
export function derivedUnpackedFileId(instFileId: string, oldLocalId: string): string {
    return encodeBase64Prefix22(sha256Bytes(utf8Bytes(`unpack\0${instFileId}\0${oldLocalId}`)));
}

/** Left-to-right fold for recursive unpacks: `[a, b, c]` -> `H(H(a, b), c)`. */
export function foldUnpackedChainLeft(chain: readonly string[]): string {
    if (chain.length === 0) return '';
    let acc = chain[0];
    for (let i = 1; i < chain.length; i++) {
        acc = derivedUnpackedFileId(acc, chain[i]);
    }
    return acc;
}

export const MAX_UNPACKED_FOLD_CHAIN_LENGTH = 8;
const UNPACKED_FOLD_CHAIN_HARD_LIMIT = 16;

/** Fold orders grow exponentially. Only allow an explicit integer to raise the default. */
export function normalizeMaxUnpackedFoldChainLength(value: unknown): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 2
        ? Math.min(value, UNPACKED_FOLD_CHAIN_HARD_LIMIT)
        : MAX_UNPACKED_FOLD_CHAIN_LENGTH;
}

/**
 * Enumerates all unique proper reductions of `chain` obtained by recursively folding
 * any adjacent pair `(s[i], s[i+1]) -> derivedUnpackedFileId(s[i], s[i+1])`, plus
 * kept-nested-mount prefix propagation `(foldedInst, origSeg) -> (foldedInst, H(foldedInst, origSeg))`
 * for objects that an unpacked prefab had mounted onto a kept nested instance (`removeNested=false`).
 *
 * Memoize spans up to the default limit. For longer chains, the decoder can reject
 * impossible instance prefixes and leaf IDs before collecting results.
 */
export function enumerateUnpackedChains(
    chain: readonly string[],
    maxLen: number = MAX_UNPACKED_FOLD_CHAIN_LENGTH,
    acceptsId?: (id: string, isLeaf: boolean) => boolean,
): string[][] {
    const n = chain.length;
    if (n < 2 || n > maxLen || n > UNPACKED_FOLD_CHAIN_HARD_LIMIT) return [];

    // Memoize pair hashes within this invocation.
    const pairCache = new Map<string, string>();
    const hashPair = (a: string, b: string): string => {
        const k = `${a}\0${b}`;
        let h = pairCache.get(k);
        if (h === undefined) {
            h = derivedUnpackedFileId(a, b);
            pairCache.set(k, h);
        }
        return h;
    };

    // Interval DP: spanValues[l][r] = unique folded single IDs representing chain[l..r-1].
    const spanValues: string[][][] = Array.from({ length: n + 1 }, () =>
        Array.from({ length: n + 1 }, () => []),
    );
    for (let i = 0; i < n; i++) {
        spanValues[i][i + 1] = [chain[i]];
    }
    const memoLength = Math.min(n, MAX_UNPACKED_FOLD_CHAIN_LENGTH);
    for (let len = 2; len <= memoLength; len++) {
        for (let l = 0; l + len <= n; l++) {
            const r = l + len;
            const seen = new Set<string>();
            const list: string[] = [];
            for (let mid = l + 1; mid < r; mid++) {
                const lefts = spanValues[l][mid];
                const rights = spanValues[mid][r];
                for (const lv of lefts) {
                    for (const rv of rights) {
                        const h = hashPair(lv, rv);
                        if (!seen.has(h)) {
                            seen.add(h);
                            list.push(h);
                        }
                    }
                }
            }
            spanValues[l][r] = list;
        }
    }

    // Collect all proper partitions of [0, n) where at least one segment has span >= 2.
    type SegItem = { id: string; folded: boolean };
    const results: string[][] = [];
    const seenChains = new Set<string>([chain.join('\0')]);
    const pushChain = (segs: string[]) => {
        const key = segs.join('\0');
        if (seenChains.has(key)) return;
        seenChains.add(key);
        results.push(segs);
    };

    if (acceptsId || n > memoLength) {
        // A 16-part span alone has almost ten million fold orders. Stream larger
        // spans without retaining their hashes or building all raw partitions.
        const visitSpan = (l: number, r: number, visit: (id: string) => void): void => {
            if (r - l <= memoLength) {
                for (const id of spanValues[l][r]) visit(id);
                return;
            }
            for (let mid = l + 1; mid < r; mid++) {
                visitSpan(l, mid, left => visitSpan(mid, r, right => visit(derivedUnpackedFileId(left, right))));
            }
        };
        const prefix: string[] = [];
        const walk = (pos: number, prevFolded: boolean) => {
            for (let end = pos + 1; end <= n; end++) {
                const append = (id: string, folded: boolean) => {
                    if (acceptsId && !acceptsId(id, end === n)) return;
                    prefix.push(id);
                    if (end === n) pushChain(prefix.slice());
                    else walk(end, folded);
                    prefix.pop();
                };
                visitSpan(pos, end, id => append(id, end > pos + 1));
                // A kept nested mount may itself carry the prefix into the next segment.
                if (prevFolded && end === pos + 1) {
                    append(derivedUnpackedFileId(prefix[prefix.length - 1], chain[pos]), true);
                }
            }
        };
        walk(0, false);
        return results;
    }

    const rawPartitions: SegItem[][] = [];
    const build = (pos: number, acc: SegItem[], hasFolded: boolean) => {
        if (pos === n) {
            if (hasFolded) {
                const snapshot = acc.slice();
                rawPartitions.push(snapshot);
                pushChain(snapshot.map(s => s.id));
            }
            return;
        }
        for (let end = pos + 1; end <= n; end++) {
            const folded = end - pos >= 2;
            const vals = spanValues[pos][end];
            for (const id of vals) {
                acc.push({ id, folded });
                build(end, acc, hasFolded || folded);
                acc.pop();
            }
        }
    };
    build(0, [], false);

    // Kept-nested-mount prefix propagation:
    // When PrefabB (f_inst_b) had mounted MountedPlain (f_mp) or InstD (f_inst_d) onto InstC (f_inst_c)
    // and InstB is unpacked with removeNested=false, InstC becomes k = H(f_inst_b, f_inst_c) and the
    // mounted object becomes H(k, f_mp) (or H(k, f_inst_d)), yielding TargetMap chain [..., k, H(k, next), ...].
    for (const part of rawPartitions) {
        if (part.length < 2) continue;
        // Propagate left-to-right across consecutive raw segments following a folded handle.
        const expand = (idx: number, current: string[], prevFolded: boolean) => {
            if (idx >= part.length) return;
            const seg = part[idx];
            if (prevFolded && !seg.folded) {
                const propagated = hashPair(current[current.length - 1], seg.id);
                const nextIds = [...current, propagated];
                const full = [...nextIds, ...part.slice(idx + 1).map(s => s.id)];
                pushChain(full);
                // Allow multi-level kept nested mounts (e.g. InstC kept -> InstD mounted on InstC kept -> MountedLeaf)
                expand(idx + 1, nextIds, true);
            }
            expand(idx + 1, [...current, seg.id], seg.folded);
        };
        expand(1, [part[0].id], part[0].folded);
    }

    return results;
}
