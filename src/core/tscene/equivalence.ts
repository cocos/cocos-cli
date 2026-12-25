import { isObject, isReference, Json, JsonObject } from './common';
import { TEXT_EXTRAS_KEY } from './format-registry';
import { loadFormatDefaults } from './defaults';
import { EncodeOptions, readField, withFill } from './encode';
import { isValueTypeObject, sameJson } from './values';
import {
    children,
    components,
    deref,
    flattenLive,
    getTarget,
    isLiveObject,
    LiveObject,
    LiveRef,
    LiveValue,
    normalizeDeserializedAliases,
    PrefabExpander,
    PrefabLoader,
    resolveLivePathValue,
    runtimeOverrideKey,
    toLive,
} from './prefab-tree';

/**
 * Semantic equivalence of two flat scene/prefab JSON arrays: the object graphs from the head are compared
 * as isomorphic graphs (array positions do not matter). A missing field equals its engine default value,
 * numbers compare bit for bit (`-0` differs from `0`), asset references compare by UUID, and derived data
 * is ignored: node and component `_id`, the head `_name`, `__expectedType__`, `__path__` when a UUID is
 * present, and `__editorExtras__.tscene` / `mountedRoot`. Objects the head does not reach are not loaded into
 * anything and are not compared. Without Prefab instances, a scene's PrefabInfo (derived) and the instance lists
 * of PrefabInfos (they act on nothing) are not compared either.
 *
 * With `prefabLoader`, documents with Prefab instances compare as loaded: both sides are expanded, and each PrefabInstance's operations compare as the set the expansion applies
 * (duplicates and order of independent operations do not matter). With `rekeyed` as well, prefab `fileId`s
 * compare by what they identify: a `TargetInfo` by the object it resolves to, `fileId` values not at all
 * (a whole-project migration regenerates them).
 */
export interface EquivalenceOptions {
    /** User field aliases for comparing old single-key saves with dual-written fields. */
    userField?: EncodeOptions['userField'];
    /** UUID of a `db://` path, for references that only carry `__path__`. */
    assetUuid?: (url: string) => string | undefined;
    limit?: number;
    /** Source prefabs of instances (flat JSON by UUID or `db://` path); a pair gives each side its own. */
    prefabLoader?: PrefabLoader | readonly [PrefabLoader, PrefabLoader];
    rekeyed?: boolean;
    /** Largest number change accepted (an authorized quantization); other numbers still compare bit for bit. */
    tolerance?: number;
    /** When true alongside `tolerance`, apply numeric tolerance across all numeric fields (used for baseline float stabilization verification). */
    toleranceAllNumbers?: boolean;
}

type Side = 0 | 1;
type Virtual = { $object: JsonObject };

// Compare partial settings with materialized engine defaults without turning
// omitted material slots (which can inherit) into explicit null overrides.
function withSettingDefaults(value: Json | undefined, defaults: Json): Json {
    if (value !== undefined && !isObject(value)) return value;
    if (!isObject(defaults)) return value ?? defaults;
    const result: JsonObject = { ...value };
    const hasReference = Object.values(result).some(isObject);
    for (const [name, fallback] of Object.entries(defaults)) {
        if (fallback === null && hasReference) continue;
        if (isObject(fallback) || !(name in result)) result[name] = withSettingDefaults(result[name], fallback);
    }
    return result;
}

const isVirtual = (value: unknown): value is Virtual => isObject(value) && Object.keys(value).length === 1 && isObject(value.$object);

export function semanticDifferences(a: JsonObject[], b: JsonObject[], options: EquivalenceOptions = {}): string[] {
    const hasInstances = (objects: JsonObject[]) => objects.some(object => isObject(object) && object.__type__ === 'cc.PrefabInstance');
    if (!options.prefabLoader || (!hasInstances(a) && !hasInstances(b) && !options.rekeyed)) return compareDocuments(a, b, options, !hasInstances(a) && !hasInstances(b));
    const [left, right] = typeof options.prefabLoader === 'function' ? [options.prefabLoader, options.prefabLoader] : options.prefabLoader;
    const x = loadedDocument(a, left, !!options.rekeyed), y = loadedDocument(b, right, !!options.rekeyed);
    const diffs = x.issues.join('\n') === y.issues.join('\n') ? [] : [`$: expansion issues differ (${x.issues.join('; ') || 'none'} vs ${y.issues.join('; ') || 'none'})`];
    return [...diffs, ...compareDocuments(x.objects, y.objects, options, !hasInstances(a) && !hasInstances(b), true)];
}

