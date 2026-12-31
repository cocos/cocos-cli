import { DiagnosticCode } from './codes';
import { isObject, isReference, Json, JsonObject, normalizeAssetUuid } from './common';
import { FormatField, loadFormatDefaults } from './defaults';

/**
 * Offline prefab instance expansion on saved JSON, following the engine's `cocos/scene-graph/prefab/utils.ts`
 * (`createNodeWithPrefab`, `generateTargetMap`, the `apply*` steps, `expandNestedPrefabInstanceNode`) and
 * `Prefab.onLoaded` / `Scene._load`. The result is the object graph the engine (and the editor) has after
 * loading a file, without running scripts.
 */
export class LiveRef { constructor(public target: LiveObject) {} }
export class LiveDangling { constructor(readonly index: number) {} }
export type LiveValue = null | boolean | number | string | LiveValue[] | LiveObject | LiveRef | LiveDangling;
export interface LiveObject { [key: string]: LiveValue }

export const deref = (value: LiveValue | undefined): LiveObject | undefined => value instanceof LiveRef ? value.target : undefined;
const list = (value: LiveValue | undefined): LiveValue[] => Array.isArray(value) ? value : [];
export const isLiveObject = (value: unknown): value is LiveObject => typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof LiveRef) && !(value instanceof LiveDangling);

/** The live form of a flat document: `result[i]` stands for `json[i]`, references become pointers. */
export function toLive(json: JsonObject[]): LiveObject[] {
    const objects: LiveObject[] = json.map(() => ({}));
    const convert = (value: Json): LiveValue => {
        if (Array.isArray(value)) return value.map(convert);
        if (isReference(value)) return objects[value.__id__] && isObject(json[value.__id__]) ? new LiveRef(objects[value.__id__]) : new LiveDangling(value.__id__);
        if (isObject(value)) {
            const out: LiveObject = {};
            for (const key of Object.keys(value)) out[key] = convert(value[key]);
            return out;
        }
        return value;
    };
    json.forEach((object, index) => { if (isObject(object)) Object.assign(objects[index], convert(object) as LiveObject); });
    return objects;
}

/** Moving or adding objects can turn a formerly dangling index into a live reference. */
export function finalizeDanglingRefs(refs: { __id__: number }[], count: number): void {
    if (!refs.length) return;
    const reserved = new Set(refs.map(ref => ref.__id__));
    const moved = new Map<number, number>();
    let next = count;
    for (const ref of refs) {
        const id = ref.__id__;
        if (Number.isSafeInteger(id) && id >= count) continue;
        if (!moved.has(id)) {
            while (reserved.has(next)) next++;
            moved.set(id, next++);
        }
        ref.__id__ = moved.get(id)!;
    }
}

/** A flat document of a live graph: objects get indices in depth-first order of first reference from `roots`. */
export function flattenLive(roots: LiveObject[]): JsonObject[] {
    const objects: JsonObject[] = [];
    const dangling: { __id__: number }[] = [];
    const indexOf = new Map<LiveObject, number>();
    const assign = (live: LiveObject): number => {
        const known = indexOf.get(live);
        if (known !== undefined) return known;
        const index = objects.length;
        indexOf.set(live, index);
        objects.push({});
        objects[index] = convert(live) as JsonObject;
        return index;
    };
    const convert = (value: LiveValue): Json => {
        if (value instanceof LiveRef) return { __id__: assign(value.target) };
        if (value instanceof LiveDangling) {
            const ref = { __id__: value.index };
            dangling.push(ref);
            return ref;
        }
        if (Array.isArray(value)) return value.map(convert);
        if (isLiveObject(value)) {
            const out: JsonObject = {};
            for (const key of Object.keys(value)) out[key] = convert(value[key]);
            return out;
        }
        return value;
    };
    for (const root of roots) assign(root);
    finalizeDanglingRefs(dangling, objects.length);
    return objects;
}

export type PrefabLoader = ((key: string) => JsonObject[] | undefined) & {
    /** The asset UUID that a key (UUID or `db://` path) names, when the loader can tell. */
    identify?: (key: string) => string | undefined;
    /** Whether `key` is currently being compiled on the call stack (cycle detection across `.tprefab` compilations). */
    isLoading?: (key: string) => boolean;
    /** Whether loading `key` failed because of a prefab instantiation cycle (`STRUCTURE`). */
    hasCycle?: (key: string) => boolean;
};

