import { AddressSegment, decodeAddress, encodeAddress, normalizeAddressInput } from '../address';
import { DiagnosticCode } from '../codes';
import type { DocumentError, SceneDocument } from '.';
import { JsonObject, JsonValue } from './json';

/**
 * The explicitly saved node tree of one scene or prefab file. Nested prefab instances are not expanded:
 * their roots are unresolved regions, and addresses that depend on names only the prefab asset knows are null.
 */
export type UnresolvedReason = 'name-not-saved' | 'preceding-sibling-unresolved' | 'inside-prefab-instance' | 'ancestor-unresolved';

export interface ComponentEntry {
    index: number;
    cid: string;
    /** 1-based occurrence among the node's components with the same cid. */
    occurrence: number;
}

export interface PrefabInstanceInfo {
    infoIndex: number;
    instanceIndex: number;
    /** The saved `__uuid__`, else the `__path__` of a path-only reference. */
    assetUuid: string | null;
}

export interface TreeNode {
    index: number;
    name: string | null;
    parent: TreeNode | null;
    children: TreeNode[];
    components: ComponentEntry[];
    /** Canonical node address; `.` for the file root, null when it depends on unsaved names. */
    address: string | null;
    unresolved: UnresolvedReason | null;
    /** Set on the root node of a nested prefab instance; its saved children and components are partial. */
    prefabInstance: PrefabInstanceInfo | null;
}

export interface SceneTree {
    root: TreeNode;
    /** Every node reachable from the root through `_children`, keyed by object index. */
    nodes: Map<number, TreeNode>;
    /** Node or scene objects that the saved tree never reaches. */
    unreachable: number[];
    /** Tree relation diagnostics. */
    issues: DocumentError[];
}

export type ResolveResult =
    | { status: 'ok'; node: TreeNode }
    | { status: 'not-found'; segmentIndex: number }
    | { status: 'incomplete'; segmentIndex: number; node: TreeNode; reason: UnresolvedReason };

export interface ReferenceDescriptor {
    kind: 'object' | 'asset';
    sourcePath: string;
    /** Object index for `__id__` references. */
    id?: number;
    targetType?: string | null;
    uuid?: string;
    /** `__path__` of a dual-key asset reference (it decides; the UUID is the fallback). */
    path?: string;
    expectedType?: string | null;
    url?: string | null;
    /** `unresolved` until an asset index answers; `conflict` when several assets claim the UUID. */
    resolution: 'ok' | 'broken' | 'unresolved' | 'conflict';
    reason?: string;
}

