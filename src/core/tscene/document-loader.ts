import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import {
    FieldInfo,
    MetadataProvider,
    MetadataView,
    TriStateFieldClass,
} from '../metadata';
import { astPropertyKey, parseModule } from '../metadata/ast/parser';
import { AssetIndex, buildAssetIndex } from './asset-index';
import { backfillAssetUuids } from './backfill';
import { DiagnosticCode } from './codes';
import { HEAD_FIELD, isObject, Json, JsonObject } from './common';
import { DecodeOptions, tsceneToSceneJson, UserField } from './decode';
import { ensureFormatDefaults, fieldTypeToKind } from './defaults';
import {
    DocumentError,
    jsonPointer,
    SceneDocument,
    SourceMap,
    SourceText,
    TextSceneDiagnostic,
} from './document';
import { isTextSceneFile, resolveProjectMaxUnpackedFoldChainLength, textSceneKindOf } from './format-registry';
import type { PrefabLoader } from './prefab-tree';
import { closest } from './suggest';
import type { Range, YMap } from './yaml-subset';

type UserFieldInfo = Pick<UserField, 'public' | 'kind'> & Partial<UserField>;

export interface ProjectLookups {
    readonly projectPath: string;
    readonly assets: AssetIndex;
    readonly metadata: MetadataView;
    assetUrl(uuid: string): string | undefined;
    assetUuid(url: string): string | undefined;
    assetAlias(uuid: string): string | undefined;
    ensureAssetAlias(uuid: string): string | undefined;
    resolveAlias(ref: string): string | undefined;
    typeName(cid: string): string | undefined;
    typeCid(name: string): string | 'ambiguous' | undefined;
    typeCidCandidates(name: string): string[] | undefined;
    fieldClass(cid: string, field: string): TriStateFieldClass;
    fieldIsPrimitive(cid: string, field: string): boolean;
    resolveUserField(cid: string, field: string): UserField | undefined;
    userFieldInfo(cid: string, serializedName: string): UserFieldInfo | undefined;
    assetClass(url: string): string | undefined;
    typeNames(): string[];
    readonly layers: Readonly<Record<string, number>>;
}

export interface TsceneProject {
    readonly lookups: ProjectLookups;
    readonly prefabLoader: PrefabLoader;
    readonly maxUnpackedFoldChainLength?: number;
    suggestTypes(name: string): string[];
}

export const assetNameOf = (file: string): string => basename(file).replace(/\.[^.]+$/, '');

export function metaUuidOf(file: string): string | undefined {
    try {
        const uuid = JSON.parse(readFileSync(`${file}.meta`, 'utf8')).uuid;
        return typeof uuid === 'string' ? uuid : undefined;
    } catch {
        return undefined;
    }
}

const SAFE_LIBRARY_UUID_RE = /^[0-9a-zA-Z-]+(?:@[0-9a-zA-Z_-]+)*$/;