/**
 * The loader key of a source prefab reference:
 * - `asset://...` MUST resolve to canonical prefab UUID (never returning raw `asset://...`).
 * - `db://...` prefers canonical UUID (when `loader.identify` resolves it) or `db://` fallback if unimported;
 *   when `db://` and `__uuid__` resolve to two distinct live prefabs, returns undefined so live-target conflicts
 *   (`ASSET_REF_CONFLICT`) are never silently erased.
 */
export function sourceKeyOf(value: LiveValue | undefined, loader: PrefabLoader): string | undefined {
    if (!isLiveObject(value)) return undefined;
    const path = typeof value.__path__ === 'string' ? value.__path__ : undefined;
    const uuid = typeof value.__uuid__ === 'string' ? value.__uuid__ : undefined;
    if (path !== undefined) {
        if (path.startsWith('asset://')) {
            const identified = loader.identify?.(path);
            if (identified && !identified.startsWith('asset://')) return identified;
            return uuid && !uuid.startsWith('asset://') ? uuid : undefined;
        }
        if (path.startsWith('db://')) {
            const pathUuid = loader.identify?.(path);
            if (pathUuid !== undefined && uuid !== undefined) {
                const normPath = normalizeAssetUuid(pathUuid);
                const normUuid = normalizeAssetUuid(uuid);
                if (normPath && normUuid && normPath !== normUuid && (loader.identify?.(uuid) !== undefined || loader(uuid) !== undefined)) {
                    // Two distinct live targets: do not silently pick one.
                    return undefined;
                }
            }
            if (pathUuid !== undefined) return pathUuid;
            if (uuid === undefined || loader(path)) return path;
        } else if (uuid === undefined || loader(path)) {
            return path;
        }
    }
    return uuid && !uuid.startsWith('asset://') ? uuid : undefined;
}

/** The `__uuid__` a reference carries. */
export function carriedUuid(value: LiveValue | undefined): string | undefined {
    return isLiveObject(value) && typeof value.__uuid__ === 'string' ? value.__uuid__ : undefined;
}

/** The asset UUID behind a loader key; for a path the loader cannot identify, the UUID the reference carries, else the path. */
export function sourceUuidOf(key: string, loader: PrefabLoader, reference?: LiveValue): string {
    if (!key.startsWith('db://') && !key.startsWith('asset://')) return key;
    const carried = isLiveObject(reference) && typeof reference.__uuid__ === 'string' ? reference.__uuid__ : undefined;
    return loader.identify?.(key) ?? carried ?? key;
}

export interface ExpansionIssue {
    code: typeof DiagnosticCode.PREFAB_UNEXPANDED | typeof DiagnosticCode.STRUCTURE;
    message: string;
    uuid?: string;
}

type TargetMap = Map<string, LiveObject | TargetMap>;
const isValueTypeCid = (cid: string) => cid === 'cc.Mat3' || cid === 'cc.Mat4' || Object.prototype.hasOwnProperty.call(loadFormatDefaults().valueTypes, cid);

/** `uuid`: the loader key it was loaded by (a UUID or a `db://` path); `assetUuid`: its UUID when known. */
interface ExpandedAsset { uuid: string; assetUuid?: string; head: LiveObject; root: LiveObject; hierarchy: Set<LiveObject> }

/** An inherited node as its instance received it from the source, before the instance's own operations. */
export interface SourceSnapshot { name: string; components: LiveObject[]; children: LiveObject[] }

export class PrefabExpander {
    private readonly assets = new Map<string, ExpandedAsset | null>();
    private readonly loading = new Set<string>();
    private readonly expanded = new WeakSet<LiveObject>();
    private readonly targetMaps = new WeakMap<LiveObject, TargetMap>();
    /** Objects created by cloning a source prefab: inherited nodes and components. */
    readonly inherited = new WeakSet<LiveObject>();
    /** The instance root whose expansion created an inherited object. */
    readonly ownerOf = new WeakMap<LiveObject, LiveObject>();
    /** Inherited nodes as received from the source, before the owning instance's operations. */
    readonly snapshots = new WeakMap<LiveObject, SourceSnapshot>();
    readonly issues: ExpansionIssue[] = [];

