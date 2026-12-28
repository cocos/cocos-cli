import { projectedLdr } from '../metadata/scene-property';
import type { FieldType, TriStateFieldClass } from '../metadata';
import {
    AddressSegment,
    AddressSyntaxError,
    decodeAddress,
    encodeAddress,
    normalizeAddressInput,
    parseOperationAddress,
} from './address';
import { DiagnosticCode } from './codes';
import {
    assetFragment,
    blockAddressKey,
    componentKey,
    DEFAULT_LAYER,
    derivedObjectId,
    FORMAT_HEADER,
    fragmentUuid,
    HEAD_FIELD,
    HEAD_TYPE,
    isObject,
    Json,
    JsonObject,
    looksLikeCid,
    parseComponentKey,
    RESERVED_BLOCK_KEYS,
    ROOT_TYPE,
    SceneKind,
    splitAssetFragment,
} from './common';
import { ClassTable, FieldKind, FormatField, fieldDefaultValue, fieldTypeToKind, loadFormatDefaults } from './defaults';
import {
    assignStickyComponentKeys,
    assignStickyNodeSegments,
    derivedChainedComponentFileId,
    derivedChainedInstanceFileId,
    derivedChainedNodeFileId,
    derivedFileId,
    fieldKindOf,
    readStickyTag,
} from './encode';
import { parseFormatHeader, TEXT_EXTRAS_KEY } from './format-registry';
import { IMAGE_SUB_ASSETS } from './importer-types';
import {
    carriedUuid,
    children as liveChildren,
    components as liveComponents,
    deref,
    finalizeDanglingRefs,
    isLiveObject,
    LiveDangling,
    LiveObject,
    LiveRef,
    LiveValue as TreeValue,
    PrefabExpander,
    PrefabLoader,
    resolveLivePathValue,
    sourceKeyOf,
    sourceUuidOf,
} from './prefab-tree';
import { QuatTuple, rotationFields, Vec3Tuple } from './rotation';
import { closest } from './suggest';
import {
    derivedUnpackedFileId,
    enumerateUnpackedChains,
    MAX_UNPACKED_FOLD_CHAIN_LENGTH,
    normalizeMaxUnpackedFoldChainLength,
} from './unpacked-id';
import { decode as decodeCanonicalValue, decodeBitmask, expandValueType, fieldTypeFromFormatKind } from './values';
import { keyText, parseYamlSubset, plainValue, Range, scalarText, YEntry, YMap, YValue } from './yaml-subset';

export interface UnknownFieldFact {
    cid: string;
    field: string;
    reason: string;
}

export interface UserField {
    pipelineSettings?: FieldType;
    jsonType?: FieldType;
    serialized: string;
    public: string;
    kind: FieldKind;
    isPrimitive: boolean;
    alias?: string;
    fieldDefault?: Json;
}

export interface DecodeOptions {
    kind: SceneKind;
    sceneUuid?: string;
    assetName?: string;
    typeCid?: (name: string) => string | 'ambiguous' | undefined;
    typeCidCandidates?: (name: string) => string[] | undefined;
    typeName?: (cid: string) => string | undefined;
    fieldClass?: (cid: string, field: string) => TriStateFieldClass;
    fieldIsPrimitive?: (cid: string, field: string) => boolean;
    userField?: (cid: string, field: string) => UserField | undefined;
    assetClass?: (url: string) => string | undefined;
    resolveAlias?: (ref: string) => string | undefined;
    layers?: Readonly<Record<string, number>>;
    editorExtras?: boolean;
    prefabLoader?: PrefabLoader;
    /** Maximum ID chain length for resolving unpacked prefab overrides (2..16, default 8). */
    maxUnpackedFoldChainLength?: number;
    suggestTypes?: (name: string) => string[];
    unresolved?: 'error' | 'keep';
    /** Downgrade dangling override/mount/ref errors to warnings so upstream prefabs can still expand for downstream diagnostics. */
    tolerantOverrides?: boolean;
    /** True when the static script roster is open (e.g. indirect @ccclass decorators), preventing provisional $types CID rebinding. */
    rosterOpen?: boolean;
}

export interface KeptEntry {
    block?: string;
    object?: string | number;
    component?: string;
    fields?: boolean;
    key?: string;
    after: string | null;
    value: Json;
    placeholder?: true;
    under?: string;
    index?: number;
    blockAfter?: string | null;
    blockIndex?: number;
    componentAfter?: string | null;
    anchor?: KeptAnchor;
    underAnchor?: KeptAnchor;
}

export interface KeptAnchor {
    id?: string;
    fileId?: string;
    rest: string;
    mounted?: true;
}

export interface TextEdit {
    start: number;
    end: number;
    text: string;
}

export interface DecodeDiagnostic {
    code: DiagnosticCode;
    severity: 'error' | 'warning';
    message: string;
    offset: number | null;
    candidates?: string[];
    fix?: TextEdit[];
    prefabInternal?: true;
}

type DiagnosticExtra = Pick<DecodeDiagnostic, 'candidates' | 'fix' | 'prefabInternal'>;

export interface MemberRanges {
    inline?: YMap;
    /** Groups stored under $fields._settings alongside flattened pipeline settings. */
    inlineExtras?: string[];
    key: Range;
    value: Range;
    path?: (string | number)[];
}

export interface ObjectRanges {
    range: Range;
    members: Map<string, MemberRanges>;
    path?: (string | number)[];
}

export interface BlockInfo {
    key: string;
    address: string;
    kind: 'node' | 'instance' | 'override' | 'mounted' | 'kept';
    keyRange: Range;
    range: Range;
    objectIndex?: number;
}

export type DecodeResult =
    | {
        ok: true;
        objects: JsonObject[];
        diagnostics: DecodeDiagnostic[];
        unresolvedTypes: string[];
        unknownFields: UnknownFieldFact[];
        ranges: Map<number, ObjectRanges>;
        blocks: BlockInfo[];
        raw: Range[];
    }
    | { ok: false; diagnostics: DecodeDiagnostic[] };

const ASSET_MAPPING_ROLES: Record<string, 'path' | 'uuid' | 'type'> = {
    __path__: 'path', url: 'path', path: 'path',
    __uuid__: 'uuid', uuid: 'uuid',
    __expectedType__: 'type', type: 'type',
};

export interface ParsedAssetMapping {
    rawPath?: string;
    path?: string;
    fragment?: string;
    validUuid?: string;
    rawType?: string;
    explicitUuid: boolean;
}

