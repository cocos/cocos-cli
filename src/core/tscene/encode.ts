import type { FieldType } from '../metadata';
import type { UserField } from './decode';
import { projectedLdr } from '../metadata/scene-property';
import { createHash } from 'node:crypto';
import { AddressSegment, decodeAddress, encodeAddress, isValidStickyTag } from './address';
import { normalizeAssetUuid } from './asset-index';
import { DiagnosticCode } from './codes';
import {
    ASSET_FRAGMENT,
    ASSET_PREFIXES,
    assetFragment,
    componentKey,
    DEFAULT_LAYER,
    derivedObjectId,
    FORMAT_HEADER,
    HEAD_FIELD,
    HEAD_TYPE,
    isAssetReference,
    isObject,
    isReference,
    Json,
    JsonObject,
    RESERVED_BLOCK_KEYS,
    ROOT_TYPE,
    SceneKind,
    splitAssetFragment,
    blockAddressKey,
} from './common';
import { FieldKind, FormatField, fieldDefaultValue, fieldTypeToKind, loadFormatDefaults } from './defaults';
import { TEXT_EXTRAS_KEY } from './format-registry';
import { IMAGE_SUB_ASSETS } from './importer-types';
import { buildInstanceLayout, hasPrefabInstances, InstanceLayout, Override } from './instances';
import { children as liveChildren, components as liveComponents, deref, LiveObject, PrefabLoader } from './prefab-tree';
import { QuatTuple, rotationForm, Vec3Tuple } from './rotation';
import { compactValueType, encode as encodeCanonicalValue, fieldTypeFromFormatKind, sameJson, withValueDefaults } from './values';
import { WMap, WValue, writeYamlSubset } from './yaml-subset';

/** One node in the expanded hierarchy, including inherited entries omitted from the text. */
export interface EncodedNode {
    key: string;
    parentKey?: string;
    name: string;
    componentKeys: readonly string[];
}

export interface EncodeOptions {
    kind: SceneKind;
    sceneUuid?: string;
    assetUrl?: (uuid: string) => string | undefined;
    assetUuid?: (url: string) => string | undefined;
    assetAlias?: (uuid: string) => string | undefined;
    typeName?: (cid: string) => string | undefined;
    userField?: (cid: string, serializedName: string) => Partial<UserField> | undefined;
    layers?: Readonly<Record<string, number>>;
    prefabLoader?: PrefabLoader;
    /** Visits live names and their exact text keys in editor tree order. */
    onNode?: (node: EncodedNode) => void;
    rekey?: boolean;
    quantize?: boolean;
    /** Only honor `__editorExtras__.tscene.explicitFields` when live runtime `mergeNonDefaultFields` ran right before save. */
    respectExplicitFields?: boolean;
}

export interface QuantizeReport {
    changedFields: number;
    maxAbsoluteError: number;
}

export interface EncodeResult {
    text: string;
    rawCount: number;
    unnamedTypes: string[];
    quantize?: QuantizeReport;
    issues: { code: DiagnosticCode; message: string; severity?: 'warning' | 'error' }[];
}

export class EncodeError extends Error {
    constructor(message: string, readonly objectIndex: number | null = null) {
        super(message);
    }
}

const CREATOR_2X_NODE_KEYS = new Set([
    '_trs', '_position', '_rotationX', '_rotationY', '_quat', '_scaleX', '_scaleY', '_scaleZ',
    '_skewX', '_skewY', '_anchorPoint', '_contentSize', '_opacity', '_color', '_is3DNode', 'groupIndex',
]);

const VALUE_SHORT = (cid: string) => `$${cid.slice(3)}`;
const VALUE_TYPES = /^cc\.(Vec2|Vec3|Vec4|Quat|Size|Rect|Color)$/;

function keptToWValue(value: Json): WValue {
    if (Array.isArray(value)) return value.map(keptToWValue);
    if (isObject(value)) {
        return Array.isArray(value.$entries)
            ? new WMap((value.$entries as Json[]).map(item => {
                const [key, inner] = item as [string, Json];
                return [key, keptToWValue(inner)];
            }))
            : new WMap(Object.entries(value).map(([key, inner]) => [key, keptToWValue(inner)]));
    }
    return value;
}

export function sceneJsonToTscene(objects: JsonObject[], options: EncodeOptions): EncodeResult {
    return new Encoder(objects, options).run();
}

type PlacedKind = 'saved' | 'instance' | 'mounted' | 'inherited';
interface PlacedComponent {
    index: number;
    key: string;
    kind: 'saved' | 'mounted' | 'inherited';
    live?: LiveObject;
}
interface PlacedNode {
    index: number;
    live?: LiveObject;
    kind: PlacedKind;
    address: string;
    localSegment: string;
    effectiveFileId?: string;
    parent: PlacedNode | null;
    effectiveLayer: number;
    components: PlacedComponent[];
    children: PlacedNode[];
    removed: { key: string; live: LiveObject }[];
}

class LiveTarget {
    constructor(readonly target: LiveObject) {}
}

/** Chained parent-relative node fileId: `H(parentEffectiveId, localSegment)` (root anchored to `prefabUuid`). */
export function derivedChainedNodeFileId(parentEffectiveId: string, localSegment: string): string {
    return createHash('sha256')
        .update(`${parentEffectiveId}\0${localSegment}`)
        .digest('base64')
        .slice(0, 22);
}

/** Chained component fileId: `H(nodeEffectiveId, "@" + compKey)`. */
export function derivedChainedComponentFileId(nodeEffectiveId: string, compKey: string): string {
    return createHash('sha256')
        .update(`${nodeEffectiveId}\0@${compKey}`)
        .digest('base64')
        .slice(0, 22);
}

/** Chained prefab instance fileId: `H(parentEffectiveId, localSegment, "$instance")`. */
export function derivedChainedInstanceFileId(parentEffectiveId: string, localSegment: string): string {
    return createHash('sha256')
        .update(`${parentEffectiveId}\0${localSegment}\0$instance`)
        .digest('base64')
        .slice(0, 22);
}

/** Walk chained parent-relative fileId from `fileUuid` anchor along `address` (no explicit ancestor overrides). */
export function derivedFileId(fileUuid: string, address: string, suffix?: string): string {
    const segments = address === '.' ? [] : decodeAddress(address);
    let cur = derivedChainedNodeFileId(fileUuid, '.');
    if (segments.length === 0) {
        if (suffix === '$instance') return derivedChainedInstanceFileId(fileUuid, '.');
        return suffix === undefined ? cur : derivedChainedComponentFileId(cur, suffix);
    }
    for (let i = 0; i < segments.length; i++) {
        const localSeg = encodeAddress([segments[i]]);
        if (i === segments.length - 1 && suffix === '$instance') {
            return derivedChainedInstanceFileId(cur, localSeg);
        }
        cur = derivedChainedNodeFileId(cur, localSeg);
    }
    return suffix === undefined ? cur : derivedChainedComponentFileId(cur, suffix);
}

/** Read persisted sticky tag (`""` = explicitly bare, `"2"` = `~2`, `"potion"` = `~potion`, `undefined` = untagged/new). */
export function readStickyTag(object: unknown): string | undefined {
    if (!isObject(object)) return undefined;
    const extras = object.__editorExtras__;
    if (!isObject(extras)) return undefined;
    const tscene = extras[TEXT_EXTRAS_KEY];
    if (!isObject(tscene)) return undefined;
    const tag = tscene.stickyTag;
    if (typeof tag !== 'string') return undefined;
    if (tag === '' || isValidStickyTag(tag)) return tag;
    return undefined;
}

/**
 * Assign Sticky `~n` / semantic tags across ordered sibling nodes without renumbering surviving items.
 * Newly added untagged duplicates receive `max + 1` when any same-name sibling already holds a persisted tag.
 */
export function assignStickyNodeSegments<T>(
    items: readonly T[],
    nameOf: (item: T) => string,
    tagOf: (item: T) => string | undefined,
): AddressSegment[] {
    interface GroupState {
        usedBare: boolean;
        usedTags: Set<string>;
        maxNumeric: number;
        hasPersistedNonBare: boolean;
    }
    const groups = new Map<string, GroupState>();
    const getGroup = (name: string): GroupState => {
        let g = groups.get(name);
        if (!g) {
            g = { usedBare: false, usedTags: new Set(), maxNumeric: 1, hasPersistedNonBare: false };
            groups.set(name, g);
        }
        return g;
    };

    const assigned: (AddressSegment | undefined)[] = new Array(items.length);
    // Pass 1: claim all valid persisted sticky tags so surviving items never renumber.
    for (let i = 0; i < items.length; i++) {
        const name = nameOf(items[i]);
        const tag = tagOf(items[i]);
        if (tag === undefined) continue;
        const g = getGroup(name);
        if (tag === '') {
            if (!g.usedBare) {
                g.usedBare = true;
                assigned[i] = { name, occurrence: 1 };
            }
        } else if (/^[1-9][0-9]*$/.test(tag)) {
            const num = Number(tag);
            if (!g.usedTags.has(tag)) {
                g.usedTags.add(tag);
                if (num > g.maxNumeric) g.maxNumeric = num;
                g.hasPersistedNonBare = true;
                assigned[i] = { name, occurrence: num };
            }
        } else if (isValidStickyTag(tag) && !g.usedTags.has(tag)) {
            g.usedTags.add(tag);
            g.hasPersistedNonBare = true;
            assigned[i] = { name, occurrence: 1, tag };
        }
    }

    // Pass 2: assign untagged / newly added items.
    for (let i = 0; i < items.length; i++) {
        if (assigned[i]) continue;
        const name = nameOf(items[i]);
        const g = getGroup(name);
        if (!g.usedBare && !g.hasPersistedNonBare) {
            g.usedBare = true;
            assigned[i] = { name, occurrence: 1 };
        } else {
            let next = g.maxNumeric + 1;
            while (g.usedTags.has(String(next))) next++;
            g.maxNumeric = next;
            g.usedTags.add(String(next));
            assigned[i] = { name, occurrence: next };
        }
    }
    return assigned as AddressSegment[];
}

/** Assign Sticky `~n` / semantic tags across ordered components of one node. */
export function assignStickyComponentKeys<T>(
    items: readonly T[],
    typeOf: (item: T) => string,
    tagOf: (item: T) => string | undefined,
): string[] {
    const segments = assignStickyNodeSegments(items, typeOf, tagOf);
    return segments.map(seg => componentKey(seg.name, seg.occurrence, seg.tag));
}

