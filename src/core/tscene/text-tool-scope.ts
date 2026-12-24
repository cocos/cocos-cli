import { yToWValue } from './validation/surgical-fix';
import { parseYamlSubset, WMap, type WValue, writeYamlSubset, type YMap, type YValue } from './yaml-subset';

/** What one tool may write. Names are component or field names as the text format spells them, without a leading `_`. */
export interface TextToolScope {
    /** A change is written only at or below a key with one of these names. */
    readonly fields: readonly string[];
    /**
     * Fields that loading a document computes in memory and that the tool's result depends on. The file may still lack
     * them, so they are written together with the result although the operation itself did not change them.
     */
    readonly computed?: readonly string[];
}

export const TEXT_TOOL_SCOPES = {
    lodGroup: { fields: ['LODGroup'] },
    polygonCollider: { fields: ['PolygonCollider2D'] },
    // Without tetrahedrons the engine treats the probe data as empty and samples nothing.
    lightProbes: { fields: ['lightProbeInfo'], computed: ['tetrahedrons'] },
    lightmap: { fields: ['bakeSettings', 'lightmapInfos', 'bakedWithHighpLightmap', 'bakedWithStationaryMainLight'] },
    // The id names the baked files.
    reflectionProbes: { fields: ['ReflectionProbe'], computed: ['probeId'] },
} satisfies Record<string, TextToolScope>;

/** `cc.LODGroup`, `LODGroup#2`, `_bakeSettings.texture` and `LODs[1].x` name the class or field before the suffix. */
const baseName = (key: string) => /^(?:cc\.)?_?([^.#[]*)/.exec(key)![1];
const entryOf = (map: YMap | undefined, key: string): YValue | undefined => map?.entries.find(entry => entry.key === key)?.value;
const plain = (value: WValue | undefined) => JSON.stringify(value);

function parse(text: string): YMap {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok || parsed.value.kind !== 'map') throw new Error('An encoded text scene is not a YAML map');
    return parsed.value;
}

/** `before` with only the changes the scope allows taken from `after`; undefined when nothing is left of it. */
function restrict(before: YMap | undefined, after: YMap | undefined, fields: ReadonlySet<string>): WMap | undefined {
    const out: [string, WValue][] = [];
    let changed = false;
    const keys = new Set([...before?.entries ?? [], ...after?.entries ?? []].map(entry => entry.key));
    for (const key of keys) {
        const old = entryOf(before, key);
        const next = entryOf(after, key);
        if (fields.has(baseName(key))) {
            changed ||= plain(old && yToWValue(old)) !== plain(next && yToWValue(next));
            if (next) out.push([key, yToWValue(next)]);
        } else if ((old ?? next)!.kind === 'map' && (!old || !next || old.kind === next.kind)) {
            const inner = restrict(old as YMap | undefined, next as YMap | undefined, fields);
            changed ||= plain(inner) !== plain(old && yToWValue(old));
            if (inner) out.push([key, inner]);
        } else if (old) {
            out.push([key, yToWValue(old)]);
        }
    }
    // An address inside a prefab instance is written with the identity of what it addresses.
    const id = entryOf(after, 'id');
    if (changed && id && !entryOf(before, 'id')) out.unshift(['id', yToWValue(id)]);
    if (before && after) return new WMap(out);
    // Only one side has this map: it is an edit of the tool only if something in scope is what it holds.
    if (after) return out.some(([key]) => key !== 'id') ? new WMap(out) : undefined;
    return changed && out.every(([key]) => key === 'id') ? undefined : new WMap(out);
}

/** Takes the computed fields of every changed map from the file, so that the difference to the file includes them. */
function fromFile(before: YMap, after: YMap, file: YMap | undefined, computed: ReadonlySet<string>): WMap {
    const out: [string, WValue][] = [];
    for (const { key, value } of before.entries) {
        const next = entryOf(after, key);
        const written = entryOf(file, key);
        if (computed.has(baseName(key)) && plain(yToWValue(before)) !== plain(yToWValue(after))) {
            if (written) out.push([key, yToWValue(written)]);
        } else if (value.kind === 'map' && next?.kind === 'map') {
            out.push([key, fromFile(value, next, written?.kind === 'map' ? written : undefined, computed)]);
        } else {
            out.push([key, yToWValue(value)]);
        }
    }
    return new WMap(out);
}

/**
 * Reduces the difference between two states of a live document to what the tool produced. Layout, scripts and rendering
 * also change a loaded document, and none of that belongs in the file. `file` is the canonical form of the source text.
 */
export function limitToScope(
    live: { before: string; after: string }, file: string, scope: TextToolScope,
): { before: string; after: string } {
    const before = parse(live.before);
    const after = writeYamlSubset(restrict(before, parse(live.after), new Set(scope.fields)) ?? new WMap([]));
    if (!scope.computed?.length) return { before: live.before, after };
    return { before: writeYamlSubset(fromFile(before, parse(after), parse(file), new Set(scope.computed))), after };
}