export function parseAssetMappingNode(node: YMap): ParsedAssetMapping | undefined {
    if (
        !node.entries.length
        || node.entries.some(
            entry => !Object.prototype.hasOwnProperty.call(ASSET_MAPPING_ROLES, entry.key)
                || entry.value.kind !== 'scalar'
                || typeof entry.value.value !== 'string',
        )
    ) {
        return undefined;
    }
    const seen = new Set<string>();
    for (const entry of node.entries) {
        if (seen.has(ASSET_MAPPING_ROLES[entry.key])) return undefined;
        seen.add(ASSET_MAPPING_ROLES[entry.key]);
    }
    const pick = (role: 'path' | 'uuid' | 'type') => node.entries.find(entry => ASSET_MAPPING_ROLES[entry.key] === role)?.value as { value: string } | undefined;
    const rawPath = pick('path')?.value;
    const rawUuid = pick('uuid')?.value;
    const rawType = pick('type')?.value;
    let validUuid: string | undefined;
    if (rawUuid !== undefined) {
        const at = rawUuid.indexOf('@');
        const base = (at === -1 ? rawUuid : rawUuid.slice(0, at)).toLowerCase();
        const suffix = at === -1 ? '' : rawUuid.slice(at);
        if (
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(base)
            && (!suffix || /^(@[^@#\s]+)+$/.test(suffix))
        ) {
            validUuid = base + suffix;
        }
    }
    if (rawPath !== undefined && !rawPath.startsWith('db://') && !rawPath.startsWith('asset://')) return undefined;
    const explicitUuid = node.entries.some(entry => entry.key === '__uuid__');
    if (rawPath === undefined && !validUuid) return undefined;
    const split = rawPath !== undefined ? splitAssetFragment(rawPath) : undefined;
    return {
        rawPath,
        path: split?.path,
        fragment: split?.fragment,
        validUuid,
        rawType,
        explicitUuid,
    };
}

export function tsceneToSceneJson(text: string, options: DecodeOptions): DecodeResult {
    return new Decoder(text, options).run();
}

const Ref = LiveRef;
type Ref = LiveRef;
const Dangling = LiveDangling;
const ABSENT = Symbol('absent') as unknown as LiveRef;
type LiveValue = TreeValue;
type Live = LiveObject;

interface NodeRecord {
    address: string;
    segments: AddressSegment[];
    entry: YEntry | null;
    map: YMap;
    parent: NodeRecord | null;
    children: NodeRecord[];
    live: Live;
    components: ComponentRecord[];
    layer: number;
    effectiveFileId?: string;
    idSegment?: AddressSegment;
    mounted?: boolean;
    instance?: InstanceRecord;
    virtual?: VirtualNode;
}

interface ComponentRecord {
    key: string;
    cid: string;
    entry: YEntry;
    live: Live;
    builtin: ClassTable | undefined;
    mounted?: boolean;
}

interface VirtualNode {
    source: LiveObject;
    owner: NodeRecord;
    chain: string[];
    components: InheritedComponent[];
    sourceUuid: string;
    sourceSegments: AddressSegment[];
    oldSegments?: AddressSegment[];
    resolved: Map<string, InheritedComponent>;
    removed: Set<InheritedComponent>;
}

interface InheritedComponent {
    key: string;
    type: string;
    source: LiveObject;
    chain: string[];
}

interface InstanceRecord {
    longUnpackedChains?: Map<string, string[][]>;
    byFileId: Map<string, (NodeRecord | { record: NodeRecord; component: InheritedComponent })[]>;
    byInstanceFileId: Map<string, NodeRecord[]>;
    info: Live;
    prefabInstance: Live;
    targets: Map<string, Live>;
    mountedChildren: Map<string, Live>;
    mountedComponents: Map<string, Live>;
}

class VirtualTarget {
    constructor(readonly record: NodeRecord, readonly component?: VirtualNode['components'][number]) {}
}

const EMPTY_MAP: YMap = { kind: 'map', entries: [], range: { start: 0, end: 0 } };
const VALUE_MARKER = /^\$(Vec2|Vec3|Vec4|Quat|Size|Rect|Color|Mat3|Mat4)$/;
const HIERARCHY_FIELDS = new Set(['_children', 'children', '_components', 'components', '_parent', 'parent']);
const REF_KEYS = new Set(['node', 'component', 'occurrence', 'id', 'object', 'missing', 'asset']);
const DISALLOW_MULTIPLE = new Set([
    'cc.LightProbeGroup', 'cc.UITransform', 'cc.UISkew', 'cc.UIComponent', 'cc.RenderRoot2D',
    'cc.Sorting', 'cc.Sorting2D', 'cc.Canvas', 'cc.UIOpacity', 'cc.Terrain', 'cc.Renderer',
    'cc.TAA', 'cc.PostProcess', 'cc.HBAO', 'cc.FXAA', 'cc.FSR', 'cc.DOF', 'cc.ColorGrading',
    'cc.Bloom', 'cc.BlitScreen', 'cc.RigidBody', 'cc.ConstantForce', 'cc.CharacterController',
]);

class Decoder {
    private readonly defaults = loadFormatDefaults();
    private readonly kind: SceneKind;
    private readonly diagnostics: DecodeDiagnostic[] = [];
    private readonly types = new Map<string, string>();
    private readonly unregisteredTypes = new Map<string, number>();
    private readonly assets = new Map<string, string>();
    private readonly nodes = new Map<string, NodeRecord>();
    private readonly order: NodeRecord[] = [];
    private readonly tailObjects: Live[] = [];
    private readonly tailObjectsByKey = new Map<string, Live>();
    private readonly tailDefinitions = new WeakMap<Live, YMap>();
    private readonly ranges = new Map<Live, ObjectRanges>();
    private readonly unresolvedTypes = new Set<string>();
    private readonly unknownFieldsMap = new Map<string, UnknownFieldFact>();
    private readonly misspelledKeys = new Map<NodeRecord, string[]>();
    private readonly typeLookups = new Map<string, string | 'ambiguous' | undefined>();
    private readonly nodeTable: ClassTable;
    private head: Live = {};
    private root!: NodeRecord;
    private readonly virtuals = new Map<string, NodeRecord>();
    private readonly sourceBlockAddresses = new Set<string>();
    private readonly sourceMountAddresses = new Set<string>();
    private readonly claimedRenameTargets = new Set<string>();
    private readonly claimedComponentRenames = new WeakMap<NodeRecord, Set<string>>();
    private readonly conflictRekeyed = new Set<NodeRecord>();
    private readonly instanceRecords: NodeRecord[] = [];
    private readonly targetOverrides: Live[] = [];
    private expander: PrefabExpander | undefined;
    private discard: WeakSet<LiveObject> | undefined;
    private readonly kept: KeptEntry[] = [];
    private failures = 0;
    private fieldDepth = 0;
    private where: { block?: string; object?: string | number; component?: string } | undefined;
    private readonly keptBlocks: { segments: AddressSegment[]; key: string }[] = [];
    private readonly previousKeys = new Map<string, string | null>();
    private readonly positions = new Map<string, number>();
    private blockEntries: YEntry[] = [];
    private readonly aliases = new Map<string, NodeRecord>();
    private readonly fileIds = new Map<string, Array<{ owner: string; offset: number | null }>>();
    private readonly reservedExplicitFileIds = new Set<string>();
    private readonly inheritedIdsCache = new Map<string, ReadonlySet<string>>();
    private readonly unpackedChainsCache = new Map<string, string[][]>();
    private readonly blockLives = new WeakSet<LiveObject>();
    private readonly parents = new Map<YEntry, YMap>();
    private readonly raw: Range[] = [];
    private rootInfo: Live | undefined;

    constructor(private readonly text: string, private readonly options: DecodeOptions) {
        this.kind = options.kind;
        this.nodeTable = this.defaults.classes.get('cc.Node')!;
    }

    private error(code: DiagnosticCode, message: string, offset: number | null, extra: DiagnosticExtra = {}) {
        this.diagnostics.push({ code, severity: 'error', message, offset, ...extra });
    }

    private warn(code: DiagnosticCode, message: string, offset: number | null, extra: DiagnosticExtra = {}) {
        this.diagnostics.push({ code, severity: 'warning', message, offset, ...extra });
    }

    private recordUnknownField(cid: string, field: string, reason: string) {
        const key = `${cid}\0${field}`;
        if (!this.unknownFieldsMap.has(key)) {
            this.unknownFieldsMap.set(key, { cid, field, reason });
        }
    }

    private index(value: YValue) {
        if (value.kind === 'seq') {
            value.items.forEach(item => this.index(item));
            return;
        }
        if (value.kind !== 'map') return;
        for (const entry of value.entries) {
            this.parents.set(entry, value);
            if (entry.key === '$raw') this.raw.push(entry.keyRange);
            this.index(entry.value);
        }
    }

    private isFlow(map: YMap) {
        return this.text[map.range.start] === '{';
    }

    private renameBlockKey(entry: YEntry, address: string): TextEdit[] {
        return this.renameKey(entry, blockAddressKey(address));
    }

    private renameKey(entry: YEntry, key: string): TextEdit[] {
        const map = this.parents.get(entry);
        return [{ start: entry.keyRange.start, end: entry.keyRange.end, text: keyText(key, !!map && this.isFlow(map)) }];
    }

    private formatIdChainText(chain: readonly string[], flow: boolean): string {
        if (chain.length === 1) return scalarText(chain[0], flow);
        return `[${chain.map(id => scalarText(id, true)).join(', ')}]`;
    }

    private replaceIdEntry(entry: YEntry, chain: readonly string[]): TextEdit {
        const map = this.parents.get(entry);
        const flow = !!map && this.isFlow(map);
        let end = entry.value.range.end;
        while (end > entry.value.range.start && (this.text[end - 1] === '\n' || this.text[end - 1] === '\r')) end--;
        const formatted = this.formatIdChainText(chain, flow);
        if (!flow && this.text.slice(entry.keyRange.end, entry.value.range.start).includes('\n')) {
            const colon = this.text.indexOf(':', entry.keyRange.end);
            if (colon >= 0 && colon < entry.value.range.start) {
                return { start: colon + 1, end, text: ` ${formatted}` };
            }
        }
        return { start: entry.value.range.start, end, text: formatted };
    }

    private removeEntry(entry: YEntry): TextEdit[] | undefined {
        const map = this.parents.get(entry);
        if (!map) return undefined;
        const index = map.entries.indexOf(entry);
        if (this.isFlow(map)) {
            if (map.entries.length === 1) return [{ start: map.range.start + 1, end: map.range.end - 1, text: '' }];
            if (index < map.entries.length - 1) return [{ start: entry.keyRange.start, end: map.entries[index + 1].keyRange.start, text: '' }];
            return [{ start: map.entries[index - 1].value.range.end, end: entry.value.range.end, text: '' }];
        }
        const lineStart = this.text.lastIndexOf('\n', entry.keyRange.start - 1) + 1;
        if (this.text.slice(lineStart, entry.keyRange.start).trim() !== '') return undefined;
        const rawEnd = entry.value.range.end;
        const end = rawEnd > lineStart && this.text[rawEnd - 1] === '\n'
            ? rawEnd
            : (() => {
                const newline = this.text.indexOf('\n', rawEnd);
                return newline < 0 ? this.text.length : newline + 1;
            })();
        return [{ start: lineStart, end, text: '' }];
    }

    run(): DecodeResult {
        const parsed = parseYamlSubset(this.text);
        if (!parsed.ok) {
            return {
                ok: false,
                diagnostics: parsed.errors.map(e => ({ code: e.code, severity: 'error', message: e.message, offset: e.offset })),
            };
        }
        const document = parsed.value;
        this.index(document);
        if (document.kind !== 'map') {
            return {
                ok: false,
                diagnostics: [{ code: DiagnosticCode.STRUCTURE, severity: 'error', message: 'The document must be a mapping', offset: document.range.start }],
            };
        }
        const [first, ...restEntries] = document.entries;
        const expectedHeader = FORMAT_HEADER[this.kind];
        const parsedHeader = first?.key === 'format' && first.value.kind === 'scalar'
            ? parseFormatHeader(first.value.value)
            : undefined;
        if (!parsedHeader || parsedHeader.kind !== this.kind) {
            return {
                ok: false,
                diagnostics: [{
                    code: DiagnosticCode.FORMAT_HEADER_INVALID,
                    severity: 'error',
                    message: first?.key === 'format'
                        ? `Expected format: ${expectedHeader}`
                        : `The first key must be format: ${expectedHeader}`,
                    offset: first ? first.keyRange.start : 0,
                }],
            };
        }

        // Optional `version: 1` top-level metadata key.
        const entries: YEntry[] = [];
        for (const entry of restEntries) {
            if (entry.key === 'version') {
                if (entry.value.kind !== 'scalar' || entry.value.value !== 1) {
                    return {
                        ok: false,
                        diagnostics: [{
                            code: DiagnosticCode.FORMAT_HEADER_INVALID,
                            severity: 'error',
                            message: 'Unsupported format version (expected version: 1)',
                            offset: entry.value.range.start,
                        }],
                    };
                }
                continue;
            }
            entries.push(entry);
        }

        let rootEntry: YEntry | null = null;
        const nodeEntries: YEntry[] = [];
        let typesEntry: YEntry | undefined;
        let objectsEntry: YEntry | undefined;
        for (const entry of entries) {
            if (entry.key === '.') rootEntry = entry;
            else if (entry.key === '$types') typesEntry = entry;
            else if (entry.key === '$objects') objectsEntry = entry;
            else nodeEntries.push(entry);
        }

        this.readTypes(typesEntry);
        this.readAssetUuids(entries);
        this.collectReservedExplicitFileIds(rootEntry ? [rootEntry, ...nodeEntries] : nodeEntries);
        entries.forEach((entry, index) => {
            this.previousKeys.set(entry.key, index ? entries[index - 1].key : null);
            this.positions.set(entry.key, index);
        });
        this.blockEntries = rootEntry ? [rootEntry, ...nodeEntries] : nodeEntries;
        this.buildTree(rootEntry, nodeEntries);
        if (this.hasErrors()) return { ok: false, diagnostics: this.diagnostics };
        const tail = this.createTailShells(objectsEntry);
        this.createComponentShells();
        if (this.hasErrors()) return { ok: false, diagnostics: this.diagnostics };
        this.where = undefined;
        this.fillHead();
        for (const record of this.order) this.fillNode(record);
        for (const record of this.virtuals.values()) {
            if (!record.instance) record.components.forEach(component => this.fillComponent(record, component));
        }
        tail.forEach(({ key, entry, live }) => {
            this.where = { object: key };
            this.fillTail(entry, live);
        });
        this.where = undefined;
        this.extractAllTargets(tail.map(({ live }) => live));
        if (this.instanceRecords.length) this.finishInstances();
        this.reportDuplicateFileIds();
        if (this.hasErrors()) return { ok: false, diagnostics: this.diagnostics };
        if (this.kept.length) {
            for (const entry of this.kept) {
                const anchor = typeof entry.block === 'string' ? this.keptAnchor(entry.block) : undefined;
                if (anchor) entry.anchor = anchor;
                const underAnchor = typeof entry.under === 'string' ? this.keptAnchor(entry.under) : undefined;
                if (underAnchor) entry.underAnchor = underAnchor;
            }
            const live = this.root.live;
            const extras = isLive(live.__editorExtras__) ? live.__editorExtras__ : (live.__editorExtras__ = {});
            const tscene = isLive(extras[TEXT_EXTRAS_KEY])
                ? (extras[TEXT_EXTRAS_KEY] as Live)
                : (extras[TEXT_EXTRAS_KEY] = { version: 1 });
            tscene.unresolved = this.kept as unknown as LiveValue;
        }
        const { objects, ranges, indexOf } = this.flatten();
        if (this.hasErrors()) return { ok: false, diagnostics: this.diagnostics };
        for (const [name, offset] of this.unregisteredTypes) {
            this.warn(DiagnosticCode.TYPE_UNKNOWN, `Unused $types entry ${name} refers to unregistered class id ${this.types.get(name)}`, offset);
        }
        return {
            ok: true,
            objects,
            diagnostics: this.diagnostics,
            unresolvedTypes: [...this.unresolvedTypes],
            unknownFields: [...this.unknownFieldsMap.values()],
            ranges,
            blocks: this.blockInfos(indexOf),
            raw: this.raw,
        };
    }

    private hasErrors() {
        return this.diagnostics.some(d => d.severity === 'error');
    }

    private readTypes(entry: YEntry | undefined) {
        if (!entry) return;
        if (entry.value.kind !== 'map') {
            this.error(DiagnosticCode.STRUCTURE, '$types must map type names to class ids', entry.value.range.start);
            return;
        }
        for (const item of entry.value.entries) {
            if (item.value.kind !== 'scalar' || typeof item.value.value !== 'string') {
                this.error(DiagnosticCode.STRUCTURE, '$types values must be class id strings', item.value.range.start);
                continue;
            }
            const name = item.key;
            const cid = item.value.value;
            const builtin = this.defaults.byShort.get(name) ?? this.defaults.classes.get(name)?.cid;
            if (builtin && cid !== builtin) {
                this.error(DiagnosticCode.TYPE_UNKNOWN, `$types cannot override built-in type ${name} (${builtin})`, item.keyRange.start);
                continue;
            }
            // Registered IDs survive @ccclass renames. A standalone codec may not have a registry.
            if (!this.options.typeName || this.defaults.classes.has(cid) || this.options.typeName(cid) !== undefined) {
                this.types.set(name, cid);
                continue;
            }
            const resolved = !this.options.rosterOpen ? this.options.typeCid?.(name) : undefined;
            if (resolved && resolved !== 'ambiguous' && resolved !== cid && !this.defaults.classes.has(resolved)) {
                this.types.set(name, resolved);
                this.warn(DiagnosticCode.TYPE_UNKNOWN, `$types entry ${name} refers to unregistered class id ${cid}, using ${resolved}`, item.value.range.start);
            } else {
                // Keep unused entries intact for surgical edits. Reject them on first use.
                this.types.set(name, cid);
                this.unregisteredTypes.set(name, item.value.range.start);
            }
        }
    }

    private readAssetUuids(entries: YEntry[]) {
        const visit = (value: YValue) => {
            if (value.kind === 'scalar') {
                if (typeof value.value !== 'string' || !value.value.startsWith('db://')) return;
                const { path, fragment } = splitAssetFragment(value.value);
                if (fragment === undefined) return;
                const uuid = fragmentUuid(path, fragment);
                if (uuid === undefined) {
                    this.error(DiagnosticCode.STRUCTURE, `${value.value} does not end with a valid #<uuid>`, value.range.start);
                    return;
                }
                const known = this.assets.get(path);
                if (known === undefined) this.assets.set(path, uuid);
                else if (known !== uuid) this.warn(DiagnosticCode.UUID_STALE, `${path} carries two UUIDs; the first one applies`, value.range.start);
                return;
            }
            if (value.kind === 'seq') {
                value.items.forEach(visit);
                return;
            }
            for (const entry of value.entries) if (entry.key !== '$raw') visit(entry.value);
        };
        for (const entry of entries) if (entry.key !== '$types') visit(entry.value);
    }

    private buildTree(rootEntry: YEntry | null, entries: YEntry[]) {
        const rootMap = rootEntry ? this.blockMap(rootEntry) : EMPTY_MAP;
        this.root = {
            address: '.',
            segments: [],
            entry: rootEntry,
            map: rootMap ?? EMPTY_MAP,
            parent: null,
            children: [],
            live: { __type__: ROOT_TYPE[this.kind] },
            components: [],
            layer: DEFAULT_LAYER,
        };
        this.nodes.set('.', this.root);
        const records: NodeRecord[] = [];
        const twinMounted = new Map<string, NodeRecord>();
        for (const entry of entries) {
            let address: string;
            let operation: string | null;
            try {
                ({ address, operation } = parseOperationAddress(entry.key));
            } catch (error) {
                if (error instanceof AddressSyntaxError) {
                    this.error(DiagnosticCode.ADDRESS_SYNTAX, `Invalid block address (${error.code}): ${error.message}`, entry.keyRange.start);
                    continue;
                }
                throw error;
            }
            if (operation === '-') {
                this.error(DiagnosticCode.STRUCTURE, '- is only valid as -Components inside a block', entry.keyRange.start);
                continue;
            }
            const existing = this.nodes.get(address);
            const isMount = operation === '+';
            if (existing && (existing.mounted === isMount || twinMounted.has(address))) {
                this.error(DiagnosticCode.DUPLICATE_KEY, `Block ${address} is defined twice`, entry.keyRange.start);
                continue;
            }
            const map = this.blockMap(entry);
            if (!map) continue;
            const record: NodeRecord = {
                address,
                segments: decodeAddress(address),
                entry,
                map,
                parent: null,
                children: [],
                live: { __type__: 'cc.Node' },
                components: [],
                layer: DEFAULT_LAYER,
                mounted: isMount,
            };
            if (isMount) this.sourceMountAddresses.add(address);
            else this.sourceBlockAddresses.add(address);
            if (existing) {
                if (existing.mounted) {
                    twinMounted.set(address, existing);
                    this.nodes.set(address, record);
                } else {
                    twinMounted.set(address, record);
                }
            } else {
                this.nodes.set(address, record);
            }
            records.push(record);
        }

        const sortedRecords = [...records].sort((a, b) =>
            (a.segments.length - b.segments.length) || ((a.mounted ? 1 : 0) - (b.mounted ? 1 : 0)),
        );
        const droppedTwins = new Set<NodeRecord>();
        for (const record of sortedRecords) {
            if (droppedTwins.has(record)) continue;
            if (record.mounted) {
                if (!this.shiftMountedTwin(record, sortedRecords, twinMounted, droppedTwins)) continue;
            }
            if (record.map.entries.some(e => e.key === 'instance')) this.createVirtualTree(record);
        }
        const droppedMountedPrefixes: AddressSegment[][] = [];
        const purgeInstanceVirtuals = (record: NodeRecord) => {
            if (!record.instance) return;
            for (const [addr, v] of [...this.virtuals.entries()]) {
                if (v === record || v.virtual?.owner === record) this.virtuals.delete(addr);
            }
            for (const [addr, v] of [...this.aliases.entries()]) {
                if (v === record || v.virtual?.owner === record) this.aliases.delete(addr);
            }
            const idx = this.instanceRecords.indexOf(record);
            if (idx >= 0) this.instanceRecords.splice(idx, 1);
        };
        const dropFailedMounted = (record: NodeRecord) => {
            droppedMountedPrefixes.push(record.segments);
            if (this.nodes.get(record.address) === record) this.nodes.delete(record.address);
            if (twinMounted.get(record.address) === record) twinMounted.delete(record.address);
            purgeInstanceVirtuals(record);
        };
        for (const record of sortedRecords) {
            if (droppedTwins.has(record)) continue;
            const parentAddress = record.segments.length === 1 ? '.' : encodeAddress(record.segments.slice(0, -1));
            const keptAncestor = this.keptBlocks.find(
                ({ segments }) => segments.length < record.segments.length && segments.every((segment, i) => sameSegment(segment, record.segments[i])),
            );
            if (keptAncestor) {
                this.keepBlock(record, keptAncestor.key, true);
                purgeInstanceVirtuals(record);
                continue;
            }
            if (droppedMountedPrefixes.some(
                segments => segments.length < record.segments.length && segments.every((segment, i) => sameSegment(segment, record.segments[i])),
            )) {
                this.nodes.delete(record.address);
                purgeInstanceVirtuals(record);
                continue;
            }
            const virtual = this.virtuals.get(record.address);
            if (virtual && !record.instance) {
                if (record.mounted) {
                    const message = `+${record.address} is already a node of the instance`;
                    if (this.tolerantOverrides) {
                        this.warn(DiagnosticCode.MOUNT_CONFLICT, message, record.entry!.keyRange.start);
                        if (this.keeping) {
                            this.keepBlock(record, virtual.virtual!.owner.entry!.key);
                            purgeInstanceVirtuals(record);
                        } else {
                            dropFailedMounted(record);
                        }
                    } else {
                        this.error(DiagnosticCode.MOUNT_CONFLICT, message, record.entry!.keyRange.start);
                        dropFailedMounted(record);
                    }
                    continue;
                }
                const resolvedTarget = this.checkExplicitId(record, virtual);
                if (resolvedTarget) this.mergeOverrideBlock(record, resolvedTarget);
                else if (this.keeping) this.keepBlock(record, virtual.virtual!.owner.entry!.key);
                else this.nodes.delete(record.address);
                continue;
            }
            const directParent = this.nodes.get(parentAddress) ?? this.virtuals.get(parentAddress);
            const aliasParent = !directParent ? this.aliases.get(parentAddress) : undefined;
            const parent = directParent ?? aliasParent;
            const parentFromAlias = Boolean(aliasParent);
            if (!parent) {
                const owner = record.mounted
                    ? this.instanceOwnerOf(parentAddress, true)
                    : (!record.instance ? this.instanceOwnerOf(record.address, true) : undefined);
                if (owner && record.mounted) {
                    const parentSegments = record.segments.slice(0, -1);
                    const parentChain = this.explicitIdChain(record.map, 'parentId');
                    if (parentChain === null) {
                        this.error(DiagnosticCode.STRUCTURE, `parentId of ${record.address} must be a fileId or a list of fileIds`, record.entry!.keyRange.start);
                        dropFailedMounted(record);
                        continue;
                    }
                    let resolvedParent: NodeRecord | undefined;
                    let unpackedParentChain: string[] | undefined;
                    if (parentChain) {
                        const scopePrefix = parentChain.length === 1
                            ? this.deepestVirtualPrefix(parentSegments, owner)?.node.virtual!.chain.slice(0, -1)
                            : undefined;
                        const hits = this.findNodesByChain(owner, parentChain, scopePrefix);
                        if (hits.length === 1) {
                            if (this.checkNodeDualHitConflict(`+${record.address}`, 'parentId', owner, parentChain, hits[0], record.entry!.keyRange.start)) {
                                if (this.keeping) {
                                    this.keepBlock(record, (owner.virtual?.owner ?? owner).entry?.key ?? '.');
                                    purgeInstanceVirtuals(record);
                                } else {
                                    dropFailedMounted(record);
                                }
                                continue;
                            }
                            resolvedParent = hits[0];
                        }
                        else if (hits.length === 0) {
                            const unpacked = this.resolveUnpackedNodeChain(owner, parentChain);
                            if (unpacked?.kind === 'conflict') {
                                this.reportUnpackedConflict(`+${record.address}`, 'parentId', parentChain, 'nodes', unpacked.candidates.map(c => c.address), record.entry!.keyRange.start);
                                if (this.keeping) {
                                    this.keepBlock(record, (owner.virtual?.owner ?? owner).entry?.key ?? '.');
                                    purgeInstanceVirtuals(record);
                                } else {
                                    dropFailedMounted(record);
                                }
                                continue;
                            }
                            if (unpacked?.kind === 'hit') {
                                resolvedParent = unpacked.node;
                                unpackedParentChain = unpacked.foldedChain;
                            }
                        }
                    } else {
                        resolvedParent = this.resolveStaleVirtualAddress(parentSegments, owner)?.target;
                    }
                    if (resolvedParent) {
                        const oldAddress = record.address;
                        const lastSeg = record.segments[record.segments.length - 1];
                        const newSegments = [...resolvedParent.segments, lastSeg];
                        const newAddress = encodeAddress(newSegments);
                        if (unpackedParentChain) {
                            const parentIdEntry = record.map.entries.find(e => e.key === 'parentId')!;
                            const safeFix = !this.sourceMountAddresses.has(newAddress)
                                && !this.nodes.has(newAddress)
                                && !this.virtuals.has(newAddress)
                                && !this.claimedRenameTargets.has(`+${newAddress}`);
                            if (safeFix) this.claimedRenameTargets.add(`+${newAddress}`);
                            const fix: TextEdit[] = safeFix
                                ? [...this.renameBlockKey(record.entry!, `+${newAddress}`), this.replaceIdEntry(parentIdEntry, unpackedParentChain)]
                                : [this.replaceIdEntry(parentIdEntry, unpackedParentChain)];
                            this.warn(
                                DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                                `+${oldAddress} is mounted under an unpacked prefab node now at ${resolvedParent.address}; parentId ${parentChain!.join('/')} folded to ${unpackedParentChain.join('/')}`,
                                record.entry!.keyRange.start,
                                { fix },
                            );
                            const actualSegments = safeFix
                                ? newSegments
                                : this.allocateFreeMountedSegments(resolvedParent.segments, lastSeg, record);
                            this.rekeyRecordAddress(record, oldAddress, actualSegments, !safeFix);
                        } else {
                            this.warn(
                                DiagnosticCode.OVERRIDE_PATH_STALE,
                                `${oldAddress} is mounted under a node renamed in the source prefab; it is ${newAddress}`,
                                record.entry!.keyRange.start,
                                { fix: this.renameBlockKey(record.entry!, `+${newAddress}`) },
                            );
                            this.rekeyRecordAddress(record, oldAddress, newSegments);
                        }
                        record.parent = resolvedParent;
                        resolvedParent.children.push(record);
                        continue;
                    }
                    this.reportOverrideError(
                        parentChain ? DiagnosticCode.OVERRIDE_TARGET_MISSING : DiagnosticCode.PARENT_BLOCK_MISSING,
                        parentChain
                            ? `parentId ${parentChain.join('/')} of mounted node ${record.address} no longer exists in the source prefab`
                            : `The parent block ${parentAddress} of ${record.address} is not defined`,
                        record.entry!.keyRange.start,
                    );
                    if (this.keeping) {
                        this.keepBlock(record, (owner.virtual?.owner ?? owner).entry?.key ?? '.');
                        purgeInstanceVirtuals(record);
                    } else {
                        dropFailedMounted(record);
                    }
                    continue;
                }
                if (owner && !record.mounted) {
                    const target = this.resolveStaleBlock(record, owner, parentAddress, false);
                    if (target) this.mergeOverrideBlock(record, target);
                    else if (this.keeping) this.keepBlock(record, (owner.virtual?.owner ?? owner).entry?.key ?? '.');
                    else this.nodes.delete(record.address);
                    continue;
                }
                this.error(DiagnosticCode.PARENT_BLOCK_MISSING, `The parent block ${parentAddress} of ${record.address} is not defined`, record.entry!.keyRange.start);
                if (record.mounted) dropFailedMounted(record);
                else {
                    this.nodes.delete(record.address);
                    purgeInstanceVirtuals(record);
                }
                continue;
            }
            const insideInstance = !!parent.virtual || !!parent.instance;
            if (record.mounted && !insideInstance) {
                this.error(DiagnosticCode.STRUCTURE, `+${record.address} must be inside a prefab instance`, record.entry!.keyRange.start);
                dropFailedMounted(record);
                continue;
            }
            if (record.mounted && parent.virtual) {
                const parentChain = this.explicitIdChain(record.map, 'parentId');
                if (parentChain === null) {
                    this.error(DiagnosticCode.STRUCTURE, `parentId of ${record.address} must be a fileId or a list of fileIds`, record.entry!.keyRange.start);
                    dropFailedMounted(record);
                    continue;
                }
                const parentScope = parentChain?.length === 1 ? parent.virtual.chain.slice(0, -1) : undefined;
                if (parentChain && this.sameIdChain(parent.virtual.chain, parentChain, parentScope)) {
                    if (this.checkNodeDualHitConflict(`+${record.address}`, 'parentId', parent.virtual.owner, parentChain, parent, record.entry!.keyRange.start)) {
                        if (this.keeping) {
                            this.keepBlock(record, parent.virtual.owner.entry?.key ?? '.');
                            purgeInstanceVirtuals(record);
                        } else {
                            dropFailedMounted(record);
                        }
                        continue;
                    }
                }
                if (parentChain && !this.sameIdChain(parent.virtual.chain, parentChain, parentScope)) {
                    const owner = parent.virtual.owner;
                    const others = this.findNodesByChain(owner, parentChain, parentScope);
                    let parentUnpackedInPlace = false;
                    if (others.length) {
                        const message = `+${record.address} names ${parent.address} by path but parentId ${parentChain.join('/')} names ${others.map(o => o.address).join(', ')}`;
                        const extra = { candidates: [parent.address, ...others.map(o => o.address)] };
                        if (this.tolerantOverrides && others.length === 1) {
                            this.warn(DiagnosticCode.OVERRIDE_TARGET_CONFLICT, message, record.entry!.keyRange.start, extra);
                            const resolvedParent = others[0];
                            const actualSegments = this.allocateFreeMountedSegments(resolvedParent.segments, record.segments[record.segments.length - 1], record);
                            this.rekeyRecordAddress(record, record.address, actualSegments, true);
                            record.parent = resolvedParent;
                            resolvedParent.children.push(record);
                            continue;
                        }
                        this.error(DiagnosticCode.OVERRIDE_TARGET_CONFLICT, message, record.entry!.keyRange.start, extra);
                    } else {
                        const unpacked = this.resolveUnpackedNodeChain(owner, parentChain);
                        if (unpacked?.kind === 'conflict') {
                            this.reportUnpackedConflict(`+${record.address}`, 'parentId', parentChain, 'nodes', unpacked.candidates.map(c => c.address), record.entry!.keyRange.start);
                        } else if (unpacked?.kind === 'hit') {
                            const parentIdEntry = record.map.entries.find(e => e.key === 'parentId')!;
                            const resolvedParent = unpacked.node;
                            if (resolvedParent === parent) {
                                this.warn(
                                    DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                                    `+${record.address} is mounted under an unpacked prefab node; parentId ${parentChain.join('/')} folded to ${unpacked.foldedChain.join('/')}`,
                                    parentIdEntry.value.range.start,
                                    { fix: [this.replaceIdEntry(parentIdEntry, unpacked.foldedChain)] },
                                );
                                // Fall through to normal parent attachment (including parentFromAlias rekey below).
                                parentUnpackedInPlace = true;
                            } else {
                                const lastSeg = record.segments[record.segments.length - 1];
                                const newSegments = [...resolvedParent.segments, lastSeg];
                                const newAddress = encodeAddress(newSegments);
                                const safeFix = !this.sourceMountAddresses.has(newAddress)
                                    && !this.nodes.has(newAddress)
                                    && !this.virtuals.has(newAddress)
                                    && !this.claimedRenameTargets.has(`+${newAddress}`);
                                if (safeFix) this.claimedRenameTargets.add(`+${newAddress}`);
                                const fix: TextEdit[] = safeFix
                                    ? [...this.renameBlockKey(record.entry!, `+${newAddress}`), this.replaceIdEntry(parentIdEntry, unpacked.foldedChain)]
                                    : [this.replaceIdEntry(parentIdEntry, unpacked.foldedChain)];
                                this.warn(
                                    DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                                    `+${record.address} is mounted under an unpacked prefab node now at ${resolvedParent.address}; parentId ${parentChain.join('/')} folded to ${unpacked.foldedChain.join('/')}`,
                                    record.entry!.keyRange.start,
                                    { candidates: [parent.address, resolvedParent.address], fix },
                                );
                                const actualSegments = safeFix
                                    ? newSegments
                                    : this.allocateFreeMountedSegments(resolvedParent.segments, lastSeg, record);
                                this.rekeyRecordAddress(record, record.address, actualSegments, !safeFix);
                                record.parent = resolvedParent;
                                resolvedParent.children.push(record);
                                continue;
                            }
                        } else {
                            this.reportOverrideError(
                                DiagnosticCode.OVERRIDE_TARGET_MISSING,
                                `parentId ${parentChain.join('/')} of mounted node ${record.address} no longer exists in the source prefab (a different node now occupies ${parent.address})`,
                                record.entry!.keyRange.start,
                            );
                        }
                    }
                    if (!parentUnpackedInPlace) {
                        if (this.keeping) {
                            this.keepBlock(record, owner.entry?.key ?? '.');
                            purgeInstanceVirtuals(record);
                        } else {
                            dropFailedMounted(record);
                        }
                        continue;
                    }
                }
            }
            if (!record.mounted && insideInstance) {
                const target = this.resolveStaleBlock(record, parent, parentAddress, parentFromAlias);
                if (target) this.mergeOverrideBlock(record, target);
                else if (this.keeping) this.keepBlock(record, (parent.virtual?.owner ?? parent).entry?.key ?? '.');
                else this.nodes.delete(record.address);
                continue;
            }
            if (parentFromAlias && parent.address !== parentAddress) {
                const oldAddress = record.address;
                const lastSeg = record.segments[record.segments.length - 1];
                const newSegments = [...parent.segments, lastSeg];
                const newAddress = encodeAddress(newSegments);
                const fromConflict = this.isConflictRekeyed(parent);
                if (!fromConflict) {
                    const prefix = record.mounted ? '+' : '';
                    this.warn(
                        DiagnosticCode.OVERRIDE_PATH_STALE,
                        `${oldAddress} is under a node renamed in the source prefab; it is ${newAddress}`,
                        record.entry!.keyRange.start,
                        { fix: this.renameBlockKey(record.entry!, `${prefix}${newAddress}`) },
                    );
                }
                this.rekeyRecordAddress(record, oldAddress, newSegments, fromConflict);
            }
            record.parent = parent;
            parent.children.push(record);
        }

        // Sticky `~n` and semantic tags (`Item~2`, `Item~potion`) persist across deletions without forced sequential renumbering.
        const visit = (record: NodeRecord) => {
            if (!record.virtual || record.instance) this.order.push(record);
            record.children.forEach(visit);
        };
        visit(this.root);
    }

    private shiftMountedTwin(
        record: NodeRecord,
        sortedRecords: NodeRecord[],
        twinMounted: Map<string, NodeRecord>,
        droppedTwins: Set<NodeRecord>,
    ): boolean {
        const isTwinEntry = twinMounted.get(record.address) === record;
        const hasVirtual = this.virtuals.has(record.address);
        if (!hasVirtual && !isTwinEntry) return true;
        if (!hasVirtual) {
            this.error(DiagnosticCode.DUPLICATE_KEY, `Block ${record.address} is defined twice`, record.entry!.keyRange.start);
            twinMounted.delete(record.address);
            droppedTwins.add(record);
            return false;
        }
        const last = record.segments[record.segments.length - 1];
        if (!last || last.tag !== undefined) {
            return true;
        }
        const oldAddr = record.address;
        const oldSegs = record.segments;
        const oldLen = oldSegs.length;
        let n = Math.max(2, last.occurrence + 1);
        let candidateSegs: AddressSegment[];
        let candidateAddr: string;
        for (; ; n++) {
            candidateSegs = [...oldSegs.slice(0, -1), { name: last.name, occurrence: n }];
            candidateAddr = encodeAddress(candidateSegs);
            if (
                !this.nodes.has(candidateAddr)
                && !this.virtuals.has(candidateAddr)
                && !this.aliases.has(candidateAddr)
                && !twinMounted.has(candidateAddr)
            ) {
                break;
            }
        }
        record.idSegment = last;
        const isInstanceTwin = record.map.entries.some(e => e.key === 'instance');
        const move = (r: NodeRecord, segs: AddressSegment[]) => {
            const prev = r.address;
            const next = encodeAddress(segs);
            if (this.nodes.get(prev) === r) this.nodes.delete(prev);
            if (twinMounted.get(prev) === r) twinMounted.delete(prev);
            r.segments = segs;
            r.address = next;
            this.nodes.set(next, r);
            if (!this.virtuals.has(prev) && !this.nodes.has(prev)) this.aliases.set(prev, r);
        };
        move(record, candidateSegs);
        const movedOld = new Set<string>([oldAddr]);
        for (const r of sortedRecords) {
            if (r === record || droppedTwins.has(r) || r.segments.length <= oldLen) continue;
            if (!oldSegs.every((seg, i) => sameSegment(seg, r.segments[i]))) continue;
            const parentOldAddr = encodeAddress(r.segments.slice(0, -1));
            const anchor = r.mounted ? parentOldAddr : r.address;
            if (this.virtuals.has(anchor)) continue;
            if (isInstanceTwin || movedOld.has(parentOldAddr)) {
                const prevAddr = r.address;
                move(r, [...candidateSegs, ...r.segments.slice(oldLen)]);
                movedOld.add(prevAddr);
            }
        }
        this.warn(
            DiagnosticCode.OVERRIDE_PATH_STALE,
            `+${oldAddr} collides with source-prefab node ${oldAddr}; mounted node placed at +${candidateAddr}`,
            record.entry!.keyRange.start,
        );
        return true;
    }

    private createVirtualTree(record: NodeRecord) {
        const instanceEntry = record.map.entries.find(e => e.key === 'instance')!;
        const asset = this.decodeValue(instanceEntry.value, { object: 'cc.Prefab' });
        const isAssetRef = isLive(asset) && (typeof asset.__uuid__ === 'string' || typeof asset.__path__ === 'string');
        if (!isAssetRef) {
            this.error(DiagnosticCode.STRUCTURE, 'instance must name a prefab asset', instanceEntry.value.range.start);
            return;
        }
        const displayKey = typeof asset.__path__ === 'string' ? asset.__path__ : String(asset.__uuid__);
        if (!this.options.prefabLoader) {
            this.lenient(DiagnosticCode.PREFAB_UNEXPANDED, `The source prefab ${displayKey} cannot be read here`, instanceEntry.value.range.start);
            this.keepPlaceholder(record);
            return;
        }
        const key = sourceKeyOf(asset, this.options.prefabLoader);
        if (!key) {
            this.lenient(DiagnosticCode.PREFAB_UNEXPANDED, `The source prefab ${displayKey} is not available`, instanceEntry.value.range.start);
            this.keepPlaceholder(record);
            return;
        }
        this.expander ??= new PrefabExpander(this.options.prefabLoader, this.kind === 'prefab' ? this.options.sceneUuid : undefined);
        const issueCount = this.expander.issues.length;
        const source = this.expander.asset(key, carriedUuid(asset as LiveValue));
        if (!source) {
            const lastIssue = this.expander.issues[this.expander.issues.length - 1];
            if (this.expander.issues.length > issueCount && lastIssue?.code === DiagnosticCode.STRUCTURE) {
                this.error(DiagnosticCode.STRUCTURE, lastIssue.message, instanceEntry.value.range.start);
            } else {
                this.lenient(DiagnosticCode.PREFAB_UNEXPANDED, `The source prefab ${displayKey} is not available`, instanceEntry.value.range.start);
            }
            this.keepPlaceholder(record);
            return;
        }
        // Mounted twin shifting runs in the pre-pass before createVirtualTree; this guard remains as safety fallback for tagged twins.
        if (record.mounted && this.virtuals.has(record.address)) return;
        const sourceInfo = deref(source.root._prefab);
        const prefabInstance: Live = { __type__: 'cc.PrefabInstance', fileId: '' };
        const info: Live = {
            __type__: 'cc.PrefabInfo',
            root: new Ref(record.live),
            asset: asset as LiveValue,
            fileId: typeof sourceInfo?.fileId === 'string' ? sourceInfo.fileId : '',
            instance: new Ref(prefabInstance),
        };
        record.instance = {
            byFileId: new Map(),
            byInstanceFileId: new Map(),
            info,
            prefabInstance,
            targets: new Map(),
            mountedChildren: new Map(),
            mountedComponents: new Map(),
        };
        const index = (fileId: string, entry: NodeRecord | { record: NodeRecord; component: InheritedComponent }) => {
            const list = record.instance!.byFileId.get(fileId) ?? [];
            list.push(entry);
            record.instance!.byFileId.set(fileId, list);
        };
        const indexInstance = (fileId: string, entry: NodeRecord) => {
            const list = record.instance!.byInstanceFileId.get(fileId) ?? [];
            list.push(entry);
            record.instance!.byInstanceFileId.set(fileId, list);
        };
        // A dependency may have been compiled tolerantly or loaded from JSON. Check its
        // expanded target map here as well, before an ambiguous id can redirect an override.
        const scopeOwners = new Map<string, string>();
        const checkSourceId = (chain: string[], owner: string) => {
            if (!chain.every(Boolean)) return; // Older prefabs may omit fileIds.
            const key = JSON.stringify(chain);
            const previous = scopeOwners.get(key);
            if (previous === undefined) scopeOwners.set(key, owner);
            else this.reportOverrideError(
                DiagnosticCode.FILE_ID_DUPLICATE,
                `Duplicate fileId ${chain.join('/')} in ${displayKey} is shared by ${previous} and ${owner}`,
                instanceEntry.value.range.start,
                { candidates: [previous, owner] },
            );
        };
        this.instanceRecords.push(record);
        const walk = (
            node: LiveObject,
            target: NodeRecord,
            chainPrefix: string[],
            isRoot: boolean,
            sourceUuid: string,
            sourceSegments: AddressSegment[],
        ) => {
            let prefix = chainPrefix;
            const nodeInfo = deref(node._prefab);
            const nested = deref(nodeInfo?.instance);
            if (!isRoot && nested && typeof nested.fileId === 'string') {
                if (nested.fileId) indexInstance(nested.fileId, target);
                prefix = [...prefix, nested.fileId];
                checkSourceId(prefix, `${target.address} $instance`);
                const nestedKey = sourceKeyOf(nodeInfo?.asset, this.options.prefabLoader!);
                sourceUuid = nestedKey ? sourceUuidOf(nestedKey, this.options.prefabLoader!, nodeInfo?.asset) : '';
                sourceSegments = [];
            }
            const compList = liveComponents(node);
            const compKeys = assignStickyComponentKeys(
                compList,
                comp => this.typeNameOf(String(comp.__type__)),
                comp => readStickyTag(comp),
            );
            const nodeFileId = typeof nodeInfo?.fileId === 'string' ? nodeInfo.fileId : '';
            target.effectiveFileId = nodeFileId || undefined;
            target.virtual = {
                sourceUuid,
                sourceSegments,
                resolved: new Map(),
                removed: new Set(),
                source: node,
                owner: record,
                chain: [...prefix, nodeFileId],
                components: compList.map((component, idx) => {
                    const fileId = deref(component.__prefab)?.fileId;
                    return {
                        key: compKeys[idx],
                        type: String(component.__type__),
                        source: component,
                        chain: [...prefix, typeof fileId === 'string' ? fileId : ''],
                    };
                }),
            };
            const children = liveChildren(node);
            const childSegs = assignStickyNodeSegments(
                children,
                child => String(child._name ?? ''),
                child => readStickyTag(child),
            );
            children.forEach((child, idx) => {
                const seg = childSegs[idx];
                const segments = [...target.segments, seg];
                const address = encodeAddress(segments);
                const childRecord: NodeRecord = {
                    address,
                    segments,
                    entry: null,
                    map: EMPTY_MAP,
                    parent: target,
                    children: [],
                    live: {},
                    components: [],
                    layer: typeof child._layer === 'number' ? child._layer : DEFAULT_LAYER,
                };
                this.virtuals.set(address, childRecord);
                target.children.push(childRecord);
                walk(child, childRecord, prefix, false, sourceUuid, [...sourceSegments, seg]);
            });
            checkSourceId(target.virtual.chain, target.address);
            index(target.virtual.chain[target.virtual.chain.length - 1], target);
            for (const component of target.virtual.components) {
                checkSourceId(component.chain, `${target.address} ${component.key}`);
                index(component.chain[component.chain.length - 1], { record: target, component });
            }
        };
        this.virtuals.set(record.address, record);
        walk(source.root, record, [], true, sourceUuidOf(source.uuid, this.options.prefabLoader, asset as LiveValue), []);
        record.layer = typeof source.root._layer === 'number' ? source.root._layer : DEFAULT_LAYER;
    }

    private get keeping(): boolean {
        return this.options.unresolved === 'keep';
    }

    private get tolerantOverrides(): boolean {
        return Boolean(this.options.tolerantOverrides);
    }

    private reportOverrideError(code: DiagnosticCode, message: string, offset: number | null, extra: DiagnosticExtra = {}) {
        if (this.tolerantOverrides) {
            if (this.keeping && code === DiagnosticCode.REF_BROKEN) this.failures++;
            this.warn(code, message, offset, extra);
        } else {
            this.error(code, message, offset, extra);
        }
    }

    private lenient(code: DiagnosticCode, message: string, offset: number | null, extra: DiagnosticExtra = {}) {
        if (this.keeping) {
            this.failures++;
            this.warn(code, `${message}; kept unresolved`, offset, extra);
        } else {
            this.error(code, message, offset, extra);
        }
    }

    private keepBlock(record: NodeRecord, under: string, cascade = record.mounted) {
        const entry = record.entry!;
        this.kept.push({
            block: entry.key,
            after: this.previousKeys.get(entry.key) ?? null,
            value: keptValue(entry.value),
            under,
            index: this.positions.get(entry.key),
        });
        if (cascade) this.keptBlocks.push({ segments: record.segments, key: entry.key });
        this.nodes.delete(record.address);
    }

    private keepPlaceholder(record: NodeRecord) {
        if (!this.keeping) return;
        const entry = record.entry!;
        this.kept.push({
            block: entry.key,
            after: this.previousKeys.get(entry.key) ?? null,
            value: keptValue(entry.value),
            placeholder: true,
            index: this.positions.get(entry.key),
        });
        this.keptBlocks.push({ segments: record.segments, key: entry.key });
        record.map = { ...EMPTY_MAP, range: record.map.range };
    }

    private keptAnchor(key: string): KeptAnchor | undefined {
        const mounted = key.startsWith('+');
        let segments: AddressSegment[];
        try {
            segments = key === '.' ? [] : decodeAddress(mounted ? key.slice(1) : key);
        } catch {
            return undefined;
        }
        for (let i = segments.length; i > 0; i--) {
            const record = this.nodes.get(encodeAddress(segments.slice(0, i)));
            if (!record || (record.virtual && !record.instance)) continue;
            const id = typeof record.live._id === 'string' && record.live._id ? record.live._id : undefined;
            const info = deref(record.live._prefab);
            const fileId = this.kind === 'prefab' ? (deref(info?.instance)?.fileId ?? info?.fileId) : undefined;
            if (id === undefined && typeof fileId !== 'string') continue;
            return {
                ...(id !== undefined ? { id } : {}),
                ...(typeof fileId === 'string' && fileId ? { fileId } : {}),
                rest: i === segments.length ? '' : encodeAddress(segments.slice(i)),
                ...(mounted ? { mounted: true as const } : {}),
            };
        }
        return undefined;
    }

    private keepEntry(where: Omit<KeptEntry, 'after' | 'value'>, container: YMap, entry: YEntry) {
        const index = container.entries.indexOf(entry);
        this.kept.push({
            ...where,
            key: entry.key,
            after: index > 0 ? container.entries[index - 1].key : null,
            value: keptValue(entry.value),
        });
    }

    private mergeOverrideBlock(record: NodeRecord, target: NodeRecord) {
        if (target.map !== EMPTY_MAP) {
            this.error(DiagnosticCode.DUPLICATE_KEY, `${record.address} and another block both act on ${target.address}`, record.entry!.keyRange.start);
            return;
        }
        target.entry = record.entry;
        target.map = record.map;
        this.nodes.delete(record.address);
        if (record.address !== target.address) this.aliases.set(record.address, target);
    }

    private explicitIdChain(map: YMap, key: 'id' | 'parentId' = 'id'): string[] | null | undefined {
        const entry = map.entries.find(e => e.key === key);
        if (!entry) return undefined;
        return this.refIdChain(entry.value);
    }

    private sameIdChain(actual: readonly string[], wanted: readonly string[], scopePrefix?: readonly string[]): boolean {
        if (wanted.length > 1) {
            return actual.length === wanted.length && wanted.every((id, i) => actual[i] === id);
        }
        if (wanted.length !== 1) return false;
        if (scopePrefix && scopePrefix.length > 0) {
            return actual.length === scopePrefix.length + 1
                && scopePrefix.every((p, i) => actual[i] === p)
                && actual[actual.length - 1] === wanted[0];
        }
        return actual.length === 1 && actual[0] === wanted[0];
    }

    private deepestVirtualPrefix(
        segments: readonly AddressSegment[],
        owner: NodeRecord,
        maxDepth = segments.length,
    ): { node: NodeRecord; depth: number; fromAlias: boolean } | undefined {
        for (let depth = Math.min(maxDepth, segments.length); depth > 0; depth--) {
            const addr = encodeAddress(segments.slice(0, depth));
            const direct = this.virtuals.get(addr);
            if (direct?.virtual && direct.virtual.owner === owner) return { node: direct, depth, fromAlias: false };
            const alias = this.aliases.get(addr);
            if (alias?.virtual && alias.virtual.owner === owner) return { node: alias, depth, fromAlias: true };
        }
        return undefined;
    }

    private findNodesByChain(owner: NodeRecord, wanted: readonly string[], scopePrefix?: readonly string[]): NodeRecord[] {
        const inst = owner.instance;
        if (!inst || !wanted.length) return [];
        const raw = (inst.byFileId.get(wanted[wanted.length - 1]) ?? []).filter(
            (entry): entry is NodeRecord => !('component' in entry) && Boolean(entry.virtual),
        );
        return raw.filter(node => this.sameIdChain(node.virtual!.chain, wanted, scopePrefix));
    }

    private foldUnpackedMatches<T>(
        instance: InstanceRecord,
        chain: readonly string[],
        lookup: (candidate: string[]) => Iterable<T>,
        identity: (item: T) => unknown = item => item,
    ): { kind: 'hit'; item: T; foldedChain: string[] } | { kind: 'conflict'; candidates: T[] } | undefined {
        const maxLen = normalizeMaxUnpackedFoldChainLength(this.options.maxUnpackedFoldChainLength);
        if (chain.length < 2 || chain.length > maxLen) return undefined;
        const cacheKey = chain.join('\0');
        // Long-chain candidates are filtered by the current prefab's IDs.
        const extended = chain.length > MAX_UNPACKED_FOLD_CHAIN_LENGTH;
        const cache = extended ? (instance.longUnpackedChains ??= new Map()) : this.unpackedChainsCache;
        let candidates = cache.get(cacheKey);
        if (candidates === undefined) {
            candidates = extended
                ? enumerateUnpackedChains(chain, maxLen, (id, isLeaf) =>
                    isLeaf ? instance.byFileId.has(id) : instance.byInstanceFileId.has(id))
                : enumerateUnpackedChains(chain, maxLen);
            cache.set(cacheKey, candidates);
        }
        if (!candidates.length) return undefined;
        const hits: { item: T; foldedChain: string[] }[] = [];
        const seen = new Set<unknown>();
        for (const candidate of candidates) {
            for (const item of lookup(candidate)) {
                const key = identity(item);
                if (seen.has(key)) continue;
                seen.add(key);
                hits.push({ item, foldedChain: candidate });
            }
        }
        if (hits.length === 1) return { kind: 'hit', item: hits[0].item, foldedChain: hits[0].foldedChain };
        if (hits.length > 1) return { kind: 'conflict', candidates: hits.map(h => h.item) };
        return undefined;
    }

    private resolveUnpackedNodeChain(
        owner: NodeRecord,
        chain: readonly string[],
    ): { kind: 'hit'; node: NodeRecord; foldedChain: string[] } | { kind: 'conflict'; candidates: NodeRecord[] } | undefined {
        if (!owner.instance) return undefined;
        const res = this.foldUnpackedMatches(owner.instance, chain, candidate => this.findNodesByChain(owner, candidate));
        return res?.kind === 'hit' ? { kind: 'hit', node: res.item, foldedChain: res.foldedChain } : res;
    }

    private resolveUnpackedComponentOnVirtual(
        virtual: NonNullable<NodeRecord['virtual']>,
        chain: readonly string[],
    ): { kind: 'hit'; component: InheritedComponent; foldedChain: string[] } | { kind: 'conflict'; candidates: InheritedComponent[] } | undefined {
        const res = this.foldUnpackedMatches(
            virtual.owner.instance!,
            chain,
            candidate => virtual.components.filter(comp => this.sameIdChain(comp.chain, candidate, undefined)),
        );
        return res?.kind === 'hit' ? { kind: 'hit', component: res.item, foldedChain: res.foldedChain } : res;
    }

    private resolveUnpackedComponentInInstance(
        owner: NodeRecord,
        chain: readonly string[],
    ): { kind: 'hit'; record: NodeRecord; component: InheritedComponent; foldedChain: string[] }
        | { kind: 'conflict'; candidates: { record: NodeRecord; component: InheritedComponent }[] }
        | undefined {
        const inst = owner.instance;
        if (!inst) return undefined;
        const res = this.foldUnpackedMatches(
            inst,
            chain,
            candidate => (inst.byFileId.get(candidate[candidate.length - 1]) ?? []).flatMap(item =>
                'component' in item && this.sameIdChain(item.component.chain, candidate, undefined)
                    ? [{ record: item.record, component: item.component }]
                    : [],
            ),
            entry => entry.component,
        );
        return res?.kind === 'hit'
            ? { kind: 'hit', record: res.item.record, component: res.item.component, foldedChain: res.foldedChain }
            : res;
    }

    private allocateFreeMountedSegments(
        parentSegments: AddressSegment[],
        lastSeg: AddressSegment,
        self: NodeRecord,
    ): AddressSegment[] {
        const direct = [...parentSegments, lastSeg];
        const directAddr = encodeAddress(direct);
        const occupied = (addr: string) => {
            const existingNode = this.nodes.get(addr);
            return (existingNode !== undefined && existingNode !== self)
                || this.virtuals.has(addr);
        };
        if (!occupied(directAddr)) return direct;
        let occ = lastSeg.tag !== undefined ? 2 : Math.max(2, lastSeg.occurrence + 1);
        for (;;) {
            const candidate = [...parentSegments, { name: lastSeg.name, occurrence: occ }];
            const addr = encodeAddress(candidate);
            if (!occupied(addr) && !this.sourceMountAddresses.has(addr)) return candidate;
            occ++;
        }
    }

    private checkNodeDualHitConflict(
        subject: string,
        labelKind: 'id' | 'parentId',
        owner: NodeRecord,
        chain: readonly string[],
        literalHit: NodeRecord,
        offset: number,
    ): boolean {
        if (chain.length < 2) return false;
        const unpacked = this.resolveUnpackedNodeChain(owner, chain);
        if (!unpacked) return false;
        const extraNodes = unpacked.kind === 'hit'
            ? (unpacked.node !== literalHit ? [unpacked.node] : [])
            : unpacked.candidates.filter(c => c !== literalHit);
        if (!extraNodes.length) return false;
        const candidates = [literalHit.address, ...extraNodes.map(n => n.address)];
        this.error(
            DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
            `${subject}: ${labelKind} ${chain.join('/')} matches both ${literalHit.address} and unpacked node(s) ${extraNodes.map(n => n.address).join(', ')}`,
            offset,
            { candidates },
        );
        return true;
    }

    private checkComponentDualHitConflict(
        subject: string,
        virtual: NonNullable<NodeRecord['virtual']>,
        chain: readonly string[],
        literalComp: InheritedComponent,
        offset: number,
    ): boolean {
        if (chain.length < 2) return false;
        const unpacked = this.resolveUnpackedComponentOnVirtual(virtual, chain);
        if (!unpacked) return false;
        const extraComps = unpacked.kind === 'hit'
            ? (unpacked.component !== literalComp ? [unpacked.component] : [])
            : unpacked.candidates.filter(c => c !== literalComp);
        if (!extraComps.length) return false;
        const candidates = [literalComp.key, ...extraComps.map(c => c.key)];
        this.error(
            DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
            `${subject}: id ${chain.join('/')} matches both ${literalComp.key} and unpacked component(s) ${extraComps.map(c => c.key).join(', ')}`,
            offset,
            { candidates },
        );
        return true;
    }

    private reportUnpackedConflict(
        subject: string,
        labelKind: 'id' | 'parentId',
        chain: readonly string[],
        targetNoun: 'nodes' | 'components',
        candidates: string[],
        offset: number,
    ): void {
        this.error(
            DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
            `${subject}: unpacked ${labelKind} ${chain.join('/')} matches several ${targetNoun}: ${candidates.join(', ')}`,
            offset,
            { candidates },
        );
    }

    private resolveUnpackedComponentEntry(
        record: NodeRecord,
        entry: YEntry,
        explicitChain: readonly string[],
        literal: InheritedComponent | undefined,
        suppressFix: boolean,
    ): { handled: true; component?: InheritedComponent } | { handled: false } {
        const virtual = record.virtual!;
        const unpacked = this.resolveUnpackedComponentOnVirtual(virtual, explicitChain);
        if (!unpacked) return { handled: false };
        if (unpacked.kind === 'conflict') {
            this.reportUnpackedConflict(`${record.address} ${entry.key}`, 'id', explicitChain, 'components', unpacked.candidates.map(c => c.key), entry.keyRange.start);
            return { handled: true };
        }
        const hit = unpacked.component;
        const alreadyClaimed = [...virtual.resolved.values()].includes(hit);
        const typeMismatch = literal
            ? (hit !== literal && hit.type !== literal.type)
            : !this.componentKeyMatchesType(entry.key, hit.type);
        if (alreadyClaimed || typeMismatch) {
            this.error(
                DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                `${record.address} ${entry.key} targets ${hit.key}, which conflicts with another component`,
                entry.keyRange.start,
                { candidates: [literal ? literal.key : entry.key, hit.key] },
            );
            return { handled: true };
        }
        const idEntry = entry.value.kind === 'map' ? entry.value.entries.find(e => e.key === 'id') : undefined;
        const fix: TextEdit[] = [];
        let claimed = this.claimedComponentRenames.get(record);
        if (!claimed) {
            claimed = new Set<string>();
            this.claimedComponentRenames.set(record, claimed);
        }
        const canRenameKey = hit.key !== entry.key
            && !record.map.entries.some(e => e !== entry && e.key === hit.key)
            && !claimed.has(hit.key);
        if (canRenameKey) {
            claimed.add(hit.key);
            fix.push(...this.renameKey(entry, hit.key));
        }
        if (idEntry) fix.push(this.replaceIdEntry(idEntry, unpacked.foldedChain));
        const whereNote = hit.key !== entry.key ? ` now at ${hit.key}` : '';
        this.warn(
            DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
            `${record.address} ${entry.key} targets an unpacked prefab component${whereNote}; id ${explicitChain.join('/')} folded to ${unpacked.foldedChain.join('/')}`,
            idEntry && hit.key === entry.key ? idEntry.value.range.start : entry.keyRange.start,
            !suppressFix && fix.length ? { fix } : {},
        );
        return { handled: true, component: hit };
    }

    private isBlockComponentCompatible(record: NodeRecord, target: NodeRecord): boolean {
        const compEntries = record.map.entries.filter(
            e => !RESERVED_BLOCK_KEYS.has(e.key)
                && !e.key.startsWith('+')
                && e.key !== '-Components'
                && e.value.kind === 'map'
                && !this.nodeTable.byPublic.has(splitPath(e.key)[0])
                && !this.nodeTable.byName.has(splitPath(e.key)[0]),
        );
        return compEntries.length === 0
            || (Boolean(target.virtual) && compEntries.some(e => Boolean(this.findInheritedComponent(target.virtual!, e.key).component)));
    }

    private checkExplicitId(record: NodeRecord, target: NodeRecord): NodeRecord | undefined {
        const idChain = this.explicitIdChain(record.map, 'id');
        if (idChain === null) {
            this.error(DiagnosticCode.STRUCTURE, `id of ${record.address} must be a fileId or a list of fileIds`, record.entry!.keyRange.start);
            return undefined;
        }
        if (idChain === undefined) return target;
        const scopePrefix = target.virtual!.chain.slice(0, -1);
        const owner = target.virtual!.owner;
        if (this.sameIdChain(target.virtual!.chain, idChain, scopePrefix)) {
            if (this.checkNodeDualHitConflict(record.address, 'id', owner, idChain, target, record.entry!.keyRange.start)) {
                return undefined;
            }
            return target;
        }
        const leaf = idChain[idChain.length - 1];
        const others = (owner.instance!.byFileId.get(leaf) ?? []).filter(entry => {
            if (entry === target) return false;
            const chain = 'component' in entry ? entry.component.chain : entry.virtual!.chain;
            return this.sameIdChain(chain, idChain, scopePrefix);
        });
        const other = others[0];
        if (other) {
            if (others.length === 1 && !('component' in other)
                && this.checkNodeDualHitConflict(record.address, 'id', owner, idChain, other, record.entry!.keyRange.start)) {
                return undefined;
            }
            const where = 'component' in other ? `${other.record.address} ${other.component.key}` : other.address;
            const message = `${record.address} names ${target.address} by path but id ${idChain.join('/')} names ${where}`;
            const extra = { candidates: [target.address, where] };
            if (others.length === 1 && !('component' in other)) {
                const safeFix = !this.sourceBlockAddresses.has(other.address)
                    && !this.nodes.has(other.address)
                    && !this.claimedRenameTargets.has(other.address)
                    && this.isBlockComponentCompatible(record, other);
                if (safeFix) this.claimedRenameTargets.add(other.address);
                this.warn(
                    DiagnosticCode.OVERRIDE_PATH_STALE,
                    message,
                    record.entry!.keyRange.start,
                    { ...extra, ...(safeFix ? { fix: this.renameBlockKey(record.entry!, other.address) } : {}) },
                );
                if (!safeFix) {
                    this.conflictRekeyed.add(other);
                }
                return other;
            }
            this.error(DiagnosticCode.OVERRIDE_TARGET_CONFLICT, message, record.entry!.keyRange.start, extra);
            return undefined;
        }
        const unpacked = this.resolveUnpackedNodeChain(owner, idChain);
        if (unpacked?.kind === 'conflict') {
            this.reportUnpackedConflict(record.address, 'id', idChain, 'nodes', unpacked.candidates.map(c => c.address), record.entry!.keyRange.start);
            return undefined;
        }
        if (unpacked?.kind === 'hit') {
            const idEntry = record.map.entries.find(e => e.key === 'id')!;
            const hitNode = unpacked.node;
            if (hitNode === target) {
                this.warn(
                    DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                    `${record.address} targets an unpacked prefab node; id ${idChain.join('/')} folded to ${unpacked.foldedChain.join('/')}`,
                    idEntry.value.range.start,
                    { fix: [this.replaceIdEntry(idEntry, unpacked.foldedChain)] },
                );
                return target;
            }
            const safeFix = !this.sourceBlockAddresses.has(hitNode.address)
                && !this.nodes.has(hitNode.address)
                && !this.claimedRenameTargets.has(hitNode.address)
                && this.isBlockComponentCompatible(record, hitNode);
            if (safeFix) this.claimedRenameTargets.add(hitNode.address);
            else this.conflictRekeyed.add(hitNode);
            this.warn(
                DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                `${record.address} targets an unpacked prefab node now at ${hitNode.address}; id ${idChain.join('/')} folded to ${unpacked.foldedChain.join('/')}`,
                record.entry!.keyRange.start,
                {
                    candidates: [target.address, hitNode.address],
                    ...(safeFix ? { fix: [...this.renameBlockKey(record.entry!, hitNode.address), this.replaceIdEntry(idEntry, unpacked.foldedChain)] } : {}),
                },
            );
            return hitNode;
        }
        this.reportOverrideError(
            DiagnosticCode.OVERRIDE_TARGET_MISSING,
            `id ${idChain.join('/')} of ${record.address} no longer exists in the source prefab (a different node now occupies ${record.address})`,
            record.entry!.keyRange.start,
            {
                candidates: [target.address],
            },
        );
        return undefined;
    }

    private isConflictRekeyed(node: NodeRecord | undefined): boolean {
        return Boolean(node && (this.conflictRekeyed.has(node) || (node.virtual?.owner && this.conflictRekeyed.has(node.virtual.owner))));
    }

    private emittedBlockKey(record: NodeRecord): string {
        return record.address === '.' ? '.' : blockAddressKey(`${record.mounted ? '+' : ''}${record.address}`);
    }

    private rekeyRecordAddress(record: NodeRecord, oldAddress: string, newSegments: AddressSegment[], fromConflict = false) {
        const newAddress = encodeAddress(newSegments);
        record.segments = newSegments;
        record.address = newAddress;
        this.nodes.delete(oldAddress);
        this.nodes.set(newAddress, record);
        this.aliases.set(oldAddress, record);
        if (fromConflict) this.conflictRekeyed.add(record);
        if (record.instance) {
            const rekeyVirtuals = (node: NodeRecord, segs: AddressSegment[], oldAddr: string) => {
                const addr = encodeAddress(segs);
                node.segments = segs;
                node.address = addr;
                if (this.virtuals.get(oldAddr) === node) this.virtuals.delete(oldAddr);
                this.virtuals.set(addr, node);
                this.aliases.set(oldAddr, node);
                if (fromConflict) this.conflictRekeyed.add(node);
                for (const child of node.children) {
                    if (child.virtual && !child.mounted) {
                        rekeyVirtuals(child, [...segs, child.segments[child.segments.length - 1]], child.address);
                    }
                }
            };
            rekeyVirtuals(record, newSegments, oldAddress);
        }
    }

    private resolveStaleVirtualAddress(
        segments: AddressSegment[],
        owner: NodeRecord,
        explicit?: string,
    ): { target: NodeRecord; usedOldPath?: boolean; oldSegments?: AddressSegment[] } | undefined {
        const ownerRecord = owner.virtual?.owner ?? (owner.instance ? owner : undefined);
        if (!ownerRecord?.instance) return undefined;
        const deriveChainFrom = (baseEffId: string, tailSegs: AddressSegment[]): string => {
            let cur = baseEffId;
            for (const seg of tailSegs) cur = derivedChainedNodeFileId(cur, encodeAddress([seg]));
            return cur;
        };
        const hit = this.deepestVirtualPrefix(segments, ownerRecord, segments.length - 1);
        const virtual = hit?.node.virtual ?? owner.virtual;
        if (!virtual) return undefined;
        const tailStart = hit?.depth ?? 0;
        const scopePrefix = virtual.chain.slice(0, -1);
        const matchesScope = (chain: string[]) =>
            chain.length === scopePrefix.length + 1 && scopePrefix.every((p, i) => chain[i] === p);
        const instance = ownerRecord.instance;
        const baseEffId = virtual.chain[virtual.chain.length - 1] || derivedFileId(virtual.sourceUuid, encodeAddress(virtual.sourceSegments));
        const lookupNode = (candidate: string): NodeRecord[] =>
            (instance.byFileId.get(candidate) ?? []).filter((entry): entry is NodeRecord => !('component' in entry) && matchesScope(entry.virtual!.chain));
        const lookupInstance = (candidate: string): NodeRecord[] =>
            (instance.byInstanceFileId.get(candidate) ?? []).filter(entry =>
                entry.virtual!.chain.length === scopePrefix.length + 2
                && scopePrefix.every((p, i) => entry.virtual!.chain[i] === p)
                && entry.virtual!.chain[scopePrefix.length] === candidate,
            );
        const tailSegs = segments.slice(tailStart);
        if (tailSegs.length > 0) {
            const candidate = explicit ?? deriveChainFrom(baseEffId, tailSegs);
            const hits = lookupNode(candidate);
            if (hits.length === 1) {
                return { target: hits[0], usedOldPath: true, oldSegments: [...virtual.sourceSegments, ...tailSegs] };
            }
            if (tailSegs.length === 1) {
                const instHits = lookupInstance(derivedChainedInstanceFileId(baseEffId, encodeAddress([tailSegs[0]])));
                if (instHits.length === 1) return { target: instHits[0], usedOldPath: false };
            }
        }
        for (let k = tailStart + 1; k < segments.length; k++) {
            const prefixSegs = segments.slice(tailStart, k);
            const ancId = deriveChainFrom(baseEffId, prefixSegs);
            let ancHits = !explicit ? lookupNode(ancId) : [];
            if (ancHits.length !== 1 && prefixSegs.length >= 1) {
                const parentId = prefixSegs.length === 1 ? baseEffId : deriveChainFrom(baseEffId, prefixSegs.slice(0, -1));
                const instId = derivedChainedInstanceFileId(parentId, encodeAddress([prefixSegs[prefixSegs.length - 1]]));
                ancHits = lookupInstance(instId);
            }
            if (ancHits.length === 1) {
                let cur: NodeRecord | undefined = ancHits[0];
                for (const seg of segments.slice(k)) {
                    cur = cur?.children.find(c => c.virtual && !c.mounted && sameSegment(c.segments[c.segments.length - 1], seg));
                }
                if (cur && (!explicit || cur.virtual!.chain[cur.virtual!.chain.length - 1] === explicit)) {
                    return { target: cur, usedOldPath: false };
                }
                const nested = this.resolveStaleVirtualAddress([...ancHits[0].segments, ...segments.slice(k)], ancHits[0], explicit);
                if (nested) return nested;
            }
        }
        return undefined;
    }

    private blockHasMountedContent(record: NodeRecord): boolean {
        return record.map.entries.some(e => e.key.startsWith('+'));
    }

    private resolveStaleBlock(record: NodeRecord, parent: NodeRecord, parentAddress: string, parentFromAlias: boolean): NodeRecord | undefined {
        const last = record.segments[record.segments.length - 1];
        const explicitChain = this.explicitIdChain(record.map, 'id');
        if (explicitChain === null) {
            this.error(DiagnosticCode.STRUCTURE, `id of ${record.address} must be a fileId or a list of fileIds`, record.entry!.keyRange.start);
            return undefined;
        }
        const owner = parent.virtual?.owner ?? (parent.instance ? parent : undefined);
        const suppressFix = this.isConflictRekeyed(parent) || this.isConflictRekeyed(owner);
        if (explicitChain && owner) {
            const chainScope = explicitChain.length === 1
                ? (parent.virtual?.chain.slice(0, -1) ?? this.deepestVirtualPrefix(record.segments.slice(0, -1), owner)?.node.virtual!.chain.slice(0, -1))
                : undefined;
            const chainHits = this.findNodesByChain(owner, explicitChain, chainScope);
            if (chainHits.length === 1) {
                if (this.checkNodeDualHitConflict(record.address, 'id', owner, explicitChain, chainHits[0], record.entry!.keyRange.start)) {
                    return undefined;
                }
                if (!suppressFix && !this.isConflictRekeyed(chainHits[0])) {
                    this.warn(
                        DiagnosticCode.OVERRIDE_PATH_STALE,
                        `${record.address} is not in the source prefab; its id names ${chainHits[0].address}`,
                        record.entry!.keyRange.start,
                        { fix: this.renameBlockKey(record.entry!, chainHits[0].address) },
                    );
                }
                return chainHits[0];
            }
            if (chainHits.length === 0) {
                const unpacked = this.resolveUnpackedNodeChain(owner, explicitChain);
                if (unpacked?.kind === 'conflict') {
                    this.reportUnpackedConflict(record.address, 'id', explicitChain, 'nodes', unpacked.candidates.map(c => c.address), record.entry!.keyRange.start);
                    return undefined;
                }
                if (unpacked?.kind === 'hit') {
                    const hitNode = unpacked.node;
                    const idEntry = record.map.entries.find(e => e.key === 'id')!;
                    const needRename = hitNode.address !== record.address;
                    const safeFix = !suppressFix
                        && !this.isConflictRekeyed(hitNode)
                        && (!needRename || (
                            !this.sourceBlockAddresses.has(hitNode.address)
                            && !this.nodes.has(hitNode.address)
                            && !this.claimedRenameTargets.has(hitNode.address)
                            && this.isBlockComponentCompatible(record, hitNode)
                        ));
                    if (safeFix && needRename) this.claimedRenameTargets.add(hitNode.address);
                    else if (!safeFix && needRename) this.conflictRekeyed.add(hitNode);
                    const fix = safeFix
                        ? [...(needRename ? this.renameBlockKey(record.entry!, hitNode.address) : []), this.replaceIdEntry(idEntry, unpacked.foldedChain)]
                        : undefined;
                    this.warn(
                        DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                        `${record.address} targets an unpacked prefab node now at ${hitNode.address}; id ${explicitChain.join('/')} folded to ${unpacked.foldedChain.join('/')}`,
                        record.entry!.keyRange.start,
                        fix ? { fix } : {},
                    );
                    return hitNode;
                }
            }
        }
        const explicitLeaf = explicitChain?.length === 1 ? explicitChain[0] : undefined;
        if (parentFromAlias && parent.address !== parentAddress) {
            const child = parent.children.find(c => c.virtual && !c.mounted && sameSegment(c.segments[c.segments.length - 1], last));
            const childScope = child?.virtual!.chain.slice(0, -1);
            if (child && (!explicitChain || this.sameIdChain(child.virtual!.chain, explicitChain, childScope))) {
                if (!suppressFix && !this.isConflictRekeyed(child)) {
                    this.warn(
                        DiagnosticCode.OVERRIDE_PATH_STALE,
                        `${record.address} is under a node renamed in the source prefab; it is ${child.address}`,
                        record.entry!.keyRange.start,
                        { fix: this.renameBlockKey(record.entry!, child.address) },
                    );
                }
                return child;
            }
        }
        const resolved = !explicitChain
            ? this.resolveStaleVirtualAddress(record.segments, parent)
            : (explicitLeaf ? this.resolveStaleVirtualAddress(record.segments, parent, explicitLeaf) : undefined);
        if (resolved) {
            if (!suppressFix && !this.isConflictRekeyed(resolved.target)) {
                if (resolved.usedOldPath) {
                    this.warn(
                        DiagnosticCode.OVERRIDE_PATH_STALE,
                        `${record.address} is not in the source prefab; its ${explicitChain ? 'id' : 'old path'} names ${resolved.target.address}`,
                        record.entry!.keyRange.start,
                        { fix: this.renameBlockKey(record.entry!, resolved.target.address) },
                    );
                    if (resolved.oldSegments) resolved.target.virtual!.oldSegments = resolved.oldSegments;
                } else {
                    this.warn(
                        DiagnosticCode.OVERRIDE_PATH_STALE,
                        `${record.address} is under a node renamed in the source prefab; it is ${resolved.target.address}`,
                        record.entry!.keyRange.start,
                        { fix: this.renameBlockKey(record.entry!, resolved.target.address) },
                    );
                }
            }
            return resolved.target;
        }
        const ownerPrefix = owner ? `${owner.address}/` : '';
        const virtualPool = owner
            ? [...this.virtuals.keys()].filter(addr => addr === owner.address || addr.startsWith(ownerPrefix))
            : [...this.virtuals.keys()];
        const candidates = closest(record.address, virtualPool.length ? virtualPool : [...this.virtuals.keys()]);
        const hint = candidates.length ? ` (closest: ${candidates.join(', ')})` : '';
        const hasMounted = this.blockHasMountedContent(record);
        const message = hasMounted
            ? `${record.address} is not a node of the source prefab and contains mounted children or components; re-anchor or remove manually${hint}`
            : `${record.address} is not a node of the source prefab; mount new nodes with +${record.address}, or delete this block manually if the override is obsolete${hint}`;
        this.reportOverrideError(
            DiagnosticCode.OVERRIDE_TARGET_MISSING,
            message,
            record.entry!.keyRange.start,
            {
                ...(candidates.length ? { candidates } : {}),
            },
        );
        return undefined;
    }

    private findInheritedComponent(
        virtual: NonNullable<NodeRecord['virtual']>,
        selector: string,
        offset?: number,
    ): { component?: InheritedComponent; ambiguous?: boolean } {
        const exact = virtual.components.find(c => c.key === selector);
        if (exact) return { component: exact };
        const parsed = parseComponentKey(selector);
        if (!parsed) return {};
        const resolved = this.resolveClassId(parsed.type);
        if (resolved.ambiguous) {
            if (offset !== undefined) {
                this.error(DiagnosticCode.TYPE_UNKNOWN, `Component type ${parsed.type} is ambiguous`, offset);
            }
            return { ambiguous: true };
        }
        const targetCid = resolved.cid ?? parsed.type;
        const matches = virtual.components.filter(c => c.type === targetCid);
        if (parsed.tag !== null) {
            return { component: matches.find(c => parseComponentKey(c.key)?.tag === parsed.tag) };
        }
        if (parsed.occurrence > 1) {
            return { component: matches.find(c => parseComponentKey(c.key)?.occurrence === parsed.occurrence) };
        }
        if (matches.length === 1) {
            return { component: matches[0] };
        }
        return {};
    }

    private resolveInheritedComponent(record: NodeRecord, entry: YEntry): InheritedComponent | undefined {
        const virtual = record.virtual!;
        const lookup = this.findInheritedComponent(virtual, entry.key, entry.keyRange.start);
        if (lookup.ambiguous) return undefined;
        const literal = lookup.component;
        const explicitChain = entry.value.kind === 'map' ? this.explicitIdChain(entry.value, 'id') : undefined;
        if (explicitChain === null) {
            this.error(DiagnosticCode.STRUCTURE, `id of ${record.address} ${entry.key} must be a fileId or a list of fileIds`, entry.keyRange.start);
            return undefined;
        }
        const nodeScopePrefix = virtual.chain.slice(0, -1);
        const byChain = (chain: readonly string[]) =>
            virtual.components.find(c => this.sameIdChain(c.chain, chain, nodeScopePrefix));
        const suppressFix = this.isConflictRekeyed(record);
        if (literal) {
            const literalClaimed = [...virtual.resolved.values()].includes(literal);
            if (explicitChain === undefined || this.sameIdChain(literal.chain, explicitChain, nodeScopePrefix)) {
                if (explicitChain && this.checkComponentDualHitConflict(`${record.address} ${entry.key}`, virtual, explicitChain, literal, entry.keyRange.start)) {
                    return undefined;
                }
                if (literalClaimed) {
                    this.error(
                        DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                        `${record.address} ${entry.key} targets ${literal.key}, which is already targeted by another entry`,
                        entry.keyRange.start,
                        { candidates: [literal.key] },
                    );
                    return undefined;
                }
                return literal;
            }
            const other = byChain(explicitChain);
            if (other) {
                if (this.checkComponentDualHitConflict(`${record.address} ${entry.key}`, virtual, explicitChain, other, entry.keyRange.start)) {
                    return undefined;
                }
                const alreadyClaimed = [...virtual.resolved.values()].includes(other);
                if (other.type === literal.type && !alreadyClaimed) {
                    this.warn(
                        DiagnosticCode.OVERRIDE_PATH_STALE,
                        `${record.address} ${entry.key} was reordered in the source prefab; its id names ${other.key}`,
                        entry.keyRange.start,
                        suppressFix ? {} : { fix: this.renameKey(entry, other.key) },
                    );
                    return other;
                }
                this.error(
                    DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                    `${record.address} ${entry.key} names one component by key but id ${explicitChain.join('/')} names ${other.key}`,
                    entry.keyRange.start,
                    { candidates: [literal.key, other.key] },
                );
                return undefined;
            }
            const unpackedRes = this.resolveUnpackedComponentEntry(record, entry, explicitChain, literal, suppressFix);
            if (unpackedRes.handled) return unpackedRes.component;
            this.reportOverrideError(
                DiagnosticCode.OVERRIDE_TARGET_MISSING,
                `id ${explicitChain.join('/')} of ${record.address} ${entry.key} no longer exists in the source prefab (a different ${literal.key} now exists)`,
                entry.keyRange.start,
                {
                    candidates: [literal.key],
                },
            );
            return undefined;
        }
        const nodeEffId = virtual.chain[virtual.chain.length - 1] || derivedFileId(virtual.sourceUuid, encodeAddress(virtual.oldSegments ?? virtual.sourceSegments));
        const hit = explicitChain
            ? byChain(explicitChain)
            : byChain([derivedChainedComponentFileId(nodeEffId, entry.key)]);
        if (hit) {
            if (explicitChain && this.checkComponentDualHitConflict(`${record.address} ${entry.key}`, virtual, explicitChain, hit, entry.keyRange.start)) {
                return undefined;
            }
            if (explicitChain && !this.componentKeyMatchesType(entry.key, hit.type)) {
                this.error(
                    DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                    `${record.address} requests ${entry.key}, but id ${explicitChain.join('/')} names ${hit.key}`,
                    entry.keyRange.start,
                    { candidates: [entry.key, hit.key] },
                );
                return undefined;
            }
            this.warn(
                DiagnosticCode.OVERRIDE_PATH_STALE,
                `${record.address} has no inherited component ${entry.key}; its ${explicitChain ? 'id' : 'old key'} names ${hit.key}`,
                entry.keyRange.start,
                suppressFix ? {} : { fix: this.renameKey(entry, hit.key) },
            );
            return hit;
        }
        if (explicitChain) {
            const unpackedRes = this.resolveUnpackedComponentEntry(record, entry, explicitChain, undefined, suppressFix);
            if (unpackedRes.handled) return unpackedRes.component;
        }
        const availComps = virtual.components.map(c => c.key);
        const compCandidates = closest(entry.key, availComps);
        const finalCandidates = compCandidates.length ? compCandidates : (availComps.length <= 5 ? availComps : []);
        const hint = finalCandidates.length ? ` (available: ${finalCandidates.join(', ')})` : '';
        this.reportOverrideError(
            DiagnosticCode.OVERRIDE_TARGET_MISSING,
            `${record.address} has no inherited component ${entry.key}${hint}`,
            entry.keyRange.start,
            {
                ...(finalCandidates.length ? { candidates: finalCandidates } : {}),
            },
        );
        return undefined;
    }

    private typeNameOf(cid: string): string {
        const builtin = this.defaults.classes.get(cid);
        if (builtin && builtin.kind === 'component') return builtin.short;
        for (const [name, id] of this.types) if (id === cid) return name;
        const resolved = this.options.typeName?.(cid);
        if (resolved) return resolved;
        return cid;
    }

    private blockMap(entry: YEntry): YMap | undefined {
        if (entry.value.kind === 'map') return entry.value;
        if (entry.value.kind === 'scalar' && entry.value.value === null) return { ...EMPTY_MAP, range: entry.value.range };
        this.error(DiagnosticCode.STRUCTURE, `Block ${entry.key} must be a mapping`, entry.value.range.start);
        return undefined;
    }

    private isNodeKey(key: string, isRoot: boolean): boolean {
        if (key === '$objFlags' || key === 'name') return true;
        const [head, ...rest] = splitPath(key);
        if (rest.length && (this.nodeTable.byPublic.has(head) || this.nodeTable.byName.has(head))) return true;
        return RESERVED_BLOCK_KEYS.has(key)
            || this.nodeTable.byPublic.has(key)
            || this.nodeTable.byName.has(key)
            || (isRoot && this.kind === 'scene' && !!this.defaults.classes.get('cc.Scene')!.byPublic.get(key))
            || (isRoot && key === '$asset');
    }

    private misspelledNodeField(record: NodeRecord, entry: YEntry, text: string): boolean {
        if (!/^[a-z]/.test(text) || text.includes('.')) return false;
        if (this.types.has(text) || this.defaults.byShort.has(text) || this.defaults.classes.has(text) || looksLikeCid(text)) return false;
        if (!this.typeLookups.has(text)) this.typeLookups.set(text, this.options.typeCid?.(text));
        if (this.typeLookups.get(text)) return false;
        const names = [...this.nodeTable.byPublic.keys()].filter(name => !name.startsWith('_'));
        const candidates = closest(text, names);
        if (entry.value.kind === 'map' && !candidates.length) return false;
        const where = record.address === '.' ? 'The root node' : `Node ${record.address}`;
        this.misspelledKeys.set(record, [...(this.misspelledKeys.get(record) ?? []), entry.key]);
        this.warn(
            DiagnosticCode.FIELD_UNKNOWN,
            `${where} has no field "${text}", so its value is ignored${candidates.length ? `; did you mean ${candidates.map(name => `"${name}"`).join(', ')}?` : ''}`,
            entry.keyRange.start,
            candidates.length ? { candidates } : {},
        );
        return true;
    }

    private createComponentShells() {
        const instanceNodes = [...this.virtuals.values()].filter(record => record.map !== EMPTY_MAP && !record.instance);
        for (const record of [...this.order, ...instanceNodes]) {
            const metadata = record.map.entries.find(e => e.key === '$instance');
            if (metadata && !record.instance) {
                this.error(DiagnosticCode.STRUCTURE, '$instance is only valid on a prefab instance', metadata.keyRange.start);
            }
            this.blockLives.add(record.live);
            this.checkStructuralFields(record.map, true, !!record.virtual);
            const inherited = record.virtual?.components;
            if (record.virtual) {
                const scopePrefix = record.virtual.chain.slice(0, -1);
                for (const e of record.map.entries) {
                    if (e.key !== '-Components') continue;
                    if (e.value.kind === 'seq') {
                        for (const i of e.value.items) {
                            if (i.kind !== 'scalar' || typeof i.value !== 'string') continue;
                            const found = this.findInheritedComponent(record.virtual, i.value).component;
                            if (found) record.virtual.removed.add(found);
                        }
                    } else if (e.value.kind === 'map') {
                        for (const item of e.value.entries) {
                            const chain = this.refIdChain(item.value);
                            if (!chain) continue;
                            let found = record.virtual.components.find(c => this.sameIdChain(c.chain, chain, scopePrefix));
                            if (!found) {
                                const unpacked = this.resolveUnpackedComponentOnVirtual(record.virtual, chain);
                                if (unpacked?.kind === 'hit') found = unpacked.component;
                            }
                            if (found && this.componentKeyMatchesType(item.key, found.type)) record.virtual.removed.add(found);
                        }
                    }
                }
            }
            for (const entry of record.map.entries) {
                if (this.isNodeKey(entry.key, record === this.root)) continue;
                if (inherited) {
                    if (!entry.key.startsWith('+')) {
                        const component = this.resolveInheritedComponent(record, entry);
                        if (component && record.virtual!.removed.has(component)) {
                            this.error(
                                DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                                `${record.address} ${entry.key} is removed by -Components and cannot be overridden`,
                                entry.keyRange.start,
                            );
                        } else if (component) record.virtual!.resolved.set(entry.key, component);
                        else if (this.keeping) {
                            this.keepEntry(
                                {
                                    block: this.emittedBlockKey(record),
                                    under: this.emittedBlockKey(record.virtual!.owner),
                                    blockAfter: this.previousKeys.get(record.entry!.key) ?? null,
                                    blockIndex: this.positions.get(record.entry!.key),
                                },
                                record.map,
                                entry,
                            );
                        }
                        continue;
                    }
                } else if (entry.key.startsWith('+')) {
                    this.error(DiagnosticCode.STRUCTURE, `${entry.key} mounts a component, which is only valid inside a prefab instance`, entry.keyRange.start);
                    continue;
                }
                const text = inherited ? entry.key.slice(1) : entry.key;
                const selector = parseComponentKey(text);
                if (!selector || text.startsWith('$') || text.startsWith('+')) {
                    this.error(DiagnosticCode.STRUCTURE, `Invalid component key ${entry.key}`, entry.keyRange.start);
                    continue;
                }
                if (this.misspelledNodeField(record, entry, text)) continue;
                const cid = this.resolveType(selector.type, entry.keyRange.start);
                const compKey = componentKey(selector.type, selector.occurrence, selector.tag);
                const removedInherited = record.virtual?.removed;
                if (inherited) {
                    const existingComp = this.findInheritedComponent(record.virtual!, compKey).component;
                    if (existingComp && !removedInherited!.has(existingComp)) {
                        if (this.tolerantOverrides) {
                            this.warn(DiagnosticCode.MOUNT_CONFLICT, `${entry.key} is already a component of the instance`, entry.keyRange.start);
                        } else {
                            this.error(DiagnosticCode.MOUNT_CONFLICT, `${entry.key} is already a component of the instance`, entry.keyRange.start);
                            continue;
                        }
                    }
                }
                const builtin = this.defaults.classes.get(cid);
                if (builtin && builtin.kind !== 'component') {
                    this.error(DiagnosticCode.TYPE_MISMATCH, `${cid} is not a Component`, entry.keyRange.start);
                    continue;
                }
                if (inherited) {
                    const dm = this.disallowMultipleOf(cid);
                    if (
                        dm
                        && (inherited.some(c => !removedInherited!.has(c) && this.disallowMultipleOf(String(c.source.__type__)) === dm)
                            || record.components.some(c => this.disallowMultipleOf(c.cid) === dm))
                    ) {
                        if (this.tolerantOverrides) {
                            this.warn(DiagnosticCode.MOUNT_CONFLICT, `${entry.key} breaks component uniqueness (${dm})`, entry.keyRange.start);
                        } else {
                            this.error(DiagnosticCode.MOUNT_CONFLICT, `${entry.key} breaks component uniqueness (${dm})`, entry.keyRange.start);
                            continue;
                        }
                    }
                }
                const live: Live = { __type__: cid };
                this.blockLives.add(live);
                record.components.push({
                    key: compKey,
                    cid,
                    entry,
                    live,
                    builtin: builtin?.kind === 'component' && !builtin.custom ? builtin : undefined,
                    mounted: !!inherited,
                });
            }
        }
    }

    private checkStructuralFields(block: YMap, node: boolean, override = false) {
        const hasId = block.entries.some(entry => entry.key === 'id');
        const check = (entry: YEntry) => {
            const [key] = splitPath(entry.key);
            if ((node && HIERARCHY_FIELDS.has(key))
                || ((key === '_prefab' || key === '__prefab') && (hasId || override))) {
                this.error(DiagnosticCode.STRUCTURE, `${key} is controlled by the declared hierarchy, components and prefab ids`, entry.keyRange.start);
            }
        };
        for (const entry of block.entries) {
            if (entry.key === '$fields' && entry.value.kind === 'map') entry.value.entries.forEach(check);
            else check(entry);
        }
    }

    private disallowMultipleOf(cid: string): string | undefined {
        let cur: string | null | undefined = cid;
        while (cur) {
            if (DISALLOW_MULTIPLE.has(cur)) return cur;
            cur = this.defaults.classes.get(cur)?.base;
        }
        return undefined;
    }

    private resolveClassId(name: string): { cid?: string; ambiguous?: boolean } {
        const fromTable = this.types.get(name);
        if (fromTable !== undefined) {
            const offset = this.unregisteredTypes.get(name);
            if (offset !== undefined) {
                this.unregisteredTypes.delete(name);
                const exact = this.options.typeCidCandidates?.(name);
                const candidates = exact?.length ? exact : this.options.suggestTypes?.(name)?.slice(0, 3);
                const message = `$types entry ${name} refers to unregistered class id ${fromTable} and has no unique replacement`;
                if (this.options.rosterOpen && this.options.unresolved === 'keep') {
                    this.unresolvedTypes.add(name);
                    this.warn(DiagnosticCode.TYPE_UNKNOWN, message, offset, candidates?.length ? { candidates } : {});
                } else {
                    this.error(DiagnosticCode.TYPE_UNKNOWN, message, offset, candidates?.length ? { candidates } : {});
                }
            }
            return { cid: fromTable };
        }
        const builtin = this.defaults.byShort.get(name);
        if (builtin) return { cid: builtin };
        if (this.defaults.classes.has(name)) return { cid: name };
        if (!this.typeLookups.has(name)) this.typeLookups.set(name, this.options.typeCid?.(name));
        const fromMeta = this.typeLookups.get(name);
        if (fromMeta === 'ambiguous') return { ambiguous: true };
        if (fromMeta) return { cid: fromMeta };
        if (looksLikeCid(name)) return { cid: name };
        return {};
    }

    private resolveOptionalType(name: string, offset: number): string {
        if (!name) return name;
        const resolved = this.resolveClassId(name);
        if (resolved.ambiguous) {
            this.unresolvedTypes.add(name);
            const candidates = this.options.typeCidCandidates?.(name);
            const detail = candidates?.length ? ` (${candidates.join(', ')})` : '';
            this.error(DiagnosticCode.TYPE_UNKNOWN, `Type ${name} is ambiguous${detail}`, offset, candidates?.length ? { candidates } : {});
            return name;
        }
        return resolved.cid ?? name;
    }

    private resolveType(name: string, offset: number): string {
        const resolved = this.resolveClassId(name);
        if (resolved.cid) return resolved.cid;
        if (!resolved.ambiguous && name === 'BuiltinPipelineSettings' && this.options.typeCid) {
            this.error(DiagnosticCode.PIPELINE_SETTINGS_UNAVAILABLE,
                'The selected engine does not provide BuiltinPipelineSettings. Check its builtin-pipeline-settings.ts and builtin-pipeline-types.ts files.', offset);
            return name;
        }
        this.unresolvedTypes.add(name);
        const builtins = [...this.defaults.byShort.keys()];
        const cidCandidates = resolved.ambiguous ? this.options.typeCidCandidates?.(name) : undefined;
        const suggestion = cidCandidates?.length
            ? cidCandidates
            : [...new Set([...closest(name, builtins), ...(this.options.suggestTypes?.(name) ?? [])])].slice(0, 3);
        const msg = resolved.ambiguous
            ? `Component type ${name} is ambiguous${cidCandidates?.length ? `: ${cidCandidates.join(', ')}` : ''}`
            : `Component type ${name} is not known`;
        if (resolved.ambiguous && this.options.unresolved !== 'keep') {
            this.error(DiagnosticCode.TYPE_UNKNOWN, msg, offset, suggestion.length ? { candidates: suggestion } : {});
        } else {
            this.warn(DiagnosticCode.TYPE_UNKNOWN, msg, offset, suggestion.length ? { candidates: suggestion } : {});
        }
        return name;
    }

    private createTailShells(entry: YEntry | undefined): { key: string | number; entry: YMap; live: Live }[] {
        if (!entry) return [];
        const buildOne = (key: string | number, item: YValue): { key: string | number; entry: YMap; live: Live } => {
            const live: Live = {};
            if (item.kind !== 'map') {
                this.error(DiagnosticCode.STRUCTURE, '$objects entries must be mappings', item.range.start);
                return { key, entry: EMPTY_MAP, live };
            }
            const type = item.entries.find(e => e.key === '$type');
            const inner = item.entries.find(e => e.key === '$object');
            if (inner && (item.entries.length !== 1 || inner.value.kind !== 'map')) {
                this.error(DiagnosticCode.STRUCTURE, '$object must be the sole key and contain a mapping', inner.keyRange.start);
            }
            if (type && type.value.kind === 'scalar' && typeof type.value.value === 'string') {
                live.__type__ = this.resolveOptionalType(type.value.value, type.value.range.start);
            } else if (!item.entries.some(e => e.key === '$object')) {
                this.error(DiagnosticCode.STRUCTURE, '$objects entries need $type or $object', item.range.start);
            }
            this.tailObjects.push(live);
            this.tailDefinitions.set(live, item);
            if (typeof key === 'string') this.tailObjectsByKey.set(key, live);
            return { key, entry: item, live };
        };
        if (entry.value.kind === 'map') {
            return entry.value.entries.map(item => buildOne(item.key, item.value));
        }
        if (entry.value.kind === 'seq') {
            return entry.value.items.map((item, idx) => buildOne(idx, item));
        }
        this.error(DiagnosticCode.STRUCTURE, '$objects must be a mapping or sequence', entry.value.range.start);
        return [];
    }

    private record(live: Live, range: Range): ObjectRanges {
        let ranges = this.ranges.get(live);
        if (!ranges) {
            ranges = { range, members: new Map() };
            this.ranges.set(live, ranges);
        }
        return ranges;
    }

    private fillHead() {
        const head = this.head;
        head.__type__ = HEAD_TYPE[this.kind];
        const table = this.defaults.classes.get(HEAD_TYPE[this.kind])!;
        const assetEntry = this.root.map.entries.find(e => e.key === '$asset');
        const block = assetEntry?.value.kind === 'map' ? assetEntry.value : EMPTY_MAP;
        const values = this.readFields(block, table, head, new Set());
        values.set('_name', this.options.assetName ?? '');
        values.set(HEAD_FIELD[this.kind], new Ref(this.root.live));
        this.compose(head, table, values, block);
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

    /** Type-first resolution for user component fields: never guesses sub-assets on unknown fields. */
    private userFieldKind(cid: string, fieldName: string, valueNode: YValue): FieldKind {
        const result = this.options.fieldClass?.(cid, fieldName);
        if (!result || result.status === 'none') return null;
        if (result.status === 'unknown') {
            this.recordUnknownField(cid, fieldName, result.detail);
            return null;
        }
        const declared = result.cid;
        if (this.defaults.valueTypes[declared]) return result.isArray ? { arrayOf: declared } : { value: declared };
        const clsTable = this.defaults.classes.get(declared);
        if (clsTable && clsTable.kind !== 'asset') return null;
        return result.isArray || valueNode.kind === 'seq' ? { arrayOfObject: declared } : { object: declared };
    }

    private isPrimitiveBuiltinField(field: FormatField | undefined): boolean {
        if (!field || field.kind !== null || !('value' in field.default)) return false;
        const t = typeof field.default.value;
        return t === 'string' || t === 'number' || t === 'boolean';
    }

    private fieldInput(field: FormatField | undefined, userCid: string | undefined, key: string, node: YValue): Omit<UserField, 'public'> {
        if (field) return {
            serialized: field.name,
            kind: this.applyLayerOverlay(field, fieldKindOf(field)),
            isPrimitive: this.isPrimitiveBuiltinField(field),
            fieldDefault: fieldDefaultValue(field),
        };
        const user = userCid ? this.options.userField?.(userCid, key) : undefined;
        // Pipeline settings are decoded as inline data, even when the schema is unavailable.
        if (user?.pipelineSettings) return user;
        const serialized = user?.serialized ?? key;
        const isPrimitive = user?.isPrimitive ?? Boolean(userCid && this.options.fieldIsPrimitive?.(userCid, key));
        const kind = user?.kind ?? (userCid && !isPrimitive ? this.userFieldKind(userCid, serialized, node) : null);
        return { serialized, kind, isPrimitive, alias: user?.alias, fieldDefault: user?.fieldDefault };
    }

    private rejectPrivate(field: FormatField | undefined, entry: YEntry, name = entry.key): boolean {
        if (!field?.projection || name === field.public) return false;
        this.error(DiagnosticCode.FIELD_UNKNOWN, `Use "${field.public}" instead of "${name}" in a text scene.`,
            entry.keyRange.start, { candidates: [field.public] });
        return true;
    }

    private projectedValues(
        field: FormatField,
        entry: YEntry,
        kind: FieldKind,
        primitive: boolean,
        override = false,
    ): [FormatField, LiveValue, { key: { start: number; end: number }; value: { start: number; end: number }; sub?: 'hdr' | 'ldr' }?][] {
        const node = entry.value;
        const own = { key: entry.keyRange, value: node.range };
        if (field.projection === 'square' && node.kind === 'scalar') {
            if (typeof node.value !== 'number' || node.value <= 0 || !Number.isInteger(node.value)) {
                this.error(DiagnosticCode.TYPE_MISMATCH, `${field.public} expects a positive integer`, node.range.start);
                return [];
            }
            return [[field, { __type__: 'cc.Vec2', x: node.value, y: node.value }, own]];
        }
        const ldr = field.ldr;
        if (ldr && node.kind === 'map' && node.entries.some(item => item.key === 'hdr' || item.key === 'ldr')) {
            const pair: [FormatField, LiveValue, { key: { start: number; end: number }; value: { start: number; end: number }; sub?: 'hdr' | 'ldr' }?][] = [];
            for (const item of node.entries) {
                if (item.key !== 'hdr' && item.key !== 'ldr') {
                    this.error(DiagnosticCode.FIELD_UNKNOWN, `${field.public} takes hdr and ldr`, item.keyRange.start, { candidates: ['hdr', 'ldr'] });
                    continue;
                }
                const value = this.decodeValue(item.value, kind, primitive, kind ? fieldDefaultValue(item.key === 'hdr' ? field : ldr) : undefined);
                if (value !== undefined) pair.push([item.key === 'hdr' ? field : ldr, value, { key: item.keyRange, value: item.value.range, sub: item.key }]);
            }
            if (!override && pair.length !== 2) this.error(DiagnosticCode.STRUCTURE, `${field.public} needs both hdr and ldr`, node.range.start);
            return pair;
        }
        // Projected scalar slots are checked together by FieldChecker at their authored locations.
        const value = this.decodeValue(node, kind, primitive, kind ? fieldDefaultValue(field) : undefined);
        if (value === undefined) return [];
        if (!ldr) return [[field, value, own]];
        const converted = projectedLdr(value, fieldDefaultValue(field), fieldDefaultValue(ldr));
        return [[field, value, own], [ldr, isLiveObject(converted) ? { ...converted } : converted]];
    }

    /** Use the same storage projection for normal, mounted and inherited components. */
    private pipelineBlock(block: YMap, userCid?: string) {
        if (!userCid) return { entries: block.entries };
        const field = this.options.userField?.(userCid, '_settings');
        const pipeline = field?.pipelineSettings;
        if (pipeline?.kind === 'unknown') {
            const flattened = block.entries.find(({ key }) => key !== '_settings' && key !== 'id' && key !== '_id'
                && key !== '$fields' && key !== '$editorExtras' && !this.options.userField?.(userCid, key));
            if (flattened) {
                this.error(DiagnosticCode.PIPELINE_SETTINGS_UNAVAILABLE,
                    `Cannot compile flattened BuiltinPipelineSettings with this engine. ${pipeline.reason}`, flattened.keyRange.start);
            } else {
                this.warn(DiagnosticCode.PIPELINE_SETTINGS_UNAVAILABLE,
                    `BuiltinPipelineSettings groups cannot be checked. ${pipeline.reason}`, block.range.start);
            }
            return { entries: block.entries, pipeline: field?.jsonType ?? pipeline };
        }
        if (pipeline?.kind !== 'object') return { entries: block.entries };
        const groups = block.entries.filter(entry => Object.hasOwn(pipeline.fields, entry.key));
        const legacy = block.entries.find(entry => entry.key === '_settings');
        if (legacy) {
            if (groups.length) {
                this.error(DiagnosticCode.STRUCTURE,
                    `BuiltinPipelineSettings cannot mix _settings and flattened "${groups[0].key}". Move all groups to the component level.`,
                    legacy.keyRange.start);
            } else {
                this.warn(DiagnosticCode.PIPELINE_SETTINGS_LEGACY,
                    'Write groups directly under BuiltinPipelineSettings. The legacy _settings wrapper will be removed on save.', legacy.keyRange.start);
            }
            return { entries: block.entries, pipeline };
        }
        // Unlike the legacy wrapper, $fields._settings can carry extra groups
        // the selected engine doesn't recognize. Apply them as individual prefab
        // patches even if there are no flattened groups.
        const fields = block.entries.find(entry => entry.key === '$fields')?.value;
        const raw = fields?.kind === 'map' ? fields.entries.find(entry => entry.key === '_settings') : undefined;
        const remainder = raw?.value.kind === 'map' ? raw.value.entries : [];
        if (!groups.length && !remainder.length) return { entries: block.entries, pipeline };
        for (const item of remainder) {
            if (groups.some(group => group.key === item.key)) {
                this.error(DiagnosticCode.DUPLICATE_KEY, `Multiple assignments to _settings.${item.key}`, item.keyRange.start);
            }
        }
        const members = [...groups, ...remainder].sort((a, b) => a.keyRange.start - b.keyRange.start);
        const range = { start: members[0].keyRange.start, end: members[members.length - 1].value.range.end };
        const flattened: YEntry = { key: '_settings', keyRange: members[0].keyRange, value: { kind: 'map', entries: members, range } };
        const entries = block.entries.flatMap(entry => {
            if (entry.value === fields && fields.kind === 'map' && raw?.value.kind === 'map') {
                const rest = fields.entries.filter(item => item !== raw);
                const kept = rest.length ? [{ ...entry, value: { ...fields, entries: rest } }] : [];
                return groups.length ? kept : [flattened, ...kept];
            }
            return entry === groups[0] ? [flattened] : groups.includes(entry) ? [] : [entry];
        });
        return { entries, pipeline, flattened, inlineExtras: remainder.map(item => item.key) };
    }

    private isSettingMap(node: YValue): node is YMap {
        return node.kind === 'map' && !node.entries.some(entry => entry.key === '$ref');
    }

    private decodeSetting(node: YValue, type?: FieldType): LiveValue | undefined {
        if (type?.kind === 'object' && this.isSettingMap(node)) {
            // Leave absent fields absent. The engine fills defaults and inherited
            // material references on enable, and treats explicit null differently.
            const value: Live = Object.create(null);
            for (const entry of node.entries) {
                const child = this.decodeSetting(entry.value, type.fields[entry.key]);
                if (child !== undefined) value[entry.key] = child;
            }
            return value;
        }
        return this.decodeValue(node, type ? fieldTypeToKind(type) : null, type?.kind === 'primitive');
    }

    private readFields(
        block: YMap,
        table: ClassTable | undefined,
        live: Live,
        skip: Set<string>,
        extras?: [string, LiveValue][],
        userCid?: string,
        userFieldNames?: Map<string, string>,
    ): Map<string, LiveValue> {
        const values = new Map<string, LiveValue>();
        const ranges = this.record(live, block.range);
        const where = this.fieldDepth === 0 ? this.where : undefined;
        const path = where
            ? (where.object !== undefined ? ['$objects', where.object] : [where.block!, ...(where.component !== undefined ? [where.component] : [])])
            : undefined;
        if (path && !ranges.path) ranges.path = path;
        const assigned = new Set<string>();
        const { pipeline, flattened, entries, inlineExtras } = this.pipelineBlock(block, userCid);
        const claim = (name: string, entry: YEntry) => {
            if (assigned.has(name)) {
                this.error(DiagnosticCode.DUPLICATE_KEY, `Multiple assignments to serialized field ${name}`, entry.keyRange.start);
                return false;
            }
            assigned.add(name);
            return true;
        };
        const put = (name: string, entry: YEntry, kind: FieldKind, container: YMap, fields = false, isPrimitive = false, fieldDefault?: Json, alias?: string) => {
            if (!claim(name, entry)) return;
            const failures = this.failures;
            const top = this.fieldDepth === 0 && this.where !== undefined;
            this.fieldDepth++;
            const settings = name === '_settings' ? pipeline : undefined;
            const value = settings ? this.decodeSetting(entry.value, settings) : this.decodeValue(entry.value, kind, isPrimitive, fieldDefault);
            this.fieldDepth--;
            const isBrokenRef = value === undefined && entry.value.kind === 'map' && entry.value.entries.some(e => e.key === '$ref');
            if (top && this.failures !== failures) {
                this.keepEntry({ ...this.where!, ...(fields ? { fields } : {}) }, container, entry);
                if (value === undefined) {
                    if (!table?.byName.has(name) && isBrokenRef) {
                        if (extras) extras.push([name, null]);
                        else values.set(name, null);
                    }
                    return;
                }
            }
            if (value === undefined) {
                if (!table?.byName.has(name) && isBrokenRef) {
                    if (extras) extras.push([name, null]);
                    else values.set(name, null);
                }
                return;
            }
            if (table?.byName.has(name) || !extras) values.set(name, value);
            else extras.push([name, value]);
            if (alias && alias !== name) values.set(alias, value);
            ranges.members.set(name, {
                key: entry.keyRange,
                value: entry.value.range,
                ...(settings && entry.value.kind === 'map' ? { inline: entry.value } : {}),
                ...(entry === flattened && inlineExtras?.length ? { inlineExtras } : {}),
                ...(path ? { path: entry === flattened ? path : [...path, ...(fields ? ['$fields'] : []), entry.key] } : {}),
            });
        };
        for (const entry of entries) {
            if (skip.has(entry.key)) continue;
            if (entry.key === '$fields') {
                if (entry.value.kind !== 'map') {
                    this.error(DiagnosticCode.STRUCTURE, '$fields must be a mapping', entry.value.range.start);
                    continue;
                }
                for (const item of entry.value.entries) {
                    const field = table?.byName.get(item.key) ?? table?.byAlias.get(item.key);
                    if (this.rejectPrivate(field, item)) continue;
                    const { serialized, kind, isPrimitive, fieldDefault, alias } = this.fieldInput(field, userCid, item.key, item.value);
                    if (!field && serialized !== item.key) userFieldNames?.set(serialized, item.key);
                    put(serialized, item, kind, entry.value, true, isPrimitive, fieldDefault, alias);
                }
                continue;
            }
            if (entry.key === '$editorExtras') continue;
            const field = table?.byPublic.get(entry.key) ?? table?.byName.get(entry.key) ?? table?.byAlias.get(entry.key);
            if (this.rejectPrivate(field, entry)) continue;
            const { serialized, kind, isPrimitive, fieldDefault, alias } = this.fieldInput(field, userCid, entry.key, entry.value);
            if (!field && serialized !== entry.key) userFieldNames?.set(serialized, entry.key);
            if (field?.ldr || field?.projection === 'square') {
                this.fieldDepth++;
                for (const [target, value, authored] of this.projectedValues(field, entry, kind, isPrimitive)) {
                    if (!claim(target.name, entry)) continue;
                    values.set(target.name, value);
                    if (authored) {
                        ranges.members.set(target.name, {
                            key: authored.key, value: authored.value,
                            ...(path ? { path: [...path, entry.key, ...(authored.sub ? [authored.sub] : [])] } : {}),
                        });
                    }
                }
                this.fieldDepth--;
            } else put(serialized, entry, kind, block, false, isPrimitive, fieldDefault, alias);
        }
        return values;
    }

    private editorExtras(block: YMap, tsceneMeta?: JsonObject): LiveValue | undefined {
        const entry = block.entries.find(e => e.key === '$editorExtras');
        let extras: LiveValue | undefined;
        if (entry) {
            extras = this.decodeValue(entry.value, null);
        }
        if (tsceneMeta && this.options.editorExtras !== false) {
            const base: Live = isLive(extras) ? extras : {};
            base[TEXT_EXTRAS_KEY] = tsceneMeta as Live;
            extras = base;
        }
        return extras;
    }

    private compose(
        live: Live,
        table: ClassTable | undefined,
        values: Map<string, LiveValue>,
        block: YMap,
        extras: [string, LiveValue][] = [],
        tsceneMeta?: JsonObject,
        tail?: [string, LiveValue][],
    ) {
        if (table) {
            for (const field of table.fields) {
                if (field.name === '__editorExtras__') {
                    const value = values.has(field.name) ? values.get(field.name) : this.editorExtras(block, tsceneMeta);
                    if (value !== undefined) live[field.name] = value;
                    else this.fillDefault(live, field);
                    continue;
                }
                if (values.has(field.name)) live[field.name] = values.get(field.name)!;
                else this.fillDefault(live, field);
                if (field.alias && field.name in live) live[field.alias] = live[field.name];
            }
        }
        for (const [name, value] of values) if (!(name in live)) live[name] = value;
        for (const [name, value] of extras) live[name] = value;
        for (const [name, value] of tail ?? []) live[name] = value;
        for (const name of Object.keys(live)) if (live[name] === ABSENT) delete live[name];
    }

    private fillDefault(live: Live, field: FormatField) {
        if (!('value' in field.default)) return;
        live[field.name] = this.fromDefault(field.default.value as Json);
    }

    private fromDefault(value: Json): LiveValue {
        if (Array.isArray(value)) return value.map(item => this.fromDefault(item));
        if (!isObject(value)) return value;
        if (isObject(value.$object)) return new Ref(this.fromDefault(value.$object) as Live);
        const out: Live = {};
        for (const key in value) out[key] = this.fromDefault(value[key]);
        return out;
    }

    private fillNode(record: NodeRecord) {
        this.where = { block: this.emittedBlockKey(record) };
        if (record.instance) {
            this.fillInstance(record);
            return;
        }
        const isRoot = record === this.root;
        const live = record.live;
        const table = this.defaults.classes.get(String(live.__type__))!;
        const block = record.map;
        const skip = new Set([
            'id', 'parentId', '_id', 'rotation', '$asset',
            ...record.components.map(c => c.entry.key),
            ...(this.misspelledKeys.get(record) ?? []),
        ]);
        const extras: [string, LiveValue][] = [];
        const values = this.readFields(block, table, live, skip, extras);

        if (!isRoot && !values.has('_name')) values.set('_name', record.segments[record.segments.length - 1].name);
        else if (isRoot && this.kind === 'prefab' && !values.has('_name') && this.options.assetName) values.set('_name', this.options.assetName);
        if (!values.has('_parent')) values.set('_parent', record.parent && !record.mounted ? new Ref(record.parent.live) : null);
        if (!values.has('_children')) values.set('_children', record.children.map(child => new Ref(child.live)));
        if (!values.has('_components')) values.set('_components', record.components.map(component => new Ref(component.live)));

        const rotation = block.entries.find(e => e.key === 'rotation');
        if (rotation) {
            if (values.has('_lrot') || values.has('_euler')) {
                this.error(DiagnosticCode.DUPLICATE_KEY, 'rotation also assigns _lrot and _euler', rotation.keyRange.start);
            }
            const fields = this.readRotation(rotation);
            if (fields) {
                if (!values.has('_lrot')) values.set('_lrot', { __type__: 'cc.Quat', x: fields.quat[0], y: fields.quat[1], z: fields.quat[2], w: fields.quat[3] });
                if (!values.has('_euler')) values.set('_euler', { __type__: 'cc.Vec3', x: fields.euler[0], y: fields.euler[1], z: fields.euler[2] });
            }
        }
        const crossInstanceParent = Boolean(record.mounted || record.parent?.virtual || record.parent?.instance);
        const inherited = !crossInstanceParent && record.parent ? record.parent.layer : DEFAULT_LAYER;
        if (!values.has('_layer') && !isRoot) values.set('_layer', inherited);
        const layer = values.get('_layer');
        record.layer = typeof layer === 'number' ? layer : isRoot ? DEFAULT_LAYER : inherited;

        const id = block.entries.find(e => e.key === 'id');
        if (id && this.kind !== 'prefab') {
            this.error(DiagnosticCode.STRUCTURE, 'Node id is only valid in a prefab', id.keyRange.start);
        } else if (id && (id.value.kind !== 'scalar' || typeof id.value.value !== 'string')) {
            this.error(DiagnosticCode.STRUCTURE, 'Node id must be a fileId string', id.keyRange.start);
        }
        const parentAnchor = isRoot
            ? (this.options.sceneUuid ?? '')
            : (record.parent?.effectiveFileId ?? derivedFileId(this.options.sceneUuid ?? '', record.parent?.address ?? '.'));
        const localSeg = isRoot ? '.' : encodeAddress([record.idSegment ?? record.segments[record.segments.length - 1]]);
        const derivedNodeId = derivedChainedNodeFileId(parentAnchor, localSeg);
        record.effectiveFileId = derivedNodeId;
        if (this.kind === 'prefab' && !values.has('_prefab')) {
            const fileId = this.ownChainedFileId(id, derivedNodeId, record.address, undefined, this.inheritedIdsFor(record));
            record.effectiveFileId = fileId;
            values.set('_prefab', new Ref({ __type__: 'cc.PrefabInfo', root: new Ref(this.root.live), asset: new Ref(this.head), fileId }));
        }
        if (isRoot && (this.instanceRecords.length || this.kind === 'scene')) this.rootPrefabInfo(values);
        const hasExplicitId = block.entries.some(e => e.key === '_id');
        const tsceneMeta: JsonObject = {};
        if (isRoot && this.types.size) tsceneMeta.types = Object.fromEntries(this.types);
        if (hasExplicitId) tsceneMeta.preserveId = true;
        if (!isRoot && record.segments.length > 0) {
            const lastSeg = record.segments[record.segments.length - 1];
            tsceneMeta.stickyTag = lastSeg.tag ?? (lastSeg.occurrence > 1 ? String(lastSeg.occurrence) : '');
        }
        const meta: JsonObject | undefined = Object.keys(tsceneMeta).length ? { version: 1, ...tsceneMeta } : undefined;
        this.compose(live, table, values, block, extras, meta, [['_id', this.objectId(block, record, isRoot)]]);
        for (const component of record.components) this.fillComponent(record, component);
    }

    private collectReservedExplicitFileIds(entries: YEntry[]) {
        for (const entry of entries) {
            if (entry.value.kind !== 'map') continue;
            for (const field of entry.value.entries) {
                if (field.key === 'id' && field.value.kind === 'scalar' && typeof field.value.value === 'string') {
                    this.reservedExplicitFileIds.add(field.value.value);
                } else if (field.value.kind === 'map') {
                    const compId = field.value.entries.find(e => e.key === 'id');
                    if (compId && compId.value.kind === 'scalar' && typeof compId.value.value === 'string') {
                        this.reservedExplicitFileIds.add(compId.value.value);
                    }
                }
            }
        }
    }

    private inheritedIdsFor(record: NodeRecord): ReadonlySet<string> | undefined {
        let cur: NodeRecord | null = record;
        while (cur && !cur.mounted) {
            cur = cur.parent;
        }
        return cur?.parent ? this.inheritedIdsInScope(cur.parent) : undefined;
    }

    // A target map shares one namespace across nodes, components and nested instance roots.
    private inheritedIdsInScope(mountParent: NodeRecord): ReadonlySet<string> | undefined {
        const owner = mountParent.virtual?.owner ?? (mountParent.instance ? mountParent : undefined);
        if (!owner?.instance) return undefined;
        const scopePrefix = mountParent.virtual ? mountParent.virtual.chain.slice(0, -1) : [];
        const cacheKey = `${owner.address}\0${scopePrefix.join('\0')}`;
        const cached = this.inheritedIdsCache.get(cacheKey);
        if (cached) return cached;
        const ids = new Set<string>();
        const matchesScope = (chain: readonly string[], expectedLen: number) =>
            chain.length === expectedLen && scopePrefix.every((p, i) => chain[i] === p);
        for (const [fid, entries] of owner.instance.byFileId.entries()) {
            if (entries.some(entry => {
                const chain = 'component' in entry ? entry.component.chain : entry.virtual!.chain;
                return matchesScope(chain, scopePrefix.length + 1);
            })) {
                ids.add(fid);
            }
        }
        for (const [fid, entries] of owner.instance.byInstanceFileId.entries()) {
            if (entries.some(entry => matchesScope(entry.virtual!.chain, scopePrefix.length + 2))) {
                ids.add(fid);
            }
        }
        this.inheritedIdsCache.set(cacheKey, ids);
        return ids;
    }

    private lineNumberAt(offset: number | null): number | null {
        if (offset === null || offset < 0) return null;
        const limit = Math.min(offset, this.text.length);
        let line = 1;
        for (let i = 0; i < limit; i++) {
            if (this.text.charCodeAt(i) === 10) line++;
        }
        return line;
    }

    private reportDuplicateFileIds(): void {
        for (const [fileId, holders] of this.fileIds.entries()) {
            if (holders.length < 2) continue;
            const sorted = [...holders].sort((a, b) => (a.offset ?? Number.MAX_SAFE_INTEGER) - (b.offset ?? Number.MAX_SAFE_INTEGER));
            const labels = sorted.map(h => {
                const line = this.lineNumberAt(h.offset);
                return line !== null ? `${h.owner} (line ${line})` : h.owner;
            });
            this.error(
                DiagnosticCode.FILE_ID_DUPLICATE,
                `Duplicate fileId ${fileId} is shared by ${sorted.length} objects: ${labels.join(', ')}; delete the "id:" line on the copied block(s) to assign fresh ids`,
                sorted[0].offset,
                { candidates: sorted.map(h => h.owner) },
            );
        }
    }

    private ownChainedFileId(
        id: YEntry | undefined,
        derived: string,
        address: string,
        suffix?: string,
        avoid?: ReadonlySet<string>,
        isOccupied?: (candidate: string) => boolean,
    ): string {
        const explicit = id && id.value.kind === 'scalar' && typeof id.value.value === 'string' ? id.value.value : undefined;
        const owner = `${address}${suffix ? ` ${suffix}` : ''}`;
        let fileId: string;
        if (explicit !== undefined) {
            fileId = explicit;
            const offset = id ? id.keyRange.start : null;
            const holders = this.fileIds.get(fileId);
            if (holders !== undefined) {
                holders.push({ owner, offset });
            } else if (avoid?.has(fileId)) {
                const msg = `fileId ${fileId} of ${owner} collides with an inherited object of the source prefab; delete the "id:" line on the mounted block to assign a fresh id`;
                if (this.tolerantOverrides) {
                    this.warn(DiagnosticCode.FILE_ID_DUPLICATE, msg, offset);
                } else {
                    this.error(DiagnosticCode.FILE_ID_DUPLICATE, msg, offset);
                }
                this.fileIds.set(fileId, [{ owner, offset }]);
            } else {
                this.fileIds.set(fileId, [{ owner, offset }]);
            }
            return fileId;
        }
        // Implicit derived ID: salt if another node kept this derived ID explicitly (e.g. A renamed to B, then new A added)
        // or if an unpacked descendant in this file already carries H("unpack\0" + candidate + "\0" + srcId).
        fileId = derived;
        let salt = 1;
        while (this.fileIds.has(fileId) || this.reservedExplicitFileIds.has(fileId) || avoid?.has(fileId) || isOccupied?.(fileId)) {
            fileId = derivedChainedNodeFileId(derived, `#${salt++}`);
        }
        this.fileIds.set(fileId, [{ owner, offset: null }]);
        return fileId;
    }

    private rootPrefabInfo(values: Map<string, LiveValue>) {
        const existing = values.get('_prefab');
        const info: Live = existing instanceof LiveRef ? existing.target : { __type__: 'cc.PrefabInfo', fileId: this.options.sceneUuid ?? '' };
        values.set('_prefab', new Ref(info));
        this.rootInfo = info;
    }

    private fillInstance(record: NodeRecord) {
        const live = record.live;
        const block = record.map;
        const instance = record.instance!;
        const ranges = this.record(live, block.range);
        if (record.entry) ranges.path ??= [record.entry.key];
        const flags = block.entries.find(e => e.key === '$objFlags');
        const hasExplicitId = block.entries.some(e => e.key === '_id');
        const instMeta: JsonObject = {};
        if (hasExplicitId) instMeta.preserveId = true;
        if (record.segments.length > 0) {
            const lastSeg = record.segments[record.segments.length - 1];
            instMeta.stickyTag = lastSeg.tag ?? (lastSeg.occurrence > 1 ? String(lastSeg.occurrence) : '');
        }
        const extras = this.editorExtras(block, Object.keys(instMeta).length ? { version: 1, ...instMeta } : undefined);
        live._name = record.segments[record.segments.length - 1]?.name ?? '';
        live._objFlags = flags && flags.value.kind === 'scalar' && typeof flags.value.value === 'number' ? flags.value.value : 0;
        live.__editorExtras__ = extras ?? {};
        live._parent = record.parent && !record.mounted && !record.parent.virtual ? new Ref(record.parent.live) : null;
        live._children = [];
        live._components = [];
        live._prefab = new Ref(instance.info);
        live._id = this.objectId(block, record, false);
        const id = block.entries.find(e => e.key === 'id');
        const parentAnchor = record.parent
            ? (record.parent.effectiveFileId ?? derivedFileId(this.options.sceneUuid ?? '', record.parent.address))
            : (this.options.sceneUuid ?? '');
        const localSeg = record.segments.length ? encodeAddress([record.idSegment ?? record.segments[record.segments.length - 1]]) : '.';
        const derivedInstId = derivedChainedInstanceFileId(parentAnchor, localSeg);
        const sourceIds = (!id && this.reservedExplicitFileIds.size > 0 && instance.byFileId.size > 0)
            ? [...instance.byFileId.keys()]
            : undefined;
        const unpackedAnchorCollision = sourceIds
            ? (cand: string) => sourceIds.some(srcId => this.reservedExplicitFileIds.has(derivedUnpackedFileId(cand, srcId)))
            : undefined;
        const fileId = this.ownChainedFileId(
            id,
            derivedInstId,
            record.address,
            '$instance',
            this.inheritedIdsFor(record),
            unpackedAnchorCollision,
        );
        record.effectiveFileId = fileId;
        Object.assign(instance.prefabInstance, {
            fileId,
            ...(this.kind === 'prefab' ? { prefabRootNode: new Ref(this.root.live) } : {}),
            mountedChildren: [],
            mountedComponents: [],
            propertyOverrides: [],
            removedComponents: [],
        });
        const metadata = block.entries.find(e => e.key === '$instance');
        if (metadata) {
            if (metadata.value.kind !== 'map') {
                this.error(DiagnosticCode.STRUCTURE, '$instance must be a mapping', metadata.value.range.start);
            } else {
                for (const entry of metadata.value.entries) {
                    if (entry.key !== 'prefabRootNode') {
                        this.error(DiagnosticCode.STRUCTURE, `Unknown $instance field ${entry.key}`, entry.keyRange.start);
                        continue;
                    }
                    const value = this.decodeValue(entry.value, null);
                    if (value === null || (value instanceof LiveRef && ['cc.Node', 'cc.Scene'].includes(String(value.target.__type__)))) {
                        instance.prefabInstance.prefabRootNode = value;
                    } else {
                        this.error(DiagnosticCode.STRUCTURE, '$instance.prefabRootNode must be null or a reference to a saved node', entry.value.range.start);
                    }
                }
            }
        }
        for (const component of record.components) this.fillComponent(record, component);
    }

    private objectId(block: YMap, record: NodeRecord, isRoot: boolean, component?: string): LiveValue {
        const entry = block.entries.find(e => e.key === '_id');
        if (entry) return this.decodeValue(entry.value, null) ?? '';
        if (isRoot && this.kind === 'scene' && component === undefined) return this.options.sceneUuid ?? '';
        return derivedObjectId(this.kind, this.options.sceneUuid ?? '', record.address, component);
    }

    private readRotation(entry: YEntry): { euler: Vec3Tuple; quat: QuatTuple } | undefined {
        const value = entry.value;
        if (value.kind === 'seq') {
            const plain = plainValue(value);
            if (Array.isArray(plain) && plain.length === 3 && plain.every(v => typeof v === 'number')) {
                return rotationFields({ euler: plain as Vec3Tuple });
            }
            if (Array.isArray(plain) && plain.length === 4 && plain.every(v => typeof v === 'number')) {
                return rotationFields({ quaternion: plain as QuatTuple });
            }
            this.error(
                DiagnosticCode.STRUCTURE,
                'rotation must be [x, y, z] euler degrees, [x, y, z, w] quaternion or a mapping {euler: [x, y, z]} / {quaternion: [x, y, z, w]}',
                value.range.start,
            );
            return undefined;
        }
        if (value.kind !== 'map') {
            this.error(
                DiagnosticCode.STRUCTURE,
                'rotation must be [x, y, z] euler degrees, [x, y, z, w] quaternion or a mapping {euler: [x, y, z]} / {quaternion: [x, y, z, w]}',
                value.range.start,
            );
            return undefined;
        }
        const get = (key: string) => value.entries.find(e => e.key === key);
        const euler = get('euler');
        const quaternion = get('quaternion');
        const editor = get('editorEuler');
        const unknown = value.entries.find(e => !['euler', 'quaternion', 'editorEuler'].includes(e.key));
        if (unknown) {
            this.error(DiagnosticCode.STRUCTURE, `Unknown rotation key ${unknown.key}`, unknown.keyRange.start);
            return undefined;
        }
        if (euler && quaternion) {
            this.error(DiagnosticCode.ROTATION_CONFLICT, 'rotation declares both euler and quaternion', entry.keyRange.start);
            return undefined;
        }
        const tuple = (item: YEntry | undefined, length: number) => {
            const plain = item ? plainValue(item.value) : undefined;
            if (Array.isArray(plain) && plain.length === length && plain.every(v => typeof v === 'number')) return plain as number[];
            if (item) this.error(DiagnosticCode.TYPE_MISMATCH, `rotation.${item.key} must be ${length} numbers`, item.value.range.start);
            return undefined;
        };
        if (euler) {
            if (editor) {
                this.error(DiagnosticCode.STRUCTURE, 'editorEuler is only valid with quaternion', editor.keyRange.start);
                return undefined;
            }
            const e = tuple(euler, 3);
            return e ? rotationFields({ euler: e as Vec3Tuple }) : undefined;
        }
        if (quaternion) {
            const q = tuple(quaternion, 4);
            const ed = editor ? tuple(editor, 3) : undefined;
            if (!q || (editor && !ed)) return undefined;
            return rotationFields(ed ? { quaternion: q as QuatTuple, editorEuler: ed as Vec3Tuple } : { quaternion: q as QuatTuple });
        }
        this.error(DiagnosticCode.STRUCTURE, 'rotation needs euler or quaternion', entry.keyRange.start);
        return undefined;
    }

    private fillComponent(node: NodeRecord, component: ComponentRecord) {
        this.where = { block: this.emittedBlockKey(node), component: component.entry.key };
        const block = component.entry.value.kind === 'map'
            ? component.entry.value
            : component.entry.value.kind === 'scalar' && component.entry.value.value === null
                ? EMPTY_MAP
                : undefined;
        if (!block) {
            this.error(DiagnosticCode.STRUCTURE, `Component ${component.key} must be a mapping`, component.entry.value.range.start);
            return;
        }
        const live = component.live;
        this.checkStructuralFields(block, false);
        const table = component.builtin ?? this.defaults.classes.get('cc.Component')!;
        const user = !component.builtin;
        const userFields: [string, LiveValue][] = [];
        const userFieldNames = user ? new Map<string, string>() : undefined;
        const skip = new Set(['id', '_id']);
        const values = this.readFields(block, table, live, skip, userFields, user ? component.cid : undefined, userFieldNames);
        if (!values.has('node')) values.set('node', component.mounted ? null : new Ref(node.live));
        const id = block.entries.find(e => e.key === 'id');
        if (id && (id.value.kind !== 'scalar' || typeof id.value.value !== 'string')) {
            this.error(DiagnosticCode.STRUCTURE, 'Component id must be a fileId string', id.keyRange.start);
        }
        if (!values.has('__prefab') && (id || this.kind === 'prefab')) {
            const nodeAnchor = node.effectiveFileId ?? derivedFileId(this.options.sceneUuid ?? '', node.address);
            const derivedCompId = derivedChainedComponentFileId(nodeAnchor, component.key);
            const inheritedIds = component.mounted ? this.inheritedIdsInScope(node) : this.inheritedIdsFor(node);
            const fileId = this.ownChainedFileId(id, derivedCompId, node.address, component.key, inheritedIds);
            values.set('__prefab', new Ref({ __type__: 'cc.CompPrefabInfo', fileId }));
        }
        if (user) this.typeUserAssetFields(component.cid, userFields);
        const paired = table.fields.filter(field => field.ldr && values.has(field.name));
        const explicit = user ? userFields.map(([name]) => name) : paired.length ? paired.map(field => field.name) : undefined;
        const hasExplicitId = block.entries.some(e => e.key === '_id');
        const parsedComp = parseComponentKey(component.key);
        const tsceneMeta: JsonObject = {};
        if (explicit) tsceneMeta.explicitFields = explicit;
        if (userFieldNames && userFieldNames.size > 0) tsceneMeta.fieldNames = Object.fromEntries(userFieldNames);
        if (hasExplicitId) tsceneMeta.preserveId = true;
        if (parsedComp) {
            tsceneMeta.stickyTag = parsedComp.tag ?? (parsedComp.occurrence > 1 ? String(parsedComp.occurrence) : '');
        }
        const meta: JsonObject | undefined = Object.keys(tsceneMeta).length ? { version: 1, ...tsceneMeta } : undefined;
        this.compose(live, table, values, block, userFields, meta, [['_id', this.objectId(block, node, false, component.key)]]);
        if (component.mounted) this.mountComponent(node, component);
    }

    private typeUserAssetFields(cid: string, fields: [string, LiveValue][]) {
        const { fieldClass, assetClass } = this.options;
        if (!fieldClass && !assetClass) return;
        const typed = (value: LiveValue, declared: string | undefined): void => {
            if (Array.isArray(value)) {
                value.forEach(item => typed(item, declared));
                return;
            }
            if (!isLive(value) || value.__expectedType__ !== undefined) return;
            if (typeof value.__uuid__ !== 'string' && typeof value.__path__ !== 'string') return;
            const type = declared ?? (typeof value.__path__ === 'string' ? assetClass?.(value.__path__) : undefined);
            if (type) value.__expectedType__ = type;
        };
        for (const [name, value] of fields) {
            const resolved = fieldClass?.(cid, name);
            const declared = resolved?.status === 'class' ? resolved.cid : undefined;
            typed(value, declared);
        }
    }

    private fillTail(entry: YMap, live: Live) {
        const inner = entry.entries.find(e => e.key === '$object');
        if (inner) {
            const value = inner.value.kind === 'map' ? this.decodePlainMap(inner.value) : undefined;
            if (isLive(value)) Object.assign(live, value);
            return;
        }
        const raw = entry.entries.find(e => e.key === '$raw');
        if (raw) {
            this.readTypedRaw(entry, raw, live);
            return;
        }
        this.decodeTypedInto(entry, String(live.__type__), live);
    }

    private decodeTypedInto(map: YMap, rawType: string, live: Live, typeOffset?: number) {
        const cid = rawType ? this.resolveOptionalType(rawType, typeOffset ?? map.range.start) : '';
        const known = this.defaults.classes.get(cid);
        const table = known && !known.custom ? known : undefined;
        live.__type__ = cid;
        const extras: [string, LiveValue][] = [];
        const handler = cid === 'cc.ClickEvent' ? map.entries.find(e => e.key === 'component') : undefined;
        const values = this.readFields(
            map,
            table,
            live,
            new Set(['$type', '$inline', ...(handler ? ['component'] : [])]),
            extras,
            !table ? cid : undefined,
        );
        if (!table && extras.length) {
            this.typeUserAssetFields(cid, extras);
        }
        if (handler) {
            const name = handler.value.kind === 'scalar' && typeof handler.value.value === 'string' ? handler.value.value : undefined;
            if (name === undefined) {
                this.error(DiagnosticCode.STRUCTURE, 'component must name a component class', handler.value.range.start);
            } else {
                const resolved = this.resolveType(name, handler.value.range.start);
                if (resolved !== name || this.defaults.classes.has(name) || looksLikeCid(name)) values.set('_componentId', resolved);
                else values.set('component', name);
            }
        }
        this.compose(live, table, values, map, extras);
    }

    private imageSubAsset(value: string, kind: FieldKind, node: YValue): string | undefined {
        const sub = kind && 'object' in kind ? IMAGE_SUB_ASSETS[kind.object] : undefined;
        if (!sub || !this.options.assetClass) return undefined;
        if (value.startsWith('asset://')) {
            if (value.includes('@')) return undefined;
            if (this.options.assetClass(value) !== 'cc.ImageAsset' || this.options.assetClass(`${value}@${sub}`) !== (kind as { object: string }).object) {
                return undefined;
            }
            const fixed = `${value}@${sub}`;
            this.warn(
                DiagnosticCode.ASSET_REF_NONCANONICAL,
                `${value} is an image, not a ${(kind as { object: string }).object}; this reads as its sub-asset ${fixed} (validate --fix rewrites it)`,
                node.range.start,
                { candidates: [fixed], fix: [{ start: node.range.start, end: node.range.end, text: scalarText(fixed, true) }] },
            );
            return fixed;
        }
        const { path } = splitAssetFragment(value);
        if (this.options.assetClass(path) !== 'cc.ImageAsset' || this.options.assetClass(`${path}@${sub}`) !== (kind as { object: string }).object) {
            return undefined;
        }
        const fixed = `${path}@${sub}`;
        this.warn(
            DiagnosticCode.ASSET_REF_NONCANONICAL,
            `${path} is an image, not a ${(kind as { object: string }).object}; this reads as its sub-asset ${fixed} (validate --fix rewrites it)`,
            node.range.start,
            { candidates: [fixed], fix: [{ start: node.range.start, end: node.range.end, text: scalarText(fixed, true) }] },
        );
        return fixed;
    }

    private decodeAssetMapping(node: YMap, kind: FieldKind): Live | undefined {
        const parsed = parseAssetMappingNode(node);
        if (!parsed) return undefined;
        const { path, fragment: rawFragment, validUuid, rawType, explicitUuid } = parsed;
        if (path === undefined && !explicitUuid && !(kind && 'object' in kind)) return undefined;
        const isAliasPath = path !== undefined && path.startsWith('asset://');
        const fromFragment = path !== undefined && rawFragment !== undefined ? fragmentUuid(path, rawFragment) : undefined;
        const uuid = (path !== undefined && !isAliasPath ? this.assets.get(path) : undefined) ?? fromFragment ?? validUuid;
        const reference: Live = {};
        if (uuid !== undefined) reference.__uuid__ = uuid;
        if (path !== undefined) reference.__path__ = path;
        const expectedType = kind && 'object' in kind ? kind.object : rawType && looksLikeCid(rawType) ? rawType : undefined;
        if (expectedType) reference.__expectedType__ = expectedType;
        const fragment = path !== undefined && !isAliasPath && uuid !== undefined ? assetFragment(path, uuid) : undefined;
        const scalar = path !== undefined ? (fragment !== undefined ? `${path}#${fragment}` : path) : `uuid://${uuid}`;
        const shown = path !== undefined ? path : `uuid://${uuid}`;
        this.warn(
            DiagnosticCode.ASSET_REF_NONCANONICAL,
            `Asset reference written as a mapping; write the scalar ${shown}${path !== undefined && !isAliasPath ? '#<uuid>' : ''} (validate --fix rewrites it)`,
            node.range.start,
            this.isFlow(node) && (!isAliasPath || uuid === undefined)
                ? { fix: [{ start: node.range.start, end: node.range.end, text: scalarText(scalar, true) }] }
                : {},
        );
        return reference;
    }

    private decodePlainMap(map: YMap): LiveValue {
        const out: Live = {};
        for (const entry of map.entries) {
            if (entry.key === '$fields' && entry.value.kind === 'map') {
                for (const item of entry.value.entries) {
                    const value = this.decodeValue(item.value, null);
                    if (value !== undefined) out[item.key] = value;
                }
                continue;
            }
            const value = this.decodeValue(entry.value, null);
            if (value !== undefined) out[entry.key] = value;
        }
        return out;
    }

    private readTypedRaw(map: YMap, raw: YEntry, live: Live) {
        // The encoder pairs $type with a raw payload for opaque serialized objects.
        const payload = plainValue(raw.value);
        if (map.entries.length !== 2 || !isObject(payload) || !live.__type__
            || ('__type__' in payload && payload.__type__ !== live.__type__)) {
            this.error(DiagnosticCode.STRUCTURE, '$raw must contain a mapping matching $type, without other fields', raw.keyRange.start);
            return;
        }
        Object.assign(live, payload);
    }

    private inlineValue(node: YValue, cid: string, fieldDefault?: Json): LiveValue | undefined {
        const keys = this.defaults.valueTypes[cid];
        if (!Array.isArray(keys)) {
            this.error(DiagnosticCode.TYPE_UNKNOWN, `Unknown value type ${cid}`, node.range.start);
            return undefined;
        }
        const invalid = () => {
            this.error(DiagnosticCode.TYPE_MISMATCH, `Expected an inline ${cid} with numeric fields ${keys.join(', ')}`, node.range.start);
            return undefined;
        };
        if (node.kind === 'scalar' && node.value === null && fieldDefault === null) return null;
        if (node.kind !== 'map') return expandValueType(plainValue(node), cid, this.defaults) ?? invalid();

        let map = node;
        if (map.entries.length === 1) {
            const [entry] = map.entries;
            if (entry.key === '$' + cid.slice(3)) return expandValueType(plainValue(entry.value), cid, this.defaults) ?? invalid();
            if (entry.key === '$ref') {
                // $objects may be filled later. Read its definition, never its flat index.
                const target = deref(this.resolveRef(entry.value));
                const definition = target && this.tailDefinitions.get(target);
                if (!definition || target?.__type__ !== cid) return invalid();
                map = definition;
            }
        }
        const table = this.defaults.classes.get(cid);
        const out: Live = { __type__: cid };
        let typed = false;
        for (const entry of map.entries) {
            if (entry.value.kind !== 'scalar') return invalid();
            const value = entry.value.value;
            if (entry.key === '$type' || entry.key === '$inline' || entry.key === '__type__') {
                if (typed || value !== cid) return invalid();
                typed = true;
            } else {
                if (!keys.includes(entry.key) || typeof value !== 'number' || !Number.isFinite(value)) return invalid();
                out[entry.key] = value;
            }
        }
        for (const key of keys) {
            if (key in out) continue;
            const fallback = table?.byName.get(key);
            const value = isObject(fieldDefault) && key in fieldDefault ? fieldDefault[key] : fallback && fieldDefaultValue(fallback);
            if (typeof value !== 'number') return invalid();
            out[key] = value;
        }
        return out;
    }

    private decodeValue(node: YValue, kind: FieldKind, isPrimitive = false, fieldDefault?: Json): LiveValue | undefined {
        if (node.kind === 'map' && node.entries.length === 1 && node.entries[0].key === '$raw') {
            return plainValue(node.entries[0].value) as LiveValue;
        }
        if (kind && 'value' in kind) return this.inlineValue(node, kind.value, fieldDefault);
        if (node.kind === 'scalar') {
            const value = node.value;
            if (isPrimitive && !kind && fieldDefault != null && typeof value !== typeof fieldDefault) {
                this.error(DiagnosticCode.TYPE_MISMATCH, `Expected a ${typeof fieldDefault}, found ${JSON.stringify(value)}`, node.range.start);
                return undefined;
            }
            if (kind && 'bitmask' in kind) {
                if (typeof value === 'number' && Number.isInteger(value)) return value;
                const mask = decodeBitmask(kind, [value]);
                if (mask !== undefined) return mask;
                this.error(DiagnosticCode.BITMASK_INVALID, `Invalid bitmask ${JSON.stringify(value)}`, node.range.start);
                return undefined;
            }
            if (kind && 'enum' in kind && typeof value !== 'string' && typeof value !== 'number') {
                this.error(DiagnosticCode.TYPE_MISMATCH, 'Expected a number or an enum symbol', node.range.start);
                return undefined;
            }
            if (typeof value !== 'string') return value;
            if (kind && 'enum' in kind) {
                if (Object.prototype.hasOwnProperty.call(kind.enum, value)) {
                    return decodeCanonicalValue(value, fieldTypeFromFormatKind(kind)) as number;
                }
                this.error(
                    DiagnosticCode.ENUM_OUT_OF_RANGE,
                    `Unknown enum symbol ${value}; available symbols: ${Object.entries(kind.enum).map(([name, number]) => `${name}=${JSON.stringify(number)}`).join(', ')}`,
                    node.range.start,
                );
                return undefined;
            }
            if (!isPrimitive) {
                if (value.startsWith('db://')) {
                    const imageFrame = this.imageSubAsset(value, kind, node);
                    const split = imageFrame !== undefined ? { path: imageFrame, fragment: undefined } : splitAssetFragment(value);
                    const ownUuid = split.fragment !== undefined ? fragmentUuid(split.path, split.fragment) : undefined;
                    const uuid = ownUuid ?? this.assets.get(split.path);
                    const reference: Live = uuid === undefined ? { __path__: split.path } : { __uuid__: uuid, __path__: split.path };
                    if (kind && 'object' in kind) reference.__expectedType__ = kind.object;
                    return reference;
                }
                if (value.startsWith('asset://')) {
                    const imageFrame = this.imageSubAsset(value, kind, node);
                    const refText = imageFrame ?? value;
                    const resolvedUuid = this.options.resolveAlias?.(refText);
                    const reference: Live = resolvedUuid !== undefined
                        ? { __uuid__: resolvedUuid, __path__: refText }
                        : { __path__: refText };
                    if (kind && 'object' in kind) reference.__expectedType__ = kind.object;
                    return reference;
                }
                if (value.startsWith('uuid://')) {
                    const reference: Live = { __uuid__: value.slice('uuid://'.length) };
                    if (kind && 'object' in kind) reference.__expectedType__ = kind.object;
                    return reference;
                }
            }
            return value;
        }
        if (node.kind === 'seq') {
            if (kind && 'bitmask' in kind) {
                const value = decodeBitmask(kind, plainValue(node) as unknown[]);
                if (value !== undefined) return value;
                this.error(DiagnosticCode.BITMASK_INVALID, 'Unknown bitmask symbol', node.range.start);
                return undefined;
            }
            const element: FieldKind = kind && 'arrayOf' in kind
                ? { value: kind.arrayOf }
                : kind && 'arrayOfObject' in kind
                    ? { object: kind.arrayOfObject }
                    : null;
            const items: LiveValue[] = [];
            for (const item of node.items) {
                const value = this.decodeValue(item, element, isPrimitive);
                items.push(value === undefined ? null : value);
            }
            return items;
        }
        const keys = node.entries.map(e => e.key);
        const only = (key: string) => keys.length === 1 && keys[0] === key;
        if (only('$ref')) return this.resolveRef(node.entries[0].value);
        if (keys.includes('$ref')) {
            const extra = node.entries.filter(e => e.key !== '$ref').map(e => e.key);
            this.error(DiagnosticCode.REF_BROKEN, `$ref cannot share its mapping with ${extra.join(', ')}; write {$ref: {node: <address>, component: <type>}}`, node.range.start);
            return undefined;
        }
        const assetMapping = this.decodeAssetMapping(node, kind);
        if (assetMapping !== undefined) return assetMapping;
        if (only('$absent')) return ABSENT;
        if (keys.length === 1 && VALUE_MARKER.test(keys[0])) {
            const cid = `cc.${keys[0].slice(1)}`;
            const inner = node.entries[0].value;
            if (inner.kind === 'seq' && inner.items.length && inner.items.every(item => item.kind === 'seq' || (item.kind === 'scalar' && typeof item.value === 'string'))) {
                const items: LiveValue[] = [];
                for (const item of inner.items) {
                    const expanded = expandValueType(plainValue(item), cid, this.defaults);
                    if (!expanded) {
                        this.error(DiagnosticCode.TYPE_MISMATCH, `Invalid ${cid} value`, item.range.start);
                        return undefined;
                    }
                    items.push(expanded as Live);
                }
                return items;
            }
            const value = expandValueType(plainValue(inner), cid, this.defaults);
            if (value) return value as Live;
            this.error(DiagnosticCode.TYPE_MISMATCH, `Invalid ${cid} value`, node.range.start);
            return undefined;
        }
        if (only('$object')) {
            const inner = node.entries[0].value;
            return new Ref((inner.kind === 'map' ? this.decodePlainMap(inner) : {}) as Live);
        }
        if (only('$plain')) {
            const inner = node.entries[0].value;
            return inner.kind === 'map' ? this.decodePlainMap(inner) : {};
        }
        const typeEntry = node.entries.find(e => e.key === '$type');
        if (typeEntry) {
            const cid = typeEntry.value.kind === 'scalar' ? String(typeEntry.value.value) : '';
            if (keys.includes('$object') || keys.includes('$inline') || !cid) {
                this.error(DiagnosticCode.STRUCTURE, 'Expected a single object type marker', typeEntry.keyRange.start);
                return undefined;
            }
            if (this.defaults.valueTypes[cid]) return this.inlineValue(node, cid);
            const raw = node.entries.find(e => e.key === '$raw');
            const live: Live = {};
            if (raw) {
                live.__type__ = this.resolveOptionalType(cid, typeEntry.value.range.start);
                this.readTypedRaw(node, raw, live);
            } else this.decodeTypedInto(node, cid, live, typeEntry.value.range.start);
            return new Ref(live);
        }
        const inlineEntry = node.entries.find(e => e.key === '$inline');
        if (inlineEntry) {
            const live: Live = {};
            this.decodeTypedInto(node, inlineEntry.value.kind === 'scalar' ? String(inlineEntry.value.value) : '', live, inlineEntry.value.range.start);
            return live;
        }
        if (kind && 'object' in kind && this.defaults.classes.has(kind.object) && !this.defaults.valueTypes[kind.object]) {
            const live: Live = {};
            this.decodeTypedInto(node, kind.object, live);
            return new Ref(live);
        }
        return this.decodePlainMap(node);
    }

    private resolveRef(spec: YValue): LiveValue | undefined {
        if (spec.kind !== 'map') {
            this.error(DiagnosticCode.REF_BROKEN, '$ref must be a mapping: {$ref: {node: <address>}} or {$ref: {node: <address>, component: <type>}}', spec.range.start);
            return undefined;
        }
        const unknown = spec.entries.filter(item => !REF_KEYS.has(item.key));
        if (unknown.length) {
            this.error(DiagnosticCode.REF_BROKEN, `$ref has no key ${unknown.map(item => item.key).join(', ')}; it takes ${[...REF_KEYS].join(', ')}`, unknown[0].keyRange.start);
            return undefined;
        }
        const get = (key: string) => {
            const e = spec.entries.find(item => item.key === key);
            return e && e.value.kind === 'scalar' ? e.value.value : undefined;
        };
        if (get('asset') === true) return new Ref(this.head);
        const object = get('object');
        if (typeof object === 'string') {
            const target = this.tailObjectsByKey.get(object);
            if (target) return new Ref(target);
            const candidates = closest(object, [...this.tailObjectsByKey.keys()]);
            const hint = candidates.length ? ` (closest: ${candidates.join(', ')})` : '';
            this.error(
                DiagnosticCode.REF_BROKEN,
                `$ref object ${object} does not exist${hint}`,
                spec.range.start,
                candidates.length ? { candidates } : {},
            );
            return undefined;
        }
        if (typeof object === 'number') {
            const target = this.tailObjects[object];
            if (target) return new Ref(target);
            this.error(DiagnosticCode.REF_BROKEN, `$ref object ${object} does not exist`, spec.range.start);
            return undefined;
        }
        const missing = get('missing');
        if (typeof missing === 'number') return new Dangling(missing);
        const nodeAddress = get('node');
        if (typeof nodeAddress !== 'string') {
            this.error(DiagnosticCode.REF_BROKEN, '$ref needs node, object or asset', spec.range.start);
            return undefined;
        }
        let address: string;
        try {
            address = normalizeAddressInput(nodeAddress);
        } catch {
            this.error(DiagnosticCode.REF_BROKEN, `Invalid $ref node address ${nodeAddress}`, spec.range.start);
            return undefined;
        }
        let component = get('component');
        const occurrenceVal = get('occurrence');
        if (typeof occurrenceVal === 'number' && Number.isSafeInteger(occurrenceVal) && occurrenceVal >= 1 && typeof component === 'string' && !component.includes('~')) {
            component = componentKey(component, occurrenceVal);
        }
        const idEntry = spec.entries.find(item => item.key === 'id');
        const ids = idEntry ? this.refIdChain(idEntry.value) : undefined;
        if (ids === null) {
            this.error(DiagnosticCode.REF_BROKEN, '$ref id must be a fileId or a list of fileIds', idEntry!.value.range.start);
            return undefined;
        }
        let record = this.nodes.get(address) ?? this.virtuals.get(address) ?? this.aliases.get(address);
        const ruled = this.ruleRefById(record, address, component, ids, nodeAddress, idEntry?.value.range.start ?? spec.range.start);
        if (ruled === 'conflict') return undefined;
        if (ruled) {
            const oldComponent = component;
            record = ruled.record;
            if (ruled.component !== undefined) {
                component = ruled.component;
                if (!ruled.conflicted && !ruled.unpackedChain && typeof oldComponent === 'string' && ruled.component !== oldComponent) {
                    const compEntry = spec.entries.find(item => item.key === 'component');
                    if (compEntry) {
                        const occEntry = spec.entries.find(item => item.key === 'occurrence');
                        const fix: TextEdit[] = [{ start: compEntry.value.range.start, end: compEntry.value.range.end, text: keyText(ruled.component, this.isFlow(spec)) }];
                        const occRemove = occEntry ? this.removeEntry(occEntry) : undefined;
                        if (occRemove) fix.push(...occRemove);
                        this.warn(
                            DiagnosticCode.OVERRIDE_PATH_STALE,
                            `$ref component ${oldComponent} was renamed in the source prefab; it is ${ruled.component}`,
                            compEntry.value.range.start,
                            { fix },
                        );
                    }
                }
            }
            if (ruled.unpackedChain && idEntry && ids) {
                const fix: TextEdit[] = [this.replaceIdEntry(idEntry, ruled.unpackedChain)];
                if (record.address !== address) {
                    const nodeEntry = spec.entries.find(item => item.key === 'node');
                    if (nodeEntry) {
                        fix.push({ start: nodeEntry.value.range.start, end: nodeEntry.value.range.end, text: keyText(record.address, this.isFlow(spec)) });
                    }
                }
                if (typeof oldComponent === 'string' && ruled.component !== undefined && ruled.component !== oldComponent) {
                    const compEntry = spec.entries.find(item => item.key === 'component');
                    if (compEntry) {
                        fix.push({ start: compEntry.value.range.start, end: compEntry.value.range.end, text: keyText(ruled.component, this.isFlow(spec)) });
                        const occEntry = spec.entries.find(item => item.key === 'occurrence');
                        const occRemove = occEntry ? this.removeEntry(occEntry) : undefined;
                        if (occRemove) fix.push(...occRemove);
                    }
                }
                this.warn(
                    DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                    `$ref ${nodeAddress}${typeof oldComponent === 'string' ? ` ${oldComponent}` : ''} targets an unpacked prefab object; id ${ids.join('/')} folded to ${ruled.unpackedChain.join('/')}`,
                    idEntry.value.range.start,
                    { fix },
                );
            }
        }
        if (!record) {
            const nodePool = [...new Set([...this.nodes.keys(), ...this.virtuals.keys()])];
            const candidates = closest(address, nodePool);
            const hint = candidates.length ? ` (closest: ${candidates.join(', ')})` : '';
            const prefabInternal = Boolean(ids !== undefined && this.instanceOwnerOf(address, true) && !this.nodes.has(address));
            this.reportOverrideError(
                DiagnosticCode.REF_BROKEN,
                `$ref node ${nodeAddress} does not exist${hint}`,
                spec.range.start,
                {
                    ...(candidates.length ? { candidates } : {}),
                    ...(prefabInternal ? { prefabInternal: true as const } : {}),
                },
            );
            return undefined;
        }
        if (!ruled?.conflicted && !ruled?.unpackedChain && !this.isConflictRekeyed(record) && record.address !== address) {
            const entry = spec.entries.find(item => item.key === 'node')!;
            this.warn(
                DiagnosticCode.OVERRIDE_PATH_STALE,
                `$ref node ${nodeAddress} was renamed in the source prefab; it is ${record.address}`,
                entry.value.range.start,
                { fix: [{ start: entry.value.range.start, end: entry.value.range.end, text: keyText(record.address, this.isFlow(spec)) }] },
            );
        }
        if (record.virtual) {
            if (component === undefined) {
                if (!record.instance || ids !== undefined) return new VirtualTarget(record) as unknown as LiveValue;
            } else {
                const inheritedLookup = this.findInheritedComponent(record.virtual, String(component), spec.range.start);
                if (inheritedLookup.ambiguous) return undefined;
                if (inheritedLookup.component) {
                    if (!record.virtual.removed.has(inheritedLookup.component)) {
                        return new VirtualTarget(record, inheritedLookup.component) as unknown as LiveValue;
                    }
                    // Only an unanchored reference may resolve to a newly mounted replacement.
                    if (ids !== undefined) {
                        this.error(
                            DiagnosticCode.REF_BROKEN,
                            `$ref ${nodeAddress} ${component} targets id ${ids.join('/')} removed by -Components`,
                            spec.range.start,
                        );
                        return undefined;
                    }
                }
            }
        }
        if (component === undefined) return new Ref(record.live);
        const selector = typeof component === 'string' ? parseComponentKey(component) : undefined;
        const key = selector && componentKey(selector.type, selector.occurrence, selector.tag);
        const found = record.components.find(c => c.key === key)
            ?? (selector ? this.componentByType(record, selector.type, selector.occurrence, selector.tag) : undefined);
        if (!found) {
            const compPool = [...new Set([
                ...record.components.map(c => c.key),
                ...(record.virtual?.components.filter(c => !record.virtual!.removed.has(c)).map(c => c.key) ?? []),
            ])];
            const compCandidates = closest(String(component), compPool);
            const finalCandidates = compCandidates.length ? compCandidates : (compPool.length <= 5 ? compPool : []);
            const hint = finalCandidates.length ? ` (available: ${finalCandidates.join(', ')})` : '';
            this.reportOverrideError(
                DiagnosticCode.REF_BROKEN,
                `$ref component ${component} does not exist on ${nodeAddress}${hint}`,
                spec.range.start,
                {
                    ...(finalCandidates.length ? { candidates: finalCandidates } : {}),
                    ...(record.virtual && ids !== undefined ? { prefabInternal: true as const } : {}),
                },
            );
            return undefined;
        }
        return new Ref(found.live);
    }

    private refIdChain(value: YValue): string[] | null {
        if (value.kind === 'scalar') return typeof value.value === 'string' && value.value ? [value.value] : null;
        if (value.kind !== 'seq' || !value.items.length) return null;
        const chain = value.items.map(item => (item.kind === 'scalar' && typeof item.value === 'string' && item.value ? item.value : undefined));
        return chain.every((item): item is string => item !== undefined) ? chain : null;
    }

    private ruleRefById(
        record: NodeRecord | undefined,
        address: string,
        component: unknown,
        ids: string[] | undefined,
        written: string,
        offset: number,
    ): { record: NodeRecord; component?: string; conflicted?: boolean; unpackedChain?: string[] } | 'conflict' | undefined {
        const owner = record?.virtual?.owner ?? (record?.instance ? record : this.instanceOwnerOf(address, true));
        if (!owner?.instance) return undefined;
        const selector = typeof component === 'string' ? parseComponentKey(component) : undefined;
        const key = selector && componentKey(selector.type, selector.occurrence, selector.tag);
        const literalCompOf = (target: NodeRecord) =>
            target.virtual && component !== undefined ? this.findInheritedComponent(target.virtual, String(component)).component : undefined;
        const chainOf = (target: NodeRecord) =>
            target.virtual && (component === undefined ? target.virtual.chain : literalCompOf(target)?.chain);
        const segments = decodeAddress(address);
        const hit = !record?.virtual ? this.deepestVirtualPrefix(segments, owner) : undefined;
        const literal = hit?.node;
        const depth = hit?.depth ?? 0;
        const scopePrefix = (record?.virtual ?? literal?.virtual)?.chain.slice(0, -1);
        type Candidate = { record: NodeRecord; component?: string; cid?: string };
        const candidates = (wanted: string[]): Candidate[] =>
            (owner.instance!.byFileId.get(wanted[wanted.length - 1]) ?? []).flatMap(item => {
                const chain = 'component' in item ? item.component.chain : item.virtual?.chain;
                if (!chain || !this.sameIdChain(chain, wanted, scopePrefix)) return [];
                if ('component' in item) {
                    return component !== undefined ? [{ record: item.record, component: item.component.key, cid: item.component.type }] : [];
                }
                return component === undefined ? [{ record: item }] : [];
            });
        const label = (found: Candidate) =>
            found.component ? `${found.record.address} ${found.component}` : found.record.address;
        const typeConflict = (match: Candidate, wanted: string[]) => {
            if (!match.cid || typeof component !== 'string' || this.componentKeyMatchesType(component, match.cid)) return false;
            this.error(
                DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                `$ref ${written} requests ${component}, but id ${wanted.join('/')} names ${label(match)}`,
                offset,
                { candidates: [`${written} ${component}`, label(match)] },
            );
            return true;
        };
        const tryUnpackedRef = (wantedIds: string[]): { record: NodeRecord; component?: string; unpackedChain: string[] } | 'conflict' | undefined => {
            if (component === undefined) {
                const unpacked = this.resolveUnpackedNodeChain(owner, wantedIds);
                if (unpacked?.kind === 'conflict') {
                    this.reportUnpackedConflict(`$ref ${written}`, 'id', wantedIds, 'nodes', unpacked.candidates.map(c => c.address), offset);
                    return 'conflict';
                }
                if (unpacked?.kind === 'hit') return { record: unpacked.node, unpackedChain: unpacked.foldedChain };
                return undefined;
            }
            const unpacked = this.resolveUnpackedComponentInInstance(owner, wantedIds);
            if (unpacked?.kind === 'conflict') {
                this.reportUnpackedConflict(`$ref ${written}`, 'id', wantedIds, 'components', unpacked.candidates.map(c => `${c.record.address} ${c.component.key}`), offset);
                return 'conflict';
            }
            if (unpacked?.kind === 'hit') {
                const match = { record: unpacked.record, component: unpacked.component.key, cid: unpacked.component.type };
                if (typeConflict(match, wantedIds)) return 'conflict';
                return { record: unpacked.record, component: unpacked.component.key, unpackedChain: unpacked.foldedChain };
            }
            return undefined;
        };
        const checkRefDualHit = (wantedIds: string[], literalRec: NodeRecord, literalCompKey: string | undefined): boolean => {
            if (wantedIds.length < 2) return false;
            if (component === undefined) {
                return this.checkNodeDualHitConflict(`$ref ${written}`, 'id', owner, wantedIds, literalRec, offset);
            }
            const unpacked = this.resolveUnpackedComponentInInstance(owner, wantedIds);
            if (!unpacked) return false;
            const literalCompObj = literalCompKey
                ? literalRec.virtual?.components.find(c => c.key === literalCompKey)
                : undefined;
            const othersList = unpacked.kind === 'hit'
                ? (unpacked.component !== literalCompObj ? [unpacked] : [])
                : unpacked.candidates.filter(c => c.component !== literalCompObj);
            if (!othersList.length) return false;
            const curLabel = literalCompKey ? `${literalRec.address} ${literalCompKey}` : literalRec.address;
            const extraLabels = othersList.map(c => `${c.record.address} ${c.component.key}`);
            this.error(
                DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                `$ref ${written}: id ${wantedIds.join('/')} matches both ${curLabel} and unpacked component(s) ${extraLabels.join(', ')}`,
                offset,
                { candidates: [curLabel, ...extraLabels] },
            );
            return true;
        };
        if (record && !record.virtual && !ids) return undefined;
        if (record && chainOf(record)) {
            const chain = chainOf(record)!;
            const scope = record.virtual!.chain.slice(0, -1);
            if (!ids || this.sameIdChain(chain, ids, scope)) {
                if (ids && checkRefDualHit(ids, record, component !== undefined ? literalCompOf(record)?.key : undefined)) {
                    return 'conflict';
                }
                return undefined;
            }
            const others = candidates(ids);
            if (others.length) {
                if (others.length === 1 && typeConflict(others[0], ids)) return 'conflict';
                const literalComp = literalCompOf(record);
                if (literalComp && others.length === 1 && others[0].record === record && others[0].cid === literalComp.type) {
                    return { record: others[0].record, component: others[0].component };
                }
                const currentLabel = component !== undefined && key ? `${record.address} ${key}` : record.address;
                const message = `$ref ${written} names ${currentLabel} by path, but its id ${ids.join('/')} names ${others.map(label).join(', ')}`;
                const extra = { candidates: [currentLabel, ...others.map(label)] };
                if (others.length === 1) {
                    this.warn(DiagnosticCode.OVERRIDE_PATH_STALE, message, offset, extra);
                    return { record: others[0].record, component: others[0].component, conflicted: true };
                }
                this.error(DiagnosticCode.OVERRIDE_TARGET_CONFLICT, message, offset, extra);
                return 'conflict';
            }
            const unpackedHit = tryUnpackedRef(ids);
            if (unpackedHit) return unpackedHit;
            const currentLabel = component !== undefined && key ? `${record.address} ${key}` : record.address;
            this.reportOverrideError(
                DiagnosticCode.REF_BROKEN,
                `$ref id ${ids.join('/')} no longer exists in the source prefab (a different object now occupies ${currentLabel})`,
                offset,
                { candidates: [currentLabel], prefabInternal: true },
            );
            return 'conflict';
        }
        if (!ids && !record) {
            const staleNode = this.resolveStaleVirtualAddress(segments, owner)?.target;
            if (staleNode?.virtual) {
                if (component === undefined) return { record: staleNode };
                if (key) {
                    const comp = staleNode.virtual.components.find(c => c.key === key);
                    if (comp) return { record: staleNode, component: comp.key };
                }
            }
        }
        let wanted = ids;
        if (!wanted) {
            const virtual = literal?.virtual ?? owner.virtual;
            if (!virtual || (component === undefined && segments.length <= depth) || (component !== undefined && !key)) return undefined;
            const baseEffId = virtual.chain[virtual.chain.length - 1] || derivedFileId(virtual.sourceUuid, encodeAddress(virtual.sourceSegments));
            let targetNodeEffId = baseEffId;
            for (const seg of segments.slice(depth)) {
                targetNodeEffId = derivedChainedNodeFileId(targetNodeEffId, encodeAddress([seg]));
            }
            const leafId = key !== undefined ? derivedChainedComponentFileId(targetNodeEffId, key) : targetNodeEffId;
            wanted = [...virtual.chain.slice(0, -1), leafId];
        }
        const found = candidates(wanted);
        if (found.length > 1) {
            this.error(
                DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                `$ref ${written}: id ${wanted.join('/')} names several objects: ${found.map(label).join(', ')}`,
                offset,
                { candidates: found.map(label) },
            );
            return 'conflict';
        }
        if (ids && found.length === 0) {
            const unpackedHit = tryUnpackedRef(ids);
            if (unpackedHit) return unpackedHit;
            this.reportOverrideError(
                DiagnosticCode.REF_BROKEN,
                `$ref id ${ids.join('/')} no longer exists in the source prefab`,
                offset,
                { prefabInternal: true },
            );
            return 'conflict';
        }
        if (ids && found.length === 1) {
            if (typeConflict(found[0], ids) || checkRefDualHit(ids, found[0].record, found[0].component)) {
                return 'conflict';
            }
        }
        return found[0] ? { record: found[0].record, component: found[0].component } : undefined;
    }

    private instanceOwnerOf(address: string, includeAliases = false): NodeRecord | undefined {
        let segments: AddressSegment[];
        try {
            segments = decodeAddress(address);
        } catch {
            return undefined;
        }
        for (let i = segments.length; i > 0; i--) {
            const prefix = encodeAddress(segments.slice(0, i));
            const record = this.nodes.get(prefix) ?? this.virtuals.get(prefix) ?? (includeAliases ? this.aliases.get(prefix) : undefined);
            if (record?.instance) return record;
            if (record?.virtual) return record.virtual.owner;
        }
        return undefined;
    }

    private componentKeyMatchesType(compKey: string, cid: string): boolean {
        const parsed = parseComponentKey(compKey);
        if (!parsed) return true;
        const resolved = this.resolveClassId(parsed.type);
        if (resolved.ambiguous) return true;
        return (resolved.cid ?? parsed.type) === cid;
    }

    private componentByType(record: NodeRecord, type: string, occurrence: number, tag?: string): ComponentRecord | undefined {
        const resolved = this.resolveClassId(type);
        if (resolved.ambiguous) return undefined;
        const cid = resolved.cid ?? type;
        return record.components.find(c => {
            if (c.cid !== cid) return false;
            const parsed = parseComponentKey(c.key);
            return parsed !== undefined && parsed.occurrence === occurrence && (parsed.tag ?? undefined) === tag;
        });
    }

    private targetInfo(owner: NodeRecord, chain: string[]): Live {
        const instance = owner.instance!;
        const key = chain.join('\u0000');
        let info = instance.targets.get(key);
        if (!info) {
            info = { __type__: 'cc.TargetInfo', localID: [...chain] };
            instance.targets.set(key, info);
        }
        return info;
    }

    private override(owner: NodeRecord, chain: string[], path: string[], value: LiveValue) {
        const prefabInstance = owner.instance!.prefabInstance;
        const override = { __type__: 'CCPropertyOverrideInfo', targetInfo: new Ref(this.targetInfo(owner, chain)), propertyPath: path, value };
        (prefabInstance.propertyOverrides as LiveValue[]).push(new Ref(override));
        return override;
    }

    private mountComponent(node: NodeRecord, component: ComponentRecord) {
        const owner = node.instance ? node : node.virtual!.owner;
        const chain = node.virtual!.chain;
        const key = chain.join('\u0000');
        const instance = owner.instance!;
        let entry = instance.mountedComponents.get(key);
        if (!entry) {
            entry = { __type__: 'cc.MountedComponentsInfo', targetInfo: new Ref(this.targetInfo(owner, chain)), components: [] };
            instance.mountedComponents.set(key, entry);
            (instance.prefabInstance.mountedComponents as LiveValue[]).push(new Ref(entry));
        }
        (entry.components as LiveValue[]).push(new Ref(component.live));
    }

    private extractAllTargets(tail: Live[]) {
        if (!this.virtuals.size) return;
        const records = [...this.order, ...[...this.virtuals.values()].filter(record => !record.instance)];
        for (const record of records) for (const component of record.components) this.extractTargets(component.live, component.builtin);
        for (const record of this.order) this.extractTargets(record.live, this.nodeTable);
        for (const live of tail) this.extractTargets(live);
    }

    private extractTargets(live: Live, table?: ClassTable) {
        for (const key of Object.keys(live)) {
            const field = table?.byName.get(key);
            const name = field && field.public !== key && !table!.byName.has(field.public) ? field.public : key;
            this.collectTargets(live, key, [name], (path, target) => this.targetOverride(new Ref(live), null, path, target));
        }
    }

    private collectTargets(
        owner: Record<string, LiveValue> | LiveValue[],
        key: string | number,
        path: string[],
        found: (path: string[], target: VirtualTarget) => void,
        seen = new Set<object>(),
    ) {
        const value = (owner as Record<string, LiveValue>)[key as string];
        if ((value as unknown) instanceof VirtualTarget) {
            (owner as Record<string, LiveValue>)[key as string] = null;
            found(path, value as unknown as VirtualTarget);
            return;
        }
        if (value instanceof LiveRef && this.blockLives.has(value.target)) return;
        const container = value instanceof LiveRef ? value.target : value;
        if (!container || typeof container !== 'object' || seen.has(container)) return;
        seen.add(container);
        if (Array.isArray(container)) container.forEach((_, index) => this.collectTargets(container, index, [...path, String(index)], found, seen));
        else if (isLiveObject(container)) for (const child of Object.keys(container)) this.collectTargets(container, child, [...path, child], found, seen);
    }

    private targetOverride(source: LiveValue, sourceInfo: Live | null, path: string[], target: VirtualTarget) {
        const owner = target.record.virtual!.owner;
        const chain = target.component ? target.component.chain : target.record.virtual!.chain;
        this.targetOverrides.push({
            __type__: 'cc.TargetOverrideInfo',
            source,
            sourceInfo: sourceInfo ? new Ref(sourceInfo) : null,
            propertyPath: path,
            target: new Ref(owner.live),
            targetInfo: new Ref({ __type__: 'cc.TargetInfo', localID: [...chain] }),
        });
    }

    private collectOverrides(record: NodeRecord) {
        const virtual = record.virtual!;
        const owner = virtual.owner;
        const block = record.map;
        const nodeTable = this.nodeTable;
        const skip = new Set(['instance', 'id', '_id', '$objFlags', '$editorExtras', '$instance']);
        const assigned = new Map<string, LiveValue | undefined>();
        const claim = (chain: string[], path: string[], entry: YEntry) => {
            const key = JSON.stringify([chain, path]);
            if (assigned.has(key)) {
                this.error(DiagnosticCode.DUPLICATE_KEY, `Multiple overrides of ${path.join('.')}`, entry.keyRange.start);
                return false;
            }
            assigned.set(key, undefined);
            // A later replacement of an array or item would erase earlier indexed edits.
            if (path.some(part => /^\d+$/.test(part)) || path[path.length - 1] === 'length') {
                for (let i = 1; i < path.length; i++) {
                    const parent = JSON.stringify([chain, path.slice(0, i)]);
                    if (!assigned.has(parent)) assigned.set(parent, undefined);
                }
            }
            return true;
        };
        const sourceOf = (chain: string[]) => chain === virtual.chain
            ? virtual.source : virtual.components.find(c => c.chain === chain)?.source;
        const currentValue = (chain: string[], path: string[]) => {
            // An earlier whole-array or item assignment takes precedence over the source.
            for (let i = path.length; i > 0; i--) {
                const value = assigned.get(JSON.stringify([chain, path.slice(0, i)]));
                if (value === undefined) continue;
                return i === path.length ? value : resolveLivePathValue({ value }, ['value', ...path.slice(i)]);
            }
            const source = sourceOf(chain);
            return source && resolveLivePathValue(source, path);
        };
        const arrays = new Map<string, {
            chain: string[]; path: string[]; required: number; length?: LiveValue;
        }>();
        const arrayAt = (chain: string[], path: string[]) => {
            const key = JSON.stringify([chain, path]);
            if (!arrays.has(key)) arrays.set(key, { chain, path, required: 0 });
            return arrays.get(key)!;
        };
        const overrideValue = (chain: string[], path: string[], targetPath: string[], value: LiveValue | undefined) => {
            if (value === undefined) return;
            for (let i = 1; i < path.length; i++) {
                if (!/^\d+$/.test(path[i])) continue;
                const array = arrayAt(chain, path.slice(0, i));
                array.required = Math.max(array.required, Number(path[i]) + 1);
                if (i === path.length - 1) continue;
                // Growing an array creates holes, not the objects needed for subfield writes.
                const item = currentValue(chain, path.slice(0, i + 1));
                if (!isLiveObject(item) && !deref(item) && !Array.isArray(item)) {
                    this.error(DiagnosticCode.OVERRIDE_FIELD_INVALID,
                        `${record.address} cannot override ${path.join('.')}: assign ${array.path.join('.')}[${path[i]}] first`, block.range.start);
                    return;
                }
            }
            if (path.length > 1 && path[path.length - 1] === 'length') {
                arrayAt(chain, path.slice(0, -1)).length = value;
            }
            assigned.set(JSON.stringify([chain, path]), value);
            const holder: Record<string, LiveValue> = { value };
            this.collectTargets(holder, 'value', targetPath, (subPath, target) =>
                this.targetOverride(new Ref(owner.live), this.targetInfo(owner, chain), subPath, target),
            );
            if (holder.value === null && value !== null) return;
            return this.override(owner, chain, path, holder.value);
        };
        const overrideHome = (component?: string) => ({
            under: owner.entry!.key,
            blockAfter: this.previousKeys.get(record.entry!.key) ?? null,
            blockIndex: this.positions.get(record.entry!.key),
            ...(component !== undefined
                ? { componentAfter: (() => { const i = block.entries.findIndex(e => e.key === component); return i > 0 ? block.entries[i - 1].key : null; })() }
                : {}),
        });
        const guarded = (where: Omit<KeptEntry, 'after' | 'value'>, container: YMap, entry: YEntry, apply: () => void) => {
            const failures = this.failures;
            apply();
            if (this.keeping && this.failures !== failures) this.keepEntry({ ...where, ...overrideHome(where.component) }, container, entry);
        };
        const overrideField = (chain: string[], table: ClassTable | undefined, key: string, entry: YEntry, userCid?: string) => {
            const [head, ...rest] = splitPath(key);
            const field = table?.byPublic.get(head) ?? table?.byName.get(head) ?? table?.byAlias.get(head);
            if (this.rejectPrivate(field, entry, head)) return;
            if (table && !field) {
                const fieldCandidates = closest(head, [...table.byPublic.keys()]);
                const hint = fieldCandidates.length ? ` (closest: ${fieldCandidates.join(', ')})` : '';
                this.error(
                    DiagnosticCode.OVERRIDE_FIELD_INVALID,
                    `${key} is not a field of ${table.cid}; write fields the class does not declare under $fields${hint}`,
                    entry.keyRange.start,
                    fieldCandidates.length ? { candidates: fieldCandidates } : {},
                );
                return;
            }
            const input = this.fieldInput(field, userCid, head, entry.value);
            const path = [input.serialized, ...rest];
            if (!claim(chain, path, entry)) return;
            const targetPath = field && field.public !== field.name && !table!.byName.has(field.public) ? [field.public, ...rest] : path;
            const rawKind = input.kind;
            const indexed = rest.length === 1 && /^\d+$/.test(rest[0]);
            const kind: FieldKind = !rest.length
                ? rawKind
                : indexed && rawKind
                    ? ('arrayOfObject' in rawKind ? { object: rawKind.arrayOfObject } : 'arrayOf' in rawKind ? { value: rawKind.arrayOf } : null)
                    : null;
            const isPrimitive = (!rest.length || indexed) && input.isPrimitive;
            if (!rest.length && (field?.ldr || field?.projection === 'square')) {
                for (const [target, value] of this.projectedValues(field, entry, kind, isPrimitive, true)) {
                    overrideValue(chain, [target.name], [target.name], value);
                }
            } else overrideValue(chain, path, targetPath, this.decodeValue(entry.value, kind, isPrimitive, rest.length ? undefined : input.fieldDefault));
        };
        const overrideRaw = (chain: string[], table: ClassTable | undefined, key: string, entry: YEntry, userCid?: string) => {
            if (userCid) return overrideField(chain, table, key, entry, userCid);
            // Built-in legacy overrides under $fields preserve the literal path, even for old aliases.
            const path = key.split('.');
            if (!claim(chain, path, entry)) return;
            const stored = table?.byName.get(path[0]) ?? table?.byAlias.get(path[0]);
            if (this.rejectPrivate(stored, entry, path[0])) return;
            const field = path.length === 1 ? stored : undefined;
            const { kind, isPrimitive, fieldDefault } = this.fieldInput(field, undefined, path[0], entry.value);
            overrideValue(chain, path, path, this.decodeValue(entry.value, kind, isPrimitive, fieldDefault));
        };

        let named = false;
        for (const entry of block.entries) {
            const key = entry.key;
            if (key === 'id' || key === 'parentId' || (skip.has(key) && record.instance)) continue;
            if (key === 'name') {
                if (!claim(virtual.chain, ['_name'], entry)) continue;
                named = true;
                const value = this.decodeValue(entry.value, null);
                if (value !== undefined) this.override(owner, virtual.chain, ['_name'], value);
                continue;
            }
            if (key === 'rotation') {
                if (!claim(virtual.chain, ['_lrot'], entry) || !claim(virtual.chain, ['_euler'], entry)) continue;
                const fields = this.readRotation(entry);
                if (fields) {
                    this.override(owner, virtual.chain, ['_lrot'], { __type__: 'cc.Quat', x: fields.quat[0], y: fields.quat[1], z: fields.quat[2], w: fields.quat[3] });
                    this.override(owner, virtual.chain, ['_euler'], { __type__: 'cc.Vec3', x: fields.euler[0], y: fields.euler[1], z: fields.euler[2] });
                }
                continue;
            }
            const blockKey = this.emittedBlockKey(record);
            if (key === '$fields') {
                if (entry.value.kind !== 'map') {
                    this.error(DiagnosticCode.STRUCTURE, '$fields must be a mapping', entry.value.range.start);
                    continue;
                }
                for (const item of entry.value.entries) {
                    guarded({ block: blockKey, fields: true }, entry.value, item, () => overrideRaw(virtual.chain, nodeTable, item.key, item));
                }
                continue;
            }
            if (key === '-Components') {
                if (entry.value.kind === 'map') {
                    const scopePrefix = virtual.chain.slice(0, -1);
                    const missingItems: { item: YEntry; idChain: string[] }[] = [];
                    const claimedRemovedKeys = new Set<string>(entry.value.entries.map(e => e.key));
                    for (const item of entry.value.entries) {
                        const idChain = this.refIdChain(item.value);
                        if (idChain === null) {
                            this.error(DiagnosticCode.STRUCTURE, `-Components entry ${item.key} must specify a fileId or list of fileIds`, item.value.range.start);
                            continue;
                        }
                        const matched = virtual.components.find(c => this.sameIdChain(c.chain, idChain, scopePrefix));
                        if (!matched) {
                            const unpacked = this.resolveUnpackedComponentOnVirtual(virtual, idChain);
                            if (unpacked?.kind === 'conflict') {
                                this.reportUnpackedConflict(`${record.address} -Components ${item.key}`, 'id', idChain, 'components', unpacked.candidates.map(c => c.key), item.keyRange.start);
                                continue;
                            }
                            if (unpacked?.kind === 'hit') {
                                if (!this.componentKeyMatchesType(item.key, unpacked.component.type)) {
                                    this.error(
                                        DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                                        `${record.address} -Components ${item.key} names one component type by key but unpacked id ${idChain.join('/')} names ${unpacked.component.key}`,
                                        item.keyRange.start,
                                        { candidates: [item.key, unpacked.component.key] },
                                    );
                                    continue;
                                }
                                const canRename = unpacked.component.key !== item.key && !claimedRemovedKeys.has(unpacked.component.key);
                                if (canRename) claimedRemovedKeys.add(unpacked.component.key);
                                const fix: TextEdit[] = [
                                    ...(canRename ? this.renameKey(item, unpacked.component.key) : []),
                                    this.replaceIdEntry(item, unpacked.foldedChain),
                                ];
                                this.warn(
                                    DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
                                    `${record.address} -Components ${item.key} targets an unpacked prefab component; id ${idChain.join('/')} folded to ${unpacked.foldedChain.join('/')}`,
                                    item.value.range.start,
                                    { fix },
                                );
                                (owner.instance!.prefabInstance.removedComponents as LiveValue[]).push(new Ref({ __type__: 'cc.TargetInfo', localID: [...unpacked.component.chain] }));
                                continue;
                            }
                            missingItems.push({ item, idChain });
                            continue;
                        }
                        if (this.checkComponentDualHitConflict(`${record.address} -Components ${item.key}`, virtual, idChain, matched, item.keyRange.start)) {
                            continue;
                        }
                        if (!this.componentKeyMatchesType(item.key, matched.type)) {
                            this.error(
                                DiagnosticCode.OVERRIDE_TARGET_CONFLICT,
                                `${record.address} -Components ${item.key} names one component type by key but id ${idChain.join('/')} names ${matched.key}`,
                                item.keyRange.start,
                                { candidates: [item.key, matched.key] },
                            );
                            continue;
                        }
                        if (matched.key !== item.key) {
                            this.warn(
                                DiagnosticCode.OVERRIDE_PATH_STALE,
                                `${record.address} -Components ${item.key} was reordered in the source prefab; its id names ${matched.key}`,
                                item.keyRange.start,
                                { fix: this.renameKey(item, matched.key) },
                            );
                        }
                        (owner.instance!.prefabInstance.removedComponents as LiveValue[]).push(new Ref({ __type__: 'cc.TargetInfo', localID: [...matched.chain] }));
                    }
                    for (let i = 0; i < missingItems.length; i++) {
                        const { item, idChain } = missingItems[i];
                        const availComps = virtual.components.map(c => c.key);
                        const compCandidates = closest(item.key, availComps);
                        const finalCandidates = compCandidates.length ? compCandidates : (availComps.length <= 5 ? availComps : []);
                        const hint = finalCandidates.length ? ` (available: ${finalCandidates.join(', ')})` : '';
                        this.reportOverrideError(
                            DiagnosticCode.OVERRIDE_TARGET_MISSING,
                            `${record.address} -Components ${item.key} targets id ${idChain.join('/')} which no longer exists in the source prefab${hint}`,
                            item.keyRange.start,
                            {
                                ...(finalCandidates.length ? { candidates: finalCandidates } : {}),
                            },
                        );
                    }
                    continue;
                }
                const selectors = plainValue(entry.value);
                if (!Array.isArray(selectors) || selectors.some(item => typeof item !== 'string')) {
                    this.error(DiagnosticCode.STRUCTURE, '-Components must be a list of component keys or a key-to-fileId map', entry.value.range.start);
                    continue;
                }
                const removedLookups = selectors.map(selector => this.findInheritedComponent(virtual, selector, entry.value.range.start));
                if (removedLookups.some(r => r.ambiguous)) continue;
                const removed = removedLookups.map(r => r.component);
                for (const component of removed) {
                    if (component) {
                        (owner.instance!.prefabInstance.removedComponents as LiveValue[]).push(new Ref({ __type__: 'cc.TargetInfo', localID: [...component.chain] }));
                    }
                }
                const missingSelectors = selectors.filter((_, i) => !removed[i]);
                if (missingSelectors.length > 0) {
                    const availComps = virtual.components.map(c => c.key);
                    for (let i = 0; i < missingSelectors.length; i++) {
                        const missing = missingSelectors[i];
                        const compCandidates = closest(missing, availComps);
                        const finalCandidates = compCandidates.length ? compCandidates : (availComps.length <= 5 ? availComps : []);
                        const hint = finalCandidates.length ? ` (available: ${finalCandidates.join(', ')})` : '';
                        this.reportOverrideError(
                            DiagnosticCode.OVERRIDE_TARGET_MISSING,
                            `${record.address} has no inherited component ${missing}${hint}`,
                            entry.value.range.start,
                            {
                                ...(finalCandidates.length ? { candidates: finalCandidates } : {}),
                            },
                        );
                    }
                }
                continue;
            }
            if (key.startsWith('+')) continue;
            const [head] = splitPath(key);
            if (nodeTable.byPublic.has(head) || nodeTable.byName.has(head)) {
                guarded({ block: blockKey }, block, entry, () => overrideField(virtual.chain, nodeTable, key, entry));
                continue;
            }
            const component = virtual.resolved.get(key);
            if (!component) continue;
            if (entry.value.kind !== 'map') {
                if (!(entry.value.kind === 'scalar' && entry.value.value === null)) {
                    this.error(DiagnosticCode.STRUCTURE, `Component ${key} must be a mapping`, entry.value.range.start);
                }
                continue;
            }
            const builtin = this.defaults.classes.get(component.type);
            const table = builtin && builtin.kind === 'component' && !builtin.custom ? builtin : undefined;
            const componentMap = entry.value;
            this.checkStructuralFields(componentMap, false, true);
            const userCid = !table ? component.type : undefined;
            const { entries, pipeline, flattened, inlineExtras } = this.pipelineBlock(componentMap, userCid);
            for (const item of entries) {
                if (item.key === 'id') continue;
                if (pipeline && item.key === '_settings') {
                    // Patch individual leaves when the prefab supplies their owner.
                    // The engine skips writes through absent intermediate objects.
                    const apply = (entry: YEntry, path: string[], type: FieldType | undefined) => {
                        if (type?.kind === 'object' && this.isSettingMap(entry.value)
                            && isLiveObject(currentValue(component.chain, path))) {
                            for (const child of entry.value.entries) apply(child, [...path, child.key], type.fields[child.key]);
                        } else if (claim(component.chain, path, entry)) {
                            const override = overrideValue(component.chain, path, path, this.decodeSetting(entry.value, type));
                            if (!override) return;
                            const authored = inlineExtras?.includes(path[1]) ? ['$fields', ...path] : flattened ? path.slice(1) : path;
                            this.record(override, entry.value.range).members.set('value', {
                                key: entry.keyRange, value: entry.value.range, path: [blockKey, key, ...authored],
                                ...(entry.value.kind === 'map' ? { inline: entry.value } : {}),
                                ...(path.length === 1 && inlineExtras?.length ? { inlineExtras } : {}),
                            });
                        }
                    };
                    apply(item, ['_settings'], pipeline);
                    continue;
                }
                if (item.key === '$fields') {
                    if (item.value.kind !== 'map') {
                        this.error(DiagnosticCode.STRUCTURE, '$fields must be a mapping', item.value.range.start);
                        continue;
                    }
                    const fieldsMap = item.value;
                    for (const raw of fieldsMap.entries) {
                        guarded({ block: blockKey, component: key, fields: true }, fieldsMap, raw, () => overrideRaw(component.chain, table, raw.key, raw, userCid));
                    }
                    continue;
                }
                guarded({ block: blockKey, component: key }, componentMap, item, () => overrideField(component.chain, table, item.key, item, userCid));
            }
        }
        // The engine ignores out-of-bounds writes. Grow once per array, without truncating inherited entries.
        for (const { chain, path, required, length } of arrays.values()) {
            if (!required) continue;
            const inherited = currentValue(chain, path);
            const name = `${record.address} ${sourceOf(chain)?.__type__}.${path.join('.')}`;
            if (required > 0xffffffff || (length !== undefined
                && (typeof length !== 'number' || !Number.isInteger(length) || length < required || length > 0xffffffff))) {
                this.error(DiagnosticCode.OVERRIDE_FIELD_INVALID, `${name} needs a valid array length of at least ${required}`, block.range.start);
            } else if (length === undefined) {
                if (!Array.isArray(inherited)) {
                    this.error(DiagnosticCode.OVERRIDE_FIELD_INVALID, `Cannot determine ${name}.length for the indexed override`, block.range.start);
                } else if (inherited.length < required) {
                    this.override(owner, chain, [...path, 'length'], required);
                }
            }
        }
        if (record.instance && !named) {
            const name = record.segments[record.segments.length - 1]?.name;
            if (name !== undefined && name !== virtual.source._name) this.override(owner, virtual.chain, ['_name'], name);
        }
    }

    private finishInstances() {
        const visit = (record: NodeRecord) => {
            if (record.virtual && (record.instance || record.map !== EMPTY_MAP)) this.collectOverrides(record);
            for (const child of record.children) {
                if (child.mounted) {
                    const owner = record.instance ? record : record.virtual!.owner;
                    const key = record.virtual!.chain.join('\u0000');
                    let entry = owner.instance!.mountedChildren.get(key);
                    if (!entry) {
                        entry = { __type__: 'cc.MountedChildrenInfo', targetInfo: new Ref(this.targetInfo(owner, record.virtual!.chain)), nodes: [] };
                        owner.instance!.mountedChildren.set(key, entry);
                        (owner.instance!.prefabInstance.mountedChildren as LiveValue[]).push(new Ref(entry));
                    }
                    (entry.nodes as LiveValue[]).push(new Ref(child.live));
                }
                visit(child);
            }
        };
        visit(this.root);
        const roots: LiveValue[] = [];
        const collect = (record: NodeRecord) => {
            if (record.instance) roots.push(new Ref(record.live));
            for (const child of record.children) collect(child);
        };
        collect(this.root);
        // Array .length overrides must precede element overrides so applyPropertyOverrides keeps resized elements.
        for (const instRecord of this.instanceRecords) {
            const list = instRecord.instance?.prefabInstance.propertyOverrides;
            if (!Array.isArray(list) || list.length < 2) continue;
            const pathOf = (item: LiveValue): string[] => {
                const obj = item instanceof Ref ? item.target : undefined;
                return Array.isArray(obj?.propertyPath) ? (obj.propertyPath as string[]) : [];
            };
            const targetOf = (item: LiveValue): Live | undefined => {
                const obj = item instanceof Ref ? item.target : undefined;
                return obj?.targetInfo instanceof Ref ? obj.targetInfo.target : undefined;
            };
            const lenItems = list
                .filter(item => {
                    const p = pathOf(item);
                    return p.length >= 2 && p[p.length - 1] === 'length' && targetOf(item) !== undefined;
                })
                .sort((a, b) => pathOf(a).length - pathOf(b).length);
            if (!lenItems.length) continue;
            for (const lenItem of lenItems) {
                const target = targetOf(lenItem);
                const lenSegs = pathOf(lenItem).slice(0, -1);
                const curIdx = list.indexOf(lenItem);
                const firstElemIdx = list.findIndex((item, idx) => {
                    if (idx >= curIdx || targetOf(item) !== target) return false;
                    const p = pathOf(item);
                    return p.length > lenSegs.length
                        && lenSegs.every((seg, i) => p[i] === seg)
                        && /^\d+$/.test(p[lenSegs.length]);
                });
                if (firstElemIdx >= 0) {
                    list.splice(curIdx, 1);
                    list.splice(firstElemIdx, 0, lenItem);
                }
            }
        }
        const info = this.rootInfo!;
        if (this.targetOverrides.length) info.targetOverrides = this.targetOverrides.map(override => new Ref(override));
        info.nestedPrefabInstanceRoots = roots;
        const expander = new PrefabExpander(this.options.prefabLoader!);
        expander.expandDocument(this.root.live);
        for (const issue of expander.issues) this.error(issue.code, issue.message, null);
        const discard = new WeakSet<LiveObject>();
        const walk = (node: LiveObject) => {
            const nodeInfo = deref(node._prefab);
            const isInstanceRoot = Boolean(deref(nodeInfo?.instance));
            if (isInstanceRoot && nodeInfo) {
                delete nodeInfo.nestedPrefabInstanceRoots;
                delete nodeInfo.targetOverrides;
            } else if (expander.inherited.has(node)) {
                discard.add(node);
            }
            for (const component of liveComponents(node)) if (expander.inherited.has(component)) discard.add(component);
            liveChildren(node).forEach(walk);
            // Match Cocos engine node serialization (`Node[serializeTag]`): a syncable prefab instance root
            // must not emit `null` placeholders for discarded inherited children/components in saved JSON;
            // runtime/editor expansion recreates inherited subtrees from `PrefabInfo.asset` and applies mounts.
            if (isInstanceRoot) {
                node._children = [];
                node._components = [];
            }
        };
        walk(this.root.live);
        this.discard = discard;
    }

    private blockInfos(indexOf: Map<Live, number>): BlockInfo[] {
        const records = new Map<YEntry, NodeRecord>();
        for (const record of [...this.nodes.values(), ...this.virtuals.values()]) if (record.entry) records.set(record.entry, record);
        const kept = new Set(this.kept.filter(entry => entry.key === undefined).map(entry => entry.block));
        return this.blockEntries.flatMap(entry => {
            const record = records.get(entry);
            let address: string;
            try {
                address = parseOperationAddress(entry.key).address;
            } catch {
                return [];
            }
            const kind: BlockInfo['kind'] = kept.has(entry.key) && !record?.instance
                ? 'kept'
                : record?.mounted
                    ? 'mounted'
                    : record?.instance
                        ? 'instance'
                        : record?.virtual
                            ? 'override'
                            : 'node';
            const objectIndex = record && kind !== 'override' && kind !== 'kept' ? indexOf.get(record.live) : undefined;
            return [{
                key: entry.key,
                address: record?.address ?? address,
                kind,
                keyRange: entry.keyRange,
                range: entry.value.range,
                ...(objectIndex !== undefined ? { objectIndex } : {}),
            }];
        });
    }

    private flatten(): { objects: JsonObject[]; ranges: Map<number, ObjectRanges>; indexOf: Map<Live, number> } {
        const objects: JsonObject[] = [];
        const dangling: { __id__: number }[] = [];
        const indexOf = new Map<Live, number>();
        const ranges = new Map<number, ObjectRanges>();
        const assign = (live: Live): number => {
            const known = indexOf.get(live);
            if (known !== undefined) return known;
            const index = objects.length;
            indexOf.set(live, index);
            objects.push({});
            objects[index] = convert(live) as JsonObject;
            const range = this.ranges.get(live);
            if (range) ranges.set(index, range);
            return index;
        };
        const convert = (value: LiveValue): Json => {
            if (value instanceof Ref && this.discard?.has(value.target)) return null;
            if ((value as unknown) instanceof VirtualTarget) {
                this.error(DiagnosticCode.REF_BROKEN, `A $ref to ${(value as unknown as VirtualTarget).record.address} cannot be compiled here`, null);
                return null;
            }
            if (value instanceof Ref) return { __id__: assign(value.target) };
            if (value instanceof Dangling) {
                const ref = { __id__: value.index };
                dangling.push(ref);
                return ref;
            }
            if (Array.isArray(value)) return value.map(convert);
            if (isLive(value)) {
                const out: JsonObject = {};
                for (const key of Object.keys(value)) out[key] = convert(value[key]);
                return out;
            }
            return value as Json;
        };
        assign(this.head);
        for (const live of this.tailObjects) assign(live);
        finalizeDanglingRefs(dangling, objects.length);
        return { objects, ranges, indexOf };
    }
}

const sameSegment = (a: AddressSegment, b: AddressSegment) =>
    a.name === b.name && a.occurrence === b.occurrence && (a.tag ?? undefined) === (b.tag ?? undefined);

function keptValue(value: YValue): Json {
    if (value.kind === 'scalar') return value.value as Json;
    if (value.kind === 'seq') return value.items.map(keptValue);
    return { $entries: value.entries.map(entry => [entry.key, keptValue(entry.value)]) };
}

function splitPath(key: string): string[] {
    const segments: string[] = [];
    const pattern = /([^.[\]]+)|\[(\d+)\]/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(key))) segments.push(match[1] ?? match[2]);
    return segments.length ? segments : [key];
}

function isLive(value: unknown): value is Live {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof LiveRef) && !(value instanceof LiveDangling);
}
