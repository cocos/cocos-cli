import { z } from 'zod';
import { METADATA_SCHEMA_VERSION } from './constants';
import type { PipelineSettingsRange } from './pipeline-settings';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type FieldType =
    | { kind: 'primitive'; name: 'string' | 'number' | 'boolean' }
    | { kind: 'class'; cid: string }
    | { kind: 'object'; fields: Record<string, FieldType> }
    | { kind: 'array'; element: FieldType }
    | { kind: 'enum'; symbols: Record<string, number | string>; dynamic: boolean }
    | { kind: 'bitmask'; symbols: Record<string, number>; dynamic: boolean }
    | { kind: 'unknown'; reason: string };

export type DefaultValue =
    | { kind: 'static'; value: JsonValue }
    | { kind: 'factory'; expression?: string }
    | { kind: 'absent' }
    | { kind: 'unknown'; reason: string };

export type SerializationState = 'serialized' | 'divergent';

export interface FieldInfo {
    public: string;
    aliases: string[];
    editorOnly: boolean;
    type: FieldType;
    default: DefaultValue;
    serialization?: SerializationState;
    divergenceReason?: string;
    tsTypeHint?: string;
    /** Type before a text-only refinement, for existing JSON scene validation. */
    jsonType?: FieldType;
    /** Numeric constraints by path within a structured field. */
    ranges?: Record<string, PipelineSettingsRange>;
}

export interface ComponentEditorInfo {
    requireComponent?: string[];
    disallowMultiple?: string;
    executeInEditMode?: true;
    menu?: string;
}

export type InstanceDefault =
    | { kind: 'static'; json: string }
    | { kind: 'absent' }
    | { kind: 'unknown'; reason: string };

export interface InstanceFieldSymbols {
    kind: 'enum' | 'bitmask';
    entries: { name: string; value: number }[];
}

export interface InstanceFieldInfo {
    name: string;
    public: string;
    projection?: 'direct' | 'hdr' | 'ldr' | 'square';
    default: InstanceDefault;
    alias?: string;
    symbols?: InstanceFieldSymbols;
}

export interface ClassInstanceInfo {
    constructible: boolean;
    customSerialization?: true;
    fields: InstanceFieldInfo[];
}

export type ClassKind = 'component' | 'node' | 'value' | 'object' | 'asset';
export type FieldCoverage = 'complete' | 'partial' | 'opaque' | 'reference-only';

export interface ClassSourceInfo {
    uuid: string;
    path: string;
    hash: string;
    isPlugin?: true;
}

/** Diagnostic guidance only. Accessors are never aliases for serialized fields. */
export interface EditorAccessorInfo {
    target?: string;
    hint?: string;
}

export interface ClassInfo {
    cid: string;
    cidAliases: string[];
    name: string;
    short: string;
    kind: ClassKind;
    base: string | null;
    source?: ClassSourceInfo;
    missingMetaScript?: string;
    fieldCoverage: FieldCoverage;
    coverageReason?: string;
    fields: Record<string, FieldInfo>;
    editorAccessors?: Record<string, EditorAccessorInfo>;
    instance?: ClassInstanceInfo;
    editor?: ComponentEditorInfo;
}

export interface EngineIdentity {
    schemaVersion: typeof METADATA_SCHEMA_VERSION;
    engineVersion: string;
    engineBuild: string;
    extractor: string;
    rules: string;
    probeVersion: string;
}

export interface BuiltinManifest {
    schemaVersion: typeof METADATA_SCHEMA_VERSION;
    identity: EngineIdentity;
    semanticsDigest: string;
    payloadHash?: string;
    classes: Record<string, ClassInfo>;
}

export type CoverageReason =
    | 'tier0-missing'
    | 'roster-open'
    | 'class-open'
    | 'field-unknown'
    | 'class-opaque'
    | 'class-reference-only'
    | 'dynamic-enum'
    | 'dynamic-bitmask'
    | 'semantics-mismatch';

export type ClassSelector = { cid: string } | { name: string } | { short: string };
export type FieldSelector = { serialized: string } | { public: string } | { alias: string };

export type LookupResult<T> =
    | { status: 'ok'; value: T }
    | { status: 'not-found' }
    | { status: 'ambiguous'; candidates: T[] }
    | { status: 'unknown'; reason: CoverageReason; detail: string };

export type FieldLookupResult =
    | { status: 'ok'; value: { serialized: string; field: FieldInfo } }
    | { status: 'not-found' }
    | { status: 'ambiguous'; candidates: { serialized: string; field: FieldInfo }[] }
    | { status: 'unknown'; reason: CoverageReason; detail: string };

export type TriStateFieldClass =
    | { status: 'class'; cid: string; isArray: boolean }
    | { status: 'none' }
    | { status: 'unknown'; reason: CoverageReason; detail: string };

export type TriStateTypeName =
    | { status: 'ok'; name: string }
    | { status: 'none' }
    | { status: 'unknown'; reason: CoverageReason; detail: string };

export type TriStateTypeCid =
    | { status: 'ok'; cid: string }
    | { status: 'ambiguous'; candidates: string[] }
    | { status: 'none' }
    | { status: 'unknown'; reason: CoverageReason; detail: string };

export interface ScriptDiagnostic {
    file: string;
    line: number;
    column: number;
    code: 'PROPERTY_SERIALIZATION_DROPPED' | 'NOTIFY_DEV_UNSUPPORTED' | 'DUPLICATE_COMPONENT' | 'BARE_TS_ENUM' | 'TS_TYPE_MISMATCH';
    severity: 'warning' | 'error';
    message: string;
    className?: string;
    field?: string;
}