/** A document as loaded: instances expanded, their operation lists canonical, only what the head reaches. */
function loadedDocument(json: JsonObject[], loader: PrefabLoader, rekeyed: boolean): { objects: JsonObject[]; issues: string[] } {
    const live = toLive(json);
    for (const node of live) {
        if (node.__type__ !== 'cc.Node' && node.__type__ !== 'cc.Scene') continue;
        for (const key of ['_children', '_components']) {
            const slots = node[key];
            if (Array.isArray(slots)) node[key] = slots.filter(item => item !== null);
        }
    }
    const head = live[0];
    const root = head ? deref(head.scene) ?? deref(head.data) : undefined;
    if (!head || !root) return { objects: json, issues: [] };
    normalizeDeserializedAliases(head);
    const expander = new PrefabExpander(loader);
    expander.expandDocument(root);
    // The scene's own PrefabInfo `fileId` is derived from the asset (older editors leave it out).
    const sceneInfo = root.__type__ === 'cc.Scene' ? deref(root._prefab) : undefined;
    if (sceneInfo) delete sceneInfo.fileId;
    canonicalizeInstances(head, root, expander, rekeyed);
    return { objects: flattenLive([head]), issues: expander.issues.map(issue => `${issue.code} ${issue.message}`) };
}

const FILE_ID_TYPES = new Set(['cc.PrefabInfo', 'cc.CompPrefabInfo', 'cc.PrefabInstance']);

