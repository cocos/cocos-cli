import { BUILTIN_LAYER_SYMBOLS, MAX_USER_LAYER_BIT, type ClassInfo, type CoverageReason, type FieldInfo, type FieldType, type MetadataView } from '../../metadata';
import { AssetEntry, AssetIndex, normalizeAssetUuid } from '../asset-index';
import { DiagnosticCode } from '../codes';
import { loadFormatDefaults } from '../defaults';
import { JsonDocument, JsonObject, JsonValue, jsonPointer } from '../document';
import { createAssetIndexLookup, isAssetReferenceObject, ReferenceDiagnostic, resolveAssetReferences } from '../ref-resolver';
import { parseYamlSubset, YEntry, YValue } from '../yaml-subset';
import { closest, intendedFields } from '../suggest';
import { isValueTypeObject } from '../values';
import { Diagnostic, diagnostic, locateInJson, Path, Reporter } from './diagnostic';

const MAX_ARRAY_LENGTH = 0xffffffff;
const USER_LAYER_MASK = ((1 << (MAX_USER_LAYER_BIT + 1)) - 1) >>> 0;

const isObject = (value: JsonValue | undefined): value is JsonObject =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const clip = (value: JsonValue) => {
    const text = JSON.stringify(value);
    return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

const describe = (value: JsonValue) =>
    value === null
        ? 'null'
        : Array.isArray(value)
            ? 'an array'
            : typeof value === 'object'
                ? isObject(value) && '__id__' in value
                    ? 'an object reference'
                    : isObject(value) && ('__uuid__' in value || '__path__' in value)
                        ? 'an asset reference'
                        : 'an object'
                : `a ${typeof value}`;

function containsAssetRef(value: JsonValue): boolean {
    if (Array.isArray(value)) return value.some(containsAssetRef);
    if (!isObject(value)) return false;
    if (isAssetReferenceObject(value)) return true;
    return Object.values(value).some((item) => containsAssetRef(item as JsonValue));
}

function resolveAssetEntry(value: JsonObject, assets: AssetIndex): AssetEntry | undefined {
    if ('__path__' in value && typeof value.__path__ === 'string' && value.__path__.length > 0) {
        if (value.__path__.startsWith('asset://')) {
            const aliasLookup = assets.lookupAlias(value.__path__);
            return aliasLookup.status === 'found' ? aliasLookup.entry : undefined;
        }
        const pathLookup = assets.lookupPath(value.__path__);
        if (pathLookup.status === 'found') {
            if (typeof value.__uuid__ === 'string' && value.__uuid__.length > 0) {
                const uuidLookup = assets.lookup(value.__uuid__);
                if (uuidLookup.status === 'found') {
                    const normPath = normalizeAssetUuid(pathLookup.entry.uuid);
                    const normUuid = normalizeAssetUuid(uuidLookup.entry.uuid);
                    if (normPath && normUuid && normPath.toLowerCase() !== normUuid.toLowerCase()) {
                        return undefined;
                    }
                }
            }
            return pathLookup.entry;
        }
        if (pathLookup.status === 'case-mismatch' || pathLookup.status === 'subasset-missing' || pathLookup.status === 'pending-import') {
            return undefined;
        }
    }
    if ('__uuid__' in value && typeof value.__uuid__ === 'string' && value.__uuid__.length > 0) {
        const uuidLookup = assets.lookup(value.__uuid__);
        if (uuidLookup.status === 'found') return uuidLookup.entry;
    }
    return undefined;
}

export function checkObjectReferences(reporter: Reporter) {
    const objects = reporter.document.objects;
    const path: Path = [];
    const visitIdRefs = (value: JsonValue) => {
        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index++) {
                path.push(index);
                visitIdRefs(value[index]);
                path.pop();
            }
            return;
        }
        if (!isObject(value)) return;
        if ('__id__' in value) {
            const id = value.__id__;
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || id >= objects.length) {
                reporter.report(
                    DiagnosticCode.OBJECT_REFERENCE_BROKEN,
                    `__id__ ${JSON.stringify(id)} does not index an object (0..${objects.length - 1})`,
                    path,
                );
            }
            return;
        }
        if (isAssetReferenceObject(value)) return;
        for (const key of Object.keys(value)) {
            path.push(key);
            visitIdRefs(value[key]);
            path.pop();
        }
    };
    objects.forEach((object, index) => {
        path.push(index);
        for (const key of Object.keys(object)) {
            path.push(key);
            visitIdRefs(object[key]);
            path.pop();
        }
        path.pop();
    });
}

