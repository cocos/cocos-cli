import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EXTRACTOR_VERSION, RACY_CLEAN_WINDOW_MS } from '../constants';
import { metadataRulesPath } from '../identity';
import { pipelineSettingsCacheKey, readPipelineSettings } from '../pipeline-settings';
import { isSubclassOf } from '../projection';
import { readMetadataRules, resolveEditorAccessors } from '../rules';
import { sha256 } from '../stable-json';
import { ClassInfo, ComponentEditorInfo, FieldInfo, ScriptDiagnostic } from '../types';
import { FileStatToken, sameStatToken, statTokenOf } from './cache';
import { ConstEvalResult, evalConstNode, evaluateTsEnumMembers } from './eval-const';
import { extractClassMembersFromAst, TypeLookupContext } from './property-stash';
import { loadModuleResolverConfig } from './resolver';
import {
    buildProjectRoster,
    collectEngineInternalScripts,
    collectScriptFiles,
    LinkedClassRecord,
    resolveIdentifierOrigin,
} from './roster';
export { clearModuleSummaryCache } from './cache';

const LAYER_S_CACHE_VERSION = 1;

interface PersistedLayerSFileEntry {
    filePath: string;
    stat: FileStatToken;
    metaStat?: FileStatToken;
    contentHash: string;
}

interface PersistedLayerSCache {
    version: number;
    extractorVersion: string;
    resolverConfigHash: string;
    enginePath: string;
    tier0Available: boolean;
    tier0Hash: string;
    semanticsMatched: boolean;
    savedAtMs: number;
    files: PersistedLayerSFileEntry[];
    result: LayerSResult;
}

export interface LayerSResult {
    userClasses: Record<string, ClassInfo>;
    diagnostics: ScriptDiagnostic[];
    rosterOpen: boolean;
    rosterOpenReasons: string[];
    resolverConfigHash: string;
}

function tryReadLayerSDiskCache(
    cacheFile: string,
    expected: {
        resolverConfigHash: string;
        enginePath: string;
        tier0Available: boolean;
        tier0Hash: string;
        semanticsMatched: boolean;
        allFiles: string[];
    },
): LayerSResult | undefined {
    try {
        if (!existsSync(cacheFile)) return undefined;
        const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as PersistedLayerSCache;
        if (
            !parsed
            || parsed.version !== LAYER_S_CACHE_VERSION
            || parsed.extractorVersion !== EXTRACTOR_VERSION
            || parsed.resolverConfigHash !== expected.resolverConfigHash
            || parsed.enginePath !== expected.enginePath
            || parsed.tier0Available !== expected.tier0Available
            || parsed.tier0Hash !== expected.tier0Hash
            || parsed.semanticsMatched !== expected.semanticsMatched
            || !Array.isArray(parsed.files)
            || parsed.files.length !== expected.allFiles.length
        ) {
            return undefined;
        }
        for (let i = 0; i < expected.allFiles.length; i++) {
            const filePath = expected.allFiles[i];
            const cached = parsed.files[i];
            if (!cached || cached.filePath !== filePath) return undefined;
            const curStat = statTokenOf(filePath);
            if (!curStat || !sameStatToken(curStat, cached.stat)) return undefined;
            const curMetaStat = statTokenOf(`${filePath}.meta`);
            if (!sameStatToken(curMetaStat, cached.metaStat)) return undefined;
            if (Math.abs(parsed.savedAtMs - curStat.mtimeMs) < RACY_CLEAN_WINDOW_MS) {
                const curHash = sha256(readFileSync(filePath, 'utf8'));
                if (curHash !== cached.contentHash) return undefined;
            }
        }
        return parsed.result;
    } catch {
        return undefined;
    }
}

function writeLayerSDiskCache(cacheFile: string, payload: PersistedLayerSCache): void {
    const dir = dirname(cacheFile);
    const tmp = join(dir, `.layer-s-${process.pid}-${randomUUID()}.tmp`);
    try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(tmp, JSON.stringify(payload), 'utf8');
        renameSync(tmp, cacheFile);
    } catch {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
}