    constructor(private readonly loader: PrefabLoader, rootUuid?: string) {
        if (rootUuid) this.loading.add(rootUuid.toLowerCase());
    }

    /**
     * `Prefab.onLoaded`: the prefab asset's data root with its nested instances expanded. Shared; clone before changing.
     * `carried`: the UUID the reference that names a path also carries; it identifies the asset when the loader
     * cannot and loading it gives the same document as the path.
     */
    asset(uuid: string, carried?: string): ExpandedAsset | undefined {
        if (uuid.startsWith('asset://')) {
            throw new Error(`PrefabExpander.asset received raw alias key "${uuid}"; resolve to canonical UUID before loading`);
        }
        // UUIDs compare case-insensitively; `db://` paths are case-sensitive.
        const key = uuid.startsWith('db://') ? uuid : uuid.toLowerCase();
        const identified = this.loader.identify?.(uuid) ?? carried ?? (uuid.startsWith('db://') ? undefined : uuid);
        const canonical = (identified ?? key).toLowerCase();
        if (this.loading.has(key) || this.loading.has(canonical) || this.loader.isLoading?.(uuid) || (identified !== undefined && this.loader.isLoading?.(identified))) {
            this.issues.push({ code: DiagnosticCode.STRUCTURE, message: `Prefab ${uuid} instantiates itself`, uuid });
            return undefined;
        }
        if (this.assets.has(key)) {
            const cached = this.assets.get(key) ?? undefined;
            if (!cached && (this.loader.hasCycle?.(uuid) || (identified !== undefined && this.loader.hasCycle?.(identified)))) {
                this.issues.push({ code: DiagnosticCode.STRUCTURE, message: `Prefab ${uuid} instantiates itself`, uuid });
                return undefined;
            }
            if (cached && !cached.assetUuid && carried && this.loader(carried) === this.loader(uuid)) cached.assetUuid = carried;
            return cached;
        }
        this.loading.add(key);
        this.loading.add(canonical);
        try {
            const json = this.loader(uuid);
            if (!json || !isObject(json[0])) {
                if (this.loader.hasCycle?.(uuid) || (identified !== undefined && this.loader.hasCycle?.(identified))) {
                    this.issues.push({ code: DiagnosticCode.STRUCTURE, message: `Prefab ${uuid} instantiates itself`, uuid });
                } else {
                    this.issues.push({ code: DiagnosticCode.PREFAB_UNEXPANDED, message: `Source prefab ${uuid} is not available`, uuid });
                }
                this.assets.set(key, null);
                return undefined;
            }
            const live = toLive(json);
            const head = live[0];
            const root = deref(head.data);
            if (!root) { this.assets.set(key, null); return undefined; }
            this.expandDocument(root);
            const assetUuid = !uuid.startsWith('db://') ? uuid
                : this.loader.identify?.(uuid) ?? (carried && this.loader(carried) === json ? carried : undefined);
            const expanded: ExpandedAsset = { uuid, ...(assetUuid ? { assetUuid } : {}), head, root, hierarchy: hierarchyOf(root) };
            this.assets.set(key, expanded);
            return expanded;
        } finally {
            this.loading.delete(key);
            this.loading.delete(canonical);
        }
    }

    /** `expandNestedPrefabInstanceNode` + `applyTargetOverrides` of a scene or prefab root. */
    expandDocument(root: LiveObject): void {
        const info = deref(root._prefab);
        for (const ref of list(info?.nestedPrefabInstanceRoots)) {
            const node = deref(ref);
            if (!node) continue;
            this.expandInstance(node, false);
            this.applyTargetOverrides(node);
        }
        this.applyTargetOverrides(root);
    }

