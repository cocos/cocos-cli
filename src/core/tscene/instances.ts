import { isObject, Json, JsonObject } from './common';
import { children, components, deref, getTarget, isLiveObject, LiveObject, LiveRef, LiveValue, PrefabExpander, PrefabLoader, runtimeOverrideKey, toLive } from './prefab-tree';

/**
 * Prefab instances of a saved document seen through its expansion: where every inherited, mounted and saved
 * object sits after loading, and which saved records (overrides, mounts, removals, target overrides) act on it.
 * The writer places blocks from this layout; saved instance contents that loading replaces are dead.
 */
export interface Override { path: string[]; value: Json }

/** An editor keeps the overrides of removed array elements. The engine ignores them, so they are not content. */
function dropOutOfBounds(byPath: Map<string, Override>): void {
    for (const { path, value } of [...byPath.values()]) {
        if (path.at(-1) !== 'length' || typeof value !== 'number') continue;
        const array = path.slice(0, -1);
        for (const [key, { path: other }] of byPath) {
            const index = other[array.length];
            if (/^\d+$/.test(index ?? '') && Number(index) >= value && array.every((segment, i) => segment === other[i])) byPath.delete(key);
        }
    }
}

export interface InstanceLayout {
    readonly expander: PrefabExpander;
    readonly live: LiveObject[];
    readonly indexOf: Map<LiveObject, number>;
    /** The expanded document root. */
    readonly root: LiveObject;
    /** Saved objects that the expanded document still reaches (others are dead after loading). */
    readonly reachable: Set<number>;
    /** Saved instance roots (not inherited), with their saved `PrefabInstance`. */
    readonly instances: Map<LiveObject, { instance: LiveObject; info: LiveObject }>;
    readonly mountedNodes: Set<LiveObject>;
    readonly mountedComponents: Set<LiveObject>;
    /** Property overrides by target, the last one per property path (as loading applies them). */
    readonly overrides: Map<LiveObject, Map<string, Override>>;
    /** Inherited components removed by an instance, by owning node. */
    readonly removed: Map<LiveObject, LiveObject[]>;
    /** Target overrides: the reference a source object's property path receives. */
    readonly references: Map<LiveObject, Map<string, { path: string[]; target: LiveObject }>>;
    /** Exact `TargetInfo.localID` chain for each inherited node/component inside an expanded instance. */
    readonly targetChains: Map<LiveObject, string[]>;
    /** Exact `TargetInfo.localID` chain of the inherited parent node each mounted child is attached under. */
    readonly mountedParentChains: Map<LiveObject, string[]>;
    /** Saved objects that only describe instances (infos, overrides, mounts) and are written as syntax. */
    readonly structural: Set<number>;
    /** Saved instance records that point at nothing after loading (no target, unknown source). */
    readonly unresolved: string[];
}

export const pathKey = (path: readonly string[]) => path.join('\u0000');
const list = (value: LiveValue | undefined): LiveValue[] => Array.isArray(value) ? value : [];

export function hasPrefabInstances(objects: JsonObject[]): boolean {
    return objects.some(object => isObject(object) && object.__type__ === 'cc.PrefabInstance');
}