class Encoder {
    private readonly defaults = loadFormatDefaults();
    private readonly kind: SceneKind;
    private readonly refCount = new Map<number, number>();
    private readonly nodes = new Map<number, PlacedNode>();
    private anchors?: Map<string, PlacedNode>;
    private readonly components = new Map<number, { node: PlacedNode; key: string }>();
    private readonly claimed = new Set<number>();
    private readonly dead = new Set<number>();
    private readonly objectSlots = new Map<number, number>();
    private readonly slotIndices: number[] = [];
    private readonly slotKeys: string[] = [];
    private readonly usedObjectKeys = new Set<string>();
    private readonly objectEntries: (WValue | undefined)[] = [];
    private readonly assets = new Map<string, string>();
    private readonly types = new Map<string, string>();
    private readonly cidNames = new Map<string, string>();
    private readonly referencedStrings = new Set<string>();
    private readonly nodeFieldNames: Set<string>;
    private rawCount = 0;
    private readonly unnamed = new Set<string>();
    private quantized: QuantizeReport | undefined;
    private rootIndex = -1;
    private readonly defaultNodeName: string;
    private readonly typeHints = new Map<string, string>();
    private layout: InstanceLayout | undefined;
    private readonly issues: EncodeResult['issues'] = [];
    private readonly placedLive = new Map<LiveObject, PlacedNode>();
    private readonly placedLiveComponents = new Map<LiveObject, { node: PlacedNode; key: string }>();
    private readonly objects: JsonObject[];

    constructor(objects: JsonObject[], private readonly options: EncodeOptions) {
        this.objects = objects.slice();
        this.kind = options.kind;
        const nodeTable = this.defaults.classes.get('cc.Node')!;
        this.nodeFieldNames = new Set(nodeTable.fields.map(field => field.public));
        const name = nodeTable.byName.get('_name')!.default;
        this.defaultNodeName = 'value' in name && typeof name.value === 'string' ? name.value : '';
        if (options.quantize) this.quantized = { changedFields: 0, maxAbsoluteError: 0 };
    }

    private assertNotLegacyCreator2x(): void {
        this.objects.forEach((obj, index) => {
            if (!isObject(obj) || typeof obj.__type__ !== 'string') return;
            const type = obj.__type__;
            const node = type === 'cc.Node' || type === 'cc.Scene';
            const builtin = this.defaults.classes.has(type);
            const field = Object.keys(obj).find(key => (node && CREATOR_2X_NODE_KEYS.has(key)) || (builtin && key.startsWith('_N$')));
            if (type === 'cc.PrivateNode' || field) {
                const legacy = type === 'cc.PrivateNode' ? 'node (cc.PrivateNode)' : `field ${type}.${field}`;
                throw new EncodeError(`Legacy Cocos Creator 2.x ${legacy} is not supported; migrate the asset in Cocos Creator 3.x/4.x before converting to text format`, index);
            }
        });
    }

    run(): EncodeResult {
        const { objects, kind } = this;
        const head = objects[0];
        if (!isObject(head) || head.__type__ !== HEAD_TYPE[kind]) {
            throw new EncodeError(`The first object must be ${HEAD_TYPE[kind]}`, 0);
        }
        const rootRef = head[HEAD_FIELD[kind]];
        if (!isReference(rootRef) || !isObject(objects[rootRef.__id__]) || objects[rootRef.__id__].__type__ !== ROOT_TYPE[kind]) {
            throw new EncodeError(`${HEAD_TYPE[kind]}.${HEAD_FIELD[kind]} must reference a ${ROOT_TYPE[kind]}`, 0);
        }
        this.rootIndex = rootRef.__id__;
        this.assertNotLegacyCreator2x();
        const rootExtras = objects[this.rootIndex].__editorExtras__;
        const tsceneExtras = isObject(rootExtras) && isObject(rootExtras[TEXT_EXTRAS_KEY])
            ? (rootExtras[TEXT_EXTRAS_KEY] as JsonObject)
            : undefined;
        const recorded = tsceneExtras && isObject(tsceneExtras.types) ? tsceneExtras.types : {};
        for (const [name, cid] of Object.entries(recorded)) {
            if (typeof cid === 'string' && !this.typeHints.has(cid)) this.typeHints.set(cid, name);
        }
        this.countReferences();
        this.collectStrings();
        if (hasPrefabInstances(objects)) {
            if (!this.options.prefabLoader) throw new EncodeError('Prefab instances need their source prefabs (prefabLoader)');
            const layout = buildInstanceLayout(objects, this.rootIndex, this.options.prefabLoader);
            const problems = layout.expander.issues;
            if (problems.length) throw Object.assign(new EncodeError(problems.map(problem => problem.message).join('; ')), { issues: problems });
            for (const message of layout.unresolved) {
                this.issues.push({ code: DiagnosticCode.OVERRIDE_TARGET_MISSING, message: `Dropped saved ${message}: it has no target` });
            }
            this.layout = layout;
            for (const index of layout.structural) this.claimed.add(index);
            for (let index = 1; index < objects.length; index++) if (!layout.reachable.has(index)) this.claimed.add(index);
        }
        const rootNode = this.layout ? this.placeExpanded() : this.placeTree();

        const root = new WMap().set('format', FORMAT_HEADER[kind]);
        const blocks: [string, WMap][] = [];
        const visit = (node: PlacedNode, parentKey?: string) => {
            const block = node.kind === 'instance'
                ? this.instanceBlock(node)
                : node.kind === 'inherited'
                    ? this.overrideBlock(node)
                    : this.nodeBlock(node);
            const mounted = node.kind === 'mounted' || (node.kind === 'instance' && !!node.live && !!this.layout?.mountedNodes.has(node.live));
            const key = blockAddressKey(mounted ? `+${node.address}` : node.address);
            if (this.options.onNode) {
                // An inherited child's address keeps the source name even when an override renamed it.
                const name = (node.live ?? objects[node.index])._name;
                this.options.onNode({
                    key, parentKey, name: typeof name === 'string' ? name : this.defaultNodeName,
                    componentKeys: node.components.map(entry => entry.kind === 'mounted' ? `+${entry.key}` : entry.key),
                });
            }
            if (node.kind !== 'inherited' || block.size) blocks.push([key, block]);
            for (const child of node.children) visit(child, key);
        };
        visit(rootNode);
        const rootBlock = blocks[0][1];
        const asset = this.assetBlock(head);
        if (asset.size) rootBlock.set('$asset', asset);
        for (const [address, block] of blocks) {
            root.set(address, block);
        }

        if (!this.layout) {
            const reachable = new Set<number>([0]);
            const queue: number[] = [0];
            const walk = (value: Json) => {
                if (Array.isArray(value)) {
                    value.forEach(walk);
                    return;
                }
                if (isReference(value)) {
                    const index = value.__id__;
                    if (!reachable.has(index) && !this.dead.has(index) && isObject(objects[index])) {
                        reachable.add(index);
                        queue.push(index);
                    }
                    return;
                }
                if (isObject(value)) for (const key of Object.keys(value)) walk(value[key]);
            };
            const read = (object: JsonObject): Json[] => {
                const table = typeof object.__type__ === 'string' ? this.defaults.classes.get(object.__type__) : undefined;
                return table && !table.custom
                    ? table.fields.flatMap(field => {
                        const value = readField(object, field);
                        return value === undefined ? [] : [value];
                    })
                    : Object.values(object);
            };
            for (let i = 0; i < queue.length; i++) {
                const object = objects[queue[i]];
                if (isObject(object)) read(object).forEach(walk);
            }
            for (let index = 1; index < objects.length; index++) if (!reachable.has(index)) this.claimed.add(index);
        }

        for (let changed = true, encoded = 0, next = 1; changed;) {
            changed = false;
            const end = this.objectEntries.length;
            for (let slot = encoded; slot < end; slot++) {
                if (this.objectEntries[slot] === undefined) {
                    this.objectEntries[slot] = this.encodeObject(this.slotIndices[slot], undefined, true);
                    changed = true;
                }
            }
            encoded = end;
            if (this.objectEntries.length === encoded) {
                while (next < objects.length && (this.isPlaced(next) || this.claimed.has(next) || this.objectSlots.has(next))) next++;
                if (next < objects.length) {
                    this.slotOf(next++);
                    changed = true;
                }
            } else {
                changed = true;
            }
        }

        const preserved = new WeakSet<object>();
        const kept = (tsceneExtras && Array.isArray(tsceneExtras.unresolved) ? tsceneExtras.unresolved : [])
            .map(entry => (isObject(entry) ? this.relocateKept(entry) : entry));
        const blocksFirst = kept.filter(isObject).map((entry, order) => ({ entry, order })).sort((a, b) => {
            const isBlock = (e: JsonObject) => typeof e.block === 'string' && e.key === undefined;
            if (isBlock(a.entry) !== isBlock(b.entry)) return isBlock(a.entry) ? -1 : 1;
            return isBlock(a.entry) ? Number(a.entry.index ?? 0) - Number(b.entry.index ?? 0) : a.order - b.order;
        });
        const homes = kept.filter(isObject).filter(
            e => typeof e.block === 'string' && e.key !== undefined && typeof e.under === 'string' && typeof e.blockIndex === 'number',
        );
        const ordered = [
            ...blocksFirst.filter(({ entry }) => entry.key === undefined).map(({ entry }) => ({ index: Number(entry.index ?? 0), entry, home: false })),
            ...homes.map(entry => ({ index: Number(entry.blockIndex), entry, home: true })),
        ].sort((a, b) => a.index - b.index);
        let previous: string | undefined;
        let pending = ordered;
        while (pending.length > 0) {
            const nextPending: typeof ordered = [];
            let progressed = false;
            for (const item of pending) {
                const { entry, home } = item;
                if (!home) {
                    const ready = entry.placeholder
                        ? root.entries.some(([name]) => name === entry.block)
                        : !(typeof entry.under === 'string' && entry.under !== '.' && !root.entries.some(([name]) => name === entry.under));
                    if (!ready) {
                        nextPending.push(item);
                        continue;
                    }
                    previous = this.mergeKept(root, entry, preserved, previous);
                    progressed = true;
                    continue;
                }
                const block = entry.block as string;
                if (root.entries.some(([name]) => name === block)) continue;
                if (!root.entries.some(([name]) => name === entry.under)) {
                    nextPending.push(item);
                    continue;
                }
                const at = root.entries.findIndex(([name]) => name === entry.blockAfter);
                const fallback = previous === undefined ? -1 : root.entries.findIndex(([name]) => name === previous);
                const pos = entry.blockAfter === null
                    ? 0
                    : (at >= 0 ? at : fallback) >= 0
                        ? (at >= 0 ? at : fallback) + 1
                        : root.entries.length;
                root.entries.splice(pos, 0, [block, new WMap()]);
                previous = block;
                progressed = true;
            }
            if (!progressed) break;
            pending = nextPending;
        }
        for (const { entry } of blocksFirst) if (entry.key !== undefined) this.mergeKept(root, entry, preserved);

        const used = new Set<string>();
        const typeOfKey = (key: string) => key.replace(/^\+/, '').replace(/~[^/]+$/, '');
        const scan = (value: WValue, key?: string) => {
            if (value instanceof WMap) {
                for (const [entryKey, entryValue] of value.entries) {
                    used.add(typeOfKey(entryKey));
                    if (
                        (entryKey === 'component' || entryKey === '$type' || entryKey === '$inline')
                        && typeof entryValue === 'string'
                    ) {
                        used.add(typeOfKey(entryValue));
                    }
                    scan(entryValue, entryKey);
                }
            } else if (Array.isArray(value)) {
                for (const item of value) {
                    if (key === '-Components' && typeof item === 'string') used.add(typeOfKey(item));
                    scan(item);
                }
            }
        };
        for (const [key, block] of root.entries) if (key !== 'format') scan(block);
        for (const entry of this.objectEntries) if (entry !== undefined) scan(entry);
        for (const [name, cid] of Object.entries(recorded)) {
            if (used.has(name) && typeof cid === 'string' && !this.types.has(name) && !this.defaults.byShort.has(name)) {
                this.types.set(name, cid);
            }
        }
        // Always emit `$types` for every used custom class so @ccclass renames and later same-name scripts never break scenes.
        const types = [...this.types].filter(([name]) => used.has(name));
        if (types.length) root.set('$types', new WMap(types.sort((a, b) => (a[0] < b[0] ? -1 : 1))));
        if (this.objectEntries.length) {
            const objectsMap = new WMap();
            for (let i = 0; i < this.objectEntries.length; i++) {
                objectsMap.set(this.slotKeys[i], this.objectEntries[i]!);
            }
            root.set('$objects', objectsMap);
        }
        this.placeAssetUuids(root, preserved);
        return {
            text: writeYamlSubset(root),
            rawCount: this.rawCount,
            unnamedTypes: [...this.unnamed].sort(),
            quantize: this.quantized,
            issues: this.issues,
        };
    }

