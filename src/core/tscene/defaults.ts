import { getEnginePathOverride, getEngineSelection } from '../../global';
import { loadBuiltinManifestSync, prepareBuiltinManifest } from '../metadata/builtin';
import { EngineSelectionInput, resolveEngineIdentity } from '../metadata/identity';
import { sha256, stableJson } from '../metadata/stable-json';
import type { BuiltinManifest, FieldType as ManifestFieldType, InstanceFieldInfo } from '../metadata/types';

export type DefaultJson = null | boolean | number | string | DefaultJson[] | { [key: string]: DefaultJson };

export type FieldDefault = { value: DefaultJson } | { absent: true } | { unknown: string };

export type FieldKind =
    | { value: string }
    | { arrayOf: string }
    | { object: string }
    | { arrayOfObject: string }
    | { enum: Record<string, number>; open?: boolean }
    | { bitmask: Record<string, number>; open?: boolean }
    | null;

export function fieldTypeToKind(type: ManifestFieldType): FieldKind {
    const defaults = loadFormatDefaults();
    if (type.kind === 'enum') {
        const numericSymbols: Record<string, number> = Object.create(null);
        for (const [k, v] of Object.entries(type.symbols)) {
            if (typeof v === 'number') numericSymbols[k] = v;
        }
        if (Object.keys(numericSymbols).length > 0) {
            return { enum: numericSymbols, open: type.dynamic };
        }
        return null;
    }
    if (type.kind === 'bitmask') {
        return { bitmask: { ...type.symbols }, open: type.dynamic };
    }
    if (type.kind === 'class') {
        if (defaults.valueTypes[type.cid]) return { value: type.cid };
        const clsTable = defaults.classes.get(type.cid);
        if (clsTable && clsTable.kind !== 'asset') return null;
        return { object: type.cid };
    }
    if (type.kind === 'array' && type.element.kind === 'class') {
        if (defaults.valueTypes[type.element.cid]) return { arrayOf: type.element.cid };
        const clsTable = defaults.classes.get(type.element.cid);
        if (clsTable && clsTable.kind !== 'asset') return null;
        return { arrayOfObject: type.element.cid };
    }
    return null;
}

export interface FormatField {
    name: string;
    public: string;
    default: FieldDefault;
    kind: FieldKind;
    alias?: string;
    projection?: InstanceFieldInfo['projection'];
    ldr?: FormatField;
}

export function fieldDefaultValue(field: FormatField): DefaultJson | undefined {
    return 'value' in field.default ? field.default.value : undefined;
}

export interface FormatClass {
    cid: string;
    short: string;
    kind: 'component' | 'node' | 'value' | 'object' | 'asset';
    base: string | null;
    constructible: boolean;
    custom?: boolean;
    fields: FormatField[];
}

export interface DefaultsTable {
    format: number;
    engineVersion: string;
    valueTypes: Record<string, string[]>;
    classes: Record<string, FormatClass>;
}

export interface ClassTable extends FormatClass {
    byName: Map<string, FormatField>;
    byPublic: Map<string, FormatField>;
    byAlias: Map<string, FormatField>;
}

export interface FormatDefaults {
    version: number;
    hash: string;
    classes: Map<string, ClassTable>;
    byShort: Map<string, string>;
    valueTypes: Record<string, string[]>;
}

export const TSCENE_METADATA_NOT_READY = 'TSCENE_METADATA_NOT_READY';

export class TsceneMetadataNotReadyError extends Error {
    readonly code = TSCENE_METADATA_NOT_READY;

    constructor(detail: string) {
        super(
            `${TSCENE_METADATA_NOT_READY}: built-in class metadata is not available for the text scene codec (${detail}). `
            + 'Await prepareFormatDefaults() (or MetadataProvider.prepare()) before using the synchronous codec, '
            + 'or run "npm run build:component-manifest" against a compiled engine.',
        );
        this.name = 'TsceneMetadataNotReadyError';
    }
}

const FORMAT_VERSION = 1;
const FORMAT_VALUE_TYPE_CIDS = ['cc.Vec2', 'cc.Vec3', 'cc.Vec4', 'cc.Quat', 'cc.Size', 'cc.Rect', 'cc.Color'] as const;