export function buildInstanceLayout(objects: JsonObject[], rootIndex: number, loader: PrefabLoader): InstanceLayout {
    const live = toLive(objects);
    const indexOf = new Map<LiveObject, number>(live.map((object, index) => [object, index]));
    const expander = new PrefabExpander(loader);
    const structural = new Set<number>();
    const mark = (value: LiveValue | undefined) => { const object = deref(value); if (object && indexOf.has(object)) structural.add(indexOf.get(object)!); return object; };
    // Saved instance structure is read before expansion replaces the instance roots' contents.
    const saved = live.flatMap(node => {
        if (node.__type__ !== 'cc.Node') return [];
        const info = deref(node._prefab);
        const instance = deref(info?.instance);
        return info && instance ? [{ node, info, instance }] : [];
    });
    const root = live[rootIndex];
    const rootInfo = mark(root._prefab);
    for (const ref of list(rootInfo?.targetOverrides)) { const override = mark(ref); mark(override?.sourceInfo); mark(override?.targetInfo); }
    expander.expandDocument(root);

    const reachable = new Set<number>();
    const walk = (value: LiveValue | undefined, seen: Set<LiveObject>) => {
        if (value instanceof LiveRef) {
            const target = value.target;
            if (seen.has(target)) return;
            seen.add(target);
            const index = indexOf.get(target);
            if (index !== undefined) reachable.add(index);
            // An instance's records act through the expanded tree: an override value that loading assigns is
            // reached there, one that a later assignment replaces is dead.
            if (target.__type__ === 'cc.PrefabInstance') return;
            for (const key of Object.keys(target)) walk(target[key], seen);
            return;
        }
        if (Array.isArray(value)) value.forEach(item => walk(item, seen));
        else if (isLiveObject(value)) for (const key of Object.keys(value)) walk(value[key], seen);
    };
    walk(new LiveRef(live[0]), new Set());

    const inExpandedTree = new Set<LiveObject>();
    const visit = (node: LiveObject) => { inExpandedTree.add(node); children(node).forEach(visit); };
    visit(root);

    const instances = new Map<LiveObject, { instance: LiveObject; info: LiveObject }>();
    const mountedNodes = new Set<LiveObject>();
    const mountedComponents = new Set<LiveObject>();
    const overrides = new Map<LiveObject, Map<string, Override>>();
    const removed = new Map<LiveObject, LiveObject[]>();
    const targetChains = new Map<LiveObject, string[]>();
    const mountedParentChains = new Map<LiveObject, string[]>();
    const unresolved: string[] = [];
    for (const { node, info, instance } of saved) {
        if (!inExpandedTree.has(node) || expander.inherited.has(node)) continue;
        instances.set(node, { instance, info });
        structural.add(indexOf.get(info)!);
        structural.add(indexOf.get(instance)!);
        const targetMap = expander.targetMapOf(instance);
        if (!targetMap) { unresolved.push(`instance ${String(node._name)}`); continue; }
        const ownerOf = (value: LiveObject): LiveObject => {
            let cur = value;
            for (let next = expander.ownerOf.get(cur); next; next = expander.ownerOf.get(cur)) {
                cur = next;
                if (!expander.inherited.has(cur)) break;
            }
            return cur;
        };
        const collectChains = (map: Map<string, LiveObject | Map<string, any>>, prefix: string[]) => {
            for (const [key, value] of map.entries()) {
                if (value instanceof Map) collectChains(value, [...prefix, key]);
                else if (ownerOf(value) === node && !targetChains.has(value)) targetChains.set(value, [...prefix, key]);
            }
        };
        collectChains(targetMap, []);
        const resolve = (targetInfo: LiveValue | undefined) => {
            const localID = list(mark(targetInfo)?.localID) as string[];
            const target = getTarget(localID, targetMap);
            return target instanceof Map ? undefined : target;
        };
        for (const ref of list(instance.propertyOverrides)) {
            const override = mark(ref);
            if (!override) continue;
            const target = resolve(override.targetInfo);
            const index = indexOf.get(override)!;
            if (!target) { unresolved.push(`override ${JSON.stringify(objects[index].propertyPath)}`); continue; }
            const rawPath = (list(override.propertyPath) as string[]).map(String);
            const path = rawPath.length ? [runtimeOverrideKey(target, rawPath[0]), ...rawPath.slice(1)] : rawPath;
            const byPath = overrides.get(target) ?? new Map<string, Override>();
            const key = pathKey(path);
            // Keep array `.length` resize in its earliest slot so later index assignments stay in bounds.
            if (path[path.length - 1] !== 'length') byPath.delete(key);
            byPath.set(key, { path, value: (objects[index] as JsonObject).value ?? null });
            overrides.set(target, byPath);
        }
        for (const byPath of overrides.values()) dropOutOfBounds(byPath);
        for (const ref of list(instance.removedComponents)) {
            const component = resolve(ref);
            const owner = deref(component?.node);
            if (!component || !owner) { unresolved.push('removed component'); continue; }
            removed.set(owner, [...(removed.get(owner) ?? []), component]);
        }
        for (const ref of list(instance.mountedChildren)) {
            const entry = mark(ref);
            if (!entry) continue;
            const parent = resolve(entry.targetInfo);
            if (!parent) {
                const names = list(entry.nodes).map(n => String(deref(n)?._name ?? '?'));
                unresolved.push(`mounted children [${names.join(', ')}]`);
                continue;
            }
            const parentLocalId = (list(deref(entry.targetInfo)?.localID) as string[]).map(String);
            for (const child of list(entry.nodes)) {
                const object = deref(child);
                if (object) {
                    mountedNodes.add(object);
                    if (parentLocalId.length) mountedParentChains.set(object, parentLocalId);
                }
            }
        }
        for (const ref of list(instance.mountedComponents)) {
            const entry = mark(ref);
            if (!entry) continue;
            const parent = resolve(entry.targetInfo);
            if (!parent) {
                const types = list(entry.components).map(c => String(deref(c)?.__type__ ?? '?'));
                unresolved.push(`mounted components [${types.join(', ')}]`);
                continue;
            }
            for (const component of list(entry.components)) { const object = deref(component); if (object) mountedComponents.add(object); }
        }
    }

    const references = new Map<LiveObject, Map<string, { path: string[]; target: LiveObject }>>();
    for (const ref of list(rootInfo?.targetOverrides)) {
        const override = deref(ref);
        if (!override) continue;
        let source = deref(override.source);
        const sourceInfo = deref(override.sourceInfo);
        if (sourceInfo) {
            const sourceInstance = deref(deref(source?._prefab)?.instance);
            const map = sourceInstance && expander.targetMapOf(sourceInstance);
            const found = map ? getTarget(list(sourceInfo.localID) as string[], map) : undefined;
            source = found instanceof Map ? undefined : found;
        }
        const targetInstance = deref(deref(deref(override.target)?._prefab)?.instance);
        const map = targetInstance && expander.targetMapOf(targetInstance);
        const found = map ? getTarget(list(deref(override.targetInfo)?.localID) as string[], map) : undefined;
        const target = found instanceof Map ? undefined : found;
        if (!source || !target) { unresolved.push(`target override ${JSON.stringify(list(override.propertyPath))}`); continue; }
        const rawPath = (list(override.propertyPath) as string[]).map(String);
        const path = rawPath.length ? [runtimeOverrideKey(source, rawPath[0]), ...rawPath.slice(1)] : rawPath;
        const byPath = references.get(source) ?? new Map();
        const key = pathKey(path);
        byPath.delete(key);
        byPath.set(key, { path, target });
        references.set(source, byPath);
    }
    return { expander, live, indexOf, root, reachable, instances, mountedNodes, mountedComponents, overrides, removed, references, targetChains, mountedParentChains, structural, unresolved };
}

export { children, components, deref };
