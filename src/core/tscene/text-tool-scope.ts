import { NodePathManager } from '../engine/editor-extends/manager/node-path-manager';
import { formatUniqueName, stripLeadingSlashes } from '../engine/editor-extends/manager/path-utils';
import { TOP_LEVEL_RESERVED_KEYS } from './common';
import type { EncodedNode } from './encode';
import { yToWValue } from './validation/surgical-fix';
import { parseYamlSubset, WMap, type WValue, writeYamlSubset, type YMap, type YValue } from './yaml-subset';

/** What one tool may write. Names are component or field names as the text format spells them, without a leading `_`. */
export interface TextToolScope {
    /** One of these component types or fields in its owning block. */
    readonly fields: readonly string[];
    /** Editor paths. An explicit empty selection never expands to all targets. */
    readonly targetNodePath?: string;
    readonly targetNodePaths?: readonly string[];
    readonly componentPath?: string;
    readonly componentPaths?: readonly string[];
    /**
     * Fields that loading a document computes in memory and that the tool's result depends on. The file may still lack
     * them, so they are written together with the result although the operation itself did not change them.
     */
    readonly computed?: readonly string[];
}

export const TEXT_TOOL_SCOPES = {
    lodGroup: { fields: ['LODGroup'] },
    polygonCollider: { fields: ['PolygonCollider2D'] },
    // Loading a group can create both the sample positions and the tetrahedrons the baker needs.
    lightProbes: { fields: ['lightProbeInfo'], computed: ['probes', 'tetrahedrons'] },
    lightmap: { fields: ['bakeSettings', 'lightmapInfos', 'bakedWithHighpLightmap', 'bakedWithStationaryMainLight'] },
    // The id names the baked files.
    reflectionProbes: { fields: ['ReflectionProbe'], computed: ['probeId'] },
} satisfies Record<string, TextToolScope>;

