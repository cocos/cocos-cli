import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { MetadataProvider, MetadataView, TriStateFieldClass } from '../metadata';
import { AssetIndex, buildAssetIndex } from './asset-index';
import { backfillAssetUuids } from './backfill';
import { DiagnosticCode } from './codes';
import { HEAD_FIELD, isObject, JsonObject } from './common';
import { DecodeOptions, tsceneToSceneJson } from './decode';
import { ensureFormatDefaults } from './defaults';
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
    fieldClass(cid: string, field: string): TriStateFieldClass;
    fieldIsPrimitive(cid: string, field: string): boolean;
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

export function createProjectLookups(options: {
    projectPath: string;
    enginePath: string;
    metadata?: MetadataView;
    assets?: AssetIndex;
}): ProjectLookups {
    let assetSnapshot: AssetIndex | undefined = options.assets;
    const getAssets = () => assetSnapshot ??= buildAssetIndex({ projectPath: options.projectPath, enginePath: options.enginePath });
    let metaSnapshot: MetadataView | undefined = options.metadata;
    const getMetadata = () => metaSnapshot ??= MetadataProvider.open({ projectPath: options.projectPath, enginePath: options.enginePath });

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
        fieldClass(cid, field) {
            return getMetadata().fieldClass(cid, field);
        },
        fieldIsPrimitive(cid, field) {
            const found = getMetadata().getField(cid, { serialized: field });
            const type = found.status === 'ok' ? found.value.field.type : undefined;
            return type?.kind === 'primitive' || type?.kind === 'enum' || type?.kind === 'bitmask';
        },
        assetClass(url) {
            if (url.startsWith('asset://')) {
                const found = getAssets().lookupAlias(url);
                return found.status === 'found' ? found.entry.type ?? undefined : undefined;
            }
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
            typeName: lookups.typeName,
            fieldClass: lookups.fieldClass,
            fieldIsPrimitive: lookups.fieldIsPrimitive,
            assetClass: lookups.assetClass,
            resolveAlias: lookups.resolveAlias,
            layers: lookups.layers,
            prefabLoader,
            unresolved: 'keep',
            tolerantOverrides: true,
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
        typeName: project.lookups.typeName,
        fieldClass: project.lookups.fieldClass,
        fieldIsPrimitive: project.lookups.fieldIsPrimitive,
        assetClass: project.lookups.assetClass,
        resolveAlias: project.lookups.resolveAlias,
        layers: project.lookups.layers,
        prefabLoader: project.prefabLoader,
        suggestTypes: project.suggestTypes,
        unresolved: options.unresolved ?? 'keep',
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
            const member = rangesOf(object)?.members.get(key);
            return member && { key: member.key, value: member.value };
        },
        itemRange: (array, index) => (array === objects ? objectRange(index) : undefined),
    };
    const sourcePointer = (path: readonly (string | number)[]): string | null => {
        const [index, key, ...rest] = path;
        const ranges = typeof index === 'number' ? result.ranges.get(index) : undefined;
        const member = key !== undefined ? ranges?.members.get(String(key)) : undefined;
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