    private applyLayerOverlay(field: FormatField, kind: FieldKind): FieldKind {
        if (!this.options.layers) return kind;
        if (field.name === '_layer' && kind && 'enum' in kind) {
            return { enum: { ...kind.enum, ...this.options.layers }, open: kind.open };
        }
        if (field.name === '_visibility' && kind && 'bitmask' in kind) {
            return { bitmask: { ...kind.bitmask, ...this.options.layers }, open: kind.open };
        }
        return kind;
    }

    private relocateKept(entry: JsonObject): JsonObject {
        if (!isObject(entry.anchor) && !isObject(entry.underAnchor)) return entry;
        if (!this.anchors) {
            this.anchors = new Map();
            for (const node of this.nodes.values()) {
                const object = this.objects[node.index];
                if (typeof object._id === 'string' && object._id) this.anchors.set(`id:${object._id}`, node);
                const info = isReference(object._prefab) ? this.objects[object._prefab.__id__] : undefined;
                const instance = isObject(info) && isReference(info.instance) ? this.objects[info.instance.__id__] : undefined;
                if (this.kind === 'prefab' && isObject(info) && typeof info.fileId === 'string' && info.fileId && !this.anchors.has(`file:${info.fileId}`)) {
                    this.anchors.set(`file:${info.fileId}`, node);
                }
                if (this.kind === 'prefab' && isObject(instance) && typeof instance.fileId === 'string' && instance.fileId) {
                    this.anchors.set(`file:${instance.fileId}`, node);
                }
            }
        }
        const at = (anchor: Json | undefined): string | undefined => {
            if (!isObject(anchor) || typeof anchor.rest !== 'string') return undefined;
            const node = (typeof anchor.id === 'string' ? this.anchors!.get(`id:${anchor.id}`) : undefined)
                ?? (typeof anchor.fileId === 'string' ? this.anchors!.get(`file:${anchor.fileId}`) : undefined);
            if (!node) return undefined;
            const base = node.address === '.' ? '' : node.address;
            const address = anchor.rest ? (base ? `${base}/${anchor.rest}` : anchor.rest) : base || '.';
            return (anchor.mounted ? '+' : '') + address;
        };
        const block = at(entry.anchor);
        const under = at(entry.underAnchor);
        return { ...entry, ...(block !== undefined ? { block } : {}), ...(under !== undefined ? { under } : {}) };
    }

    private mergeKept(root: WMap, entry: JsonObject, preserved: WeakSet<object>, previous?: string): string | undefined {
        const value = keptToWValue(entry.value ?? null);
        const has = (map: WMap, key: string) => map.entries.some(([name]) => name === key);
        const place = (map: WMap, item: [string, WValue], after: unknown, fallback?: string) => {
            const index = (key: unknown) => (typeof key === 'string' ? map.entries.findIndex(([name]) => name === key) : -1);
            const at = after === null ? -1 : index(after) >= 0 ? index(after) : index(fallback);
            map.entries.splice(after === null ? 0 : at >= 0 ? at + 1 : map.entries.length, 0, item);
        };
        const insert = (map: WMap, key: string, fallback?: string) => {
            const existing = map.entries.findIndex(([name]) => name === key);
            const item: [string, WValue] = [key, value];
            if (existing >= 0) map.entries[existing] = item;
            else place(map, item, entry.after ?? null, fallback);
            preserved.add(item);
        };
        const get = (map: WValue | undefined, key: string) =>
            map instanceof WMap ? map.entries.find(([name]) => name === key)?.[1] : undefined;
        if (typeof entry.block === 'string' && entry.key === undefined) {
            if (entry.placeholder ? !has(root, entry.block) : typeof entry.under === 'string' && entry.under !== '.' && !has(root, entry.under)) {
                return previous;
            }
            insert(root, entry.block, previous);
            return entry.block;
        }
        if (typeof entry.key !== 'string') return previous;
        let container: WValue | undefined = typeof entry.object === 'number'
            ? this.objectEntries[entry.object]
            : typeof entry.object === 'string'
                ? (() => {
                    const idx = this.slotKeys.indexOf(entry.object as string);
                    return idx >= 0 ? this.objectEntries[idx] : undefined;
                })()
                : typeof entry.block === 'string'
                    ? get(root, entry.block)
                    : undefined;
        if (container === undefined && typeof entry.block === 'string' && typeof entry.under === 'string' && has(root, entry.under)) {
            container = new WMap();
            place(root, [entry.block, container], entry.blockAfter ?? null);
        }
        if (typeof entry.component === 'string') {
            const map = container;
            container = get(map, entry.component);
            if (container === undefined && map instanceof WMap && 'componentAfter' in entry) {
                container = new WMap();
                place(map, [entry.component, container], entry.componentAfter ?? null);
            }
        }
        if (!(container instanceof WMap)) return previous;
        if (entry.fields === true) {
            let fields = get(container, '$fields');
            if (!(fields instanceof WMap)) {
                fields = new WMap();
                container.set('$fields', fields);
            }
            container = fields;
        }
        insert(container as WMap, entry.key);
        return previous;
    }