    /** `expandPrefabInstanceNode`. */
    expandInstance(node: LiveObject, recursively: boolean): void {
        const instance = deref(deref(node._prefab)?.instance);
        if (instance && !this.expanded.has(instance)) {
            const clones = this.createNodeWithPrefab(node);
            for (const clone of clones) {
                // The instance root is the saved node itself: it gets a snapshot but is not inherited.
                if (clone !== node) { this.inherited.add(clone); this.ownerOf.set(clone, node); }
                if (clone.__type__ === 'cc.Node' || clone === node) this.snapshots.set(clone, { name: String(clone._name ?? ''), components: components(clone), children: children(clone) });
            }
            const targetMap: TargetMap = new Map();
            this.targetMaps.set(instance, targetMap);
            generateTargetMap(node, targetMap, true);
            this.applyMountedChildren(node, list(instance.mountedChildren), targetMap);
            applyRemovedComponents(list(instance.removedComponents), targetMap);
            applyMountedComponents(node, list(instance.mountedComponents), targetMap);
            applyPropertyOverrides(list(instance.propertyOverrides), targetMap);
            this.expanded.add(instance);
        } else if (!instance && recursively) {
            for (const child of children(node)) this.expandInstance(child, true);
        }
    }

    /** The target map an expanded instance was given (`PrefabInstance.targetMap`). */
    targetMapOf(instance: LiveObject): TargetMap | undefined {
        return this.targetMaps.get(instance);
    }

    /** The cloned hierarchy objects (the instance root itself first), empty when the source is unavailable. */
    private createNodeWithPrefab(node: LiveObject): LiveObject[] {
        const info = deref(node._prefab);
        if (!info) return [];
        const instance = info.instance;
        const uuid = sourceKeyOf(info.asset, this.loader);
        if (!uuid) { delete info.instance; return []; }
        const source = this.asset(uuid, carriedUuid(info.asset));
        if (!source) return [];
        const preserved: [string, LiveValue][] = ['_objFlags', '_parent', '_id', '__editorExtras__'].filter(key => key in node).map(key => [key, node[key]]);
        for (const key of Object.keys(node)) delete node[key];
        const clones = cloneInto(source, node);
        for (const [key, value] of preserved) node[key] = value;
        for (const cloned of clones) normalizeDeserializedObject(cloned);
        const clonedInfo = deref(node._prefab);
        // The instance keeps the reference as saved (both keys), not the loader key it was expanded from.
        if (clonedInfo) { clonedInfo.instance = instance; clonedInfo.asset = info.asset; }
        return clones;
    }

    private applyMountedChildren(node: LiveObject, mounted: LiveValue[], targetMap: TargetMap): void {
        for (const entry of mounted.map(deref)) {
            const targetInfo = deref(entry?.targetInfo);
            if (!entry || !targetInfo) continue;
            const localID = list(targetInfo.localID) as string[];
            const target = getTarget(localID, targetMap);
            if (!target || target instanceof Map) continue;
            let current: TargetMap | undefined = targetMap;
            for (let i = 0; i < localID.length - 1 && current; i++) {
                const next: LiveObject | TargetMap | undefined = current.get(localID[i]);
                current = next instanceof Map ? next : undefined;
            }
            for (const ref of list(entry.nodes)) {
                const child = deref(ref);
                if (!child || children(target).includes(child)) continue;
                if (!Array.isArray(target._children)) target._children = [];
                (target._children as LiveValue[]).push(new LiveRef(child));
                child._parent = new LiveRef(target);
                const extras = isLiveObject(child.__editorExtras__) ? child.__editorExtras__ : (child.__editorExtras__ = {});
                extras.mountedRoot = new LiveRef(node);
                this.expandInstance(child, true);
                if (current) generateTargetMap(child, current, false);
            }
        }
    }