const componentName = (key: string) => key.replace(/^\+?(?:cc\.)?/, '').replace(/(?:~[^~]+|#\d+)$/, '');
const fieldName = (key: string) => key.replace(/^_/, '').split(/[.[]/)[0];
const entryOf = (map: YMap | undefined, key: string): YValue | undefined => map?.entries.find(entry => entry.key === key)?.value;
const plain = (value: WValue | undefined) => JSON.stringify(value);

function pairedEntries(before?: YValue, after?: YValue) {
    const entries = new Map<string, { old?: YValue; next?: YValue }>();
    if (before?.kind === 'map') for (const { key, value } of before.entries) entries.set(key, { old: value });
    if (after?.kind === 'map') for (const { key, value } of after.entries) entries.set(key, { old: entries.get(key)?.old, next: value });
    return entries;
}

function parse(text: string): YMap {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok || parsed.value.kind !== 'map') throw new Error('An encoded text scene is not a YAML map');
    return parsed.value;
}

type Allows = (parents: readonly string[], key: string) => boolean;

interface LiveEdit {
    before: string;
    after: string;
    /** The full pre-edit hierarchy. Unmodified inherited nodes and components have no YAML entry. */
    nodes?: readonly EncodedNode[];
    assetName?: string;
}

function selectTargets(before: YMap, live: LiveEdit, scope: TextToolScope) {
    const nodes = scope.targetNodePath === undefined ? scope.targetNodePaths : [scope.targetNodePath];
    const components = scope.componentPath === undefined ? scope.componentPaths : [scope.componentPath];
    if (!nodes && !components) return () => true;
    if (nodes?.length === 0 || components?.length === 0) return () => false;
    if (!live.nodes) throw new Error('Targeted text edits require the expanded live hierarchy.');

    const paths = new NodePathManager();
    const format = entryOf(before, 'format');
    const prefab = format?.kind === 'scalar' && format.value === 'tprefab';
    const selectedComponents = components && new Set(components.map(path => {
        const slash = path.lastIndexOf('/');
        const node = stripLeadingSlashes(path.slice(0, Math.max(slash, 0)));
        const type = path.slice(slash + 1).replace(/^cc\./i, '');
        return `${prefab ? node.replace(/^should_hide_in_hierarchy\//, '') : node}/${type}`;
    }));
    const segments = scope.targetNodePath?.split('/').map(part => part.trim()).filter(Boolean);
    let matchedParent: string | undefined;
    let depth = 0;
    const selectedNodes = scope.targetNodePaths && new Set(scope.targetNodePaths.map(path => path.trim()));
    const rawPaths = new Map<string, string>();
    const selected = new Map<string, Set<string>>();
    for (const { key, parentKey, name, componentKeys } of live.nodes) {
        let path = '';
        if (selectedComponents) {
            if (parentKey !== undefined) {
                path = paths.generateUniquePath(key, name, parentKey);
            } else if (prefab) {
                // A nested prefab instance may have no explicit preview root name.
                const root = entryOf(before, '.');
                const explicit = root?.kind === 'map' && entryOf(root, 'name');
                const rootName = explicit && explicit.kind === 'scalar' ? String(explicit.value) : live.assetName ?? name;
                path = paths.generateUniquePath(key, rootName, 'virtual');
            }
        }
        // Reflection probes use display names. A single lookup takes the first matching sibling,
        // while a batch includes every node with a requested display path.
        if (segments) {
            if (parentKey !== matchedParent || (parentKey !== undefined && name !== segments[depth])) continue;
            matchedParent = key;
            if (parentKey !== undefined) depth++;
            if (depth !== segments.length) continue;
        } else if (selectedNodes) {
            const parent = parentKey && rawPaths.get(parentKey);
            const raw = parentKey === undefined ? '/' : parent === '/' ? name : `${parent}/${name}`;
            rawPaths.set(key, raw);
            if (!selectedNodes.has(raw)) continue;
        }
        const counts = new Map<string, number>();
        const matches = new Set<string>();
        for (const component of componentKeys) {
            const type = componentName(component);
            if (!scope.fields.includes(type)) continue;
            const index = counts.get(type) ?? 0;
            counts.set(type, index + 1);
            if (nodes && index > 0) continue; // The probe service calls getComponent on each selected node.
            if (!selectedComponents || selectedComponents.has(`${path}/${formatUniqueName(type, index)}`)) matches.add(component);
        }
        if (matches.size) selected.set(key, matches);
        if (segments) break;
    }
    return (node: string, component: string) => selected.get(node)?.has(component) ?? false;
}

function allowedEdits(before: YMap, live: LiveEdit, scope: TextToolScope): Allows {
    const selected = selectTargets(before, live, scope);
    return (parents, key) => {
        const [node, owner] = parents;
        if (parents.length === 1) {
            const type = componentName(key);
            return ['LODGroup', 'PolygonCollider2D', 'ReflectionProbe'].includes(type) && scope.fields.includes(type) && selected(node, key);
        }
        if (parents.length !== 2) return false;
        const field = fieldName(key);
        if (!scope.fields.includes(field)) return false;
        if (field === 'bakeSettings') return ['MeshRenderer', 'SkinnedMeshRenderer', 'SkinnedMeshBatchRenderer'].includes(componentName(owner));
        if (field === 'lightmapInfos') return componentName(owner) === 'Terrain';
        return node === '.' && (owner === '_globals' || owner === 'globals')
            && ['lightProbeInfo', 'bakedWithHighpLightmap', 'bakedWithStationaryMainLight'].includes(field);
    };
}

/** `before` with only the changes the scope allows taken from `after`; undefined when nothing is left of it. */
function restrict(before: YMap | undefined, after: YMap | undefined, allows: Allows, parents: string[] = []): WMap | undefined {
    const out: [string, WValue][] = [];
    let changed = false;
    for (const [key, { old, next }] of pairedEntries(before, after)) {
        if (allows(parents, key)) {
            changed ||= plain(old && yToWValue(old)) !== plain(next && yToWValue(next));
            if (next) out.push([key, yToWValue(next)]);
        } else if (parents.length < 2 && (parents.length > 0 || !TOP_LEVEL_RESERVED_KEYS.has(key))
            && (old ?? next)!.kind === 'map' && (!old || !next || old.kind === next.kind)) {
            const inner = restrict(old as YMap | undefined, next as YMap | undefined, allows, [...parents, key]);
            changed ||= plain(inner) !== plain(old && yToWValue(old));
            if (inner) out.push([key, inner]);
        } else if (old) {
            out.push([key, yToWValue(old)]);
        }
    }
    // An address inside a prefab instance is written with the identity of what it addresses.
    const id = entryOf(after, 'id');
    if (parents.length && changed && id && !entryOf(before, 'id')) out.unshift(['id', yToWValue(id)]);
    if (before && after) return new WMap(out);
    // Only one side has this map: it is an edit of the tool only if something in scope is what it holds.
    if (after) return out.some(([key]) => key !== 'id') ? new WMap(out) : undefined;
    return changed && out.every(([key]) => key === 'id') ? undefined : new WMap(out);
}

/** Takes the computed fields of every changed map from the file, so that the difference to the file includes them. */
function fromFile(before: YMap, after: YMap, file: YMap | undefined, computed: ReadonlySet<string>, parents: string[] = []): WMap {
    const out: [string, WValue][] = [];
    for (const { key, value } of before.entries) {
        const next = entryOf(after, key);
        const written = entryOf(file, key);
        const field = fieldName(key);
        const isDependency = field === 'probeId' ? parents.length === 2 && componentName(parents[1]) === 'ReflectionProbe'
            : parents.length === 4 && parents[0] === '.' && fieldName(parents[2]) === 'lightProbeInfo' && fieldName(parents[3]) === 'data';
        if (computed.has(field) && isDependency && plain(yToWValue(before)) !== plain(yToWValue(after))) {
            if (written) out.push([key, yToWValue(written)]);
        } else if (value.kind === 'map' && next?.kind === 'map') {
            out.push([key, fromFile(value, next, written?.kind === 'map' ? written : undefined, computed, [...parents, key])]);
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
    live: LiveEdit, file: string, scope: TextToolScope,
): { before: string; after: string } {
    const before = parse(live.before);
    const next = parse(live.after);
    const after = writeYamlSubset(restrict(before, next, allowedEdits(before, live, scope)) ?? new WMap([]));
    if (!scope.computed?.length) return { before: live.before, after };
    return { before: writeYamlSubset(fromFile(before, parse(after), parse(file), new Set(scope.computed))), after };
}