function canonicalizeInstances(head: LiveObject, root: LiveObject, expander: PrefabExpander, rekeyed: boolean) {
    // Tree positions name sources and instance roots independently of array order.
    const position = new Map<LiveObject, string>();
    const walk = (node: LiveObject, path: string) => {
        position.set(node, path);
        components(node).forEach((component, index) => position.set(component, `${path}#${index}`));
        children(node).forEach((child, index) => walk(child, `${path}/${index}`));
    };
    walk(root, '');
    const at = (value: LiveValue | undefined) => { const object = deref(value); return object ? position.get(object) ?? `?${String(object.__type__)}` : ''; };
    const infoOf = (value: LiveValue | undefined) => value instanceof LiveRef ? value.target : isLiveObject(value) ? value : undefined;
    // Rekeyed: a localID stands for the tree position of the object it resolves to in its instance's target map.
    const localIDs = (value: LiveValue | undefined, instance: LiveObject | undefined): string[] => {
        const ids = infoOf(value)?.localID;
        const plain = Array.isArray(ids) ? ids.map(String) : [];
        if (!rekeyed) return plain;
        const map = instance ? expander.targetMapOf(instance) : undefined;
        const target = map ? getTarget(plain, map) : undefined;
        return [target && !(target instanceof Map) ? `@${position.get(target) ?? '?'}` : `?${plain.join('/')}`];
    };
    const localKey = (value: LiveValue | undefined, instance: LiveObject | undefined) => localIDs(value, instance).join('/');
    // TargetInfos are compared inline: whether the writer shares them between operations is not meaningful.
    const inline = (value: LiveValue | undefined, instance: LiveObject | undefined): LiveValue => infoOf(value) ? { __type__: 'cc.TargetInfo', localID: localIDs(value, instance) } : null;
    const list = (value: LiveValue | undefined) => Array.isArray(value) ? value : [];
    const instanceOf = (value: LiveValue | undefined) => deref(deref(deref(value)?._prefab)?.instance);
    const resolveIn = (instance: LiveObject | undefined, info: LiveValue | undefined) => {
        const ids = infoOf(info)?.localID;
        const map = instance ? expander.targetMapOf(instance) : undefined;
        const found = map && Array.isArray(ids) ? getTarget(ids.map(String), map) : undefined;
        return found instanceof Map ? undefined : found;
    };
    // The document's target overrides apply last: a property override at or under one of their paths is dead.
    const storage = (object: LiveObject, path: string[]) => (path.length ? [runtimeOverrideKey(object, path[0]), ...path.slice(1)] : []);
    const foldedOverrides = new Map<LiveObject, LiveValue[]>();
    const synthesizedFolded = new WeakSet<LiveObject>();
    const foldedTargets = new Set<LiveObject>();
    const covered = new Map<LiveObject, string[][]>();
    for (const ref of list(deref(root._prefab)?.targetOverrides)) {
        const entry = deref(ref);
        const source = entry && (entry.sourceInfo ? resolveIn(instanceOf(entry.source), entry.sourceInfo) : deref(entry.source));
        if (!entry || !source || !Array.isArray(entry.propertyPath)) continue;
        const propPath = entry.propertyPath.map(String);
        const normPath = storage(source, propPath);
        covered.set(source, [...covered.get(source) ?? [], normPath]);
        const targetNode = deref(entry.target);
        const resolvedTarget = resolveIn(instanceOf(entry.target), entry.targetInfo);
        if (rekeyed && targetNode && resolvedTarget === targetNode && deref(resolveLivePathValue(source, propPath)) === targetNode) {
            foldedTargets.add(entry);
            const sourceInstance = entry.sourceInfo ? instanceOf(entry.source) : undefined;
            if (sourceInstance) {
                const synthesized: LiveObject = {
                    __type__: 'CCPropertyOverrideInfo',
                    targetInfo: entry.sourceInfo,
                    propertyPath: normPath,
                    value: entry.target,
                };
                synthesizedFolded.add(synthesized);
                const listForInst = foldedOverrides.get(sourceInstance) ?? [];
                listForInst.push(new LiveRef(synthesized));
                foldedOverrides.set(sourceInstance, listForInst);
            }
        }
    }
    const dead = (target: LiveObject | undefined, path: LiveValue | undefined) => {
        if (!target || !Array.isArray(path) || !path.length) return false;
        const own = storage(target, path.map(String));
        return (covered.get(target) ?? []).some(prefix => prefix.length <= own.length && prefix.every((segment, i) => segment === own[i]));
    };
    const pathKey = (value: LiveValue | undefined) => Array.isArray(value) ? value.join('.') : '';
    const byKey = (entries: [string, LiveValue][]) => [...new Map(entries)].sort((p, q) => p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : 0).map(([, value]) => value);
    const merged = (value: LiveValue | undefined, field: 'nodes' | 'components', instance: LiveObject) => {
        const groups = new Map<string, { targetInfo: LiveValue; items: LiveValue[]; type: LiveValue }>();
        for (const ref of list(value)) {
            const entry = deref(ref);
            if (!entry) continue;
            const key = localKey(entry.targetInfo, instance);
            const group = groups.get(key) ?? { targetInfo: inline(entry.targetInfo, instance), items: [], type: entry.__type__ };
            groups.set(key, group);
            for (const item of list(entry[field])) if (!group.items.some(known => deref(known) === deref(item))) group.items.push(item);
        }
        return byKey([...groups].map(([key, group]) => [key, new LiveRef({ __type__: group.type, targetInfo: group.targetInfo, [field]: group.items })]));
    };
    const dropped = new Set<LiveObject>();
    const collectDropped = (node: LiveObject | undefined) => {
        if (!node || dropped.has(node) || position.has(node)) return;
        dropped.add(node);
        for (const comp of list(node._components)) {
            const c = deref(comp);
            if (c && !position.has(c)) dropped.add(c);
        }
        for (const child of list(node._children)) collectDropped(deref(child));
    };
    const seen = new Set<LiveObject>();
    const visit = (value: LiveValue | undefined) => {
        const object = value instanceof LiveRef ? value.target : isLiveObject(value) ? value : undefined;
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (!object || seen.has(object)) return;
        seen.add(object);
        if (object.__type__ === 'cc.PrefabInstance') {
            // Operations whose target does not resolve are skipped by the engine and dropped by the writer.
            const map = expander.targetMapOf(object);
            const resolves = (info: LiveValue | undefined) => { const ids = infoOf(info)?.localID; const found = map && Array.isArray(ids) ? getTarget(ids.map(String), map) : undefined; return !!found && !(found instanceof Map); };
            object.mountedChildren = list(object.mountedChildren).filter(ref => {
                const entry = deref(ref);
                if (resolves(entry?.targetInfo)) return true;
                for (const node of list(entry?.nodes)) collectDropped(deref(node));
                return false;
            });
            object.mountedComponents = list(object.mountedComponents).filter(ref => {
                const entry = deref(ref);
                if (resolves(entry?.targetInfo)) return true;
                for (const comp of list(entry?.components)) {
                    const c = deref(comp);
                    if (c && !position.has(c)) dropped.add(c);
                }
                return false;
            });
            object.removedComponents = list(object.removedComponents).filter(ref => resolves(ref));
            const propOrderKey = (p: LiveValue | undefined) => {
                const segs = list(p).map(String);
                if (segs.length >= 2 && segs[segs.length - 1] === 'length') {
                    return [...segs.slice(0, -1), '\u0000length'].join('.');
                }
                return segs.join('.');
            };
            const allPropOverrides = [...list(object.propertyOverrides), ...(foldedOverrides.get(object) ?? [])];
            // The engine ignores overrides of elements beyond the final list length, and the encoder leaves them out.
            const pathOf = (entry: LiveObject): string[] => {
                const target = resolveIn(object, entry.targetInfo);
                const path = Array.isArray(entry.propertyPath) ? entry.propertyPath.map(String) : [];
                return [localKey(entry.targetInfo, object), ...(target ? storage(target, path) : path)];
            };
            const lengths = new Map<string, number>();
            for (const ref of allPropOverrides) {
                const entry = deref(ref);
                const path = entry && resolves(entry.targetInfo) ? pathOf(entry) : [];
                if (path.at(-1) === 'length' && typeof entry!.value === 'number') lengths.set(JSON.stringify(path.slice(0, -1)), entry!.value);
            }
            const outOfBounds = (entry: LiveObject) => {
                const path = lengths.size ? pathOf(entry) : [];
                return path.some((segment, i) => i > 1 && /^\d+$/.test(segment) && Number(segment) >= (lengths.get(JSON.stringify(path.slice(0, i))) ?? Infinity));
            };
            object.propertyOverrides = byKey(allPropOverrides.filter(ref => {
                const entry = deref(ref);
                if (!entry || !resolves(entry.targetInfo) || outOfBounds(entry)) return false;
                if (synthesizedFolded.has(entry)) return true;
                return !dead(resolveIn(object, entry.targetInfo), entry.propertyPath);
            }).map(ref => {
                const entry = deref(ref);
                if (!entry) return ['', ref];
                const target = resolveIn(object, entry.targetInfo);
                const normPath = target && Array.isArray(entry.propertyPath) ? storage(target, entry.propertyPath.map(String)) : entry.propertyPath;
                const key = `${localKey(entry.targetInfo, object)}|${propOrderKey(normPath)}`;
                return [key, new LiveRef({ ...entry, propertyPath: normPath, targetInfo: inline(entry.targetInfo, object) })];
            }));
            object.mountedChildren = merged(object.mountedChildren, 'nodes', object);
            object.mountedComponents = merged(object.mountedComponents, 'components', object);
            object.removedComponents = byKey(list(object.removedComponents).map(ref => [localKey(ref, object), inline(ref, object)]));
        }
        if (rekeyed && FILE_ID_TYPES.has(String(object.__type__)) && 'fileId' in object) object.fileId = '';
        if (object.__type__ === 'cc.PrefabInfo') {
            if (Array.isArray(object.targetOverrides)) {
                const resolved = (ref: LiveValue) => {
                    const entry = deref(ref);
                    if (entry && foldedTargets.has(entry)) return false;
                    const source = entry && (entry.sourceInfo ? resolveIn(instanceOf(entry.source), entry.sourceInfo) : deref(entry.source));
                    return !!source && !!resolveIn(instanceOf(entry.target), entry.targetInfo);
                };
                object.targetOverrides = byKey(object.targetOverrides.filter(resolved).map(ref => {
                    const entry = deref(ref);
                    if (!entry) return ['', ref];
                    const sourceInstance = instanceOf(entry.source), targetInstance = instanceOf(entry.target);
                    const source = entry.sourceInfo ? resolveIn(sourceInstance, entry.sourceInfo) : deref(entry.source);
                    const normPath = source && Array.isArray(entry.propertyPath) ? storage(source, entry.propertyPath.map(String)) : entry.propertyPath;
                    // The last assignment to a source path wins.
                    const key = [at(entry.source), localKey(entry.sourceInfo, sourceInstance), pathKey(normPath)].join('|');
                    return [key, new LiveRef({ ...entry, propertyPath: normPath, sourceInfo: entry.sourceInfo ? inline(entry.sourceInfo, sourceInstance) : null, targetInfo: inline(entry.targetInfo, targetInstance) })];
                }));
            }
            if (Array.isArray(object.targetOverrides) && !object.targetOverrides.length) delete object.targetOverrides;
            if (Array.isArray(object.nestedPrefabInstanceRoots)) {
                object.nestedPrefabInstanceRoots = byKey(object.nestedPrefabInstanceRoots.map(ref => [at(ref), ref]));
                if (!object.nestedPrefabInstanceRoots.length) delete object.nestedPrefabInstanceRoots;
            }
        }
        for (const key of Object.keys(object)) visit(object[key]);
    };
    visit(head);
    if (dropped.size > 0) {
        const pruned = new Set<LiveObject>();
        const scrub = (value: LiveValue | undefined): LiveValue | undefined => {
            if (value instanceof LiveRef) {
                if (dropped.has(value.target)) return null;
                scrub(value.target);
                return value;
            }
            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) value[i] = scrub(value[i]) as LiveValue;
                return value;
            }
            if (!isLiveObject(value) || pruned.has(value)) return value;
            pruned.add(value);
            if (value.__type__ === 'cc.PrefabInfo') {
                if (Array.isArray(value.nestedPrefabInstanceRoots)) {
                    value.nestedPrefabInstanceRoots = value.nestedPrefabInstanceRoots.filter(ref => {
                        const t = deref(ref);
                        return !t || !dropped.has(t);
                    });
                    if (!value.nestedPrefabInstanceRoots.length) delete value.nestedPrefabInstanceRoots;
                }
                if (Array.isArray(value.targetOverrides)) {
                    value.targetOverrides = value.targetOverrides.filter(ref => {
                        const e = deref(ref);
                        const s = deref(e?.source);
                        const t = deref(e?.target);
                        return (!s || !dropped.has(s)) && (!t || !dropped.has(t));
                    });
                    if (!value.targetOverrides.length) delete value.targetOverrides;
                }
            }
            for (const key of Object.keys(value)) value[key] = scrub(value[key]) as LiveValue;
            return value;
        };
        scrub(head);
    }
}