    /** `applyTargetOverrides`. */
    applyTargetOverrides(node: LiveObject): void {
        const overrides = list(deref(node._prefab)?.targetOverrides);
        for (const override of overrides.map(deref)) {
            if (!override) continue;
            let source: LiveObject | undefined = deref(override.source);
            const sourceInfo = deref(override.sourceInfo);
            if (sourceInfo) {
                const sourceInstance = deref(deref(source?._prefab)?.instance);
                const map = sourceInstance && this.targetMaps.get(sourceInstance);
                if (map) { const found = getTarget(list(sourceInfo.localID) as string[], map); source = found instanceof Map ? undefined : found; }
            }
            if (!source) continue;
            const targetInfo = deref(override.targetInfo);
            if (!targetInfo) continue;
            const targetInstance = deref(deref(deref(override.target)?._prefab)?.instance);
            const map = targetInstance && this.targetMaps.get(targetInstance);
            if (!map) continue;
            const target = getTarget(list(targetInfo.localID) as string[], map);
            if (!target || target instanceof Map) continue;
            const path = (list(override.propertyPath) as string[]).slice();
            const last = path.pop();
            if (!last) return; // As the engine: an empty path ends the whole loop.
            let owner: LiveValue | undefined = source;
            for (const segment of path) {
                let next = step(owner, segment);
                if (next === undefined && isLiveObject(owner)) {
                    next = materializeDefaultObject(owner, segment);
                }
                owner = next;
                if (!owner) break;
            }
            if (!owner || typeof owner !== 'object') continue;
            (owner as Record<string, LiveValue>)[runtimeOverrideKey(owner as LiveValue, last)] = new LiveRef(target);
        }
    }
}

/** Nodes of a subtree and their components: the CCObjects that instantiation clones. */
function hierarchyOf(root: LiveObject): Set<LiveObject> {
    const set = new Set<LiveObject>();
    const visit = (node: LiveObject) => {
        if (set.has(node)) return;
        set.add(node);
        for (const component of components(node)) set.add(component);
        for (const child of children(node)) visit(child);
    };
    visit(root);
    return set;
}

/**
 * `instantiate` of the source root into `node`: every object reachable from the subtree is cloned except
 * nodes and components outside it, which stay shared; the prefab asset becomes an asset reference.
 */
function cloneInto(source: ExpandedAsset, node: LiveObject): LiveObject[] {
    const clones = new Map<LiveObject, LiveObject>([[source.root, node]]);
    // As the engine references a loaded asset: by UUID; a path the loader cannot identify stays a path.
    const assetRef = (): LiveObject => ({ ...(source.assetUuid ? { __uuid__: source.assetUuid } : { __path__: source.uuid }), __expectedType__: 'cc.Prefab' });
    const isCCObject = (object: LiveObject) => object.__type__ === 'cc.Node' || ('node' in object && '_enabled' in object);
    const cloneObject = (object: LiveObject): LiveObject => {
        let copy = clones.get(object);
        if (copy) return copy;
        copy = {};
        clones.set(object, copy);
        for (const key of Object.keys(object)) copy[key] = cloneValue(object[key]);
        return copy;
    };
    const cloneValue = (value: LiveValue): LiveValue => {
        if (value instanceof LiveRef) {
            const target = value.target;
            if (target === source.head) return assetRef();
            if (!source.hierarchy.has(target) && isCCObject(target)) return value;
            return new LiveRef(cloneObject(target));
        }
        if (Array.isArray(value)) return value.map(cloneValue);
        if (isLiveObject(value)) {
            const out: LiveObject = {};
            for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
            return out;
        }
        return value;
    };
    for (const key of Object.keys(source.root)) node[key] = cloneValue(source.root[key]);
    return [...source.hierarchy].map(object => clones.get(object)).filter((clone): clone is LiveObject => !!clone);
}

export function children(node: LiveObject): LiveObject[] {
    return list(node._children).map(deref).filter((child): child is LiveObject => !!child);
}

export function components(node: LiveObject): LiveObject[] {
    return list(node._components).map(deref).filter((component): component is LiveObject => !!component);
}

/** `generateTargetMap`. */
export function generateTargetMap(node: LiveObject, targetMap: TargetMap, isRoot: boolean): void {
    let current = targetMap;
    const info = deref(node._prefab);
    const instance = deref(info?.instance);
    if (!isRoot && instance && typeof instance.fileId === 'string') {
        const nested: TargetMap = new Map();
        targetMap.set(instance.fileId, nested);
        current = nested;
    }
    if (info && typeof info.fileId === 'string') current.set(info.fileId, node);
    for (const component of components(node)) {
        const prefab = deref(component.__prefab);
        if (prefab && typeof prefab.fileId === 'string') current.set(prefab.fileId, component);
    }
    for (const child of children(node)) generateTargetMap(child, current, false);
}