export function checkReferences(reporter: Reporter, assets: AssetIndex): ReferenceDiagnostic[] {
    checkObjectReferences(reporter);
    const objects = reporter.document.objects;
    const lookup = createAssetIndexLookup(assets);
    const text = reporter.document.format === 'tscene';
    const options = { preferProjectAlias: text, allowBareInternalPath: text };
    const defaults = text ? loadFormatDefaults() : undefined;
    const resolved = resolveAssetReferences(objects as unknown as JsonValue, lookup, options);
    for (const refDiag of resolved.diagnostics) {
        if (defaults && typeof refDiag.path[0] === 'number' && typeof refDiag.path[1] === 'string') {
            const cid = objects[refDiag.path[0]]?.__type__;
            const table = typeof cid === 'string' ? defaults.classes.get(cid) : undefined;
            const key = refDiag.path[1];
            if (table && !table.custom && !reporter.document.written(refDiag.path[0], key)
                && (table.byAlias.has(key) || table.byName.get(key)?.projection === 'ldr')) {
                continue;
            }
        }
        reporter.report(refDiag.code, refDiag.message, refDiag.path, 'value', {
            severity: refDiag.severity,
            ...(refDiag.candidates?.length ? { candidates: refDiag.candidates } : {}),
        });
    }
    return resolved.diagnostics;
}

export function checkJsonAssetReferences(
    displayFile: string,
    json: JsonDocument,
    assets: AssetIndex,
): { diagnostics: Diagnostic[]; refDiagnostics: ReferenceDiagnostic[] } {
    const diagnostics: Diagnostic[] = [];
    const data = json.value;
    if (Array.isArray(data)) {
        const path: Path = [];
        const visitIdRefs = (value: JsonValue) => {
            if (Array.isArray(value)) {
                for (let index = 0; index < value.length; index++) {
                    path.push(index);
                    visitIdRefs(value[index]);
                    path.pop();
                }
                return;
            }
            if (!isObject(value)) return;
            if ('__id__' in value) {
                const id = value.__id__;
                if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || id >= data.length) {
                    const p = [...path];
                    diagnostics.push(
                        diagnostic(
                            DiagnosticCode.OBJECT_REFERENCE_BROKEN,
                            `__id__ ${JSON.stringify(id)} does not index an object (0..${data.length - 1})`,
                            displayFile,
                            json.source,
                            locateInJson(json, p, 'value'),
                            jsonPointer(p),
                            typeof p[0] === 'number' ? { objectIndex: p[0], ...(p.length > 1 ? { field: String(p[1]) } : {}) } : {},
                        ),
                    );
                }
                return;
            }
            if (isAssetReferenceObject(value)) return;
            for (const key of Object.keys(value)) {
                path.push(key);
                visitIdRefs(value[key]);
                path.pop();
            }
        };
        visitIdRefs(data);
    }

    const resolved = resolveAssetReferences(data, createAssetIndexLookup(assets), { requirePinnedUuidForAlias: true });
    for (const refDiag of resolved.diagnostics) {
        const p = refDiag.path;
        diagnostics.push(
            diagnostic(refDiag.code, refDiag.message, displayFile, json.source, locateInJson(json, p, 'value'), refDiag.pointer, {
                severity: refDiag.severity,
                ...(typeof p[0] === 'number'
                    ? { objectIndex: p[0], ...(p.length > 1 ? { field: String(p[1]) } : {}) }
                    : p.length > 0
                        ? { field: String(p[0]) }
                        : {}),
                ...(refDiag.candidates?.length ? { candidates: refDiag.candidates } : {}),
            }),
        );
    }
    return { diagnostics, refDiagnostics: resolved.diagnostics };
}

const ROOTS = new Set(['cc.Object', 'cc.ValueType']);
const STRICT_ASSET_TYPE_CIDS = new Set([
    'cc.Material',
    'cc.EffectAsset',
    'cc.Texture2D',
    'cc.TextureCube',
    'cc.RenderTexture',
    'cc.SpriteFrame',
    'cc.ImageAsset',
]);
const PREFAB_BOOKKEEPING = new Set([
    'cc.PrefabInfo',
    'cc.PrefabInstance',
    'cc.CompPrefabInfo',
    'CCPropertyOverrideInfo',
    'cc.TargetInfo',
    'cc.MountedChildrenInfo',
    'cc.MountedComponentsInfo',
    'cc.TargetOverrideInfo',
]);
const KIND_ROOTS: Partial<Record<ClassInfo['kind'], string>> = { component: 'cc.Component', node: 'cc.Node', asset: 'cc.Asset' };

function pipelineFields(cls: ClassInfo) {
    return cls.name === 'BuiltinPipelineSettings' && cls.source?.path.startsWith('db://internal/')
        && cls.fields._settings?.type.kind === 'object' ? cls.fields._settings.type.fields : undefined;
}

function accessorMessage(cls: ClassInfo, key: string): string | undefined {
    const accessor = cls.editorAccessors?.[key];
    if (!accessor || !Object.prototype.hasOwnProperty.call(cls.editorAccessors, key)) return undefined;
    const groups = pipelineFields(cls);
    const table = loadFormatDefaults().classes.get(cls.cid);
    const publicName = (name: string) => table?.byName.get(name)?.public ?? cls.fields[name]?.public ?? name;
    const writable = Object.entries(cls.fields).flatMap(([name, info]) => {
        if (groups && name === '_settings') return Object.keys(groups);
        if (name.startsWith('__') || name === 'node' || name === '_id' || info.serialization === 'divergent') return [];
        return [publicName(name)];
    });
    const { target, hint } = accessor;
    const guidance = [target && `Use "${publicName(target)}".`, hint].filter(Boolean).join(' ') || 'Configure this property in a script.';
    return `In ${cls.name || cls.cid}, "${key}" is an editor/accessor property and is not serialized directly. ${guidance} (writable fields: ${[...new Set(writable)].join(', ') || 'none'})`;
}