const NODE_TYPES = new Set(['cc.Node', 'cc.Scene']);
const isObject = (value: JsonValue | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `{__id__}`, or an asset reference (`__uuid__` and/or `__path__`), described without following the target. */
export function describeReference(document: SceneDocument, value: JsonValue | undefined, sourcePath: string): ReferenceDescriptor | undefined {
    if (!isObject(value)) return undefined;
    if ('__id__' in value) {
        const id = value.__id__;
        const valid = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 && id < document.objects.length;
        return { kind: 'object', sourcePath, id: typeof id === 'number' ? id : undefined, targetType: valid ? document.objects[id as number].__type__ as string : null, resolution: valid ? 'ok' : 'broken' };
    }
    if (typeof value.__uuid__ === 'string' || typeof value.__path__ === 'string') {
        return { kind: 'asset', sourcePath, ...(typeof value.__uuid__ === 'string' ? { uuid: value.__uuid__ } : {}), ...(typeof value.__path__ === 'string' ? { path: value.__path__ } : {}),
            expectedType: typeof value.__expectedType__ === 'string' ? value.__expectedType__ : null, url: null, resolution: 'unresolved' };
    }
    return undefined;
}

function referencedIndex(document: SceneDocument, value: JsonValue | undefined): number | undefined {
    const id = isObject(value) ? value.__id__ : undefined;
    return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 && id < document.objects.length ? id : undefined;
}

function prefabInstanceOf(document: SceneDocument, node: JsonObject): PrefabInstanceInfo | null {
    const infoIndex = referencedIndex(document, node._prefab);
    if (infoIndex === undefined) return null;
    const info = document.objects[infoIndex];
    const instanceIndex = referencedIndex(document, info.instance);
    if (instanceIndex === undefined || document.objects[instanceIndex].__type__ !== 'cc.PrefabInstance') return null;
    const asset = isObject(info.asset) && typeof info.asset.__uuid__ === 'string' ? info.asset.__uuid__ : isObject(info.asset) && typeof info.asset.__path__ === 'string' ? info.asset.__path__ : null;
    return { infoIndex, instanceIndex, assetUuid: asset };
}

export function buildSceneTree(document: SceneDocument): SceneTree {
    const { objects, json } = document;
    const issues: DocumentError[] = [];
    const issue = (message: string, index: number, key: string, item?: number) => {
        const object = objects[index];
        const member = json.memberRange(object, key);
        const value = object[key];
        const offset = item !== undefined && Array.isArray(value) ? json.itemRange(value, item)?.start : member?.key.start;
        issues.push({ code: DiagnosticCode.TREE, message, offset: offset ?? json.rangeOf(object)?.start ?? null, pointer: document.sourcePointer(item !== undefined ? [index, key, item] : [index, key]) });
    };
    const nodes = new Map<number, TreeNode>();
    const create = (index: number, parent: TreeNode | null): TreeNode => {
        const object = objects[index];
        const node: TreeNode = {
            index, name: typeof object._name === 'string' ? object._name : null, parent, children: [], components: [],
            address: null, unresolved: null, prefabInstance: prefabInstanceOf(document, object),
        };
        nodes.set(index, node);
        const counts = new Map<string, number>();
        const components = Array.isArray(object._components) ? object._components : [];
        components.forEach((reference, item) => {
            const componentIndex = referencedIndex(document, reference);
            if (componentIndex === undefined) return; // A broken reference, reported by the reference checks.
            const component = objects[componentIndex];
            if (NODE_TYPES.has(component.__type__ as string)) { issue('A node is listed as a component', index, '_components', item); return; }
            const owner = referencedIndex(document, component.node);
            if (owner !== undefined && owner !== index) issue('The component belongs to another node', index, '_components', item);
            const cid = component.__type__ as string;
            const occurrence = (counts.get(cid) ?? 0) + 1;
            counts.set(cid, occurrence);
            node.components.push({ index: componentIndex, cid, occurrence });
        });
        return node;
    };

    // Iterative depth-first walk over explicit children; a node reached twice is a duplicate mount or a cycle.
    const tsceneAddress = new Map<number, string>();
    for (const block of document.tscene?.blocks ?? []) {
        if (block.objectIndex !== undefined && (block.kind === 'mounted' || block.kind === 'node' || block.kind === 'instance')) {
            tsceneAddress.set(block.objectIndex, block.address);
        }
    }
    const mountedChildIndices = (instanceIndex: number): number[] => {
        const instance = objects[instanceIndex];
        if (!isObject(instance) || !Array.isArray(instance.mountedChildren)) return [];
        const indices: number[] = [];
        for (const infoRef of instance.mountedChildren) {
            const infoIdx = referencedIndex(document, infoRef);
            const infoObj = infoIdx !== undefined ? objects[infoIdx] : undefined;
            if (!isObject(infoObj) || !Array.isArray(infoObj.nodes)) continue;
            for (const nodeRef of infoObj.nodes) {
                const nodeIdx = referencedIndex(document, nodeRef);
                if (nodeIdx !== undefined) indices.push(nodeIdx);
            }
        }
        return indices;
    };
    const root = create(document.rootIndex, null);
    root.address = '.';
    const paths = new Map<TreeNode, AddressSegment[]>([[root, []]]);
    const stack: TreeNode[] = [root];
    while (stack.length) {
        const parent = stack.pop()!;
        const object = objects[parent.index];
        const children = Array.isArray(object._children) ? object._children : [];
        const extraMounted = document.tscene && parent.prefabInstance ? mountedChildIndices(parent.prefabInstance.instanceIndex) : [];
        const named = new Map<string, number>();
        let ambiguous = parent.address === null || parent.prefabInstance !== null;
        const added: TreeNode[] = [];
        children.forEach((reference, item) => {
            const childIndex = referencedIndex(document, reference);
            if (childIndex === undefined) return; // Broken references are reported by the reference checks.
            const child = objects[childIndex];
            if (child.__type__ !== 'cc.Node') { issue('A child must be a cc.Node', parent.index, '_children', item); return; }
            if (nodes.has(childIndex)) {
                let ancestor: TreeNode | null = parent;
                while (ancestor && ancestor.index !== childIndex) ancestor = ancestor.parent;
                issue(ancestor ? 'The children relation forms a cycle' : 'The node is mounted under more than one parent', parent.index, '_children', item);
                return;
            }
            const back = referencedIndex(document, child._parent);
            if (back !== parent.index) issue('_parent does not point back to the listing parent', childIndex, '_parent');
            const node = create(childIndex, parent);
            parent.children.push(node);
            added.push(node);
            const explicitAddress = tsceneAddress.get(childIndex);
            if (explicitAddress !== undefined) {
                node.address = explicitAddress;
                paths.set(node, decodeAddress(explicitAddress));
            } else if (parent.unresolved || parent.prefabInstance) {
                node.unresolved = parent.prefabInstance ? 'inside-prefab-instance' : 'ancestor-unresolved';
            } else if (node.name === null) {
                node.unresolved = 'name-not-saved';
                ambiguous = true;
            } else if (ambiguous) {
                node.unresolved = 'preceding-sibling-unresolved';
            } else {
                const occurrence = (named.get(node.name) ?? 0) + 1;
                named.set(node.name, occurrence);
                const path = [...paths.get(parent)!, { name: node.name, occurrence }];
                paths.set(node, path);
                node.address = encodeAddress(path);
            }
        });
        for (const childIndex of extraMounted) {
            if (nodes.has(childIndex) || objects[childIndex]?.__type__ !== 'cc.Node') continue;
            const node = create(childIndex, parent);
            parent.children.push(node);
            added.push(node);
            const explicitAddress = tsceneAddress.get(childIndex);
            if (explicitAddress !== undefined) {
                node.address = explicitAddress;
                paths.set(node, decodeAddress(explicitAddress));
            } else {
                node.unresolved = 'inside-prefab-instance';
            }
        }
        for (let i = added.length - 1; i >= 0; i--) stack.push(added[i]);
    }
    const unreachable = objects.flatMap((object, index) => NODE_TYPES.has(object.__type__ as string) && !nodes.has(index) ? [index] : []);
    // A node naming a parent that does not list it is never attached at load time; a node without a parent is only unreachable.
    // What an instance contains is not listed as children: neither the nodes mounted in it nor its nested instances,
    // which are saved only to carry their own mounts and overrides.
    const insideInstance = (index: number): boolean => {
        const own = prefabInstanceOf(document, objects[index]);
        const outer = own ? referencedIndex(document, objects[own.instanceIndex].prefabRootNode) : undefined;
        return outer !== undefined && outer !== index && prefabInstanceOf(document, objects[outer]) !== null;
    };
    const mounted = new Set(objects.flatMap((object, index) => object.__type__ === 'cc.PrefabInstance' ? mountedChildIndices(index) : []));
    for (const index of unreachable) {
        if (mounted.has(index) || insideInstance(index)) continue;
        const parent = referencedIndex(document, objects[index]._parent);
        if (parent === undefined || !NODE_TYPES.has(objects[parent].__type__ as string)) continue;
        const listed = Array.isArray(objects[parent]._children) && (objects[parent]._children as JsonValue[]).some(reference => referencedIndex(document, reference) === index);
        if (!listed) issue('The parent named by _parent does not list this node in _children', index, '_parent');
    }
    return { root, nodes, unreachable, issues };
}

/**
 * Resolve an address (root aliases accepted) in the saved tree. A segment that could match a node
 * whose name or position is unknown yields `incomplete`, never an approximate match.
 */
export function resolveTreeAddress(tree: SceneTree, input: string): ResolveResult {
    const segments = decodeAddress(normalizeAddressInput(input));
    let node = tree.root;
    for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
        if (node.prefabInstance) {
            let mounted: TreeNode | undefined;
            let matchedIndex = -1;
            for (let k = segmentIndex + 1; k <= segments.length; k++) {
                const prefix = encodeAddress(segments.slice(0, k));
                const found = [...tree.nodes.values()].find(candidate => candidate.address === prefix);
                if (found) { mounted = found; matchedIndex = k - 1; break; }
            }
            if (mounted) {
                node = mounted;
                segmentIndex = matchedIndex;
                continue;
            }
            return { status: 'incomplete', segmentIndex, node, reason: 'inside-prefab-instance' };
        }
        const { name, occurrence } = segments[segmentIndex];
        let count = 0;
        let next: TreeNode | undefined;
        for (const child of node.children) {
            if (child.name === null) return { status: 'incomplete', segmentIndex, node: child, reason: 'name-not-saved' };
            if (child.name === name && ++count === occurrence) { next = child; break; }
        }
        if (!next) return { status: 'not-found', segmentIndex };
        node = next;
    }
    return { status: 'ok', node };
}