export interface MetadataSnapshotInfo {
    snapshotId: string;
    tier0Status: 'ok' | 'incomplete';
    tier0Hash: string;
    tier0Reason?: string;
    semanticsMatched: boolean;
    rosterOpen: boolean;
    rosterOpenReasons: string[];
    layersHash: string;
    extractorVersion: string;
    userClassCount: number;
    builtinClassCount: number;
}

const nonEmpty = z.string().min(1);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const jsonSchema: z.ZodType<JsonValue> = z.lazy(() =>
    z.union([z.null(), z.boolean(), z.number().finite(), z.string(), z.array(jsonSchema), z.record(jsonSchema)]),
);

export const fieldTypeSchema: z.ZodType<FieldType> = z.lazy(() =>
    z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('primitive'), name: z.enum(['string', 'number', 'boolean']) }).strict(),
        z.object({ kind: z.literal('class'), cid: nonEmpty }).strict(),
        z.object({ kind: z.literal('object'), fields: z.record(fieldTypeSchema) }).strict(),
        z.object({ kind: z.literal('array'), element: fieldTypeSchema }).strict(),
        z.object({ kind: z.literal('enum'), symbols: z.record(z.union([z.number().finite(), z.string()])), dynamic: z.boolean() }).strict(),
        z.object({ kind: z.literal('bitmask'), symbols: z.record(z.number().finite()), dynamic: z.boolean() }).strict(),
        z.object({ kind: z.literal('unknown'), reason: nonEmpty }).strict(),
    ]),
);

export const defaultValueSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('static'), value: jsonSchema }).strict(),
    z.object({ kind: z.literal('factory'), expression: z.string().optional() }).strict(),
    z.object({ kind: z.literal('absent') }).strict(),
    z.object({ kind: z.literal('unknown'), reason: nonEmpty }).strict(),
]);

export const fieldInfoSchema = z.object({
    public: z.string(),
    aliases: z.array(z.string()),
    editorOnly: z.boolean(),
    type: fieldTypeSchema,
    default: defaultValueSchema,
    serialization: z.enum(['serialized', 'divergent']).optional(),
    divergenceReason: z.string().optional(),
    tsTypeHint: z.string().optional(),
    jsonType: fieldTypeSchema.optional(),
    ranges: z.record(z.object({
        min: z.number().finite().optional(),
        max: z.number().finite().optional(),
        step: z.number().finite().optional(),
        integer: z.boolean().optional(),
        choices: z.array(z.number().finite()).optional(),
    }).strict()).optional(),
}).strict();

const serializedJson = z.string().refine(text => {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}, 'Expected serialized JSON text');

export const classInstanceInfoSchema = z.object({
    constructible: z.boolean(),
    customSerialization: z.literal(true).optional(),
    fields: z.array(z.object({
        name: nonEmpty,
        public: nonEmpty,
        projection: z.enum(['direct', 'hdr', 'ldr', 'square']).optional(),
        default: z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('static'), json: serializedJson }).strict(),
            z.object({ kind: z.literal('absent') }).strict(),
            z.object({ kind: z.literal('unknown'), reason: nonEmpty }).strict(),
        ]),
        alias: nonEmpty.optional(),
        symbols: z.object({
            kind: z.enum(['enum', 'bitmask']),
            entries: z.array(z.object({ name: z.string(), value: z.number().finite() }).strict()),
        }).strict().optional(),
    }).strict()),
}).strict();

export const engineIdentitySchema = z.object({
    schemaVersion: z.literal(METADATA_SCHEMA_VERSION),
    engineVersion: nonEmpty,
    engineBuild: sha256Hex,
    extractor: sha256Hex,
    rules: sha256Hex,
    probeVersion: nonEmpty,
}).strict();

export const classInfoSchema = z.object({
    cid: nonEmpty,
    cidAliases: z.array(nonEmpty),
    name: z.string(),
    short: z.string(),
    kind: z.enum(['component', 'node', 'value', 'object', 'asset']),
    base: nonEmpty.nullable(),
    source: z.object({
        uuid: nonEmpty,
        path: z.string(),
        hash: sha256Hex,
        isPlugin: z.literal(true).optional(),
    }).strict().optional(),
    missingMetaScript: nonEmpty.optional(),
    fieldCoverage: z.enum(['complete', 'partial', 'opaque', 'reference-only']),
    coverageReason: nonEmpty.optional(),
    fields: z.record(fieldInfoSchema),
    editorAccessors: z.record(z.object({
        target: nonEmpty.optional(),
        hint: nonEmpty.optional(),
    }).strict()).optional(),
    instance: classInstanceInfoSchema.optional(),
    editor: z.object({
        requireComponent: z.array(nonEmpty).optional(),
        disallowMultiple: nonEmpty.optional(),
        executeInEditMode: z.literal(true).optional(),
        menu: z.string().optional(),
    }).strict().optional(),
}).strict();

export const builtinManifestSchema = z.object({
    schemaVersion: z.literal(METADATA_SCHEMA_VERSION),
    identity: engineIdentitySchema,
    semanticsDigest: sha256Hex,
    payloadHash: sha256Hex.optional(),
    classes: z.record(classInfoSchema),
}).strict();

export function validateBuiltinManifest(value: unknown): BuiltinManifest {
    builtinManifestSchema.parse(value);
    const manifest = value as BuiltinManifest;
    for (const [key, cls] of Object.entries(manifest.classes)) {
        if (key !== cls.cid) {
            throw new Error(`Builtin manifest class key differs from cid: ${key}`);
        }
        if (cls.source) {
            throw new Error(`Builtin manifest must not contain user-source class: ${key}`);
        }
    }
    return manifest;
}