function coverageReasonForClass(cls: ClassInfo, semanticsMatched: boolean): CoverageReason {
    if (cls.fieldCoverage === 'opaque') return 'class-opaque';
    if (cls.fieldCoverage === 'reference-only') return 'class-reference-only';
    return !semanticsMatched ? 'semantics-mismatch' : 'class-open';
}

// Inline values have an author pointer but no entry in the flat scene range table.
function textLocation(reporter: Reporter) {
    let root: YValue | undefined;
    return (path: Path, side: 'key' | 'value') => {
        const { document } = reporter;
        const pointer = document.sourcePointer(path);
        if (!document.tscene || !pointer) return {};
        const source = document.json.source;
        if (!root) {
            const parsed = parseYamlSubset(source.text);
            if (!parsed.ok) return {};
            root = parsed.value;
        }
        let node: YValue | undefined = root;
        let keyStart: number | undefined;
        for (const part of pointer.slice(1).split('/')) {
            const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
            if (node?.kind === 'map') {
                const entry: YEntry | undefined = node.entries.find(e => e.key === key);
                keyStart = entry?.keyRange.start;
                node = entry?.value;
            } else if (node?.kind === 'seq') {
                node = node.items[Number(key)];
                keyStart = undefined;
            } else return {};
        }
        if (!node) return {};
        const offset = side === 'key' && keyStart !== undefined ? keyStart : node.range.start;
        return { offset, ...source.position(offset) };
    };
}

export interface FieldCheckerOptions {
    userScriptDriftSeverity?: 'error' | 'warning';
}

export const SCRIPT_DRIFT_CODES: ReadonlySet<DiagnosticCode> = new Set([
    DiagnosticCode.FIELD_UNKNOWN, DiagnosticCode.TYPE_MISMATCH, DiagnosticCode.ENUM_OUT_OF_RANGE,
    DiagnosticCode.BITMASK_INVALID, DiagnosticCode.OVERRIDE_FIELD_INVALID,
]);

export class FieldChecker {
    private readonly locateText: ReturnType<typeof textLocation>;
    private readonly ancestry = new Map<string, { cids: Set<string>; kind: ClassInfo['kind']; complete: boolean } | null>();
    private readonly intended = new Map<string, Map<string, string[]>>();

    constructor(
        private readonly reporter: Reporter,
        private readonly metadata: MetadataView,
        private readonly assets: AssetIndex,
        private readonly options: FieldCheckerOptions = {},
    ) {
        this.locateText = textLocation(reporter);
    }

    private downgradeUserDriftFrom(start: number, isUserScript: boolean) {
        if (!isUserScript || this.options.userScriptDriftSeverity !== 'warning') return;
        for (let i = start; i < this.reporter.diagnostics.length; i++) {
            const item = this.reporter.diagnostics[i];
            if (SCRIPT_DRIFT_CODES.has(item.code)) item.severity = 'warning';
        }
    }

    private lineage(cid: string) {
        if (this.ancestry.has(cid)) return this.ancestry.get(cid)!;
        const first = this.metadata.getClass({ cid });
        if (first.status !== 'ok') {
            this.ancestry.set(cid, null);
            return null;
        }
        const cids = new Set<string>();
        let complete = false;
        let current: ClassInfo | undefined = first.value;
        while (current && !cids.has(current.cid)) {
            cids.add(current.cid);
            for (const alias of current.cidAliases) cids.add(alias);
            if (current.base === null) {
                complete = ROOTS.has(current.cid);
                break;
            }
            const next = this.metadata.getClass({ cid: current.base });
            current = next.status === 'ok' ? next.value : undefined;
        }
        const lineage = { cids, kind: first.value.kind, complete };
        this.ancestry.set(cid, lineage);
        return lineage;
    }

    private compatible(actual: string, expected: string): boolean | undefined {
        const lineage = this.lineage(actual);
        const target = this.metadata.getClass({ cid: expected });
        if (lineage === null || target.status !== 'ok') return undefined;
        if ([target.value.cid, ...target.value.cidAliases].some(cid => lineage.cids.has(cid))) return true;
        if (lineage.kind !== target.value.kind) return false;
        if (KIND_ROOTS[lineage.kind] === target.value.cid) return true;
        if (lineage.complete) return false;
        const targetLineage = this.lineage(target.value.cid);
        if (
            (STRICT_ASSET_TYPE_CIDS.has(target.value.cid) || STRICT_ASSET_TYPE_CIDS.has(actual))
            && actual !== 'cc.Asset'
            && lineage.cids.has('cc.Asset')
            && targetLineage?.cids.has('cc.Asset')
        ) {
            return false;
        }
        return undefined;
    }

