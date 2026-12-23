import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import pathMod from 'path';

interface AsciiRegexWasmModule {
    uuidMatchAllRaw: (str: string) => string[];
    sigMatchAscii: (str: string) => [string, string] | false | undefined;
}

let cachedModule: AsciiRegexWasmModule | null | undefined;

function resolveAsciiRegexWasm(): AsciiRegexWasmModule | null {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = null;
    const candidates: string[] = [];
    try { candidates.push(require.resolve('@cocos/ascii-regex-wasm')); } catch (err) { console.warn(`[ascii-regex-wasm] require.resolve failed, using workspace path: ${(err as Error)?.message || err}`); }
    candidates.push(pathMod.resolve(__dirname, '../../../../../../../ascii-regex-wasm'));
    for (const c of candidates) {
        try {
            const m = require(c) as AsciiRegexWasmModule;
            if (m && typeof m.uuidMatchAllRaw === 'function' && typeof m.sigMatchAscii === 'function') {
                cachedModule = m;
                return m;
            }
        } catch (err) {
            console.warn(`[ascii-regex-wasm] failed loading ${c}: ${(err as Error)?.message || err}`);
        }
    }
    return null;
}

/**
 * Byte-equivalent to the string branch of getDependUUIDList.
 * Returns null when disabled or unavailable so caller runs original regex.
 */
export function tryGetDependUuidStringsWasm(content: string, uuid?: string): string[] | null {
    if (!isPerfSwitchEnabled('wasmAsciiRegexScan')) return null;
    try {
        const mod = resolveAsciiRegexWasm();
        if (!mod) return null;
        const raw = mod.uuidMatchAllRaw(content);
        if (raw.length === 0) return [];
        return Array.from(new Set(raw)).filter((id) => id !== uuid);
    } catch (err) {
        console.warn(`[ascii-regex-wasm] UUID scan failed, falling back to JS regex: ${(err as Error)?.message || err}`);
        return null;
    }
}

/**
 * Tri-state result:
 * - [cap0, cap1] : matched by WASM on pure ASCII input (cap0 === match[0], cap1 === match[1])
 * - false        : confirmed no match on pure ASCII input (caller should use ['', ''])
 * - undefined    : caller must run original JS regex (switch off, non-ASCII input, or error)
 */
export function trySigMatchWasm(sub: string): [string, string] | false | undefined {
    if (!isPerfSwitchEnabled('wasmAsciiRegexScan')) return undefined;
    try {
        const mod = resolveAsciiRegexWasm();
        if (!mod) return undefined;
        return mod.sigMatchAscii(sub);
    } catch (err) {
        console.warn(`[ascii-regex-wasm] sig match failed, falling back to JS regex: ${(err as Error)?.message || err}`);
        return undefined;
    }
}