function numericSymbols(symbols: Record<string, number | string>): Record<string, number> {
    return Object.fromEntries(Object.entries(symbols).filter(([, value]) => typeof value === 'number')) as Record<string, number>;
}

function deriveFieldKind(
    value: DefaultJson | undefined,
    type: ManifestFieldType | undefined,
    field: InstanceFieldInfo,
    valueTypes: Record<string, string[]>,
    classKinds: BuiltinManifest['classes'],
): FieldKind {
    const isValueType = (cid: string) => Object.prototype.hasOwnProperty.call(valueTypes, cid)
        || classKinds[cid]?.kind === 'value' && !!classKinds[cid].instance?.fields.length;
    const valueTypeOf = (item: DefaultJson | undefined) =>
        item && typeof item === 'object' && !Array.isArray(item) && typeof item.__type__ === 'string' && isValueType(item.__type__)
            ? item.__type__
            : undefined;
    const fromValue = valueTypeOf(value);
    if (fromValue) return { value: fromValue };
    const referable = (cid: string) => isValueType(cid) || classKinds[cid]?.kind !== 'value';
    const classCid = type?.kind === 'class' && referable(type.cid) ? type.cid : undefined;
    const elementCid = type?.kind === 'array' && type.element.kind === 'class' && referable(type.element.cid) ? type.element.cid : undefined;
    if (classCid && isValueType(classCid)) return { value: classCid };
    if (elementCid && isValueType(elementCid)) return { arrayOf: elementCid };
    if (Array.isArray(value) && value.length > 0) {
        const first = valueTypeOf(value[0]);
        if (first && value.every(item => valueTypeOf(item) === first)) return { arrayOf: first };
    }
    if (classCid) return { object: classCid };
    if (elementCid) return { arrayOfObject: elementCid };
    if (type?.kind === 'enum') {
        return type.dynamic ? { enum: numericSymbols(type.symbols), open: true } : { enum: numericSymbols(type.symbols) };
    }
    if (type?.kind === 'bitmask') return { bitmask: type.symbols, open: type.dynamic };
    if (field.symbols) {
        const symbols = Object.fromEntries(field.symbols.entries.map(entry => [entry.name, entry.value]));
        return field.symbols.kind === 'bitmask' ? { bitmask: symbols } : { enum: symbols };
    }
    return null;
}

export function deriveDefaultsTable(manifest: BuiltinManifest): DefaultsTable {
    const valueTypes: Record<string, string[]> = {};
    for (const cid of FORMAT_VALUE_TYPE_CIDS) {
        const order = manifest.classes[cid]?.instance?.fields.map(field => field.name);
        if (!order?.length) {
            throw new TsceneMetadataNotReadyError(`engine ${manifest.identity.engineVersion} manifest has no instance snapshot for ${cid}`);
        }
        valueTypes[cid] = order;
    }

    const classes: Record<string, FormatClass> = {};
    for (const cid of Object.keys(manifest.classes).sort()) {
        const info = manifest.classes[cid];
        if (!info.instance) continue;
        const fields = info.instance.fields.map((field): FormatField => {
            const fieldDefault: FieldDefault = field.default.kind === 'static'
                ? { value: JSON.parse(field.default.json) as DefaultJson }
                : field.default.kind === 'absent'
                    ? { absent: true }
                    : { unknown: field.default.reason };
            return {
                name: field.name,
                public: field.public,
                default: fieldDefault,
                kind: deriveFieldKind('value' in fieldDefault ? fieldDefault.value : undefined, info.fields[field.name]?.type, field, valueTypes, manifest.classes),
                ...(field.projection ? { projection: field.projection } : {}),
                ...(field.alias ? { alias: field.alias } : {}),
            };
        });
        classes[cid] = {
            cid,
            short: info.short,
            kind: info.kind,
            base: info.base,
            constructible: info.instance.constructible,
            ...(info.instance.customSerialization ? { custom: true } : {}),
            fields,
        };
    }
    return { format: FORMAT_VERSION, engineVersion: manifest.identity.engineVersion, valueTypes, classes };
}