export function extractLayerSMetadata(
    projectPath: string,
    builtinClasses: Readonly<Record<string, ClassInfo>>,
    options: { enginePath?: string; toolRoot?: string; tier0Available: boolean; tier0Hash?: string; semanticsMatched: boolean; useCache?: boolean },
): LayerSResult {
    const resolverConfig = loadModuleResolverConfig(projectPath);
    const useCache = options.useCache !== false;
    const enginePath = options.enginePath ?? '';
    const rulesPath = metadataRulesPath(options.toolRoot);
    const resolverConfigHash = sha256(JSON.stringify([
        resolverConfig.configHash, statTokenOf(rulesPath), enginePath && pipelineSettingsCacheKey(enginePath),
    ]));
    const tier0Hash = options.tier0Hash ?? '';
    const cacheFile = join(projectPath, 'temp', 'tscene', 'layer-s-cache.json');

    if (useCache) {
        const allFiles = [
            ...collectScriptFiles(join(projectPath, 'assets')),
            ...collectEngineInternalScripts(options.enginePath),
        ];
        const diskHit = tryReadLayerSDiskCache(cacheFile, {
            resolverConfigHash,
            enginePath,
            tier0Available: options.tier0Available,
            tier0Hash,
            semanticsMatched: options.semanticsMatched,
            allFiles,
        });
        if (diskHit) {
            return diskHit;
        }
    }

    const roster = buildProjectRoster(projectPath, builtinClasses, resolverConfig, {
        enginePath: options.enginePath,
        tier0Available: options.tier0Available,
        useCache: options.useCache,
    });

    const userClasses: Record<string, ClassInfo> = Object.create(null);
    const rules = enginePath ? readMetadataRules(rulesPath) : undefined;
    const unserializedByCid = new Map<string, Set<string>>();
    const diagnostics: ScriptDiagnostic[] = [...roster.diagnostics];

    const resolveConstInModule = (filePath: string, identName: string, seen = new Set<string>()): ConstEvalResult | undefined => {
        const key = `${filePath}#${identName}`;
        if (seen.has(key)) return undefined;
        seen.add(key);

        const origin = resolveIdentifierOrigin(filePath, identName, roster.modules, resolverConfig, options.enginePath);
        if (origin.kind !== 'local') return undefined;

        const targetMod = roster.modules.get(origin.filePath);
        const initNode = targetMod?.constInitializers.get(origin.localName);
        if (!initNode) return undefined;

        return evalConstNode(initNode, {
            resolveIdentifier: inner => resolveConstInModule(origin.filePath, inner, seen),
            resolveMember: (obj, prop) => resolveMemberConstInModule(origin.filePath, obj, prop, seen),
        });
    };

    const resolveEnumTable = (
        filePath: string,
        identName: string,
    ): { kind: 'enum'; symbols: Record<string, number | string>; dynamic: boolean; bareTsEnum?: boolean }
        | { kind: 'bitmask'; symbols: Record<string, number>; dynamic: boolean }
        | undefined => {
        const origin = resolveIdentifierOrigin(filePath, identName, roster.modules, resolverConfig, options.enginePath);
        if (origin.kind !== 'local') return undefined;

        const targetKey = `${origin.filePath}#${origin.localName}`;
        const targetMod = roster.modules.get(origin.filePath);
        if (!targetMod) return undefined;

        const constScope = {
            resolveIdentifier: (inner: string) => resolveConstInModule(origin.filePath, inner),
            resolveMember: (obj: string, prop: string) => resolveMemberConstInModule(origin.filePath, obj, prop),
        };

        const enumNode = targetMod.enums.get(origin.localName);
        if (enumNode) {
            const evaluated = evaluateTsEnumMembers(enumNode.members ?? [], constScope);
            if (!evaluated.ok) return undefined;
            if (roster.registeredBitMaskKeys.has(targetKey)) {
                const numeric: Record<string, number> = Object.create(null);
                for (const [k, v] of Object.entries(evaluated.symbols)) {
                    if (typeof v === 'number') numeric[k] = v;
                }
                return { kind: 'bitmask', symbols: numeric, dynamic: false };
            }
            const registered = roster.registeredEnumKeys.has(targetKey);
            return {
                kind: 'enum',
                symbols: evaluated.symbols,
                dynamic: false,
                bareTsEnum: !registered,
            };
        }

        const constInit = targetMod.constInitializers.get(origin.localName);
        if (constInit?.type === 'CallExpression') {
            const calleeName = constInit.callee?.type === 'Identifier' ? constInit.callee.name : undefined;
            const arg = constInit.arguments?.[0];
            if ((calleeName === 'Enum' || calleeName === 'BitMask') && arg?.type === 'ObjectExpression') {
                const evalObj = evalConstNode(arg, constScope);
                if (evalObj.ok && evalObj.value && typeof evalObj.value === 'object' && !Array.isArray(evalObj.value)) {
                    if (calleeName === 'BitMask') {
                        const numeric: Record<string, number> = Object.create(null);
                        for (const [k, v] of Object.entries(evalObj.value)) {
                            if (typeof v === 'number') numeric[k] = v;
                        }
                        return { kind: 'bitmask', symbols: numeric, dynamic: false };
                    }
                    const symbols: Record<string, number | string> = Object.create(null);
                    for (const [k, v] of Object.entries(evalObj.value)) {
                        if (typeof v === 'number' || typeof v === 'string') symbols[k] = v;
                    }
                    return { kind: 'enum', symbols, dynamic: false };
                }
            }
        }

        return undefined;
    };

    const resolveMemberConstInModule = (filePath: string, objName: string, propName: string, _seen = new Set<string>()) => {
        const enumResult = resolveEnumTable(filePath, objName);
        if (enumResult && Object.prototype.hasOwnProperty.call(enumResult.symbols, propName)) {
            return { ok: true as const, value: enumResult.symbols[propName] };
        }
        return undefined;
    };

    const resolveBuiltinCid = (name: string): string | undefined => {
        const prefixed = `cc.${name}`;
        if (builtinClasses[prefixed]) return prefixed;
        if (builtinClasses[name]) return name;
        for (const cls of Object.values(builtinClasses)) {
            if (cls.short === name || cls.name === name) return cls.cid;
        }
        return undefined;
    };

    const buildClassInfo = (record: LinkedClassRecord, visiting = new Set<string>()): ClassInfo => {
        if (userClasses[record.cid]) return userClasses[record.cid];
        if (visiting.has(record.cid)) {
            const cyclic: ClassInfo = {
                cid: record.cid,
                cidAliases: record.cidAliases,
                name: record.name,
                short: record.name,
                kind: record.isAsset ? 'asset' : record.isComponent ? 'component' : record.isValueType ? 'value' : 'object',
                base: record.baseCid,
                source: {
                    uuid: record.moduleSummary.meta.uuid ?? '',
                    path: record.dbUrl,
                    hash: record.moduleSummary.contentHash,
                    ...(record.moduleSummary.meta.isPlugin ? { isPlugin: true as const } : {}),
                },
                fieldCoverage: 'partial',
                coverageReason: 'Inheritance cycle',
                fields: Object.create(null),
            };
            userClasses[record.cid] = cyclic;
            return cyclic;
        }
        visiting.add(record.cid);

        let inheritedFields: Record<string, FieldInfo> = Object.create(null);
        let inheritedAccessors: ClassInfo['editorAccessors'];
        let inheritedUnserialized = new Set<string>();
        let inheritedEditor: ComponentEditorInfo = {};
        let inheritedOpenReason: string | undefined;

        if (record.baseCid) {
            const parentUser = roster.classesByCid.get(record.baseCid);
            if (parentUser) {
                const parentInfo = buildClassInfo(parentUser, visiting);
                inheritedFields = parentInfo.fields;
                inheritedAccessors = parentInfo.editorAccessors;
                inheritedUnserialized = unserializedByCid.get(parentUser.cid) ?? new Set<string>();
                if (parentInfo.editor) inheritedEditor = { ...parentInfo.editor };
                if (parentInfo.fieldCoverage !== 'complete') {
                    inheritedOpenReason = parentInfo.coverageReason ?? `Base class ${parentInfo.name} is incomplete`;
                }
            } else if (builtinClasses[record.baseCid]) {
                inheritedFields = builtinClasses[record.baseCid].fields;
                inheritedAccessors = builtinClasses[record.baseCid].editorAccessors;
            }
        }

        const kind = record.isAsset
            ? 'asset'
            : record.isComponent
                ? 'component'
                : record.isValueType
                    ? 'value'
                    : 'object';

        const sourceInfo = record.moduleSummary.meta.uuid
            ? {
                uuid: record.moduleSummary.meta.uuid,
                path: record.dbUrl,
                hash: record.moduleSummary.contentHash,
                ...(record.moduleSummary.meta.isPlugin ? { isPlugin: true as const } : {}),
            }
            : undefined;
        const missingMetaScript = kind === 'component' && !record.moduleSummary.meta.isPlugin && !record.moduleSummary.meta.uuid
            ? record.dbUrl
            : undefined;

        if (kind === 'asset') {
            const assetClass: ClassInfo = {
                cid: record.cid,
                cidAliases: record.cidAliases,
                name: record.name,
                short: record.name,
                kind: 'asset',
                base: record.baseCid,
                ...(sourceInfo ? { source: sourceInfo } : {}),
                fieldCoverage: 'reference-only',
                coverageReason: 'Assets are serialized as external references',
                fields: Object.create(null),
            };
            userClasses[record.cid] = assetClass;
            visiting.delete(record.cid);
            return assetClass;
        }

        const typeCtx: TypeLookupContext = {
            filePath: record.filePath,
            className: record.name || record.summary.localName,
            isSubclass: (candidateCid, expectedCid) => {
                if (candidateCid === expectedCid) return true;
                if (builtinClasses[candidateCid] && builtinClasses[expectedCid]) {
                    return isSubclassOf(builtinClasses, candidateCid, expectedCid);
                }
                let cur = roster.classesByCid.get(candidateCid);
                const seen = new Set<string>();
                while (cur && !seen.has(cur.cid)) {
                    seen.add(cur.cid);
                    if (cur.baseCid === expectedCid) return true;
                    if (cur.baseCid && builtinClasses[cur.baseCid] && builtinClasses[expectedCid]) {
                        return isSubclassOf(builtinClasses, cur.baseCid, expectedCid);
                    }
                    cur = cur.baseCid ? roster.classesByCid.get(cur.baseCid) : undefined;
                }
                return false;
            },
            constScope: {
                resolveIdentifier: ident => resolveConstInModule(record.filePath, ident),
                resolveMember: (obj, prop) => resolveMemberConstInModule(record.filePath, obj, prop),
                resolveEngineImport: localName => {
                    const origin = resolveIdentifierOrigin(record.filePath, localName, roster.modules, resolverConfig, options.enginePath);
                    return origin.kind === 'cc' ? origin.name : undefined;
                },
            },
            resolveTypeIdent: identName => {
                const enumRes = resolveEnumTable(record.filePath, identName);
                if (enumRes) return enumRes;

                const origin = resolveIdentifierOrigin(record.filePath, identName, roster.modules, resolverConfig, options.enginePath);
                if (origin.kind === 'cc') {
                    const builtinCid = resolveBuiltinCid(origin.name);
                    if (builtinCid) return { kind: 'class', cid: builtinCid };
                    return { kind: 'unknown', reason: `Unknown engine type cc.${origin.name}` };
                }
                if (origin.kind === 'local') {
                    const targetClass = roster.classesByFileAndLocal.get(`${origin.filePath}#${origin.localName}`);
                    if (targetClass) {
                        return { kind: 'class', cid: targetClass.cid };
                    }
                    return { kind: 'unknown', reason: `Unregistered local type ${identName}` };
                }
                if (origin.kind === 'external') {
                    return { kind: 'unknown', reason: `External type ${identName} from "${origin.specifier}"` };
                }
                return { kind: 'unknown', reason: `Unresolved type identifier ${identName}` };
            },
        };

        const extracted = extractClassMembersFromAst(
            record.summary.node,
            record.moduleSummary.bindings,
            typeCtx,
            inheritedFields,
            inheritedUnserialized,
        );

        // Internal scripts use compressed script UUIDs as class ids. Curate by
        // registered name, and only refine fields present in this engine version.
        const classRule = record.isInternal ? rules?.classes[record.name] : undefined;
        for (const [name, rule] of Object.entries(classRule?.fields ?? {})) {
            const field = extracted.fields[name];
            if (!field) continue;
            extracted.fields[name] = {
                ...field,
                public: rule.public ?? field.public,
                ...(rule.type ? { jsonType: field.type, type: rule.type } : {}),
            };
        }
        let flattenedNames: string[] | undefined;
        if (record.isInternal && record.name === 'BuiltinPipelineSettings' && extracted.fields._settings) {
            const descriptor = readPipelineSettings(enginePath);
            const field = extracted.fields._settings;
            field.jsonType = field.type;
            if (descriptor.status === 'ok') {
                field.type = descriptor.type;
                flattenedNames = Object.keys(descriptor.type.fields);
                field.default = { kind: 'static', value: descriptor.defaults };
                field.ranges = descriptor.ranges;
                for (const [name, target] of Object.entries(descriptor.accessors)) {
                    if (extracted.editorAccessors[name]) extracted.editorAccessors[name] = { target };
                }
                for (const [name, entry] of Object.entries(descriptor.passthrough ?? {})) {
                    const target = extracted.fields[entry.field];
                    if (target) target.public = name;
                }
            } else {
                field.type = { kind: 'unknown', reason: descriptor.reason };
            }
        }
        if (!record.isInternal) {
            diagnostics.push(...extracted.diagnostics);
        }
        unserializedByCid.set(record.cid, extracted.inheritedUnserializedOverrides);

        let editor: ComponentEditorInfo | undefined;
        if (kind === 'component') {
            editor = { ...inheritedEditor };
            const ownEd = record.summary.editorDecorators;
            if (ownEd.executeInEditMode) editor.executeInEditMode = true;
            if (ownEd.disallowMultiple) editor.disallowMultiple = record.cid;
            if (ownEd.menu) editor.menu = ownEd.menu;
            if (ownEd.requireComponent?.length) {
                const resolvedReqs: string[] = [...(editor.requireComponent ?? [])];
                for (const reqIdent of ownEd.requireComponent) {
                    const resolved = typeCtx.resolveTypeIdent(reqIdent);
                    if (resolved.kind === 'class' && !resolvedReqs.includes(resolved.cid)) {
                        resolvedReqs.push(resolved.cid);
                    }
                }
                if (resolvedReqs.length > 0) editor.requireComponent = resolvedReqs;
            }
        }

        const openReason = !options.semanticsMatched
            ? 'Engine semantics digest mismatch; Layer R verification required'
            : record.openReason ?? inheritedOpenReason ?? extracted.openReason;

        let fieldCoverage: ClassInfo['fieldCoverage'] = 'complete';
        let coverageReason: string | undefined;

        if (extracted.classHasOpaqueSerializer) {
            fieldCoverage = 'opaque';
            coverageReason = 'Custom _serialize method has no verified field adapter';
        } else if (openReason) {
            fieldCoverage = 'partial';
            coverageReason = openReason;
        } else if (extracted.unknownMembers.size > 0) {
            fieldCoverage = 'partial';
            coverageReason = `Unrecognized member decorators on: ${[...extracted.unknownMembers.keys()].join(', ')}`;
        }

        const editorAccessors = resolveEditorAccessors(extracted.fields,
            { ...inheritedAccessors, ...extracted.editorAccessors }, classRule?.editorAccessors, flattenedNames);
        const finalClass: ClassInfo = {
            cid: record.cid,
            cidAliases: record.cidAliases,
            name: record.name,
            short: record.name,
            kind,
            base: record.baseCid,
            ...(sourceInfo ? { source: sourceInfo } : {}),
            ...(missingMetaScript ? { missingMetaScript } : {}),
            fieldCoverage,
            ...(coverageReason ? { coverageReason } : {}),
            fields: extracted.classHasOpaqueSerializer ? Object.create(null) : extracted.fields,
            ...(editorAccessors ? { editorAccessors } : {}),
            ...(editor ? { editor } : {}),
        };

        userClasses[record.cid] = finalClass;
        visiting.delete(record.cid);
        return finalClass;
    };

    for (const record of roster.classesByCid.values()) {
        buildClassInfo(record);
    }

    const result: LayerSResult = {
        userClasses,
        diagnostics,
        rosterOpen: roster.rosterOpen || !options.semanticsMatched,
        rosterOpenReasons: !options.semanticsMatched
            ? [...roster.rosterOpenReasons, 'Engine semantics digest mismatch']
            : roster.rosterOpenReasons,
        resolverConfigHash,
    };

    if (useCache) {
        const persistedFiles: PersistedLayerSFileEntry[] = [];
        let canPersist = true;
        for (const [filePath, mod] of roster.modules.entries()) {
            const stat = statTokenOf(filePath);
            if (!stat) {
                canPersist = false;
                break;
            }
            persistedFiles.push({
                filePath,
                stat,
                ...(mod.meta.metaStat ? { metaStat: mod.meta.metaStat } : {}),
                contentHash: mod.contentHash,
            });
        }
        if (canPersist) {
            writeLayerSDiskCache(cacheFile, {
                version: LAYER_S_CACHE_VERSION,
                extractorVersion: EXTRACTOR_VERSION,
                resolverConfigHash,
                enginePath,
                tier0Available: options.tier0Available,
                tier0Hash,
                semanticsMatched: options.semanticsMatched,
                savedAtMs: Date.now(),
                files: persistedFiles,
                result,
            });
        }
    }

    return result;
}