    private placeAssetUuids(root: WMap, preserved: WeakSet<object>) {
        const placed = new Set<string>();
        const note = (value: WValue) => {
            if (typeof value === 'string' && value.startsWith('db://')) {
                const { path, fragment } = splitAssetFragment(value);
                if (fragment !== undefined) placed.add(path);
            } else if (Array.isArray(value)) {
                value.forEach(note);
            } else if (value instanceof WMap) {
                value.entries.forEach(([, item]) => note(item));
            }
        };
        const withUuid = (path: string): WValue => {
            const uuid = this.assets.get(path);
            const fragment = uuid === undefined ? undefined : assetFragment(path, uuid);
            const ambiguous = ASSET_FRAGMENT.test(path);
            if (fragment !== undefined && (ambiguous || !placed.has(path))) {
                placed.add(path);
                return `${path}#${fragment}`;
            }
            if (ambiguous && fragment === undefined) return this.raw({ __path__: path });
            return path;
        };
        const visit = (value: WValue): WValue => {
            if (typeof value === 'string') return value.startsWith('db://') ? withUuid(value) : value;
            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) value[i] = visit(value[i]);
                return value;
            }
            if (value instanceof WMap) {
                for (const entry of value.entries) {
                    if (preserved.has(entry)) note(entry[1]);
                    else if (entry[0] !== '$raw') entry[1] = visit(entry[1]);
                }
            }
            return value;
        };
        visit(root);
    }

    private countReferences() {
        const walk = (value: Json) => {
            if (Array.isArray(value)) {
                value.forEach(walk);
                return;
            }
            if (!isObject(value)) return;
            if (isReference(value)) {
                this.refCount.set(value.__id__, (this.refCount.get(value.__id__) ?? 0) + 1);
                return;
            }
            for (const key in value) walk(value[key]);
        };
        this.objects.forEach(walk);
    }

    private collectStrings() {
        const walk = (value: Json, key?: string) => {
            if (typeof value === 'string') {
                if (key !== '_id') this.referencedStrings.add(value);
                return;
            }
            if (Array.isArray(value)) {
                value.forEach(item => walk(item));
                return;
            }
            if (!isObject(value)) return;
            for (const k in value) {
                const item = value[k];
                if ((k === 'anchor' || k === 'underAnchor') && isObject(item) && typeof item.rest === 'string') continue;
                walk(item, k);
            }
        };
        this.objects.forEach(object => walk(object));
    }

    private nodeSlots(index: number, address: string, key: '_components' | '_children'): number[] {
        const slots = this.objects[index][key];
        if (!Array.isArray(slots)) return [];
        const components = key === '_components';
        const refs = slots.filter(ref => ref !== null);
        if (refs.length !== slots.length) {
            this.issues.push({
                code: DiagnosticCode.STRUCTURE, severity: 'warning',
                message: `Dropped null ${components ? 'component' : 'child'} slot on node ${address}`,
            });
        }
        return refs.map(ref => {
            if (!isReference(ref)) throw new EncodeError(components ? 'Invalid component reference' : 'Invalid child reference', index);
            const target = this.objects[ref.__id__];
            if (components) {
                if (!isObject(target) || this.components.has(ref.__id__) || this.nodes.has(ref.__id__) || ref.__id__ === index) {
                    throw new EncodeError('Invalid component reference', index);
                }
            } else if (!isObject(target) || target.__type__ !== 'cc.Node' || this.nodes.has(ref.__id__)) {
                throw new EncodeError('A child must be a cc.Node mounted once', index);
            }
            return ref.__id__;
        });
    }

    private placeTree(): PlacedNode {
        const { objects } = this;
        const place = (index: number, parent: PlacedNode | null, prefix: AddressSegment[]): PlacedNode => {
            const address = prefix.length ? encodeAddress(prefix) : '.';
            const localSegment = prefix.length ? encodeAddress([prefix[prefix.length - 1]]) : '.';
            const object = objects[index];
            const layer = typeof object._layer === 'number' ? object._layer : DEFAULT_LAYER;
            const node: PlacedNode = { index, kind: 'saved', address, localSegment, parent, effectiveLayer: layer, components: [], children: [], removed: [] };
            this.nodes.set(index, node);
            parent?.children.push(node);
            const compRefs = this.nodeSlots(index, address, '_components');
            const compKeys = assignStickyComponentKeys(
                compRefs,
                id => this.typeNameOf(String(objects[id].__type__)),
                id => readStickyTag(objects[id]),
            );
            compRefs.forEach((compIndex, i) => {
                const key = compKeys[i];
                node.components.push({ index: compIndex, key, kind: 'saved' });
                this.components.set(compIndex, { node, key });
            });

            const childIds = this.nodeSlots(index, address, '_children');
            const childSegments = assignStickyNodeSegments(
                childIds,
                id => {
                    const child = objects[id];
                    return typeof child._name === 'string' ? child._name : child._name === undefined ? this.defaultNodeName : '';
                },
                id => readStickyTag(objects[id]),
            );
            childIds.forEach((childIndex, i) => {
                place(childIndex, node, [...prefix, childSegments[i]]);
            });
            return node;
        };
        return place(this.rootIndex, null, []);
    }

    private placeExpanded(): PlacedNode {
        const layout = this.layout!;
        const { expander, indexOf } = layout;
        const nameOf = (node: LiveObject) =>
            expander.inherited.has(node)
                ? expander.snapshots.get(node)?.name ?? String(node._name ?? '')
                : typeof node._name === 'string'
                    ? node._name
                    : node._name === undefined
                        ? this.defaultNodeName
                        : '';
        const place = (live: LiveObject, parent: PlacedNode | null, prefix: AddressSegment[]): PlacedNode => {
            const inherited = expander.inherited.has(live);
            const index = inherited ? -1 : indexOf.get(live) ?? -1;
            if (!inherited && index < 0) throw new EncodeError('A loaded node belongs to no saved object or instance');
            const kind: PlacedKind = inherited
                ? 'inherited'
                : layout.instances.has(live)
                    ? 'instance'
                    : layout.mountedNodes.has(live)
                        ? 'mounted'
                        : 'saved';
            const address = prefix.length ? encodeAddress(prefix) : '.';
            const localSegment = prefix.length ? encodeAddress([prefix[prefix.length - 1]]) : '.';
            const node: PlacedNode = {
                index,
                live,
                kind,
                address,
                localSegment,
                parent,
                effectiveLayer: typeof live._layer === 'number' ? live._layer : DEFAULT_LAYER,
                components: [],
                children: [],
                removed: [],
            };
            if (index >= 0) {
                this.nodes.set(index, node);
                if (!layout.instances.has(live)) {
                    this.nodeSlots(index, address, '_components');
                    this.nodeSlots(index, address, '_children');
                }
            }
            this.placedLive.set(live, node);
            parent?.children.push(node);

            const loaded = liveComponents(live);
            const snapshot = kind === 'inherited' || kind === 'instance' ? expander.snapshots.get(live) : undefined;
            const source = snapshot?.components ?? [];
            const mountedList = loaded.filter(c => !source.includes(c));
            const allComps = [...source, ...mountedList];
            const allCompKeys = assignStickyComponentKeys(
                allComps,
                comp => this.typeNameOf(String(comp.__type__)),
                comp => readStickyTag(comp),
            );
            for (let i = 0; i < source.length; i++) {
                const component = source[i];
                const key = allCompKeys[i];
                this.placedLiveComponents.set(component, { node, key });
                if (loaded.includes(component)) node.components.push({ index: -1, key, kind: 'inherited', live: component });
                else node.removed.push({ key, live: component });
            }
            for (let i = 0; i < mountedList.length; i++) {
                const component = mountedList[i];
                const componentIndex = indexOf.get(component);
                if (componentIndex === undefined || expander.inherited.has(component)) {
                    throw new EncodeError('A loaded component belongs to no saved object');
                }
                const key = allCompKeys[source.length + i];
                const entry: PlacedComponent = { index: componentIndex, key, kind: snapshot ? 'mounted' : 'saved', live: component };
                node.components.push(entry);
                this.components.set(componentIndex, { node, key });
                this.placedLiveComponents.set(component, { node, key });
            }

            const children = liveChildren(live);
            const childSegments = assignStickyNodeSegments(
                children,
                child => nameOf(child),
                child => readStickyTag(child),
            );
            children.forEach((child, i) => {
                place(child, node, [...prefix, childSegments[i]]);
            });
            return node;
        };
        return place(layout.root, null, []);
    }

    private isPlaced(index: number) {
        return index === 0 || this.nodes.has(index) || this.components.has(index);
    }

    private semanticObjectKey(index: number): string {
        const obj = this.objects[index];
        const rawType = isObject(obj) && typeof obj.__type__ === 'string' ? obj.__type__ : '';
        let base = rawType
            ? rawType.replace(/^(?:cc|sp|dragonBones)\./, '')
            : 'object';
        if (base) {
            base = base[0].toLowerCase() + base.slice(1);
        }
        base = base.replace(/[^A-Za-z0-9_-]/g, '_');
        if (!base || !/^[A-Za-z_]/.test(base)) base = `obj_${base || 'item'}`;
        if (!this.usedObjectKeys.has(base)) {
            this.usedObjectKeys.add(base);
            return base;
        }
        for (let n = 2; ; n++) {
            const candidate = `${base}~${n}`;
            if (!this.usedObjectKeys.has(candidate)) {
                this.usedObjectKeys.add(candidate);
                return candidate;
            }
        }
    }

    private slotOf(index: number): number {
        let slot = this.objectSlots.get(index);
        if (slot === undefined) {
            slot = this.objectEntries.length;
            this.objectSlots.set(index, slot);
            this.slotIndices.push(index);
            this.slotKeys.push(this.semanticObjectKey(index));
            this.objectEntries.push(undefined);
            this.claimed.add(index);
        }
        return slot;
    }

    private typeNameOf(cid: string): string {
        const builtin = this.defaults.classes.get(cid);
        if (builtin && builtin.kind === 'component') return builtin.short;
        const known = this.cidNames.get(cid);
        if (known) return known;
        let name = this.options.typeName?.(cid) ?? this.typeHints.get(cid);
        const usable = (text: string | undefined): text is string =>
            !!text
            && text !== cid
            && !/[~\s]/.test(text)
            && !/^[$+\-.]/.test(text)
            && !this.defaults.byShort.has(text)
            && !this.defaults.classes.has(text)
            && !this.nodeFieldNames.has(text)
            && !RESERVED_BLOCK_KEYS.has(text)
            && !this.types.has(text);
        if (!usable(name)) {
            if (!name) this.unnamed.add(cid);
            name = cid;
        } else {
            this.types.set(name, cid);
        }
        this.cidNames.set(cid, name);
        return name;
    }

    private nodeBlock(node: PlacedNode): WMap {
        const object = this.objects[node.index];
        const isRoot = node.index === this.rootIndex;
        const table = this.defaults.classes.get(String(object.__type__))!;
        const block = new WMap();
        const extra = new WMap();
        const handled = new Set(['__type__', '_parent', '_children', '_components', '_lrot', '_euler', '_layer', '_id', '_prefab', '__editorExtras__']);
        if (!isRoot) {
            handled.add('_name');
            if ('_name' in object && typeof object._name !== 'string') extra.set('_name', this.encodeValue(object._name, null));
        }
        const expectedParent = node.parent ? { __id__: node.parent.index } : null;
        if (node.kind === 'saved' && (!node.parent || node.parent.kind === 'saved') && '_parent' in object && !sameJson(object._parent, expectedParent)) {
            extra.set('_parent', this.encodeValue(object._parent, null));
        }

        const parentAnchor = node.parent
            ? (node.parent.effectiveFileId ?? derivedFileId(this.options.sceneUuid ?? '', node.parent.address))
            : (this.options.sceneUuid ?? '');
        const derivedNodeId = derivedChainedNodeFileId(parentAnchor, node.localSegment);
        node.effectiveFileId = derivedNodeId;

        this.writeId(block, node.index, node.address);
        const prefab = object._prefab;
        if (isRoot && this.kind === 'scene') {
            this.claimDead(prefab);
        } else if (prefab !== undefined && prefab !== null) {
            const fileId = this.prefabInfoFileId(prefab, false, isRoot);
            if (fileId !== undefined) {
                node.effectiveFileId = fileId;
                if (this.kind === 'prefab' && !isRoot) {
                    if (!this.options.rekey) block.set('id', fileId);
                } else {
                    this.writeChainedFileId(block, fileId, derivedNodeId);
                }
                const info = isReference(prefab) ? this.objects[prefab.__id__] : undefined;
                if (isRoot && isObject(info)) {
                    this.claimDead(info.nestedPrefabInstanceRoots);
                    this.claimDead(info.targetOverrides);
                }
            } else {
                extra.set('_prefab', this.encodeValue(prefab, null));
            }
        }

        this.writeMountedParentId(block, node.live);

        const references = node.live && this.layout?.references.get(node.live);
        for (const field of table.fields) {
            if (isRoot && this.kind === 'prefab' && field.name === '_name'
                && (readField(object, field) ?? this.defaultNodeName) === this.defaultNodeName) {
                // An absent text name inherits the filename instead of the engine default.
                block.set(field.public, this.defaultNodeName);
                continue;
            }
            if (field.name === '_lrot') {
                this.writeRotation(block, extra, object);
                continue;
            }
            if (field.name === '_layer') {
                const layer = '_layer' in object ? object._layer : DEFAULT_LAYER;
                const crossInstanceParent = node.kind === 'mounted'
                    || node.parent?.kind === 'inherited'
                    || node.parent?.kind === 'instance';
                const inherited = !crossInstanceParent && node.parent ? node.parent.effectiveLayer : DEFAULT_LAYER;
                if (!Object.is(layer, inherited)) block.set(field.public, this.encodeValue(layer, this.applyLayerOverlay(field, field.kind)));
                continue;
            }
            if (field.name === '__editorExtras__') {
                this.writeEditorExtras(block, object);
                continue;
            }
            const value = handled.has(field.name) ? undefined : this.withTargets(readField(object, field), field.name, references, field.public);
            if (value !== undefined) this.writeField(block, field, value, field.name === '_lpos' || field.name === '_lscale', field.name === '_lscale');
        }
        if (extra.size) block.set('$fields', extra);
        for (const entry of node.components) block.set(entry.kind === 'mounted' ? `+${entry.key}` : entry.key, this.componentBlock(entry.index, node));
        return block;
    }

    private writeMountedParentId(block: WMap, live: LiveObject | undefined) {
        if (this.options.rekey || !live || !this.layout?.mountedNodes.has(live)) return;
        const parentChain = this.layout.mountedParentChains.get(live);
        if (this.isValidIdChain(parentChain)) block.set('parentId', this.encodeIdChain(parentChain));
    }

    private isValidIdChain(chain: readonly string[] | undefined): chain is readonly string[] {
        return Boolean(chain?.length && chain.every(Boolean));
    }

    private encodeIdChain(chain: readonly string[]): WValue {
        return chain.length === 1 ? chain[0] : [...chain];
    }

    private writeChainedFileId(block: WMap, fileId: string, derived: string) {
        if (this.options.rekey || fileId === derived) return;
        block.set('id', fileId);
    }

    private instanceBlock(node: PlacedNode): WMap {
        const layout = this.layout!;
        const live = node.live!;
        const { instance, info } = layout.instances.get(live)!;
        const object = this.objects[node.index];
        const infoJson = this.objects[layout.indexOf.get(info)!];
        const instanceJson = this.objects[layout.indexOf.get(instance)!];
        const block = new WMap();
        block.set('instance', isObject(infoJson.asset) ? this.encodeAsset(infoJson.asset) : this.encodeValue(infoJson.asset ?? null, null));
        const parentAnchor = node.parent
            ? (node.parent.effectiveFileId ?? derivedFileId(this.options.sceneUuid ?? '', node.parent.address))
            : (this.options.sceneUuid ?? '');
        const derivedInstId = derivedChainedInstanceFileId(parentAnchor, node.localSegment);
        node.effectiveFileId = typeof instanceJson.fileId === 'string' && instanceJson.fileId ? instanceJson.fileId : derivedInstId;
        if (this.kind === 'prefab') {
            if (!this.options.rekey) block.set('id', node.effectiveFileId);
        } else if (typeof instanceJson.fileId === 'string') {
            this.writeChainedFileId(block, instanceJson.fileId, derivedInstId);
        }
        this.writeMountedParentId(block, live);
        this.writeId(block, node.index, node.address);
        const expectedRoot = this.kind === 'prefab' ? { __id__: this.rootIndex } : null;
        const prefabRoot = instanceJson.prefabRootNode ?? null;
        if (!sameJson(prefabRoot, expectedRoot)) block.set('$instance', new WMap([['prefabRootNode', this.encodeValue(prefabRoot, null)]]));
        if (typeof object._objFlags === 'number' && object._objFlags !== 0) block.set('$objFlags', object._objFlags);
        this.writeEditorExtras(block, object);
        this.writeOverrides(block, node, true);
        return block;
    }

    private overrideBlock(node: PlacedNode): WMap {
        const sourceInfo = node.live ? deref(node.live._prefab) : undefined;
        const parentAnchor = node.parent
            ? (node.parent.effectiveFileId ?? derivedFileId(this.options.sceneUuid ?? '', node.parent.address))
            : (this.options.sceneUuid ?? '');
        node.effectiveFileId = typeof sourceInfo?.fileId === 'string' && sourceInfo.fileId
            ? sourceInfo.fileId
            : derivedChainedNodeFileId(parentAnchor, node.localSegment);
        const body = new WMap();
        this.writeOverrides(body, node, false);
        if (!body.size) return body;
        if (!this.options.rekey && node.live) {
            const chain = this.layout?.targetChains.get(node.live);
            if (this.isValidIdChain(chain)) body.entries.unshift(['id', this.encodeIdChain(chain)]);
        }
        return body;
    }

    private writeOverrides(block: WMap, node: PlacedNode, isRoot: boolean) {
        const layout = this.layout!;
        const live = node.live!;
        const sourceName = layout.expander.snapshots.get(live)?.name;
        const byPath = new Map(layout.overrides.get(live) ?? []);
        const name = byPath.get('_name');
        if (name) {
            byPath.delete('_name');
            if (!isRoot || name.value === sourceName) block.set('name', this.encodeValue(name.value, null));
        }
        const lrot = byPath.get('_lrot');
        const euler = byPath.get('_euler');
        if (lrot && euler) {
            const quat = isObject(lrot.value) ? compactValueType(withValueDefaults(lrot.value, 'cc.Quat', this.defaults), 'cc.Quat', this.defaults) : undefined;
            const angles = isObject(euler.value) ? compactValueType(withValueDefaults(euler.value, 'cc.Vec3', this.defaults), 'cc.Vec3', this.defaults) : undefined;
            if (Array.isArray(quat) && Array.isArray(angles)) {
                const form = rotationForm(angles as Vec3Tuple, quat as QuatTuple);
                const map = 'euler' in form ? new WMap().set('euler', this.quantizeTuple(form.euler, 3)) : new WMap().set('quaternion', form.quaternion);
                if ('quaternion' in form && form.editorEuler) map.set('editorEuler', form.editorEuler);
                block.set('rotation', map);
                byPath.delete('_lrot');
                byPath.delete('_euler');
            }
        }
        this.writeOverrideFields(block, this.defaults.classes.get('cc.Node')!, byPath.values(), layout.references.get(live), new Set(RESERVED_BLOCK_KEYS));
        for (const entry of node.components) {
            if (entry.kind === 'mounted') {
                block.set(`+${entry.key}`, this.componentBlock(entry.index, node));
                continue;
            }
            const component = entry.live!;
            const overrides = layout.overrides.get(component);
            const references = layout.references.get(component);
            if (!overrides?.size && !references?.size) continue;
            const builtin = this.defaults.classes.get(String(component.__type__));
            const table = builtin && builtin.kind === 'component' && !builtin.custom ? builtin : undefined;
            const map = new WMap();
            if (!this.options.rekey) {
                const compChain = layout.targetChains.get(component);
                if (this.isValidIdChain(compChain)) map.set('id', this.encodeIdChain(compChain));
            }
            this.writeOverrideFields(map, table, (overrides ?? new Map()).values(), references,
                new Set(RESERVED_BLOCK_KEYS), !table ? String(component.__type__) : undefined);
            block.set(entry.key, map);
        }
        if (node.removed.length) {
            const canAnchor = !this.options.rekey && node.removed.every(r => this.isValidIdChain(layout.targetChains.get(r.live)));
            if (canAnchor) {
                const removedMap = new WMap();
                for (const r of node.removed) removedMap.set(r.key, this.encodeIdChain(layout.targetChains.get(r.live)!));
                block.set('-Components', removedMap);
            } else {
                block.set('-Components', node.removed.map(r => r.key));
            }
        }
    }

    private writeOverrideFields(
        block: WMap,
        table: ClassTableLike | undefined,
        overrides: Iterable<Override>,
        references: Map<string, { path: string[]; target: LiveObject }> | undefined,
        reserved: Set<string>,
        userCid?: string,
    ) {
        const extra = new WMap();
        const entries: { path: string[]; value: WValue }[] = [];
        const storage = (path: string[]) => {
            const field = table?.byName.get(path[0]) ?? table?.byPublic?.get(path[0]);
            return [field ? field.name : path[0], ...path.slice(1)];
        };
        const targetPaths = [...references?.values() ?? []].map(({ path }) => storage(path));
        const dead = (path: string[]) => {
            const own = storage(path);
            return targetPaths.some(target => target.length <= own.length && target.every((segment, i) => segment === own[i]));
        };
        const paired = new Map<string, JsonObject>();
        const pipeline = userCid ? this.options.userField?.(userCid, '_settings')?.pipelineSettings : undefined;
        const settings = new Map<string, Json>();
        // WMap.set appends. Merge before writing so a group and its leaf overrides
        // produce one mapping, with later writes winning on overlapping keys.
        const mergeSetting = (group: string, value: Json) => {
            const previous = settings.get(group);
            settings.set(group, isObject(previous) && isObject(value) ? { ...previous, ...value } : value);
        };
        for (const override of overrides) {
            if (dead(override.path)) continue;
            if (pipeline?.kind === 'object' && override.path[0] === '_settings') {
                const [, group, key] = override.path;
                const type = pipeline.fields[group];
                if (override.path.length === 1 && isObject(override.value)) {
                    for (const [name, value] of Object.entries(override.value)) mergeSetting(name, value);
                    continue;
                }
                if (override.path.length === 2) {
                    mergeSetting(group, override.value);
                    continue;
                }
                if (override.path.length === 3 && type?.kind === 'object') {
                    mergeSetting(group, { [key]: override.value });
                    continue;
                }
            }
            const field = table?.byName.get(override.path[0]) ?? table?.byPublic?.get(override.path[0]);
            if (override.path.length === 1 && (field?.projection === 'hdr' || field?.projection === 'ldr')) {
                const pair = paired.get(field.public) ?? {};
                pair[field.projection] = override.value;
                paired.set(field.public, pair);
                continue;
            }
            const rawKind = field ? this.applyLayerOverlay(field, fieldKindOf(field)) : null;
            const kind: FieldKind = override.path.length === 1
                ? rawKind
                : override.path.length === 2 && /^\d+$/.test(override.path[1]) && rawKind
                    ? ('arrayOfObject' in rawKind ? { object: rawKind.arrayOfObject } : 'arrayOf' in rawKind ? { value: rawKind.arrayOf } : null)
                    : null;
            const userField = userCid && (override.path.length === 1 || (override.path.length === 2 && /^\d+$/.test(override.path[1])))
                ? this.options.userField?.(userCid, override.path[0]) : undefined;
            let encoded = userField
                ? this.encodeUserFieldValue(override.value, userField, override.path[1])
                : this.encodeValue(override.value, kind);
            const quantize = override.path.length === 1 && (field?.name === '_lpos' || field?.name === '_lscale' || field?.name === '_contentSize');
            if (quantize && this.quantized && Array.isArray(encoded)) {
                encoded = this.quantizeTuple(encoded as number[], 4, field?.name === '_lscale');
            }
            const path = pipeline && userField?.public ? [userField.public, ...override.path.slice(1)] : override.path;
            entries.push({ path, value: encoded });
        }
        if (pipeline?.kind === 'object') this.writeSettings(block, extra, pipeline.fields, settings);
        for (const [name, pair] of paired) {
            const field = table!.byPublic!.get(name)!;
            block.set(name, this.encodePair(field, pair.hdr, pair.ldr));
        }
        for (const { path, target } of references?.values() ?? []) entries.push({ path, value: this.targetReference(target) });
        const blockFields = new Map<string, WValue>();
        const extraFields = new Map<string, WValue>();
        for (const { path, value } of entries) {
            const field = table?.byName.get(path[0]) ?? table?.byPublic?.get(path[0]);
            const head = field ? field.public : path[0];
            const key = head + path.slice(1).map(segment => (/^\d+$/.test(segment) ? `[${segment}]` : `.${segment}`)).join('');
            const builtinMiss = table && !field;
            if (builtinMiss || reserved.has(head) || head.startsWith('$') || head.startsWith('+') || head.startsWith('-')) {
                extraFields.set(path.join('.'), value);
            } else {
                blockFields.set(key, value);
            }
        }
        for (const [key, value] of blockFields) block.set(key, value);
        for (const [key, value] of extraFields) extra.set(key, value);
        if (extra.size) block.set('$fields', extra);
    }

    private targetReference(target: LiveObject): WValue {
        const node = this.placedLive.get(target);
        const component = node ? undefined : this.placedLiveComponents.get(target);
        if (!node && !component) throw new EncodeError('A target override points at an object that is not loaded');
        const inner = new WMap().set('node', node ? node.address : component!.node.address);
        if (component) inner.set('component', component.key);
        const chain = !this.options.rekey ? this.layout?.targetChains.get(target) : undefined;
        if (this.isValidIdChain(chain)) inner.set('id', this.encodeIdChain(chain));
        return new WMap().set('$ref', inner);
    }

    private writeId(block: WMap, index: number, address: string, component?: string) {
        const id = this.objects[index]._id;
        if (id === undefined || id === '') return;
        if (index === this.rootIndex && this.kind === 'scene') return;
        if (id === derivedObjectId(this.kind, this.options.sceneUuid ?? '', address, component)) return;
        const extras = this.objects[index].__editorExtras__;
        const tscene = isObject(extras) && isObject(extras[TEXT_EXTRAS_KEY]) ? (extras[TEXT_EXTRAS_KEY] as JsonObject) : undefined;
        const preserveId = tscene?.preserveId === true;
        if (typeof id === 'string' && !preserveId && !this.referencedStrings.has(id)) return;
        block.set('_id', this.encodeValue(id, null));
    }

    private claimDead(value: Json | undefined) {
        const visit = (item: Json | undefined) => {
            if (Array.isArray(item)) {
                item.forEach(visit);
                return;
            }
            if (isReference(item)) {
                const index = item.__id__;
                if (index === 0 || this.dead.has(index) || this.isPlaced(index) || !isObject(this.objects[index])) return;
                this.dead.add(index);
                this.claimed.add(index);
                visit(this.objects[index]);
                return;
            }
            if (isObject(item)) for (const key of Object.keys(item)) visit(item[key]);
        };
        visit(value);
    }

    private prefabInfoFileId(ref: Json, component = false, derivedLists = false): string | undefined {
        if (!isReference(ref) || (this.refCount.get(ref.__id__) ?? 0) !== 1) return undefined;
        const info = this.objects[ref.__id__];
        if (!isObject(info) || typeof info.fileId !== 'string') return undefined;
        const table = this.defaults.classes.get(component ? 'cc.CompPrefabInfo' : 'cc.PrefabInfo')!;
        const read = Object.fromEntries(
            table.fields.flatMap(field => {
                const value = readField(info, field);
                if (derivedLists && (field.name === 'nestedPrefabInstanceRoots' || field.name === 'targetOverrides')) return [];
                return value === undefined ? [] : [[field.name, value]];
            }),
        );
        const keys = Object.keys(read).sort().join(',');
        if (component) {
            if (info.__type__ !== 'cc.CompPrefabInfo' || keys !== 'fileId') return undefined;
        } else {
            if (this.kind !== 'prefab' || info.__type__ !== 'cc.PrefabInfo' || keys !== 'asset,fileId,root') return undefined;
            if (!sameJson(info.root, { __id__: this.rootIndex }) || !sameJson(info.asset, { __id__: 0 })) return undefined;
        }
        this.claimed.add(ref.__id__);
        return info.fileId;
    }

    private redundantAlias(object: JsonObject, key: string, serialized?: string, explicit?: Set<string>): boolean {
        if (!serialized || serialized === key || !(serialized in object) || (explicit && !explicit.has(serialized))) return false;
        if (!sameJson(object[key], object[serialized])) {
            throw new EncodeError(`Conflicting values for ${object.__type__}.${serialized} and its former name ${key}`);
        }
        return true;
    }

    private componentBlock(index: number, node: PlacedNode): WValue {
        const object = this.objects[index];
        const cid = String(object.__type__);
        const builtin = this.defaults.classes.get(cid);
        const known = builtin && builtin.kind === 'component' && !builtin.custom ? builtin : undefined;
        const table = known ?? this.defaults.classes.get('cc.Component')!;
        const block = new WMap();
        const extra = new WMap();
        const key = this.components.get(index)!.key;
        const handled = new Set(['__type__', 'node', '__prefab', '_id', '__editorExtras__']);
        if (node.kind === 'saved' && 'node' in object && !sameJson(object.node, { __id__: node.index }) && !this.layout?.mountedComponents.has(this.layout.live[index])) {
            extra.set('node', this.encodeValue(object.node, null));
        }
        const references = this.layout?.references.get(this.layout.live[index]);
        this.writeId(block, index, node.address, key);
        const prefab = object.__prefab;
        if (prefab !== undefined && prefab !== null) {
            const fileId = this.prefabInfoFileId(prefab, true);
            const nodeAnchor = node.effectiveFileId ?? derivedFileId(this.options.sceneUuid ?? '', node.address);
            if (fileId !== undefined) {
                if (this.kind === 'prefab') {
                    if (!this.options.rekey) block.set('id', fileId);
                } else {
                    this.writeChainedFileId(block, fileId, derivedChainedComponentFileId(nodeAnchor, key));
                }
            } else {
                extra.set('__prefab', this.encodeValue(prefab, null));
            }
        }
        for (const field of table.fields) {
            if (field.name === '__editorExtras__') {
                this.writeEditorExtras(block, object);
                continue;
            }
            if (this.writeProjected(block, object, field)) continue;
            const value = handled.has(field.name) ? undefined : this.withTargets(readField(object, field), field.name, references, field.public);
            if (value !== undefined) this.writeField(block, field, value, cid === 'cc.UITransform' && field.name === '_contentSize');
        }
        const explicit = this.options.respectExplicitFields ? this.explicitFields(object) : undefined;
        const reserved = new Set<string>([...table.byPublic.keys(), ...RESERVED_BLOCK_KEYS]);
        if (!known) {
            const tsceneFieldNames = this.tsceneFieldNames(object);
            for (const name of Object.keys(object)) {
                if (handled.has(name) || table.byName.has(name)) continue;
                if (name === '__scriptAsset' && !builtin) continue;
                if (explicit && !explicit.has(name)) continue;
                const resolved = this.options.userField?.(cid, name);
                if (this.redundantAlias(object, name, resolved?.serialized, explicit)) continue;
                const outName = (resolved?.public && resolved.public !== name ? resolved.public : undefined)
                    ?? tsceneFieldNames?.[name]
                    ?? name;
                const value = this.withTargets(object[name], name, references, outName)!;
                const pipeline = resolved?.pipelineSettings;
                if (pipeline?.kind === 'object' && isObject(value)) {
                    this.writeSettings(block, extra, pipeline.fields, Object.entries(value), index);
                    continue;
                }
                if (reserved.has(outName) || outName.startsWith('$') || outName.startsWith('+') || outName.startsWith('-')) {
                    extra.set(outName, this.encodeUserFieldValue(value, resolved));
                } else {
                    block.set(outName, this.encodeUserFieldValue(value, resolved));
                }
            }
        }
        if (extra.size) block.set('$fields', extra);
        return block;
    }

    private writeSettings(
        block: WMap, extra: WMap, fields: Record<string, FieldType>, groups: Iterable<[string, Json]>, index?: number,
    ) {
        // Keep unrecognized groups in their original storage, away from component keys such as id.
        const remainder = new WMap();
        for (const [group, value] of groups) {
            if (!Object.hasOwn(fields, group)) {
                remainder.set(group, this.encodeSetting(value));
                continue;
            }
            if (index !== undefined && group in this.objects[index]) {
                throw new EncodeError(`Conflicting BuiltinPipelineSettings group "${group}"`, index);
            }
            block.set(group, this.encodeSetting(value, fields[group]));
        }
        if (remainder.size) extra.set('_settings', remainder);
    }

    private encodeSetting(value: Json, type?: FieldType): WValue {
        if (type?.kind === 'object' && isObject(value)) {
            const map = new WMap();
            for (const [name, child] of Object.entries(value)) map.set(name, this.encodeSetting(child, type.fields[name]));
            return map;
        }
        return this.encodeValue(value, type ? fieldTypeToKind(type) : null);
    }

    private tsceneFieldNames(object: JsonObject): Record<string, string> | undefined {
        const extras = object.__editorExtras__;
        const tscene = isObject(extras) && isObject(extras[TEXT_EXTRAS_KEY]) ? (extras[TEXT_EXTRAS_KEY] as JsonObject) : undefined;
        if (!tscene || !isObject(tscene.fieldNames)) return undefined;
        const out: Record<string, string> = Object.create(null);
        for (const [k, v] of Object.entries(tscene.fieldNames)) {
            if (typeof v === 'string') out[k] = v;
        }
        return out;
    }

    private explicitFields(object: JsonObject): Set<string> | undefined {
        const extras = object.__editorExtras__;
        const tscene = isObject(extras) && isObject(extras[TEXT_EXTRAS_KEY]) ? (extras[TEXT_EXTRAS_KEY] as JsonObject) : undefined;
        return tscene && Array.isArray(tscene.explicitFields)
            ? new Set(tscene.explicitFields.filter((v): v is string => typeof v === 'string'))
            : undefined;
    }

    private assetBlock(head: JsonObject): WMap {
        const table = this.defaults.classes.get(HEAD_TYPE[this.kind])!;
        const block = new WMap();
        const extra = new WMap();
        const handled = new Set(['__type__', '_name', HEAD_FIELD[this.kind]]);
        for (const field of table.fields) {
            if (field.name === '__editorExtras__') {
                this.writeEditorExtras(block, head);
                continue;
            }
            const value = handled.has(field.name) ? undefined : readField(head, field);
            if (value !== undefined) this.writeField(block, field, value, false);
        }
        if (extra.size) block.set('$fields', extra);
        return block;
    }

    private writeEditorExtras(block: WMap, object: JsonObject) {
        const extras = object.__editorExtras__;
        if (extras === undefined) return;
        if (!isObject(extras)) {
            block.set('$editorExtras', { $raw: extras } as unknown as WValue);
            this.rawCount++;
            return;
        }
        const rest = Object.keys(extras).filter(key => key !== TEXT_EXTRAS_KEY && key !== 'mountedRoot');
        if (!rest.length) return;
        const map = new WMap();
        for (const key of rest) map.set(key, this.encodeValue(extras[key], null));
        block.set('$editorExtras', map);
    }

    private writeRotation(block: WMap, extra: WMap, object: JsonObject) {
        const euler = object._euler;
        const quat = object._lrot;
        const vec = (value: Json, cid: string) =>
            isObject(value) ? (compactValueType(withValueDefaults(value, cid, this.defaults), cid, this.defaults) as number[] | undefined) : undefined;
        const e = euler === undefined ? undefined : vec(euler, 'cc.Vec3');
        const q = quat === undefined ? undefined : vec(quat, 'cc.Quat');
        if (e && q) {
            const form = rotationForm(e as Vec3Tuple, q as QuatTuple);
            if ('euler' in form) {
                if (form.euler.every(v => Object.is(v, 0))) return;
                block.set('rotation', new WMap().set('euler', this.quantizeTuple(form.euler, 3)));
            } else {
                const map = new WMap().set('quaternion', form.quaternion);
                if (form.editorEuler) map.set('editorEuler', form.editorEuler);
                block.set('rotation', map);
            }
            return;
        }
        if (quat !== undefined) extra.set('_lrot', this.encodeValue(quat, null));
        if (euler !== undefined) extra.set('_euler', this.encodeValue(euler, null));
    }

    private encodePair(field: FormatField, hdr: Json | undefined, ldr: Json | undefined): WValue {
        const encode = (item: Json) => this.encodeValue(item, fieldKindOf(field));
        if (hdr !== undefined && sameJson(ldr, projectedLdr(hdr, fieldDefaultValue(field), fieldDefaultValue(field.ldr!)))) {
            return encode(hdr);
        }
        // A legacy prefab override can override just one slot.
        const pair = new WMap();
        if (hdr !== undefined) pair.set('hdr', encode(hdr));
        if (ldr !== undefined) pair.set('ldr', encode(ldr));
        return pair;
    }

    private writeProjected(block: WMap, object: JsonObject, field: FormatField): boolean {
        if (field.projection === 'ldr') return true;
        if (field.projection !== 'square' && !field.ldr) return false;
        const hdrDefault = fieldDefaultValue(field);
        const value = withFill(readField(object, field), hdrDefault);
        if (value === undefined) return false;
        if (field.ldr) {
            const ldrDefault = fieldDefaultValue(field.ldr);
            const ldr = withFill(readField(object, field.ldr), ldrDefault);
            if (ldr === undefined) return false;
            if (!sameJson(value, hdrDefault) || !sameJson(ldr, ldrDefault) || this.explicitFields(object)?.has(field.name)) {
                block.set(field.public, this.encodePair(field, value, ldr));
            }
            return true;
        }
        if (isObject(value) && typeof value.x === 'number' && value.x === value.y && Number.isInteger(value.x) && value.x > 0) {
            if (!sameJson(value, hdrDefault)) block.set(field.public, value.x);
            return true;
        }
        return false;
    }

    private writeField(block: WMap, field: FormatField, value: Json, quantize: boolean, preserveNonZero = false) {
        if ('value' in field.default && !this.containsTarget(value) && this.equalsDefault(value, field.default.value as Json)) {
            this.claimDefault(value);
            return;
        }
        let encoded = this.encodeValue(value, this.applyLayerOverlay(field, fieldKindOf(field)));
        if (quantize && this.quantized && Array.isArray(encoded)) encoded = this.quantizeTuple(encoded as number[], 4, preserveNonZero);
        block.set(field.public, encoded);
    }

    private quantizeTuple(values: number[], digits: number, preserveNonZero = false): number[] {
        if (!this.quantized || !values.every(v => typeof v === 'number')) return values;
        const scale = 10 ** digits;
        return values.map(v => {
            let q = Math.abs(v) < 1e-6 ? 0 : Math.round(v * scale) / scale;
            if (preserveNonZero && v !== 0 && q === 0) q = v;
            if (Object.is(q, -0)) q = 0;
            if (!Object.is(q, v)) {
                this.quantized!.changedFields++;
                this.quantized!.maxAbsoluteError = Math.max(this.quantized!.maxAbsoluteError, Math.abs(q - v));
            }
            return q;
        });
    }

    private expanded(value: Json, seen = new Set<number>()): Json {
        if (Array.isArray(value)) return value.map(item => this.expanded(item, seen));
        if (!isObject(value)) return value;
        if (isReference(value)) {
            const index = value.__id__;
            if (seen.has(index) || this.isPlaced(index) || (this.refCount.get(index) ?? 0) !== 1 || this.claimed.has(index) || !isObject(this.objects[index])) {
                return { $unique: false } as unknown as Json;
            }
            return { $object: this.expanded(this.objects[index], new Set([...seen, index])) };
        }
        const out: JsonObject = {};
        for (const key in value) out[key] = this.expanded(value[key], seen);
        return out;
    }

    private equalsDefault(value: Json, fallback: Json): boolean {
        return this.sameWithDefaults(this.expanded(value), fallback);
    }

    private sameWithDefaults(x: Json, y: Json): boolean {
        if (typeof x === 'number' || typeof y === 'number') return Object.is(x, y);
        if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') return x === y;
        if (Array.isArray(x) || Array.isArray(y)) {
            return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((item, i) => this.sameWithDefaults(item, y[i]));
        }
        const ox = isObject(x.$object) && Object.keys(x).length === 1 ? x.$object : undefined;
        const oy = isObject(y.$object) && Object.keys(y).length === 1 ? y.$object : undefined;
        if (!!ox !== !!oy) return false;
        const a = ox ?? x;
        const b = oy ?? y;
        const type = typeof a.__type__ === 'string' ? a.__type__ : undefined;
        if (a.__type__ !== b.__type__) return false;
        const known = type ? this.defaults.classes.get(type) : undefined;
        if (known && !known.custom) {
            for (const field of known.fields) {
                const fill = 'value' in field.default ? (field.default.value as Json) : undefined;
                const va = withFill(readField(a, field), fill);
                const vb = withFill(readField(b, field), fill);
                if (va === undefined && vb === undefined) continue;
                if (va === undefined || vb === undefined) return false;
                const extras = field.name === '__editorExtras__';
                if (!this.sameWithDefaults(extras ? withoutTextExtras(va) : va, extras ? withoutTextExtras(vb) : vb)) return false;
            }
            return true;
        }
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
            if (!(key in a) || !(key in b) || !this.sameWithDefaults(a[key], b[key])) return false;
        }
        return true;
    }

    private claimDefault(value: Json) {
        const walk = (item: Json) => {
            if (Array.isArray(item)) {
                item.forEach(walk);
                return;
            }
            if (!isObject(item)) return;
            if (isReference(item)) {
                if (!this.isPlaced(item.__id__) && !this.claimed.has(item.__id__)) {
                    this.claimed.add(item.__id__);
                    walk(this.objects[item.__id__]);
                }
                return;
            }
            for (const key in item) walk(item[key]);
        };
        walk(value);
    }

    private raw(value: Json): WValue {
        this.rawCount++;
        return new WMap().set('$raw', toWValue(value));
    }

    /** Preserve serialized script data that the current field declaration would reject or reinterpret. */
    private encodeUserFieldValue(
        value: Json, resolved: ReturnType<NonNullable<EncodeOptions['userField']>>, subSegment?: string,
    ): WValue {
        if (!resolved) return this.encodeValue(value, null);
        let { kind = null, fieldDefault } = resolved;
        if (subSegment !== undefined && /^\d+$/.test(subSegment)) {
            kind = kind && 'arrayOf' in kind ? { value: kind.arrayOf }
                : kind && 'arrayOfObject' in kind ? { object: kind.arrayOfObject } : null;
            fieldDefault = undefined;
        }
        if (containsReference(value) || isAssetReference(value)) {
            return this.encodeValue(value, kind);
        }
        if (!kind) {
            if (resolved.isPrimitive && fieldDefault != null
                && (Array.isArray(value) ? !Array.isArray(fieldDefault) : typeof value !== typeof fieldDefault)) {
                return this.raw(value);
            }
        } else if ('value' in kind) {
            if (!(value === null && fieldDefault === null) && (!isObject(value) || value.__type__ !== kind.value
                || compactValueType(withValueDefaults(value, kind.value, this.defaults), kind.value, this.defaults) === undefined)) {
                return this.raw(value);
            }
        } else if ('arrayOf' in kind) {
            if (!Array.isArray(value)) return this.raw(value);
            return value.map((item, index) => this.encodeUserFieldValue(item, resolved, String(index)));
        } else if (('enum' in kind && typeof value !== 'number')
            || ('bitmask' in kind && !Number.isInteger(value))
            || ('arrayOfObject' in kind && !Array.isArray(value))) {
            return this.raw(value);
        }
        return this.encodeValue(value, kind);
    }

    encodeValue(value: Json, kind: FieldKind): WValue {
        if ((value as unknown) instanceof LiveTarget) return this.targetReference((value as unknown as LiveTarget).target);
        if (value === null || typeof value === 'boolean' || typeof value === 'number') {
            return encodeCanonicalValue(value, fieldTypeFromFormatKind(kind)) as WValue;
        }
        if (typeof value === 'string') {
            return ASSET_PREFIXES.some(prefix => value.startsWith(prefix)) || (kind && ('enum' in kind || 'bitmask' in kind))
                ? this.raw(value)
                : value;
        }
        if (Array.isArray(value)) {
            const element: FieldKind = kind && 'arrayOf' in kind
                ? { value: kind.arrayOf }
                : kind && 'arrayOfObject' in kind
                    ? { object: kind.arrayOfObject }
                    : null;
            if (!element) {
                const typed = this.typedArray(value);
                if (typed) return typed;
            }
            return value.map(item => this.encodeValue(item, element));
        }
        if (isReference(value)) return this.encodeReference(value.__id__, kind && 'object' in kind ? kind.object : undefined);
        if (isAssetReference(value)) return this.encodeAsset(value as JsonObject, kind);
        const type = value.__type__;
        if (typeof type === 'string') {
            if (type === 'TypedArray' || type === 'TypedArrayRef') return containsReference(value) ? this.encodePlain(value) : this.raw(value);
            if (this.defaults.valueTypes[type]) {
                const compact = compactValueType(withValueDefaults(value, type, this.defaults), type, this.defaults);
                if (compact !== undefined) {
                    if (kind && 'value' in kind && kind.value === type) return compact;
                    return new WMap().set(VALUE_SHORT(type), compact);
                }
            }
            return this.encodeTyped(value, '$inline', type);
        }
        return this.encodePlain(value);
    }

    private typedArray(value: Json[]): WValue | undefined {
        if (value.length < 2) return undefined;
        const first = value[0];
        const type = isObject(first) && typeof first.__type__ === 'string' ? first.__type__ : undefined;
        if (!type || !this.defaults.valueTypes[type] || !VALUE_TYPES.test(type)) return undefined;
        const items: WValue[] = [];
        for (const item of value) {
            if (!isObject(item) || item.__type__ !== type) return undefined;
            const compact = compactValueType(withValueDefaults(item, type, this.defaults), type, this.defaults);
            if (compact === undefined) return undefined;
            items.push(compact);
        }
        return new WMap().set(VALUE_SHORT(type), items);
    }

    private encodePlain(value: JsonObject): WValue {
        const map = new WMap();
        const fields = new WMap();
        for (const key of Object.keys(value)) (key.startsWith('$') ? fields : map).set(key, this.encodeValue(value[key], null));
        if (fields.size) map.set('$fields', fields);
        return map;
    }

    private encodeTyped(value: JsonObject, marker: '$inline' | '$type' | null, type: string): WValue {
        const known = this.defaults.classes.get(type);
        const table = known && !known.custom ? known : undefined;
        const map = new WMap();
        if (marker) map.set(marker, known ? type : this.typeNameOf(type));
        const extra = new WMap();
        if (table) {
            const handlerClass = type === 'cc.ClickEvent' ? this.clickEventClass(value, table) : null;
            for (const field of table.fields) {
                if (field.name === '__editorExtras__') {
                    this.writeEditorExtras(map, value);
                    continue;
                }
                if (this.writeProjected(map, value, field)) continue;
                const fieldValue = readField(value, field);
                if (handlerClass !== null && field.name === 'component') {
                    if (handlerClass) map.set('component', handlerClass);
                    else if (handlerClass === '' && fieldValue) extra.set('component', this.encodeValue(fieldValue, null));
                    continue;
                }
                if (handlerClass && field.name === '_componentId') continue;
                if (fieldValue !== undefined) this.writeField(map, field, fieldValue, false);
            }
        } else {
            for (const key of Object.keys(value)) {
                if (key === '__type__') continue;
                const resolved = this.options.userField?.(type, key);
                if (this.redundantAlias(value, key, resolved?.serialized)) continue;
                (key.startsWith('$') ? extra : map).set(key, this.encodeUserFieldValue(value[key], resolved));
            }
        }
        if (extra.size) map.set('$fields', extra);
        return map;
    }

    private clickEventClass(value: JsonObject, table: ClassTableLike): string | '' | undefined {
        const idField = table.byName.get('_componentId');
        const id = idField ? readField(value, idField) : undefined;
        if (typeof id !== 'string' || !id) return '';
        const name = this.typeNameOf(id);
        return name !== id ? name : undefined;
    }

    private encodeReference(index: number, expectedType: string | undefined): WValue {
        const ref = new WMap();
        if (index === 0) return new WMap().set('$ref', ref.set('asset', true));
        const node = this.nodes.get(index);
        if (node) return new WMap().set('$ref', ref.set('node', node.address));
        const component = this.components.get(index);
        if (component) return new WMap().set('$ref', ref.set('node', component.node.address).set('component', component.key));
        const target = this.objects[index];
        if (!isObject(target)) return new WMap().set('$ref', ref.set('missing', index));
        if (!this.claimed.has(index) && (this.refCount.get(index) ?? 0) === 1) {
            this.claimed.add(index);
            return this.encodeObject(index, expectedType, false);
        }
        const slot = this.slotOf(index);
        return new WMap().set('$ref', ref.set('object', this.slotKeys[slot]));
    }

    private encodeObject(index: number, expectedType: string | undefined, tail: boolean): WValue {
        let object = this.objects[index];
        const type = typeof object.__type__ === 'string' ? object.__type__ : undefined;
        const references = this.layout?.references.get(this.layout.live[index]);
        if (references?.size) {
            object = cloneJson(object) as JsonObject;
            this.objects[index] = object;
            const table = type ? this.defaults.classes.get(type) : undefined;
            for (const key of Object.keys(object)) {
                const field = table && !table.custom ? table.byName.get(key) ?? table.byAlias.get(key) : undefined;
                object[key] = this.withTargets(object[key], field ? field.name : key, references, field?.public ?? key)!;
            }
        }
        if (!type) {
            const inner = this.encodePlain(object);
            return new WMap().set('$object', inner);
        }
        if (object.content !== undefined && !this.defaults.classes.has(type) && !containsReference(object)) {
            return new WMap().set('$type', type).set('$raw', toWValue(object));
        }
        return this.encodeTyped(object, expectedType === type && !tail ? null : '$type', type);
    }

    private encodeAsset(value: JsonObject, kind: FieldKind = null): WValue {
        const uuid = typeof value.__uuid__ === 'string' ? value.__uuid__ : undefined;
        const path = typeof value.__path__ === 'string' ? value.__path__ : undefined;
        const pathUuid = path ? this.options.assetUuid?.(path) : undefined;
        const effectiveUuid = pathUuid ?? uuid;
        // A bare image path in these fields decodes as its sub-asset. Keep the original UUID instead.
        const needsImageUuid = (ref: string) =>
            kind && 'object' in kind && typeof IMAGE_SUB_ASSETS[kind.object] === 'string'
            && effectiveUuid !== undefined && !effectiveUuid.includes('@') && !ref.includes('@')
            && (ref.startsWith('db://') || ref.startsWith('asset://'));
        if (path?.startsWith('asset://')) {
            const ref = (effectiveUuid !== undefined && this.options.assetAlias?.(effectiveUuid)) || path;
            return needsImageUuid(ref) ? `uuid://${effectiveUuid}` : ref;
        }
        if (path?.startsWith('db://') && pathUuid !== undefined && uuid !== undefined) {
            const normPath = normalizeAssetUuid(pathUuid);
            const normUuid = normalizeAssetUuid(uuid);
            if (normPath && normUuid && normPath.toLowerCase() !== normUuid.toLowerCase() && this.options.assetUrl?.(uuid) !== undefined) {
                return this.raw(value);
            }
        }
        let url = path && (pathUuid !== undefined || !this.options.assetUuid || uuid === undefined) ? path : undefined;
        if (!url && effectiveUuid !== undefined) url = this.options.assetUrl?.(effectiveUuid);
        if (!url && path) url = path;
        if (this.options.assetAlias && effectiveUuid !== undefined && (!url || url.startsWith('db://assets/'))) {
            const aliasRef = this.options.assetAlias(effectiveUuid);
            if (aliasRef) return needsImageUuid(aliasRef) ? `uuid://${effectiveUuid}` : aliasRef;
            if (url?.startsWith('db://assets/')) return `uuid://${effectiveUuid}`;
        }
        if (url && effectiveUuid !== undefined) {
            if (needsImageUuid(url)) return `uuid://${effectiveUuid}`;
            const existing = this.assets.get(url);
            if (existing !== undefined && existing !== effectiveUuid) return `uuid://${effectiveUuid}`;
            this.assets.set(url, effectiveUuid);
        }
        if (url && !url.startsWith('db://')) return this.raw(value);
        return url ?? `uuid://${effectiveUuid}`;
    }

    private withTargets(
        value: Json | undefined,
        field: string,
        references: Map<string, { path: string[]; target: LiveObject }> | undefined,
        publicName = field,
    ): Json | undefined {
        if (!references?.size) return value;
        let result: Json | undefined = value;
        let copied = false;
        const derefOwner = (item: Json): Json => {
            if (!isReference(item) || !isObject(this.objects[item.__id__])) return item;
            this.objects[item.__id__] = cloneJson(this.objects[item.__id__]) as JsonObject;
            return this.objects[item.__id__];
        };
        const storageKey = (owner: Json, key: string): string => {
            if (!isObject(owner) || typeof owner.__type__ !== 'string') return key;
            const table = this.defaults.classes.get(owner.__type__);
            if (!table || table.custom) return key;
            const found = table.byName.get(key) ?? table.byPublic.get(key);
            if (!found) return key;
            return found.alias && Object.prototype.hasOwnProperty.call(owner, found.alias) ? found.alias : found.name;
        };
        for (const { path, target } of references.values()) {
            if (path[0] !== field && path[0] !== publicName) continue;
            const marker = new LiveTarget(target) as unknown as Json;
            if (path.length === 1) {
                result = marker;
                continue;
            }
            if (!copied) {
                result = cloneJson(result ?? null);
                copied = true;
            }
            let owner: Json = derefOwner(result!);
            for (const segment of path.slice(1, -1)) {
                if (!owner || typeof owner !== 'object') {
                    owner = null;
                    break;
                }
                const key = Array.isArray(owner) ? segment : storageKey(owner, segment);
                owner = derefOwner((owner as Record<string, Json>)?.[key] ?? null);
            }
            if (owner && typeof owner === 'object') {
                const last = path[path.length - 1];
                const key = Array.isArray(owner) ? last : storageKey(owner, last);
                (owner as Record<string, Json>)[key] = marker;
            }
        }
        return result;
    }

    private containsTarget(value: Json, seen = new Set<number>()): boolean {
        if ((value as unknown) instanceof LiveTarget) return true;
        if (Array.isArray(value)) return value.some(item => this.containsTarget(item, seen));
        if (isReference(value)) {
            if (seen.has(value.__id__) || !isObject(this.objects[value.__id__])) return false;
            seen.add(value.__id__);
            return this.containsTarget(this.objects[value.__id__], seen);
        }
        return isObject(value) && Object.values(value).some(item => this.containsTarget(item, seen));
    }
}