export function buildFormatDefaults(table: DefaultsTable): FormatDefaults {
    const classes = new Map<string, ClassTable>();
    const byShort = new Map<string, string>();
    // Additional numeric value types (e.g. matrices) depend on the engine manifest.
    // Keep the mandatory tuple list and the serialized defaults table unchanged.
    const valueTypes = { ...table.valueTypes };
    for (const info of Object.values(table.classes)) {
        if (info.kind === 'value' && info.fields.length && !valueTypes[info.cid]
            && info.fields.every(f => typeof fieldDefaultValue(f) === 'number')) {
            valueTypes[info.cid] = info.fields.map(field => field.name);
        }
        const byPublic = new Map(info.fields.filter(field => field.projection !== 'ldr').map(field => [field.public, field]));
        for (const field of info.fields) {
            if (field.projection !== 'ldr') continue;
            const primary = byPublic.get(field.public);
            if (primary?.projection !== 'hdr') throw new Error(`Missing HDR field for ${info.cid}.${field.public}`);
            primary.ldr = field;
        }
        classes.set(info.cid, {
            ...info,
            byName: new Map(info.fields.map(field => [field.name, field])),
            byPublic,
            byAlias: new Map(info.fields.flatMap(field => (field.alias ? [[field.alias, field] as const] : []))),
        });
        if (info.kind === 'component') {
            byShort.set(info.short, info.cid);
        }
    }
    return { version: table.format, hash: sha256(stableJson(table)), classes, byShort, valueTypes };
}

const derivedByManifest = new WeakMap<BuiltinManifest, FormatDefaults>();

export function deriveFormatDefaults(manifest: BuiltinManifest): FormatDefaults {
    let derived = derivedByManifest.get(manifest);
    if (!derived) {
        derived = buildFormatDefaults(deriveDefaultsTable(manifest));
        derivedByManifest.set(manifest, derived);
    }
    return derived;
}

let registeredDefaults: FormatDefaults | undefined;
let testingDefaults: FormatDefaults | undefined;

function processEngineInput(input: EngineSelectionInput = {}): EngineSelectionInput {
    if (input.enginePath) return input;
    const enginePath = getEngineSelection()?.path ?? getEnginePathOverride();
    return enginePath ? { ...input, enginePath } : input;
}

export function registerFormatDefaults(defaults: FormatDefaults): void {
    registeredDefaults = defaults;
}

export async function prepareFormatDefaults(
    input: EngineSelectionInput = {},
    options: { retryFailed?: boolean } = {},
): Promise<FormatDefaults> {
    const loaded = await prepareBuiltinManifest(processEngineInput(input), options);
    const defaults = deriveFormatDefaults(loaded.manifest);
    registerFormatDefaults(defaults);
    return defaults;
}

export function ensureFormatDefaults(input: EngineSelectionInput = {}): FormatDefaults {
    if (testingDefaults) return testingDefaults;
    let detail: string;
    try {
        const resolved = resolveEngineIdentity(processEngineInput(input));
        const loaded = loadBuiltinManifestSync(resolved);
        if (loaded) {
            const defaults = deriveFormatDefaults(loaded.manifest);
            registerFormatDefaults(defaults);
            return defaults;
        }
        detail = `no built-in manifest matches engine ${resolved.engineVersion} at ${resolved.enginePath}`;
    } catch (error) {
        detail = error instanceof Error ? error.message : String(error);
    }
    throw new TsceneMetadataNotReadyError(detail);
}

export function loadFormatDefaults(): FormatDefaults {
    return testingDefaults ?? registeredDefaults ?? ensureFormatDefaults();
}

export function setFormatDefaultsForTesting(defaults: FormatDefaults | DefaultsTable | undefined): void {
    testingDefaults = defaults && 'format' in defaults ? buildFormatDefaults(defaults) : defaults;
}

export function clearFormatDefaultsCache(): void {
    registeredDefaults = undefined;
    testingDefaults = undefined;
}