/** `getTarget`. */
export function getTarget(localID: readonly string[], targetMap: TargetMap): LiveObject | TargetMap | undefined {
    if (!localID.length) return undefined;
    let current: LiveObject | TargetMap | undefined = targetMap;
    for (const id of localID) {
        if (!(current instanceof Map)) return undefined;
        current = current.get(id);
    }
    return current;
}

function step(owner: LiveValue | undefined, segment: string): LiveValue | undefined {
    if (owner instanceof LiveRef) owner = owner.target;
    if (Array.isArray(owner)) return deref(owner[Number(segment)]) ?? owner[Number(segment)];
    if (isLiveObject(owner)) {
        const key = runtimeOverrideKey(owner, segment);
        let value = owner[key];
        if (value === undefined) {
            const field = runtimeAccessorField(owner, segment);
            if (field?.alias && Object.prototype.hasOwnProperty.call(owner, field.alias)) {
                value = owner[field.alias];
            }
        }
        return value instanceof LiveRef ? value.target : value;
    }
    return undefined;
}

function applyRemovedComponents(removed: LiveValue[], targetMap: TargetMap): void {
    for (const info of removed.map(deref)) {
        if (!info) continue;
        const target = getTarget(list(info.localID) as string[], targetMap);
        if (!target || target instanceof Map) continue;
        const owner = deref(target.node);
        if (!owner || !Array.isArray(owner._components)) continue;
        const index = (owner._components as LiveValue[]).findIndex(ref => deref(ref) === target);
        if (index >= 0) (owner._components as LiveValue[]).splice(index, 1);
    }
}

function applyMountedComponents(node: LiveObject, mounted: LiveValue[], targetMap: TargetMap): void {
    for (const entry of mounted.map(deref)) {
        const targetInfo = deref(entry?.targetInfo);
        if (!entry || !targetInfo) continue;
        const target = getTarget(list(targetInfo.localID) as string[], targetMap);
        if (!target || target instanceof Map) continue;
        for (const ref of list(entry.components)) {
            const component = deref(ref);
            if (!component) continue;
            component.node = new LiveRef(target);
            const extras = isLiveObject(component.__editorExtras__) ? component.__editorExtras__ : (component.__editorExtras__ = {});
            extras.mountedRoot = new LiveRef(node);
            if (!Array.isArray(target._components)) target._components = [];
            (target._components as LiveValue[]).push(new LiveRef(component));
        }
    }
}

function applyPropertyOverrides(overrides: LiveValue[], targetMap: TargetMap): void {
    for (const override of overrides.map(deref)) {
        const targetInfo = deref(override?.targetInfo);
        if (!override || !targetInfo) continue;
        const target = getTarget(list(targetInfo.localID) as string[], targetMap);
        if (!target || target instanceof Map) continue;
        const path = (list(override.propertyPath) as string[]).slice();
        if (!path.length) continue;
        const last = path.pop()!;
        let owner: LiveValue | undefined = target;
        for (const segment of path) {
            let next = step(owner, segment);
            if (next === undefined && isLiveObject(owner)) {
                next = materializeDefaultObject(owner, segment);
            }
            owner = next;
            if (!owner) break;
        }
        if (!owner || typeof owner !== 'object') continue;
        const value = override.value === undefined ? null : override.value;
        if (Array.isArray(owner)) {
            if (last === 'length') {
                const len = Number(value);
                if (Number.isInteger(len) && len >= 0 && len <= MAX_ARRAY_LENGTH) owner.length = len;
            } else {
                const index = Number.parseInt(last, 10);
                if (Number.isInteger(index) && index >= 0 && index < owner.length) owner[index] = value;
            }
            continue;
        }
        const record = owner as Record<string, LiveValue>;
        const key = runtimeOverrideKey(owner, last);
        const current = record[key];
        if (isLiveObject(current) && typeof current.__type__ === 'string' && isValueTypeCid(current.__type__) && isLiveObject(value)) {
            // `ValueType.set`: the components are copied into the existing value.
            const copy: LiveObject = { ...current };
            for (const prop of Object.keys(value)) if (prop !== '__type__') copy[prop] = value[prop];
            record[key] = copy;
        } else {
            record[key] = value;
        }
    }
}