    checkAll(skipTypes: ReadonlySet<string> = new Set()) {
        const path: Path = [];
        this.reporter.document.objects.forEach((object, index) => {
            if (index === 0 || skipTypes.has(object.__type__ as string)) return;
            if (object.__type__ === 'cc.Node' || object.__type__ === 'cc.Scene' || object.__type__ === 'cc.MountedComponentsInfo') {
                const key = object.__type__ === 'cc.MountedComponentsInfo' ? 'components' : '_components';
                const refs = object[key];
                if (Array.isArray(refs)) refs.forEach((ref, item) => {
                    const target = isObject(ref) && typeof ref.__id__ === 'number' ? this.reporter.document.objects[ref.__id__] : undefined;
                    const cid = target?.__type__;
                    if (typeof cid !== 'string') return;
                    const cls = this.lineage(cid);
                    if (cls && cls.kind !== 'component' && !cls.cids.has('cc.Component')) {
                        this.reporter.report(DiagnosticCode.TYPE_MISMATCH, `${cid} is not a Component`, [index, key, item]);
                    }
                });
            }
            if (typeof object.__type__ !== 'string') return;
            if (this.reporter.document.tscene && !this.reporter.document.json.rangeOf(object)) return;
            path.push(index);
            this.checkObject(object.__type__ as string, object, path, true);
            path.pop();
        });
    }

    checkOverride(cid: string, propertyPath: readonly unknown[], value: JsonValue, path: Path) {
        const found = this.metadata.getClass({ cid });
        if (found.status === 'unknown') {
            this.reporter.report(
                DiagnosticCode.METADATA_INSUFFICIENT,
                `Class ${cid} metadata is unavailable (${found.detail}); override not checked`,
                path,
                'value',
                { coverageReason: found.reason, byteAffecting: containsAssetRef(value) },
            );
            return;
        }
        if (found.status !== 'ok') {
            this.reporter.report(
                DiagnosticCode.TYPE_UNKNOWN,
                `Class ${cid} is not registered; override target cannot be verified`,
                path,
            );
            return;
        }
        const cls = found.value;
        if (cls.fieldCoverage !== 'complete') {
            this.reporter.report(
                DiagnosticCode.METADATA_INSUFFICIENT,
                `Class ${cid} has ${cls.fieldCoverage} field coverage (${cls.coverageReason ?? 'incomplete'}); override not checked`,
                path,
                'value',
                {
                    coverageReason: coverageReasonForClass(cls, this.metadata.info.semanticsMatched),
                    byteAffecting: containsAssetRef(value),
                },
            );
            return;
        }

        const start = this.reporter.diagnostics.length;
        const malformed = this.checkOverrideField(cls, cid, propertyPath, value, path);
        if (!malformed) this.downgradeUserDriftFrom(start, Boolean(cls.source));
    }

    private checkOverrideField(cls: ClassInfo, cid: string, propertyPath: readonly unknown[], value: JsonValue, path: Path) {
        const names = propertyPath.map(String);
        const first = this.fieldFor(cls, names[0]);
        if (!first) {
            this.reporter.report(
                DiagnosticCode.OVERRIDE_FIELD_INVALID,
                (this.reporter.document.tscene && accessorMessage(cls, names[0]))
                    || `${cid} has no serialized field "${names[0]}"; loading ignores the override`,
                path,
            );
            return;
        }
        if (first.serialization === 'divergent') {
            this.reportDivergentField(cid, names[0], first, path);
        }
        if (this.uncheckedPipelineSettings(cls, names[0], first)) return;

        let type: FieldType = first.type;
        for (let i = 1; i < names.length; i++) {
            const segment = names[i];
            const at = names.slice(0, i).join('.');
            if (type.kind === 'unknown') {
                this.reporter.report(
                    DiagnosticCode.METADATA_INSUFFICIENT,
                    `Type of ${cid}.${at} is unknown (${type.reason}); override not checked`,
                    path,
                    'value',
                    { coverageReason: 'field-unknown', byteAffecting: containsAssetRef(value) },
                );
                return;
            }
            if (type.kind === 'array') {
                if (segment === 'length' && i === names.length - 1) {
                    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_ARRAY_LENGTH) {
                        this.reporter.report(
                            DiagnosticCode.OVERRIDE_FIELD_INVALID,
                            `${cid}.${at}.length must be a non-negative integer; found ${describe(value)}`,
                            path,
                        );
                        return true; // Malformed array lengths cannot be preserved as script drift.
                    }
                    return;
                }
                if (!/^(0|[1-9]\d*)$/.test(segment)) {
                    this.reporter.report(DiagnosticCode.OVERRIDE_FIELD_INVALID, `${cid}.${at} is an array; "${segment}" is not an index`, path);
                    return;
                }
                type = type.element;
            } else if (type.kind === 'object') {
                if (!Object.prototype.hasOwnProperty.call(type.fields, segment)) {
                    this.reporter.report(DiagnosticCode.OVERRIDE_FIELD_INVALID, `${cid}.${at} has no field "${segment}"`, path);
                    return;
                }
                type = type.fields[segment];
            } else if (type.kind === 'class') {
                const inner = this.metadata.getClass({ cid: type.cid });
                if (inner.status !== 'ok') {
                    const reason: CoverageReason = inner.status === 'unknown' ? inner.reason : 'class-open';
                    this.reporter.report(
                        DiagnosticCode.METADATA_INSUFFICIENT,
                        `Nested class ${type.cid} on ${cid}.${at} is unavailable; override not checked`,
                        path,
                        'value',
                        { coverageReason: reason, byteAffecting: containsAssetRef(value) },
                    );
                    return;
                }
                if (inner.value.fieldCoverage !== 'complete') {
                    this.reporter.report(
                        DiagnosticCode.METADATA_INSUFFICIENT,
                        `Nested class ${type.cid} has ${inner.value.fieldCoverage} field coverage; override not checked`,
                        path,
                        'value',
                        {
                            coverageReason: coverageReasonForClass(inner.value, this.metadata.info.semanticsMatched),
                            byteAffecting: containsAssetRef(value),
                        },
                    );
                    return;
                }
                const field = this.fieldFor(inner.value, segment);
                if (!field) {
                    this.reporter.report(DiagnosticCode.OVERRIDE_FIELD_INVALID, `${cid}.${at} is a ${type.cid}, which has no field "${segment}"`, path);
                    return;
                }
                type = field.type;
            } else {
                this.reporter.report(DiagnosticCode.OVERRIDE_FIELD_INVALID, `${cid}.${at} has no fields; "${segment}" cannot be set`, path);
                return;
            }
        }