function resolveSafeLibraryJson(projectPath: string, uuid: string): string | undefined {
    if (!SAFE_LIBRARY_UUID_RE.test(uuid) || uuid.length < 2) return undefined;
    const libRoot = resolve(projectPath, 'library');
    const candidate = resolve(libRoot, uuid.slice(0, 2), `${uuid}.json`);
    const rel = relative(libRoot, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
    return candidate;
}

function resolveScriptSourcePath(dbUrl: string, projectPath: string, enginePath: string): string | undefined {
    if (dbUrl.startsWith('db://assets/')) return join(resolve(projectPath), 'assets', dbUrl.slice('db://assets/'.length));
    if (dbUrl.startsWith('db://internal/')) return join(resolve(enginePath), 'editor', 'assets', dbUrl.slice('db://internal/'.length));
    return undefined;
}

function isPrimitiveField({ type, tsTypeHint }: FieldInfo): boolean {
    if (type.kind === 'primitive' || type.kind === 'enum' || type.kind === 'bitmask') return true;
    if (type.kind === 'array' && type.element.kind === 'primitive') return true;
    // A bare @property with an empty array initializer has no runtime element type.
    return tsTypeHint === 'string[]' && (type.kind === 'unknown' || (type.kind === 'array' && type.element.kind === 'unknown'));
}

export function createUserFieldResolver(
    getMetadata: () => MetadataView,
    options: { projectPath?: string; enginePath?: string } = {},
) {
    const getterCache = new Map<string, ReadonlySet<string>>();
    const classGetters = (cid: string): ReadonlySet<string> => {
        const hit = getterCache.get(cid);
        if (hit) return hit;
        const md = getMetadata();
        const getters = new Set<string>();
        const found = md.getClass({ cid });
        if (found.status === 'ok' && found.value.source?.path && options.projectPath && options.enginePath) {
            const filePath = resolveScriptSourcePath(found.value.source.path, options.projectPath, options.enginePath);
            if (filePath) {
                try {
                    const parsed = parseModule(readFileSync(filePath, 'utf8'), filePath);
                    const visit = (node: any): void => {
                        if (!node || typeof node !== 'object') return;
                        if (node.type === 'ClassDeclaration' && (!found.value.name || node.id?.name === found.value.name)) {
                            for (const m of node.body?.body ?? []) {
                                if (m.type === 'ClassMethod' && m.kind === 'get' && !m.static) {
                                    const k = astPropertyKey(m.key);
                                    if (k) getters.add(k);
                                }
                            }
                        }
                        if (Array.isArray(node.body)) node.body.forEach(visit);
                        else if (node.declaration) visit(node.declaration);
                    };
                    if (parsed.ast && !parsed.hasErrors) {
                        for (const stmt of parsed.ast.program?.body ?? []) visit(stmt);
                    }
                } catch { /* ignore unreadable */ }
            }
        }
        getterCache.set(cid, getters);
        return getters;
    };
    const resolvePublicFieldLabel = (cid: string, serialized: string, field: FieldInfo): string => {
        if (field.public && field.public !== serialized) return field.public;
        if (serialized.startsWith('_') && serialized.length > 1) {
            const stripped = serialized.slice(1);
            const clsRes = getMetadata().getClass({ cid });
            if (clsRes.status === 'ok' && !clsRes.value.fields[stripped]
                && !clsRes.value.editorAccessors?.[stripped] && classGetters(cid).has(stripped)) {
                return stripped;
            }
        }
        return field.public || serialized;
    };
    const typeCidCandidates = (name: string): string[] | undefined => {
        const md = getMetadata();
        const found = md.typeCid(name);
        if (found.status !== 'ambiguous') return undefined;
        return found.candidates.map(cid => {
            const c = md.getClass({ cid });
            return c.status === 'ok' && c.value.source?.path ? `${cid} (${c.value.source.path})` : cid;
        });
    };
    function describeUserField(cid: string, serialized: string, info: FieldInfo, label?: string): UserField {
        const fieldDefault = info.default.kind === 'static' ? info.default.value
            : info.type.kind === 'primitive' ? { string: '', number: 0, boolean: false }[info.type.name] : undefined;
        const owner = serialized === '_settings' ? getMetadata().getClass({ cid }) : undefined;
        const pipeline = owner?.status === 'ok' && owner.value.name === 'BuiltinPipelineSettings'
            && owner.value.source?.path.startsWith('db://internal/');
        return {
            ...(pipeline ? { pipelineSettings: info.type, jsonType: info.jsonType } : {}),
            serialized,
            public: label ?? resolvePublicFieldLabel(cid, serialized, info),
            kind: fieldTypeToKind(info.type),
            isPrimitive: isPrimitiveField(info),
            alias: info.aliases[0],
            fieldDefault,
        };
    }
    const resolveUserField = (
        cid: string,
        field: string,
    ): UserField | undefined => {
        const md = getMetadata();
        let res = md.getField(cid, { public: field });
        if (res.status !== 'ok') res = md.getField(cid, { serialized: field });
        if (res.status !== 'ok') res = md.getField(cid, { alias: field });
        const underscored = res.status !== 'ok' && !field.startsWith('_');
        if (underscored) {
            const cls = md.getClass({ cid });
            if (cls.status === 'ok' && cls.value.editorAccessors?.[field]) return undefined;
            res = md.getField(cid, { serialized: `_${field}` });
        }
        if (res.status !== 'ok') return undefined;
        return describeUserField(cid, res.value.serialized, res.value.field, underscored ? field : undefined);
    };
    const userFieldInfo = (cid: string, serializedName: string): UserFieldInfo | undefined => {
        const md = getMetadata();
        let res = md.getField(cid, { serialized: serializedName });
        if (res.status !== 'ok') res = md.getField(cid, { alias: serializedName });
        if (res.status !== 'ok') return undefined;
        return describeUserField(cid, res.value.serialized, res.value.field);
    };
    return { typeCidCandidates, resolveUserField, userFieldInfo };
}

export function createProjectLookups(options: {
    projectPath: string;
    enginePath: string;
    metadata?: MetadataView;
    assets?: AssetIndex;
    useCache?: boolean;
}): ProjectLookups {
    let assetSnapshot: AssetIndex | undefined = options.assets;
    const getAssets = () => assetSnapshot ??= buildAssetIndex({ projectPath: options.projectPath, enginePath: options.enginePath, useCache: options.useCache });
    let metaSnapshot: MetadataView | undefined = options.metadata;
    const getMetadata = () => metaSnapshot ??= MetadataProvider.open({ projectPath: options.projectPath, enginePath: options.enginePath, useCache: options.useCache });
    const userFields = createUserFieldResolver(getMetadata, { projectPath: options.projectPath, enginePath: options.enginePath });

    return {
        projectPath: options.projectPath,
        get assets() {
            return getAssets();
        },
        get metadata() {
            return getMetadata();
        },
        get layers() {
            return getMetadata().layers.symbols;
        },
        assetUrl(uuid) {
            const found = getAssets().lookup(uuid);
            return found.status === 'found' ? found.entry.pathUrl : undefined;
        },
        assetUuid(url) {
            if (url.startsWith('asset://')) {
                const found = getAssets().lookupAlias(url);
                return found.status === 'found' ? found.entry.uuid : undefined;
            }
            const found = getAssets().lookupPath(url);
            return found.status === 'found' ? found.entry.uuid : undefined;
        },
        assetAlias(uuid) {
            const found = getAssets().lookup(uuid);
            return found.status === 'found' ? getAssets().canonicalAliasFor(found.entry) : undefined;
        },
        ensureAssetAlias(uuid) {
            const found = getAssets().lookup(uuid);
            return found.status === 'found' ? getAssets().ensureAlias(found.entry, { persist: true }) : undefined;
        },
        resolveAlias(ref) {
            if (!ref.startsWith('asset://')) return undefined;
            const found = getAssets().lookupAlias(ref);
            return found.status === 'found' ? found.entry.uuid : undefined;
        },
        typeName(cid) {
            const found = getMetadata().typeName(cid);
            return found.status === 'ok' ? found.name : undefined;
        },
        typeCid(name) {
            const found = getMetadata().typeCid(name);
            if (found.status === 'ambiguous') return 'ambiguous';
            return found.status === 'ok' ? found.cid : undefined;
        },
        typeCidCandidates: userFields.typeCidCandidates,
        fieldClass(cid, field) {
            return getMetadata().fieldClass(cid, field);
        },
        fieldIsPrimitive(cid, field) {
            const found = getMetadata().getField(cid, { serialized: field });
            return found.status === 'ok' && isPrimitiveField(found.value.field);
        },
        resolveUserField: userFields.resolveUserField,
        userFieldInfo: userFields.userFieldInfo,
        assetClass(url) {
            if (url.startsWith('asset://')) {
                const found = getAssets().lookupAlias(url);
                return found.status === 'found' ? found.entry.type ?? undefined : undefined;
            }
            if (url.startsWith('uuid://')) {
                const found = getAssets().lookup(url.slice('uuid://'.length));
                return found.status === 'found' ? found.entry.type ?? undefined : undefined;
            }
            if (url.startsWith('db://')) {
                const found = getAssets().lookupPath(url);
                return found.status === 'found' ? found.entry.type ?? undefined : undefined;
            }
            const byUuid = getAssets().lookup(url);
            if (byUuid.status === 'found') return byUuid.entry.type ?? undefined;
            const found = getAssets().lookupPath(url);
            return found.status === 'found' ? found.entry.type ?? undefined : undefined;
        },
        typeNames() {
            return getMetadata().allUserClassNames();
        },
    };
}

export function createPrefabLoader(
    lookups: ProjectLookups,
    compile: (file: string, text: string, uuid: string) => JsonObject[] | undefined,
): PrefabLoader {
    const cache = new Map<string, JsonObject[] | undefined>();
    const active = new Set<string>();
    const cycles = new Set<string>();
    const find = (key: string) =>
        key.startsWith('asset://')
            ? lookups.assets.lookupAlias(key)
            : key.startsWith('db://')
                ? lookups.assets.lookupPath(key)
                : lookups.assets.lookup(key);
    const keysOf = (key: string) => {
        const found = find(key);
        return found.status === 'found'
            ? [key, found.entry.uuid, found.entry.uuid.toLowerCase(), found.entry.pathUrl]
            : [key, key.toLowerCase()];
    };
    const loader: PrefabLoader = (key: string) => {
        const keys = keysOf(key);
        if (keys.some(k => active.has(k))) {
            for (const k of keys) cycles.add(k);
            for (const k of active) cycles.add(k);
            return undefined;
        }
        for (const k of keys) if (cache.has(k)) return cache.get(k);
        for (const k of keys) active.add(k);
        let result: JsonObject[] | undefined;
        try {
            const found = find(key);
            if (found.status === 'found') {
                if (found.entry.mainUrl === undefined) {
                    const file = found.entry.sourceFile;
                    try {
                        const text = readFileSync(file, 'utf8');
                        result = isTextSceneFile(file) ? compile(file, text, found.entry.uuid) : JSON.parse(text);
                    } catch {
                        result = undefined;
                    }
                } else if (found.entry.type === 'cc.Prefab') {
                    const libFile = resolveSafeLibraryJson(lookups.projectPath, found.entry.uuid);
                    if (libFile && existsSync(libFile)) {
                        try {
                            const parsed = JSON.parse(readFileSync(libFile, 'utf8'));
                            if (Array.isArray(parsed)) result = parsed;
                        } catch {
                            result = undefined;
                        }
                    }
                }
            }
        } finally {
            for (const k of keys) active.delete(k);
        }
        if (!keys.some(k => cycles.has(k))) for (const k of keys) cache.set(k, result);
        return result;
    };
    loader.identify = key => {
        const found = find(key);
        return found.status === 'found' ? found.entry.uuid : undefined;
    };
    loader.isLoading = key => {
        const keys = keysOf(key);
        if (!keys.some(k => active.has(k))) return false;
        for (const k of keys) cycles.add(k);
        for (const k of active) cycles.add(k);
        return true;
    };
    loader.hasCycle = key => keysOf(key).some(k => cycles.has(k));
    return loader;
}

export function openTsceneProject(options: {
    projectPath: string;
    enginePath: string;
    metadata?: MetadataView;
    assets?: AssetIndex;
    useCache?: boolean;
}): TsceneProject {
    ensureFormatDefaults({ projectPath: options.projectPath, enginePath: options.enginePath });
    const lookups = createProjectLookups(options);
    const maxUnpackedFoldChainLength = resolveProjectMaxUnpackedFoldChainLength(options.projectPath);
    const prefabLoader: PrefabLoader = createPrefabLoader(lookups, (file, text, uuid) => {
        const compiled = tsceneToSceneJson(text, {
            kind: 'prefab',
            maxUnpackedFoldChainLength,
            sceneUuid: uuid,
            assetName: assetNameOf(file),
            typeCid: lookups.typeCid,
            typeCidCandidates: lookups.typeCidCandidates,
            typeName: lookups.typeName,
            fieldClass: lookups.fieldClass,
            fieldIsPrimitive: lookups.fieldIsPrimitive,
            userField: lookups.resolveUserField,
            assetClass: lookups.assetClass,
            resolveAlias: lookups.resolveAlias,
            layers: lookups.layers,
            prefabLoader,
            unresolved: 'keep',
            tolerantOverrides: true,
            rosterOpen: lookups.metadata.info.rosterOpen,
        });
        if (!compiled.ok) return undefined;
        backfillAssetUuids(compiled.objects, lookups, { mode: 'compile' });
        return compiled.objects;
    });
    let names: string[] | undefined;
    return {
        lookups,
        prefabLoader,
        maxUnpackedFoldChainLength,
        suggestTypes: name => closest(name, names ??= lookups.typeNames()),
    };
}

export type TsceneLoadResult =
    | { ok: true; document: SceneDocument }
    | { ok: false; source: SourceText; errors: DocumentError[]; diagnostics: TextSceneDiagnostic[] };

export function loadTsceneDocument(
    file: string,
    text: string,
    project: TsceneProject,
    options: { sceneUuid?: string; unresolved?: DecodeOptions['unresolved']; tolerantOverrides?: boolean } = {},
): TsceneLoadResult {
    const source = new SourceText(text);
    const kind = textSceneKindOf(file);
    if (!kind) {
        return {
            ok: false,
            source,
            errors: [{
                code: DiagnosticCode.UNSUPPORTED_FORMAT,
                message: 'Expected a .tscene or .tprefab file',
                offset: null,
                pointer: null,
            }],
            diagnostics: [],
        };
    }
    const result = tsceneToSceneJson(text, {
        kind,
        maxUnpackedFoldChainLength: project.maxUnpackedFoldChainLength,
        sceneUuid: options.sceneUuid,
        assetName: assetNameOf(file),
        typeCid: project.lookups.typeCid,
        typeCidCandidates: project.lookups.typeCidCandidates,
        typeName: project.lookups.typeName,
        fieldClass: project.lookups.fieldClass,
        fieldIsPrimitive: project.lookups.fieldIsPrimitive,
        userField: project.lookups.resolveUserField,
        assetClass: project.lookups.assetClass,
        resolveAlias: project.lookups.resolveAlias,
        layers: project.lookups.layers,
        prefabLoader: project.prefabLoader,
        suggestTypes: project.suggestTypes,
        unresolved: options.unresolved ?? 'keep',
        rosterOpen: project.lookups.metadata.info.rosterOpen,
        ...(options.tolerantOverrides ? { tolerantOverrides: true } : {}),
    });
    if (!result.ok) {
        const errors = result.diagnostics
            .filter(item => item.severity === 'error')
            .map(item => ({ code: item.code as DiagnosticCode, message: item.message, offset: item.offset, pointer: null }));
        return { ok: false, source, errors, diagnostics: result.diagnostics };
    }
    const objects = result.objects;
    const reference = objects[0][HEAD_FIELD[kind]];
    const rootIndex = isObject(reference) && typeof reference.__id__ === 'number' ? reference.__id__ : 1;
    const indexOf = new Map<JsonObject, number>(objects.map((object, index) => [object, index]));
    const rangesOf = (object: JsonObject) => {
        const index = indexOf.get(object);
        return index === undefined ? undefined : result.ranges.get(index);
    };
    const inlineRanges = new WeakMap<JsonObject, Map<string, { key: Range; value: Range }>>();
    function indexInline(object: Json, map: YMap) {
        if (!isObject(object)) return;
        const ranges = new Map<string, { key: Range; value: Range }>();
        inlineRanges.set(object, ranges);
        for (const entry of map.entries) {
            ranges.set(entry.key, { key: entry.keyRange, value: entry.value.range });
            if (entry.value.kind === 'map') indexInline(object[entry.key], entry.value);
        }
    }
    for (const [index, ranges] of result.ranges) {
        for (const [key, member] of ranges.members) {
            if (member.inline) indexInline(objects[index][key], member.inline);
        }
    }
    const blockStart = new Map(
        result.blocks.filter(block => block.objectIndex !== undefined).map(block => [block.objectIndex!, block.keyRange.start]),
    );
    const objectRange = (index: number) => {
        const range = result.ranges.get(index)?.range;
        const start = blockStart.get(index);
        return start === undefined ? range : { start, end: Math.max(start, range?.end ?? start) };
    };
    const json: SourceMap = {
        source,
        value: objects,
        rangeOf(container) {
            const index = Array.isArray(container) ? undefined : indexOf.get(container);
            return index === undefined ? undefined : objectRange(index);
        },
        memberRange(object, key) {
            const member = rangesOf(object)?.members.get(key) ?? inlineRanges.get(object)?.get(key);
            return member && { key: member.key, value: member.value };
        },
        itemRange: (array, index) => (array === objects ? objectRange(index) : undefined),
    };
    const sourcePointer = (path: readonly (string | number)[]): string | null => {
        const [index, key, ...rest] = path;
        const ranges = typeof index === 'number' ? result.ranges.get(index) : undefined;
        const member = key !== undefined ? ranges?.members.get(String(key)) : undefined;
        if (member?.path && typeof rest[0] === 'string' && member.inlineExtras?.includes(rest[0])) {
            return jsonPointer([...member.path, '$fields', '_settings', ...rest]);
        }
        if (member?.path) return jsonPointer([...member.path, ...rest]);
        if (key === undefined && ranges?.path) return jsonPointer(ranges.path);
        return null;
    };
    const document: SceneDocument = {
        file,
        kind,
        format: 'tscene',
        json,
        objects,
        rootIndex,
        sourcePointer,
        pointer: path => sourcePointer(path) ?? jsonPointer(['$compiled', ...path]),
        written: (index, key) => result.ranges.get(index)?.members.has(key) ?? false,
        tscene: {
            blocks: result.blocks,
            diagnostics: result.diagnostics,
            unresolvedTypes: result.unresolvedTypes,
            unknownFields: result.unknownFields,
            raw: result.raw,
        },
    };
    return { ok: true, document };
}