const MAX_ARRAY_LENGTH = 0xffffffff;

/**
 * Resolves a verified runtime override target on a builtin class: either the serialized field name
 * (`_lpos`, `startSizeX`) or its live public accessor (`position`, `name`, `target`, `axis`).
 * Deserialization-only `@formerlySerializedAs` aliases (`startSize`, `axisA`) are intentionally NOT
 * resolved here because the live JS object has no runtime accessor for them.
 */
export function runtimeAccessorField(owner: LiveValue, name: string): FormatField | undefined {
    if (!isLiveObject(owner) || typeof owner.__type__ !== 'string') return undefined;
    const table = loadFormatDefaults().classes.get(owner.__type__);
    if (!table || table.custom) return undefined;
    return table.byName.get(name) ?? table.byPublic.get(name);
}

/** The runtime property key written on a deserialized live object for override segment `name`. */
export function runtimeOverrideKey(owner: LiveValue, name: string): string {
    return runtimeAccessorField(owner, name)?.name ?? name;
}

/** Walks `path` on a live object using runtime override semantics and returns the leaf value. */
export function resolveLivePathValue(root: LiveObject, path: readonly string[]): LiveValue | undefined {
    if (!path.length) return undefined;
    let owner: LiveValue | undefined = root;
    for (let i = 0; i < path.length - 1; i++) {
        owner = step(owner, path[i]);
        if (!owner) return undefined;
    }
    const last = path[path.length - 1];
    if (owner instanceof LiveRef) owner = owner.target;
    if (Array.isArray(owner)) return owner[Number(last)];
    if (isLiveObject(owner)) return owner[runtimeOverrideKey(owner, last)];
    return undefined;
}

/** `saved`: the object is as its document saved it, not a clone of one that was normalized before. */
function normalizeDeserializedObject(object: LiveObject, saved = false): void {
    if (typeof object.__type__ !== 'string') return;
    const table = loadFormatDefaults().classes.get(object.__type__);
    if (!table || table.custom) return;
    for (const field of table.fields) {
        if (!field.alias || field.alias === field.name) continue;
        if (Object.prototype.hasOwnProperty.call(object, field.alias)) {
            object[field.name] = object[field.alias];
            delete object[field.alias];
        } else if (saved) {
            // The former name is the only key that is read: a value saved under the current name alone is not loaded.
            delete object[field.name];
        }
    }
}

/**
 * Mirrors Cocos `deserialize-dynamic.ts`: reads `@formerlySerializedAs` (`field.alias`) into the live
 * `field.name` slot across the reachable object graph so subsequent overrides operate on live fields.
 * `root` is a document as saved.
 */
export function normalizeDeserializedAliases(root: LiveObject): void {
    const seen = new Set<LiveObject>();
    const visit = (value: LiveValue | undefined): void => {
        if (value instanceof LiveRef) { visit(value.target); return; }
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (!isLiveObject(value) || seen.has(value)) return;
        seen.add(value);
        normalizeDeserializedObject(value, true);
        for (const key of Object.keys(value)) visit(value[key]);
    };
    visit(root);
}

function liveFromDefault(value: unknown): LiveValue {
    if (Array.isArray(value)) return value.map(item => liveFromDefault(item));
    if (!isObject(value)) return value as LiveValue;
    if (isObject(value.$object)) return new LiveRef(liveFromDefault(value.$object) as LiveObject);
    const out: LiveObject = {};
    for (const key in value) out[key] = liveFromDefault(value[key]);
    return out;
}

function materializeDefaultObject(owner: LiveObject, segment: string): LiveValue | undefined {
    const field = runtimeAccessorField(owner, segment);
    if (!field || !('value' in field.default)) return undefined;
    const def = field.default.value;
    if (!isObject(def) && !Array.isArray(def)) return undefined;
    const materialized = liveFromDefault(def);
    owner[field.name] = materialized;
    return materialized instanceof LiveRef ? materialized.target : materialized;
}
