import { parseYamlSubset, WMap, WValue, writeYamlSubset, YMap, YValue } from './yaml-subset';

export const DEFAULT_FLOAT_TOLERANCE = 1e-6;

function yToW(node: YValue): WValue {
    if (node.kind === 'scalar') return node.value;
    if (node.kind === 'seq') return node.items.map(yToW);
    return new WMap(node.entries.map(e => [e.key, yToW(e.value)]));
}

/**
 * Only treats two numeric values as float32/serialization drift when:
 * - Neither side crossed zero (`0 <-> non-zero` is always an intentional edit)
 * - Both are not distinct integers
 * - Either their float32 representations match (`Math.fround(a) === Math.fround(b)`)
 *   or their relative difference is within `tolerance` (default `1e-6`).
 */
export function sameNumberWithin(a: number, b: number, tolerance: number): boolean {
    if (Object.is(a, b)) return true;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if ((a === 0) !== (b === 0)) return false;
    if (Number.isInteger(a) && Number.isInteger(b)) return false;
    if (Math.fround(a) === Math.fround(b)) return true;
    const scale = Math.max(Math.abs(a), Math.abs(b));
    return scale > 0 && Math.abs(a - b) <= tolerance * scale;
}

function stabilizeValue(
    encoded: YValue,
    baseline: YValue | undefined,
    tolerance: number,
    stats: { preservedFloats: number },
    depth: number,
    parentKey?: string,
): WValue {
    if (!baseline || encoded.kind !== baseline.kind) {
        return yToW(encoded);
    }
    if (encoded.kind === 'scalar' && baseline.kind === 'scalar') {
        if (
            typeof encoded.value === 'number'
            && typeof baseline.value === 'number'
            && sameNumberWithin(encoded.value, baseline.value, tolerance)
        ) {
            if (!Object.is(encoded.value, baseline.value)) stats.preservedFloats++;
            return baseline.value;
        }
        return encoded.value;
    }
    if (encoded.kind === 'seq' && baseline.kind === 'seq') {
        if (encoded.items.length === baseline.items.length) {
            return encoded.items.map((item, i) => stabilizeValue(item, baseline.items[i], tolerance, stats, depth + 1));
        }
        return encoded.items.map(item => yToW(item));
    }
    if (encoded.kind === 'map' && baseline.kind === 'map') {
        return stabilizeMap(encoded, baseline, tolerance, stats, depth, parentKey);
    }
    return yToW(encoded);
}

/**
 * Only preserve baseline key ordering for unordered maps (`$types`, `$objects`, component field maps,
 * `$fields`, `$asset`, `$instance`, inline objects). Root block order encodes sibling Z-order and
 * node block order encodes component order, so those MUST always follow `encodedOrder`.
 */
function shouldPreserveKeyOrder(depth: number, parentKey?: string): boolean {
    if (depth === 0) return false;
    if (depth === 1) return parentKey === '$types' || parentKey === '$objects';
    return true;
}

function stabilizeMap(
    encoded: YMap,
    baseline: YMap,
    tolerance: number,
    stats: { preservedFloats: number },
    depth: number,
    parentKey?: string,
): WMap {
    const encodedByKey = new Map<string, YValue>();
    const encodedOrder: string[] = [];
    for (const entry of encoded.entries) {
        encodedByKey.set(entry.key, entry.value);
        encodedOrder.push(entry.key);
    }

    const baselineByKey = new Map<string, YValue>();
    const baselineOrder: string[] = [];
    for (const entry of baseline.entries) {
        baselineByKey.set(entry.key, entry.value);
        baselineOrder.push(entry.key);
    }

    let finalOrder: string[];
    if (!shouldPreserveKeyOrder(depth, parentKey)) {
        finalOrder = encodedOrder;
    } else {
        // Preserve baseline key order for surviving keys; splice newly added keys at their encoded relative positions.
        const survivingBaseKeys = baselineOrder.filter(k => encodedByKey.has(k));
        const addedKeys = encodedOrder.filter(k => !baselineByKey.has(k));
        if (addedKeys.length === 0) {
            finalOrder = survivingBaseKeys;
        } else {
            finalOrder = [...survivingBaseKeys];
            for (const added of addedKeys) {
                const encIdx = encodedOrder.indexOf(added);
                let insertAt = finalOrder.length;
                for (let j = encIdx - 1; j >= 0; j--) {
                    const prevIdx = finalOrder.indexOf(encodedOrder[j]);
                    if (prevIdx !== -1) {
                        insertAt = prevIdx + 1;
                        break;
                    }
                }
                finalOrder.splice(insertAt, 0, added);
            }
        }
    }

    const out = new WMap();
    for (const key of finalOrder) {
        out.set(key, stabilizeValue(encodedByKey.get(key)!, baselineByKey.get(key), tolerance, stats, depth + 1, key));
    }
    return out;
}

function sameWAndY(w: WValue, y: YValue): boolean {
    if (y.kind === 'scalar') {
        if (typeof w === 'number' && typeof y.value === 'number') return Object.is(w, y.value);
        return w === y.value;
    }
    if (y.kind === 'seq') {
        return Array.isArray(w) && w.length === y.items.length && w.every((item, i) => sameWAndY(item, y.items[i]));
    }
    if (!(w instanceof WMap) || w.entries.length !== y.entries.length) return false;
    for (let i = 0; i < w.entries.length; i++) {
        if (w.entries[i][0] !== y.entries[i].key) return false;
        if (!sameWAndY(w.entries[i][1], y.entries[i].value)) return false;
    }
    return true;
}

export interface BaselineStabilizeResult {
    text: string;
    unchanged: boolean;
    preservedFloats: number;
}

/**
 * Stabilizes newly encoded `.tscene`/`.tprefab` text against its on-disk baseline before saving:
 * - Preserves baseline numeric values within relative `tolerance` (default `1e-6`) or equal `Math.fround`
 *   to eliminate float32 drift, without ever reverting `0 <-> non-zero` or integer edits.
 * - Preserves baseline key ordering ONLY for unordered maps (`$types`, `$objects`, component field maps);
 *   sibling node order (Z-order) and component order always follow the newly encoded order.
 * - Returns the exact original `baselineText` byte-for-byte (`unchanged: true`, strict 0-diff)
 *   when no semantic change occurred.
 */
export function stabilizeAgainstBaseline(
    encodedText: string,
    baselineText: string,
    tolerance = DEFAULT_FLOAT_TOLERANCE,
): BaselineStabilizeResult {
    if (encodedText === baselineText) {
        return { text: baselineText, unchanged: true, preservedFloats: 0 };
    }
    const encParsed = parseYamlSubset(encodedText);
    const baseParsed = parseYamlSubset(baselineText);
    if (!encParsed.ok || !baseParsed.ok || encParsed.value.kind !== 'map' || baseParsed.value.kind !== 'map') {
        return { text: encodedText, unchanged: false, preservedFloats: 0 };
    }
    const stats = { preservedFloats: 0 };
    const stabilized = stabilizeMap(encParsed.value, baseParsed.value, tolerance, stats, 0);
    if (sameWAndY(stabilized, baseParsed.value)) {
        return { text: baselineText, unchanged: true, preservedFloats: stats.preservedFloats };
    }
    return { text: writeYamlSubset(stabilized), unchanged: false, preservedFloats: stats.preservedFloats };
}
