import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import pathMod from 'path';

interface ImageByteOpsWasmModule {
    hasPurelyTransparentPixel: (px: Buffer) => boolean;
    invertGreenChannelInPlace: (px: Buffer, channels: number) => Buffer;
}

let cachedModule: ImageByteOpsWasmModule | null | undefined;

function resolveImageByteOpsWasm(): ImageByteOpsWasmModule | null {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = null;
    const candidates: string[] = [];
    try { candidates.push(require.resolve('@cocos/image-byte-ops-wasm')); } catch (err) { console.warn(`[image-byte-ops] require.resolve failed, using workspace path: ${(err as Error)?.message || err}`); }
    candidates.push(pathMod.resolve(__dirname, '../../../../../../../image-byte-ops-wasm'));
    for (const c of candidates) {
        try {
            const m = require(c) as ImageByteOpsWasmModule;
            if (m && typeof m.hasPurelyTransparentPixel === 'function' && typeof m.invertGreenChannelInPlace === 'function') {
                cachedModule = m;
                return m;
            }
        } catch (err) {
            console.warn(`[image-byte-ops] failed loading ${c}: ${(err as Error)?.message || err}`);
        }
    }
    return null;
}

/**
 * Returns true/false when computed by WASM, or null when caller should run original JS loop.
 */
export function tryHasPurelyTransparentPixelWasm(img: Buffer): boolean | null {
    if (!isPerfSwitchEnabled('wasmImageByteOps')) return null;
    try {
        const mod = resolveImageByteOpsWasm();
        if (!mod) return null;
        return mod.hasPurelyTransparentPixel(img);
    } catch (err) {
        console.warn(`[image-byte-ops] alpha scan failed, falling back to JS loop: ${(err as Error)?.message || err}`);
        return null;
    }
}

/**
 * Inverts green channel in-place on buffer. Returns true on success, false when caller should run original JS loop.
 */
export function tryInvertGreenChannelWasm(buffer: Buffer, channels: number): boolean {
    if (!isPerfSwitchEnabled('wasmImageByteOps')) return false;
    if (channels <= 0 || !Number.isFinite(channels)) return false;
    try {
        const mod = resolveImageByteOpsWasm();
        if (!mod) return false;
        mod.invertGreenChannelInPlace(buffer, channels);
        return true;
    } catch (err) {
        console.warn(`[image-byte-ops] green channel invert failed, falling back to JS loop: ${(err as Error)?.message || err}`);
        return false;
    }
}