/**
 * Graph comparison from the head. `withoutInstances`: documents without Prefab instances, where a scene's
 * PrefabInfo (derived) and PrefabInfo instance lists (they act on nothing) are not compared.
 */
function compareDocuments(a: JsonObject[], b: JsonObject[], options: EquivalenceOptions, withoutInstances: boolean, deserialized = false): string[] {
    const defaults = loadFormatDefaults();
    const limit = options.limit ?? 20;
    const diffs: string[] = [];
    const docs = [a, b];
    const pairs = [new Map<number, number>(), new Map<number, number>()];
    const queue: [number, number, string][] = [];
    const differ = (path: string, message: string) => { if (diffs.length < limit) diffs.push(`${path}: ${message}`); };
    const componentLike = (object: JsonObject) => 'node' in object && '_enabled' in object;
    // Every node and component of a prefab asset has its PrefabInfo; the compiler adds the ones a 2.x upgrade left out.
    const prefabDocument = a[0]?.__type__ === 'cc.Prefab' || b[0]?.__type__ === 'cc.Prefab';
    const isSynthesizedPrefabInfo = (key: string, info: JsonObject | undefined): boolean => {
        if (!info) return false;
        if (key === '__prefab') {
            return info.__type__ === 'cc.CompPrefabInfo'
                && Object.keys(info).every(field => field === '__type__' || field === 'fileId');
        }
        if (key === '_prefab') {
            return info.__type__ === 'cc.PrefabInfo'
                && info.instance == null
                && (!Array.isArray(info.targetOverrides) || info.targetOverrides.length === 0)
                && (!Array.isArray(info.nestedPrefabInstanceRoots) || info.nestedPrefabInstanceRoots.length === 0)
                && Object.keys(info).every(field =>
                    field === '__type__' || field === 'root' || field === 'asset' || field === 'fileId'
                    || (field === 'instance' && info.instance === null)
                    || (field === 'targetOverrides' && info.targetOverrides === null)
                    || (field === 'nestedPrefabInstanceRoots' && info.nestedPrefabInstanceRoots === null));
        }
        return false;
    };
    const addedPrefabInfo = (key: string, vx: Json, vy: Json): boolean => {
        if (key !== '_prefab' && key !== '__prefab') return false;
        const rightAdded = vx === null && isReference(vy);
        const leftAdded = vy === null && isReference(vx);
        if (!rightAdded && !leftAdded) return false;
        const side: Side = rightAdded ? 1 : 0;
        const refId = (rightAdded ? (vy as { __id__: number }) : (vx as { __id__: number })).__id__;
        const added = docs[side][refId];
        if (!isSynthesizedPrefabInfo(key, added)) return false;
        // Migrating a legacy prefab adds the node/component PrefabInfo an old editor left null (in either order of
        // comparison). Scene instances inherit that metadata only when the two sides load different prefab sources;
        // with the same sources, a PrefabInfo present on one side only is a lost or added link. A rekeyed comparison
        // also regenerates component fileIds on the right. Expansion has already resolved the overrides, and any
        // other saved property of the metadata is still compared.
        const ownSources = Array.isArray(options.prefabLoader) && options.prefabLoader[0] !== options.prefabLoader[1];
        if (!prefabDocument && !ownSources && !(options.rekeyed && options.prefabLoader && key === '__prefab' && rightAdded)) return false;
        if (!pairs[side].has(refId)) pairs[side].set(refId, -1);
        return true;
    };

    // As loading resolves a dual-key reference: the path when it names an asset, else the UUID.
    const assetKey = (value: JsonObject): string | undefined => {
        const byPath = typeof value.__path__ === 'string' ? options.assetUuid?.(value.__path__) : undefined;
        if (byPath) return byPath;
        if (typeof value.__uuid__ === 'string') return value.__uuid__;
        if (typeof value.__path__ === 'string') return `path:${value.__path__}`;
        return undefined;
    };
    const isAsset = (value: unknown): value is JsonObject => isObject(value) && (typeof value.__uuid__ === 'string' || typeof value.__path__ === 'string') && Object.keys(value).every(k => k === '__uuid__' || k === '__path__' || k === '__expectedType__');

    const link = (i: number, j: number, path: string) => {
        const known = pairs[0].get(i);
        if (known !== undefined) { if (known !== j) differ(path, `reference targets differ (${i} -> ${known} vs ${j})`); return; }
        if (pairs[1].has(j)) { differ(path, `object ${j} is reached from two places`); return; }
        pairs[0].set(i, j);
        pairs[1].set(j, i);
        queue.push([i, j, path]);
    };

    const objectOf = (value: Json, side: Side): JsonObject | undefined => {
        if (isReference(value)) return docs[side][value.__id__];
        if (isVirtual(value)) return value.$object;
        return undefined;
    };

    const QUANTIFIABLE = new Set(['_lpos', '_lrot', '_euler', '_lscale', '_contentSize']);

    const compareObjects = (x: JsonObject, y: JsonObject, path: string, headPair = false, quantifiable = false) => {
        if (x.__type__ !== y.__type__) { differ(path, `type ${String(x.__type__)} vs ${String(y.__type__)}`); return; }
        const type = typeof x.__type__ === 'string' ? x.__type__ : undefined;
        const ignored = new Set<string>();
        if (type === 'cc.Node' || type === 'cc.Scene' || componentLike(x) || componentLike(y)) ignored.add('_id');
        if (withoutInstances && type === 'cc.Scene') ignored.add('_prefab');
        if (withoutInstances && type === 'cc.PrefabInfo') { ignored.add('nestedPrefabInstanceRoots'); ignored.add('targetOverrides'); }
        if (headPair) ignored.add('_name');
        const known = type ? defaults.classes.get(type) : undefined;
        // A click event's legacy `component` name is read only to fill an empty `_componentId`.
        const componentId = type === 'cc.ClickEvent' ? known?.byName.get('_componentId') : undefined;
        if (componentId && (readField(x, componentId) || readField(y, componentId))) ignored.add('component');
        const readBuiltin = (obj: JsonObject, field: { name: string; alias?: string }) => (
            deserialized
                ? (Object.prototype.hasOwnProperty.call(obj, field.name) ? obj[field.name] : undefined)
                : readField(obj, field as any)
        );
        if (known && !known.custom) {
            // A builtin class compares as the engine loads it: each field from its read key, else the engine default.
            for (const field of known.fields) {
                if (ignored.has(field.name)) continue;
                const fill = 'value' in field.default ? field.default.value as Json : undefined;
                // Older Creator JSON can omit the marker on a complete value object.
                // Only infer it for an exact numeric shape in a declared value field.
                const normalize = (value: Json | undefined) => {
                    if ((type === 'cc.Node' || type === 'cc.Scene')
                        && (field.name === '_children' || field.name === '_components') && Array.isArray(value)) {
                        return value.filter(item => item !== null);
                    }
                    if (field.kind && 'value' in field.kind && isObject(value) && !('__type__' in value)) {
                        const typed = { __type__: field.kind.value, ...value };
                        if (isValueTypeObject(typed, field.kind.value, defaults)) return typed;
                    }
                    return value;
                };
                const vx = normalize(withFill(readBuiltin(x, field), fill));
                const vy = normalize(withFill(readBuiltin(y, field), fill));
                if (vx === undefined && vy === undefined) continue;
                // A reference that a fresh instance leaves unset loads as no object whether it is saved as `null` or
                // not at all (Creator saves a scene instance's `prefabRootNode: null`; `.tscene` does not write it).
                // The same holds for PrefabInfo bookkeeping (`asset`, `targetOverrides`, `nestedPrefabInstanceRoots`),
                // which the engine only tests for presence; projects saved by older Creator versions write them as null.
                const unsetReference = (vx === null && vy === undefined) || (vx === undefined && vy === null);
                const unsetKind = !!field.kind && ('object' in field.kind || 'arrayOfObject' in field.kind) || type === 'cc.PrefabInfo';
                if (unsetReference && 'absent' in field.default && unsetKind) continue;
                if (vx === undefined || vy === undefined) { differ(`${path}.${field.name}`, vx === undefined ? 'missing on the left' : 'missing on the right'); continue; }
                if (addedPrefabInfo(field.name, vx, vy)) continue;
                if (field.name === '__editorExtras__') { compareValues(stripExtras(vx), stripExtras(vy), `${path}.${field.name}`); continue; }
                const fieldQuantifiable = quantifiable || QUANTIFIABLE.has(field.name);
                compareValues(vx, vy, `${path}.${field.name}`, fieldQuantifiable);
            }
            return;
        }
        // User components default their cc.Component base fields like the builtin ones; other keys compare as saved.
        const table = 'node' in x || 'node' in y ? defaults.classes.get('cc.Component') : undefined;
        const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
        for (const key of keys) {
            if (ignored.has(key) || key === '__type__') continue;
            // `Component.__scriptAsset` is an accessor; a saved key of that name is never read.
            if (table && key === '__scriptAsset') continue;
            const fallback = table?.byName.get(key)?.default;
            const fill = fallback && 'value' in fallback ? fallback.value as Json : undefined;
            const vx = key in x ? x[key] : fill;
            const vy = key in y ? y[key] : fill;
            if (type && key === '_settings') {
                const settings = options.userField?.(type, key);
                if (settings?.pipelineSettings?.kind === 'object' && isObject(settings.fieldDefault)) {
                    compareValues(withSettingDefaults(vx, settings.fieldDefault), withSettingDefaults(vy, settings.fieldDefault), `${path}.${key}`, quantifiable);
                    continue;
                }
            }
            if (vx === undefined || vy === undefined) {
                const field = type ? options.userField?.(type, key) : undefined;
                const other = field?.serialized === key ? field.alias : field?.alias === key ? field.serialized : undefined;
                const both = vx === undefined ? y : x;
                // Only skip a redundant copy. The common key still goes through full graph comparison.
                if (other && other in x && other in y && sameJson(both[key], both[other])) continue;
                differ(`${path}.${key}`, vx === undefined ? 'missing on the left' : 'missing on the right');
                continue;
            }
            if (addedPrefabInfo(key, vx, vy)) continue;
            if (key === '__editorExtras__') { compareValues(stripExtras(vx), stripExtras(vy), `${path}.${key}`); continue; }
            const keyQuantifiable = quantifiable || (type === 'CCPropertyOverrideInfo' && key === 'value' && Array.isArray(x.propertyPath) && QUANTIFIABLE.has(String(x.propertyPath[0])));
            compareValues(vx, vy, `${path}.${key}`, keyQuantifiable);
        }
    };

    const compareValues = (x: Json, y: Json, path: string, quantifiable = false): void => {
        if (typeof x === 'number' || typeof y === 'number') {
            let near = false;
            if (typeof x === 'number' && typeof y === 'number' && !!options.tolerance) {
                if (options.toleranceAllNumbers) {
                    if ((x === 0) === (y === 0) && !(Number.isInteger(x) && Number.isInteger(y))) {
                        const scale = Math.max(Math.abs(x), Math.abs(y));
                        near = Math.fround(x) === Math.fround(y) || (scale > 0 && Math.abs(x - y) <= options.tolerance * scale);
                    }
                } else if (quantifiable) {
                    near = Math.abs(x - y) <= options.tolerance;
                }
            }
            if (!Object.is(x, y) && !near) differ(path, `${fmt(x)} vs ${fmt(y)}`);
            return;
        }
        if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') { if (x !== y) differ(path, `${fmt(x)} vs ${fmt(y)}`); return; }
        if (Array.isArray(x) || Array.isArray(y)) {
            if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) { differ(path, 'arrays differ in shape or length'); return; }
            x.forEach((item, index) => compareValues(item, y[index], `${path}[${index}]`, quantifiable));
            return;
        }
        if (isReference(x) && isReference(y)) {
            const ox = docs[0][x.__id__], oy = docs[1][y.__id__];
            if (!ox || !oy) { if (!ox !== !oy) differ(path, 'dangling reference on one side'); return; }
            link(x.__id__, y.__id__, path);
            return;
        }
        const ox = objectOf(x, 0), oy = objectOf(y, 1);
        if ((isReference(x) || isVirtual(x)) && (isReference(y) || isVirtual(y))) {
            if (!ox || !oy) { differ(path, 'dangling reference'); return; }
            // An object compared against a default (`$object`) is reached, though it has no counterpart.
            if (isReference(x)) pairs[0].set(x.__id__, -1);
            if (isReference(y)) pairs[1].set(y.__id__, -1);
            compareObjects(ox, oy, path, false, quantifiable);
            return;
        }
        if (isReference(x) !== isReference(y) || isVirtual(x) !== isVirtual(y)) { differ(path, 'object reference vs inline value'); return; }
        if (isAsset(x) || isAsset(y)) {
            if (!isAsset(x) || !isAsset(y) || assetKey(x) !== assetKey(y)) differ(path, `asset ${fmt(x)} vs ${fmt(y)}`);
            return;
        }
        compareObjects(x as JsonObject, y as JsonObject, path, false, quantifiable);
    };

    const head = [a[0], b[0]];
    if (!head[0] || !head[1]) return ['missing head object'];
    pairs[0].set(0, 0); pairs[1].set(0, 0);
    compareObjects(head[0], head[1], '$[0]', true);
    // A read index, not shift(): shifting a long array moves every remaining entry.
    let next = 0;
    const drain = () => {
        while (next < queue.length) {
            const [i, j, path] = queue[next++];
            compareObjects(a[i], b[j], `${path}<${String(a[i].__type__)}>`);
        }
    };
    drain();
    // Objects the head does not reach are not loaded into anything and are not compared.
    return diffs;
}

function stripExtras(value: Json): Json {
    if (!isObject(value)) return value;
    const out: JsonObject = {};
    for (const key of Object.keys(value)) if (key !== TEXT_EXTRAS_KEY && key !== 'mountedRoot') out[key] = value[key];
    return out;
}

const fmt = (value: Json) => {
    const text = JSON.stringify(value);
    return Object.is(value, -0) ? '-0' : text && text.length > 60 ? `${text.slice(0, 57)}...` : String(text);
};