type ClassTableLike = { byName: Map<string, FormatField>; byAlias: Map<string, FormatField>; byPublic?: Map<string, FormatField>; cid?: string };

function cloneJson(value: Json): Json {
    if (Array.isArray(value)) return value.map(cloneJson);
    if (isObject(value) && Object.getPrototypeOf(value) === Object.prototype) {
        const copy: JsonObject = {};
        for (const key of Object.keys(value)) copy[key] = cloneJson(value[key]);
        return copy;
    }
    return value;
}

export function fieldKindOf(field: FormatField): FieldKind {
    if (field.kind) return field.kind;
    const value = 'value' in field.default ? field.default.value : undefined;
    const inner = isObject(value) && isObject(value.$object) ? value.$object.__type__ : undefined;
    return typeof inner === 'string' ? { object: inner } : null;
}

export function readField(object: JsonObject, field: FormatField): Json | undefined {
    const key = field.alias ?? field.name;
    return Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

export function withFill(value: Json | undefined, fill: Json | undefined): Json | undefined {
    return value === undefined ? fill : value;
}

function withoutTextExtras(value: Json): Json {
    if (!isObject(value) || !(TEXT_EXTRAS_KEY in value)) return value;
    const rest: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
        if (k !== TEXT_EXTRAS_KEY) rest[k] = v;
    }
    return rest;
}

function containsReference(value: Json): boolean {
    if ((value as unknown) instanceof LiveTarget) return true;
    if (Array.isArray(value)) return value.some(containsReference);
    if (!isObject(value)) return false;
    if (isReference(value)) return true;
    return Object.values(value).some(containsReference);
}

export function toWValue(value: Json): WValue {
    if (Array.isArray(value)) return value.map(toWValue);
    if (isObject(value)) return new WMap(Object.keys(value).map(key => [key, toWValue(value[key])]));
    return value;
}