        const before = this.reporter.diagnostics.length;
        if (this.reporter.document.tscene && names[0] === '_settings' && pipelineFields(cls)) {
            this.checkSetting(first, type, value, path, names.slice(1).join('.'));
        } else {
            this.checkValue(type, value, path);
        }
        for (let i = before; i < this.reporter.diagnostics.length; i++) {
            const item = this.reporter.diagnostics[i];
            if (
                item.code === DiagnosticCode.FIELD_UNKNOWN
                || item.code === DiagnosticCode.TYPE_MISMATCH
                || item.code === DiagnosticCode.ENUM_OUT_OF_RANGE
                || item.code === DiagnosticCode.BITMASK_INVALID
            ) {
                item.code = DiagnosticCode.OVERRIDE_FIELD_INVALID;
            }
        }
    }

    private fieldFor(cls: ClassInfo, key: string): FieldInfo | undefined {
        const field = Object.hasOwn(cls.fields, key) ? cls.fields[key] : Object.values(cls.fields).find(f => f.aliases.includes(key));
        const useJson = !this.reporter.document.tscene || (key === '_settings' && field?.type.kind === 'unknown');
        return useJson && field?.jsonType ? { ...field, type: field.jsonType } : field;
    }

    private uncheckedPipelineSettings(cls: ClassInfo, key: string, field: FieldInfo): boolean {
        // The decoder already warned. Runtime extraction cannot supply an absent engine schema.
        return key === '_settings' && field.type.kind === 'unknown' && !!this.reporter.document.tscene
            && cls.name === 'BuiltinPipelineSettings' && !!cls.source?.path.startsWith('db://internal/');
    }

    private reportDivergentField(cid: string, key: string, field: FieldInfo, path: Path) {
        const isNotify = Boolean(field.divergenceReason?.includes('notify'));
        const code = isNotify ? DiagnosticCode.NOTIFY_DEV_UNSUPPORTED : DiagnosticCode.PROPERTY_SERIALIZATION_DROPPED;
        this.reporter.report(
            code,
            `${cid}.${key}: ${field.divergenceReason ?? 'serialization diverges between DEV and release builds'}`,
            path,
            'key',
            { severity: 'warning' },
        );
    }

    private checkObject(cid: string, object: JsonObject, path: Path, topLevel: boolean) {
        const { document } = this.reporter;
        const classPath = topLevel && !document.tscene ? [...path, '__type__'] : path;
        const found = this.metadata.getClass({ cid });
        if (found.status === 'unknown') {
            this.reporter.report(
                DiagnosticCode.METADATA_INSUFFICIENT,
                `Class ${cid} metadata is unavailable (${found.detail}); its fields are not checked`,
                classPath,
                'value',
                { coverageReason: found.reason, byteAffecting: true },
            );
            return;
        }
        if (found.status !== 'ok') {
            this.reporter.report(
                DiagnosticCode.METADATA_INSUFFICIENT,
                `Class ${cid} is not registered (missing or unregistered script); its fields are not checked`,
                classPath,
                'value',
                { coverageReason: 'roster-open', byteAffecting: false },
            );
            return;
        }
        const cls = found.value;
        if (cls.missingMetaScript) {
            this.reporter.report(
                DiagnosticCode.PENDING_IMPORT,
                `Component "${cls.name || cid}" (${cls.missingMetaScript}) has no .meta UUID yet; import the project before converting to JSON to avoid runtime Error 3817`,
                classPath,
                'value',
                { severity: 'warning' },
            );
        }
        if (cls.fieldCoverage === 'opaque' || cls.fieldCoverage === 'reference-only') {
            this.reporter.report(
                DiagnosticCode.METADATA_INSUFFICIENT,
                `Fields of ${cid} are not checked: ${cls.coverageReason ?? cls.fieldCoverage}`,
                classPath,
                'value',
                { coverageReason: coverageReasonForClass(cls, this.metadata.info.semanticsMatched), byteAffecting: false },
            );
            return;
        }
        const start = this.reporter.diagnostics.length;
        for (const key of Object.keys(object)) {
            if (key === '__type__' || key === '__editorExtras__') continue;
            // The decoder materializes defaults and bookkeeping that have no authored value.
            if (topLevel && document.tscene && !document.written(path[0] as number, key)) continue;
            const value = object[key];
            const field = this.fieldFor(cls, key);
            if (!field) {
                const guidance = document.tscene && accessorMessage(cls, key);
                if (guidance) {
                    const fieldPath = [...path, key];
                    this.reporter.report(DiagnosticCode.FIELD_UNKNOWN, guidance, fieldPath, 'key',
                        !topLevel ? this.locateText(fieldPath, 'key') : {});
                } else if (cls.fieldCoverage === 'complete' && this.reporter.document.tscene) {
                    const candidates = [...new Set([
                        ...closest(key, Object.keys(pipelineFields(cls) ?? {})),
                        ...intendedFields(cls, key).map(name => cls.fields[name]?.public ?? name),
                    ])];
                    const hint = candidates.length ? `; did you mean ${candidates.map(name => `"${name}"`).join(', ')}?` : '';
                    const fieldPath = [...path, key];
                    this.reporter.report(
                        DiagnosticCode.FIELD_UNKNOWN,
                        `${cls.name || cid} has no field "${key}", so its value ${clip(value)} is ignored${hint}`,
                        fieldPath,
                        'key',
                        { ...(candidates.length ? { candidates } : {}), ...(!topLevel && this.locateText(fieldPath, 'key')) },
                    );
                } else if (cls.fieldCoverage === 'complete') {
                    let byKey = this.intended.get(cls.cid);
                    if (!byKey) this.intended.set(cls.cid, (byKey = new Map()));
                    let intended = byKey.get(key);
                    if (!intended) byKey.set(key, (intended = intendedFields(cls, key, false)));
                    const saved = intended
                        .map(name => [name, ...cls.fields[name].aliases].find(savedKey => Object.prototype.hasOwnProperty.call(object, savedKey)))
                        .find(Boolean);
                    if (saved !== undefined && this.sameValue(object[saved], value)) {
                        this.reporter.report(
                            DiagnosticCode.FIELD_UNKNOWN,
                            `${cid} has no serialized field "${key}"; the engine ignores it and loads the equal value saved as "${saved}"`,
                            [...path, key],
                            'key',
                            { severity: 'warning', candidates: intended },
                        );
                    } else if (saved !== undefined) {
                        this.reporter.report(
                            DiagnosticCode.FIELD_UNKNOWN,
                            `${cid} has no serialized field "${key}", so its value ${clip(value)} is ignored; the engine loads ${clip(object[saved])} saved as "${saved}"`,
                            [...path, key],
                            'key',
                            { candidates: intended },
                        );
                    } else if (intended.length) {
                        this.reporter.report(
                            DiagnosticCode.FIELD_UNKNOWN,
                            `${cid} has no serialized field "${key}", so its value is ignored; did you mean ${intended.map(name => `"${name}"`).join(', ')}?`,
                            [...path, key],
                            'key',
                            { candidates: intended },
                        );
                    } else {
                        this.reporter.report(
                            DiagnosticCode.FIELD_UNKNOWN,
                            `${cid} has no serialized field "${key}"; the engine ignores it (possibly data from an older version)`,
                            [...path, key],
                            'key',
                            { severity: 'warning' },
                        );
                    }
                } else {
                    this.reporter.report(
                        DiagnosticCode.METADATA_INSUFFICIENT,
                        `Field "${key}" is not covered by static metadata for ${cid}: ${cls.coverageReason ?? 'partial class'}`,
                        [...path, key],
                        'key',
                        {
                            coverageReason: coverageReasonForClass(cls, this.metadata.info.semanticsMatched),
                            byteAffecting: containsAssetRef(value),
                        },
                    );
                }
                continue;
            }
            if (field.serialization === 'divergent') {
                this.reportDivergentField(cid, key, field, [...path, key]);
            }
            if (this.uncheckedPipelineSettings(cls, key, field)) continue;
            let effectiveType: FieldType = field.type;
            if (PREFAB_BOOKKEEPING.has(cid)) {
                if (value === null && field.default.kind === 'absent') continue;
                if (field.type.kind === 'unknown' || (field.type.kind === 'array' && field.type.element.kind === 'unknown')) continue;
            }
            // Builtin manifests baked before factory-array unwrapping may store `@type(T) prop: T[] = []`
            // (e.g. `cc.Button.clickEvents`, `cc.Renderer._materials`, `cc.PrefabInstance.propertyOverrides`)
            // as `{ kind: 'class', cid: T }`. Promote strictly using builtin format defaults when known to be an array.
            if (effectiveType.kind !== 'array' && !cls.source) {
                const defaultField = loadFormatDefaults().classes.get(cid)?.byName.get(key);
                if (defaultField?.kind && ('arrayOf' in defaultField.kind || 'arrayOfObject' in defaultField.kind)) {
                    effectiveType = { kind: 'array', element: effectiveType };
                }
            }
            path.push(key);
            if (document.tscene && key === '_settings' && pipelineFields(cls)) {
                this.checkSetting(field, effectiveType, value, path, '');
            } else if (!(value === null && effectiveType.kind === 'class' && field.default.kind === 'static' && field.default.value === null)) {
                this.checkValue(effectiveType, value, path);
            }
            path.pop();
        }
        this.downgradeUserDriftFrom(start, Boolean(cls.source));
    }

    private checkSetting(field: FieldInfo, type: FieldType, value: JsonValue, path: Path, name: string): void {
        if (type.kind === 'object' && isObject(value) && !('__id__' in value || '__uuid__' in value || '__path__' in value)) {
            const materials = Object.entries(type.fields)
                .filter(([, child]) => child.kind === 'class' && child.cid === 'cc.Material')
                .map(([key]) => key);
            if (value.enabled === true && materials.length && materials.every(key => value[key] == null)) {
                this.reporter.report(DiagnosticCode.PIPELINE_MATERIAL_MISSING,
                    `${name} is enabled without a material. Set ${materials.map(key => `${name}.${key}`).join(' or ')} to a cc.Material asset.`,
                    [...path, 'enabled']);
            }
            for (const [key, child] of Object.entries(value)) {
                const nested = name ? `${name}.${key}` : key;
                if (!Object.prototype.hasOwnProperty.call(type.fields, key)) {
                    const candidates = closest(key, Object.keys(type.fields));
                    const hint = candidates.length ? ` Did you mean "${candidates[0]}"?` : '';
                    this.reporter.report(DiagnosticCode.FIELD_UNKNOWN,
                        `Unknown BuiltinPipelineSettings field "${nested}".${hint}`, [...path, key], 'key', { candidates });
                } else {
                    this.checkSetting(field, type.fields[key], child, [...path, key], nested);
                }
            }
            return;
        }
        const range = field.ranges?.[name];
        if (typeof value === 'number' && range) {
            const { min, max, integer, choices } = range;
            if ((min !== undefined && value < min) || (max !== undefined && value > max)
                || (integer && !Number.isInteger(value)) || (choices && !choices.includes(value))) {
                const bounds = choices ? `one of ${choices.join(', ')}`
                    : [integer ? 'an integer' : 'a number', min !== undefined && `>= ${min}`, max !== undefined && `<= ${max}`].filter(Boolean).join(' ');
                this.reporter.report(DiagnosticCode.TYPE_MISMATCH, `${name} is out of range. Expected ${bounds}, found ${value}.`, path);
                return;
            }
        }
        if (type.kind === 'class' && isObject(value) && !isAssetReferenceObject(value)) {
            this.mismatch(`a ${type.cid} asset reference`, value, path);
            return;
        }
        this.checkValue(type, value, path);
    }

    private sameValue(a: JsonValue, b: JsonValue): boolean {
        if (Array.isArray(a) || Array.isArray(b)) {
            return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => this.sameValue(item, b[index]));
        }
        if (!isObject(a) || !isObject(b)) return a === b;
        const found = typeof a.__type__ === 'string' && a.__type__ === b.__type__ ? this.metadata.getClass({ cid: a.__type__ }) : undefined;
        const fields = found?.status === 'ok' && found.value.kind === 'value' ? found.value.fields : undefined;
        const read = (side: JsonObject, key: string): JsonValue | undefined => {
            if (Object.prototype.hasOwnProperty.call(side, key)) return side[key];
            const fallback = fields?.[key]?.default;
            return fallback?.kind === 'static' ? (fallback.value as JsonValue) : undefined;
        };
        return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key => {
            const left = read(a, key);
            const right = read(b, key);
            return left !== undefined && right !== undefined && this.sameValue(left, right);
        });
    }

    private mismatch(type: string, value: JsonValue, path: Path) {
        this.reporter.report(DiagnosticCode.TYPE_MISMATCH, `Expected ${type}, found ${describe(value)}`, path);
    }

    private checkValue(type: FieldType, value: JsonValue, path: Path): void {
        switch (type.kind) {
            case 'unknown':
                this.reporter.report(
                    DiagnosticCode.METADATA_INSUFFICIENT,
                    `Field type is unknown (${type.reason}); value is not statically checked`,
                    path,
                    'value',
                    { coverageReason: 'field-unknown', byteAffecting: containsAssetRef(value) },
                );
                return;
            case 'primitive':
                if (typeof value !== type.name) this.mismatch(`a ${type.name}`, value, path);
                return;
            case 'enum': {
                if (typeof value !== 'number' && typeof value !== 'string') {
                    this.mismatch('an enum value', value, path);
                    return;
                }
                const symbols = Object.values(type.symbols);
                if (symbols.includes(value)) return;
                if (type.dynamic && typeof value === 'number') {
                    this.reporter.report(
                        DiagnosticCode.METADATA_INSUFFICIENT,
                        `${JSON.stringify(value)} is not a known symbol of a dynamic enum; cannot verify statically`,
                        path,
                        'value',
                        { coverageReason: 'dynamic-enum', byteAffecting: false },
                    );
                } else {
                    this.reporter.report(
                        DiagnosticCode.ENUM_OUT_OF_RANGE,
                        `${JSON.stringify(value)} is not a valid enum value; available symbols: ${Object.entries(type.symbols).map(([name, symbol]) => `${name}=${JSON.stringify(symbol)}`).join(', ')}`,
                        path,
                    );
                }
                return;
            }
            case 'bitmask': {
                if (typeof value !== 'number' || !Number.isInteger(value)) {
                    this.mismatch('an integer bitmask', value, path);
                    return;
                }
                if (type.dynamic) {
                    this.reporter.report(
                        DiagnosticCode.METADATA_INSUFFICIENT,
                        `Bitmask uses dynamic symbols; value ${value} is not fully checked statically`,
                        path,
                        'value',
                        { coverageReason: 'dynamic-bitmask', byteAffecting: false },
                    );
                    return;
                }
                const symbolValues = Object.values(type.symbols);
                const hasAll = symbolValues.includes(-1) || symbolValues.includes(0xffffffff);
                if (hasAll && (value === -1 || value === 0xffffffff)) return;
                let allowed = symbolValues
                    .filter(flag => flag !== -1 && flag !== 0xffffffff)
                    .reduce((mask, flag) => (mask | flag) >>> 0, 0);
                if (type.symbols.DEFAULT === BUILTIN_LAYER_SYMBOLS.DEFAULT && type.symbols.UI_2D === BUILTIN_LAYER_SYMBOLS.UI_2D) {
                    allowed = (allowed | USER_LAYER_MASK) >>> 0;
                }
                if (value < 0 || value > 0xffffffff || ((value >>> 0) & ~allowed) >>> 0) {
                    this.reporter.report(DiagnosticCode.BITMASK_INVALID, `${value} has flags outside ${Object.keys(type.symbols).join(' | ')}`, path);
                }
                return;
            }
            case 'array':
                if (!Array.isArray(value)) {
                    this.mismatch('an array', value, path);
                    return;
                }
                for (let index = 0; index < value.length; index++) {
                    path.push(index);
                    this.checkValue(type.element, value[index], path);
                    path.pop();
                }
                return;
            case 'object':
                if (!isObject(value) || '__id__' in value || '__uuid__' in value || '__path__' in value) {
                    this.mismatch('an inline object', value, path);
                    return;
                }
                for (const key of Object.keys(type.fields)) {
                    if (!(key in value)) continue;
                    path.push(key);
                    this.checkValue(type.fields[key], value[key], path);
                    path.pop();
                }
                return;
            case 'class':
                this.checkClass(type.cid, value, path);
        }
    }

    private checkClass(cid: string, value: JsonValue, path: Path) {
        const defaults = loadFormatDefaults();
        if (defaults.valueTypes[cid]) {
            if (!isValueTypeObject(value, cid, defaults)) this.mismatch(`a complete inline ${cid}`, value, path);
            return;
        }
        if (value === null) return;
        if (!isObject(value)) {
            this.mismatch(cid, value, path);
            return;
        }
        if ('__id__' in value) {
            const target = typeof value.__id__ === 'number' ? this.reporter.document.objects[value.__id__] : undefined;
            if (!target) return;
            if (typeof target.__type__ !== 'string') {
                this.mismatch(cid, value, path);
                return;
            }
            const ok = this.compatible(target.__type__, cid);
            if (ok === false) {
                this.reporter.report(DiagnosticCode.TYPE_MISMATCH, `Expected ${cid}, the reference points to ${target.__type__}`, path);
            } else if (ok === undefined) {
                this.reporter.report(DiagnosticCode.REFERENCE_UNDETERMINED, `Cannot prove that ${target.__type__} is a ${cid}`, path);
            }
            return;
        }
        if ('__uuid__' in value || '__path__' in value) {
            const entry = resolveAssetEntry(value, this.assets);
            if (!entry) return;
            const actual = entry.importer === 'typescript'
                ? 'cc.TypeScript'
                : entry.importer === 'javascript'
                    ? 'cc.JavaScript'
                    : entry.type;
            const ok = actual === null ? undefined : this.compatible(actual, cid);
            if (ok === false) {
                this.reporter.report(DiagnosticCode.TYPE_MISMATCH, `Expected ${cid}, ${entry.url} is ${actual}`, path);
            } else if (ok === undefined) {
                this.reporter.report(DiagnosticCode.REFERENCE_UNDETERMINED, `Cannot prove that ${entry.url} (${entry.importer}) is a ${cid}`, path);
            }
            return;
        }
        const inline = typeof value.__type__ === 'string' ? value.__type__ : cid;
        if (inline !== cid) {
            const ok = this.compatible(inline, cid);
            if (ok === false) {
                this.reporter.report(DiagnosticCode.TYPE_MISMATCH, `Expected ${cid}, found an inline ${inline}`, path);
                return;
            }
        }
        this.checkObject(inline, value, path, false);
    }
}
