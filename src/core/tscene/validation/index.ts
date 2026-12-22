import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
    isRuntimeResolvableCoverageReason,
    MetadataProvider,
    MetadataSnapshotInfo,
    MetadataView,
    resolveEngineIdentity,
    runIsolatedRuntimeExtraction,
    RuntimeCompilationContext,
    ScriptDiagnostic,
} from '../../metadata';
import { decodeAddress, encodeAddress, parseOperationAddress } from '../address';
import { AssetIndex, buildAssetIndex, IndexSource, normalizeAssetUuid } from '../asset-index';
import {
    assetOccurrences,
    editTsceneAssets,
    normalizeTsceneText,
    replaceTsceneUuidScalars,
    spliceText,
} from '../asset-paths';
import { COVERAGE_CODES, DiagnosticCode, DIAGNOSTICS } from '../codes';
import { fragmentUuid, looksLikeCid, parseComponentKey } from '../common';
import { ensureFormatDefaults, loadFormatDefaults, prepareFormatDefaults } from '../defaults';
import {
    buildSceneTree,
    JsonObject,
    JsonValue,
    jsonPointer,
    loadJsonSceneDocument,
    parseJson,
    SourceText,
    TextSceneDiagnostic,
} from '../document';
import { loadTsceneDocument, metaUuidOf, openTsceneProject, TsceneProject } from '../document-loader';
import { derivedChainedInstanceFileId, derivedChainedNodeFileId, derivedFileId } from '../encode';
import {
    detectFormatCollisionsInDirectory,
    detectProjectFormatCollisions,
    isTextSceneFile,
    isValidatableAssetFile,
    textSceneKindOf,
} from '../format-registry';
import { createAssetIndexLookup, resolveAssetReferences } from '../ref-resolver';
import { parseYamlSubset, WMap, WValue, writeYamlSubset, YMap, YValue, yamlPointerAt } from '../yaml-subset';
import { checkJsonAssetReferences, checkReferences, FieldChecker } from './checks';
import { Diagnostic, diagnostic, Reporter, sortDiagnostics } from './diagnostic';
import { checkInstanceOverrides } from './overrides';
import { checkSceneSemantics } from './scene-semantics';

export type { Diagnostic } from './diagnostic';
export { sortDiagnostics } from './diagnostic';

export type Rule = 'json' | 'structure' | 'tree' | 'object-references' | 'uuid-references' | 'fields' | 'types' | 'prefab-overrides';
export const RULES: readonly Rule[] = ['json', 'structure', 'tree', 'object-references', 'uuid-references', 'fields', 'types', 'prefab-overrides'];

export interface AppliedFix {
    file: string;
    pointer: string;
    code: DiagnosticCode;
    kind: 'update-uuid' | 'update-path' | 'fix-case' | 'canonical-path' | 'update-address' | 'update-id' | 'backfill-types' | 'backfill-id';
    before: { __path__?: unknown; __uuid__?: unknown; text?: string };
    after: { __path__?: string; __uuid__?: string; text?: string };
}

export interface FileCoverage {
    checked: Rule[];
    unchecked: { rule: Rule; reason: string }[];
}

export interface FileReport {
    file: string;
    status: 'valid' | 'invalid' | 'incomplete';
    diagnostics: Diagnostic[];
    coverage: FileCoverage;
    fixes?: AppliedFix[];
    normalized?: boolean;
    componentCounts?: Record<string, number>;
    unknownFields?: readonly { cid: string; field: string; reason: string }[];
}

export type ValidationResult =
    | {
        status: 'valid' | 'invalid' | 'incomplete';
        files: FileReport[];
        summary: { files: number; errors: number; warnings: number };
        metadata: MetadataSnapshotInfo;
        assetSources: readonly IndexSource[];
        fixes?: AppliedFix[];
        normalized?: boolean;
        normalizedFiles?: string[];
        runtimeResolved?: boolean;
    }
    | { status: 'error'; message: string; files?: string[] };

export interface ValidateOptions {
    projectPath: string;
    enginePath?: string;
    files?: string[];
    fix?: boolean;
    metadata?: MetadataView;
    assets?: AssetIndex;
    onWrite?: (path: string) => void;
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const displayPath = (projectPath: string, file: string) => relative(projectPath, file).replace(/\\/g, '/');

function resolveProjectFile(projectPath: string, file: string): string {
    return isAbsolute(file) ? file : resolve(projectPath, file);
}

export function projectValidatableFiles(projectPath: string): string[] {
    const assetsDir = join(projectPath, 'assets');
    if (!existsSync(assetsDir)) return [];
    const found: string[] = [];
    const visit = (directory: string) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.name.startsWith('.')) continue;
            const file = join(directory, entry.name);
            if (entry.isDirectory()) visit(file);
            else if (isValidatableAssetFile(entry.name)) found.push(file);
        }
    };
    visit(assetsDir);
    return found.sort((a, b) => {
        const na = a.replace(/\\/g, '/');
        const nb = b.replace(/\\/g, '/');
        return na < nb ? -1 : na > nb ? 1 : 0;
    });
}

function componentCounts(tree: ReturnType<typeof buildSceneTree>): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const node of tree.nodes.values()) {
        for (const component of node.components) counts[component.cid] = (counts[component.cid] ?? 0) + 1;
    }
    return counts;
}

function statusOf(diagnostics: Diagnostic[], coverage: FileCoverage): FileReport['status'] {
    if (diagnostics.some(item => item.severity === 'error')) return 'invalid';
    return diagnostics.some(item => COVERAGE_CODES.has(item.code)) || coverage.unchecked.length ? 'incomplete' : 'valid';
}

function getValueAtPath(root: JsonValue, path: readonly (string | number)[]): JsonValue | undefined {
    let current: JsonValue | undefined = root;
    for (const seg of path) {
        if (Array.isArray(current) && typeof seg === 'number') current = current[seg];
        else if (isObject(current) && typeof seg === 'string') current = current[seg];
        else return undefined;
    }
    return current;
}

function pointersOf(text: string): (offset: number | null) => string | null {
    let root: YValue | null | undefined;
    return offset => {
        if (root === undefined) {
            const parsed = parseYamlSubset(text);
            root = parsed.ok ? parsed.value : null;
        }
        return root ? yamlPointerAt(root, offset) : null;
    };
}

function fromCompiler(
    item: TextSceneDiagnostic,
    displayFile: string,
    source: SourceText,
    metadata: MetadataView,
    pointerAt: (offset: number | null) => string | null,
): Diagnostic {
    const message = item.message.replace(/; kept unresolved$/, '');
    const extra: Partial<Diagnostic> = {
        ...(item.candidates?.length ? { candidates: item.candidates } : {}),
        ...(item.prefabInternal ? { prefabInternal: true } : {}),
    };
    if (item.code === DiagnosticCode.TYPE_UNKNOWN && (metadata.info.tier0Status !== 'ok' || metadata.info.rosterOpen)) {
        const reason = metadata.info.tier0Status !== 'ok' ? 'tier0-missing' as const : 'roster-open' as const;
        return diagnostic(
            DiagnosticCode.METADATA_INSUFFICIENT,
            `${message}; metadata is incomplete (${reason}), so the type name is not fully checked`,
            displayFile,
            source,
            item.offset,
            pointerAt(item.offset),
            { objectIndex: null, coverageReason: reason, byteAffecting: false },
        );
    }
    const pointer = pointerAt(item.offset);
    if (item.code in DIAGNOSTICS) {
        return diagnostic(item.code as DiagnosticCode, message, displayFile, source, item.offset, pointer, {
            objectIndex: null,
            ...(item.code === DiagnosticCode.PREFAB_UNEXPANDED ? { byteAffecting: true } : {}),
            ...extra,
        });
    }
    const position = item.offset === null ? null : source.position(item.offset);
    return {
        code: item.code as DiagnosticCode,
        severity: item.severity,
        message,
        file: displayFile,
        line: position?.line ?? null,
        column: position?.column ?? null,
        offset: item.offset,
        pointer,
        objectIndex: null,
        ...extra,
    };
}

function dedupeCompilerRefConflicts(reporter: Reporter, compilerCount: number) {
    const refConflictOffsets = new Set<number>();
    const refConflictPointers = new Set<string>();
    for (let i = compilerCount; i < reporter.diagnostics.length; i++) {
        const diag = reporter.diagnostics[i];
        if (diag.code === DiagnosticCode.UUID_STALE || diag.code === DiagnosticCode.ASSET_REF_CONFLICT) {
            if (diag.offset !== null) refConflictOffsets.add(diag.offset);
            if (diag.pointer !== null) refConflictPointers.add(diag.pointer);
        }
    }
    if (refConflictOffsets.size > 0 || refConflictPointers.size > 0) {
        for (let i = compilerCount - 1; i >= 0; i--) {
            const diag = reporter.diagnostics[i];
            if (diag.code !== DiagnosticCode.UUID_STALE) continue;
            if ((diag.offset !== null && refConflictOffsets.has(diag.offset)) || (diag.pointer !== null && refConflictPointers.has(diag.pointer))) {
                reporter.diagnostics.splice(i, 1);
            }
        }
    }
}

function validateNonSceneAssetFile(text: string, displayFile: string, assets: AssetIndex): FileReport {
    const parsed = parseJson(text);
    if (!parsed.ok) {
        const diagnostics = parsed.errors.map(error =>
            diagnostic(error.code, error.message, displayFile, parsed.source, error.offset, error.pointer),
        );
        const coverage: FileCoverage = {
            checked: [],
            unchecked: (['json', 'structure', 'uuid-references'] as Rule[]).map(rule => ({
                rule,
                reason: 'The file could not be parsed as JSON',
            })),
        };
        return { file: displayFile, status: 'invalid', diagnostics: sortDiagnostics(diagnostics), coverage };
    }
    const json = parsed.document;
    const data = json.value;
    const structureDiagnostics: Diagnostic[] = [];
    const addStructureError = (message: string, offset: number | undefined, pointer: string) => {
        structureDiagnostics.push(diagnostic(DiagnosticCode.STRUCTURE, message, displayFile, json.source, offset ?? null, pointer));
    };

    if (Array.isArray(data)) {
        if (data.length === 0) {
            addStructureError('The file must not be an empty JSON array', json.rangeOf(data)?.start ?? 0, '');
        } else {
            data.forEach((item, index) => {
                if (!isObject(item) || typeof item.__type__ !== 'string') {
                    addStructureError('Every element must be an object with a string __type__', json.itemRange(data, index)?.start, jsonPointer([index]));
                }
            });
        }
    } else if (isObject(data)) {
        if (typeof data.__type__ !== 'string') {
            addStructureError(
                'The root object must have a string __type__',
                json.memberRange(data, '__type__')?.value.start ?? json.rangeOf(data)?.start ?? 0,
                json.memberRange(data, '__type__') ? jsonPointer(['__type__']) : '',
            );
        }
    } else {
        addStructureError('The file must be a JSON object or array of objects with __type__', 0, '');
    }

    if (structureDiagnostics.length) {
        const coverage: FileCoverage = {
            checked: ['json'],
            unchecked: (['structure', 'uuid-references'] as Rule[]).map(rule => ({ rule, reason: 'The file root structure is invalid' })),
        };
        return { file: displayFile, status: 'invalid', diagnostics: sortDiagnostics(structureDiagnostics), coverage };
    }

    const { diagnostics: refDiagnostics } = checkJsonAssetReferences(displayFile, json, assets);
    const checked: Rule[] = Array.isArray(data)
        ? ['json', 'structure', 'object-references', 'uuid-references']
        : ['json', 'structure', 'uuid-references'];
    const unchecked: { rule: Rule; reason: string }[] = [];
    if (!assets.complete) {
        unchecked.push({
            rule: 'uuid-references',
            reason: `Incomplete asset sources: ${assets.sources.filter(source => !source.complete).map(source => source.database).join(', ')}`,
        });
    }
    const coverage: FileCoverage = { checked, unchecked };
    const diagnostics = sortDiagnostics(refDiagnostics);
    return { file: displayFile, status: statusOf(diagnostics, coverage), diagnostics, coverage };
}

export function applyJsonReferenceFixes(
    text: string,
    displayFile: string,
    assets: AssetIndex,
): { fixedText: string; fixes: AppliedFix[] } {
    const parsed = parseJson(text);
    if (!parsed.ok) return { fixedText: text, fixes: [] };
    const json = parsed.document;
    const resolved = resolveAssetReferences(json.value, createAssetIndexLookup(assets));
    const fixable = resolved.diagnostics.filter(item => item.fix !== undefined);
    if (!fixable.length) return { fixedText: text, fixes: [] };

    const edits: { start: number; end: number; replacement: string }[] = [];
    const fixes: AppliedFix[] = [];

    for (const diag of fixable) {
        const fix = diag.fix!;
        const refValue = getValueAtPath(json.value, fix.path);
        if (!isObject(refValue)) continue;

        if (fix.kind === 'update-uuid') {
            const member = json.memberRange(refValue, '__uuid__');
            if (member) {
                edits.push({ start: member.value.start, end: member.value.end, replacement: JSON.stringify(fix.newUuid) });
                fixes.push({
                    file: displayFile,
                    pointer: fix.pointer,
                    code: diag.code,
                    kind: fix.kind,
                    before: { __path__: refValue.__path__, __uuid__: refValue.__uuid__ },
                    after: { __path__: String(refValue.__path__), __uuid__: fix.newUuid },
                });
            } else {
                const pathMember = json.memberRange(refValue, '__path__');
                if (!pathMember) continue;
                const pathStr = String(refValue.__path__);
                const objRange = json.rangeOf(refValue);
                const objSlice = objRange ? text.slice(objRange.start, objRange.end) : '';
                if (objSlice.includes('\n')) {
                    let lineStart = pathMember.key.start;
                    while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') lineStart--;
                    const lineBreak = lineStart > 1 && text[lineStart - 2] === '\r' && text[lineStart - 1] === '\n' ? '\r\n' : '\n';
                    const indent = /^[ \t]*/.exec(text.slice(lineStart, pathMember.key.start))?.[0] ?? '';
                    edits.push({
                        start: pathMember.value.start,
                        end: pathMember.value.end,
                        replacement: `${JSON.stringify(pathStr)},${lineBreak}${indent}"__uuid__": ${JSON.stringify(fix.newUuid)}`,
                    });
                } else {
                    edits.push({
                        start: pathMember.value.start,
                        end: pathMember.value.end,
                        replacement: `${JSON.stringify(pathStr)}, "__uuid__": ${JSON.stringify(fix.newUuid)}`,
                    });
                }
                fixes.push({
                    file: displayFile,
                    pointer: fix.pointer,
                    code: diag.code,
                    kind: fix.kind,
                    before: { __path__: refValue.__path__ },
                    after: { __path__: pathStr, __uuid__: fix.newUuid },
                });
            }
        } else if (fix.kind === 'update-path') {
            const member = json.memberRange(refValue, '__path__');
            if (!member) continue;
            edits.push({ start: member.value.start, end: member.value.end, replacement: JSON.stringify(fix.newPath) });
            fixes.push({
                file: displayFile,
                pointer: fix.pointer,
                code: diag.code,
                kind: fix.kind,
                before: { __path__: refValue.__path__, __uuid__: refValue.__uuid__ },
                after: { __path__: fix.newPath, __uuid__: String(refValue.__uuid__) },
            });
        } else if (fix.kind === 'fix-case' || fix.kind === 'canonical-path') {
            const pathMember = json.memberRange(refValue, '__path__');
            if (!pathMember) continue;
            if (fix.hadUuid) {
                edits.push({ start: pathMember.value.start, end: pathMember.value.end, replacement: JSON.stringify(fix.newPath) });
                if (fix.uuidStale) {
                    const uuidMember = json.memberRange(refValue, '__uuid__');
                    if (uuidMember) {
                        edits.push({ start: uuidMember.value.start, end: uuidMember.value.end, replacement: JSON.stringify(fix.newUuid) });
                    }
                }
                fixes.push({
                    file: displayFile,
                    pointer: fix.pointer,
                    code: diag.code,
                    kind: fix.kind,
                    before: { __path__: refValue.__path__, __uuid__: refValue.__uuid__ },
                    after: { __path__: fix.newPath, __uuid__: fix.newUuid },
                });
            } else {
                const objRange = json.rangeOf(refValue);
                const objSlice = objRange ? text.slice(objRange.start, objRange.end) : '';
                if (objSlice.includes('\n')) {
                    let lineStart = pathMember.key.start;
                    while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') lineStart--;
                    const lineBreak = lineStart > 1 && text[lineStart - 2] === '\r' && text[lineStart - 1] === '\n' ? '\r\n' : '\n';
                    const indent = /^[ \t]*/.exec(text.slice(lineStart, pathMember.key.start))?.[0] ?? '';
                    edits.push({
                        start: pathMember.value.start,
                        end: pathMember.value.end,
                        replacement: `${JSON.stringify(fix.newPath)},${lineBreak}${indent}"__uuid__": ${JSON.stringify(fix.newUuid)}`,
                    });
                } else {
                    edits.push({
                        start: pathMember.value.start,
                        end: pathMember.value.end,
                        replacement: `${JSON.stringify(fix.newPath)}, "__uuid__": ${JSON.stringify(fix.newUuid)}`,
                    });
                }
                fixes.push({
                    file: displayFile,
                    pointer: fix.pointer,
                    code: diag.code,
                    kind: fix.kind,
                    before: { __path__: refValue.__path__ },
                    after: { __path__: fix.newPath, __uuid__: fix.newUuid },
                });
            }
        }
    }

    if (!edits.length) return { fixedText: text, fixes: [] };
    return { fixedText: spliceText(text, edits.map(item => ({ start: item.start, end: item.end, text: item.replacement }))), fixes };
}

const RESERVED_ANCHOR_BLOCK_KEYS = new Set([
    'id', '_id', 'parentId', 'name', 'rotation', 'instance', '$fields', '$editorExtras', '$objFlags', '$instance', '$asset', '-Components',
]);

function yToWValue(node: YValue): WValue {
    if (node.kind === 'scalar') return node.value;
    if (node.kind === 'seq') return node.items.map(yToWValue);
    return new WMap(node.entries.map(e => [e.key, yToWValue(e.value)]));
}

/**
 * Backfills missing `$types:` entries (for Layer S resolved user classes) and missing explicit `id:`
 * lines on `.tprefab` non-root nodes / nested prefab instances. Strictly 0-diff when nothing is missing.
 */
function backfillTsceneAnchors(
    file: string,
    text: string,
    displayFile: string,
    metadata?: MetadataView,
): { text: string; fixes: AppliedFix[] } {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok || parsed.value.kind !== 'map') return { text, fixes: [] };
    const rootMap = parsed.value;
    const kind = textSceneKindOf(file);
    const prefabUuid = kind === 'prefab' ? metaUuidOf(file) : undefined;
    const defaults = loadFormatDefaults();
    const nodeTable = defaults.classes.get('cc.Node')!;
    const sceneTable = defaults.classes.get('cc.Scene')!;

    // 1. Collect missing `$types` entries resolved via Layer S.
    const existingTypes = new Map<string, string>();
    const typesEntry = rootMap.entries.find(e => e.key === '$types');
    if (typesEntry && typesEntry.value.kind === 'map') {
        for (const item of typesEntry.value.entries) {
            if (item.value.kind === 'scalar' && typeof item.value.value === 'string') {
                existingTypes.set(item.key, item.value.value);
            }
        }
    }
    const candidateTypeNames = new Set<string>();
    const addTypeName = (raw: string) => {
        const cleaned = raw.replace(/^\+/, '');
        const parsedComp = parseComponentKey(cleaned);
        const name = parsedComp ? parsedComp.type : cleaned.replace(/~[^/]+$/, '');
        if (!name || name.startsWith('$') || name.startsWith('-')) return;
        candidateTypeNames.add(name);
    };
    const scanRemovedComponents = (val: YValue) => {
        if (val.kind === 'seq') {
            for (const elem of val.items) {
                if (elem.kind === 'scalar' && typeof elem.value === 'string') addTypeName(elem.value);
            }
        } else if (val.kind === 'map') {
            for (const item of val.entries) addTypeName(item.key);
        }
    };
    const scanNestedTypes = (val: YValue) => {
        if (val.kind === 'seq') {
            val.items.forEach(scanNestedTypes);
            return;
        }
        if (val.kind !== 'map') return;
        for (const item of val.entries) {
            if ((item.key === '$type' || item.key === '$inline' || item.key === 'component') && item.value.kind === 'scalar' && typeof item.value.value === 'string') {
                addTypeName(item.value.value);
            }
            if (item.key === '-Components') scanRemovedComponents(item.value);
            scanNestedTypes(item.value);
        }
    };
    for (const entry of rootMap.entries) {
        if (entry.key === 'format' || entry.key === 'version' || entry.key === '$types') continue;
        if (entry.key === '$objects') {
            scanNestedTypes(entry.value);
            continue;
        }
        if (entry.value.kind !== 'map') continue;
        const isRoot = entry.key === '.';
        for (const child of entry.value.entries) {
            if (child.key === '-Components') scanRemovedComponents(child.value);
            else scanNestedTypes(child.value);
            if (RESERVED_ANCHOR_BLOCK_KEYS.has(child.key)) continue;
            if (nodeTable.byPublic.has(child.key) || nodeTable.byName.has(child.key)) continue;
            if (isRoot && kind === 'scene' && sceneTable.byPublic.has(child.key)) continue;
            if (child.key.includes('.')) continue;
            addTypeName(child.key);
        }
    }

    const missingTypes = new Map<string, string>();
    if (metadata) {
        for (const name of candidateTypeNames) {
            if (existingTypes.has(name) || defaults.byShort.has(name) || defaults.classes.has(name) || looksLikeCid(name)) continue;
            const res = metadata.typeCid(name);
            if (res.status === 'ok' && res.cid && res.cid !== name) {
                missingTypes.set(name, res.cid);
            }
        }
    }

    // 2. For `.tprefab` with a known `.meta` UUID, collect missing explicit `id:` on non-root saved nodes & nested instances.
    const missingBlockIds = new Map<string, string>();
    if (kind === 'prefab' && prefabUuid) {
        const blocksByAddr = new Map<string, { key: string; op: string | null; map: YMap }>();
        const instanceRoots = new Set<string>();
        const explicitIds = new Set<string>();
        for (const entry of rootMap.entries) {
            if (entry.key === 'format' || entry.key === 'version' || entry.key === '$types' || entry.key === '$objects') continue;
            if (entry.value.kind !== 'map') continue;
            let op: string | null = null;
            let addr = entry.key;
            try {
                const p = parseOperationAddress(entry.key);
                op = p.operation;
                addr = p.address;
            } catch {
                continue;
            }
            blocksByAddr.set(addr, { key: entry.key, op, map: entry.value });
            if (entry.value.entries.some(e => e.key === 'instance')) {
                instanceRoots.add(addr);
            }
            const idField = entry.value.entries.find(e => e.key === 'id');
            if (idField && idField.value.kind === 'scalar' && typeof idField.value.value === 'string') {
                explicitIds.add(idField.value.value);
            }
        }

        const mountedPlainRoots = new Set<string>();
        for (const [addr, info] of blocksByAddr.entries()) {
            if (info.op === '+' && !instanceRoots.has(addr)) mountedPlainRoots.add(addr);
        }
        const isOverrideInsideInstance = (addr: string, op: string | null): boolean => {
            if (op === '+') return false;
            let bestInstLen = -1;
            for (const inst of instanceRoots) {
                if (addr !== inst && addr.startsWith(`${inst}/`) && inst.length > bestInstLen) bestInstLen = inst.length;
            }
            if (bestInstLen < 0) return false;
            for (const mounted of mountedPlainRoots) {
                if (addr !== mounted && addr.startsWith(`${mounted}/`) && mounted.length > bestInstLen) return false;
            }
            return true;
        };

        const effIds = new Map<string, string>();
        const usedIds = new Set<string>();
        const rootDerived = derivedChainedNodeFileId(prefabUuid, '.');
        const rootIdEntry = blocksByAddr.get('.')?.map.entries.find(e => e.key === 'id');
        const rootEff = rootIdEntry && rootIdEntry.value.kind === 'scalar' && typeof rootIdEntry.value.value === 'string'
            ? rootIdEntry.value.value
            : rootDerived;
        effIds.set('.', rootEff);
        usedIds.add(rootEff);

        const nonRootAddrs = [...blocksByAddr.keys()]
            .filter(a => a !== '.')
            .sort((a, b) => decodeAddress(a).length - decodeAddress(b).length);

        for (const addr of nonRootAddrs) {
            const info = blocksByAddr.get(addr)!;
            if (isOverrideInsideInstance(addr, info.op)) continue;
            const segs = decodeAddress(addr);
            const parentAddr = segs.length === 1 ? '.' : encodeAddress(segs.slice(0, -1));
            const parentEff = effIds.get(parentAddr) ?? derivedFileId(prefabUuid, parentAddr);
            const localSeg = encodeAddress([segs[segs.length - 1]]);
            const isInst = info.map.entries.some(e => e.key === 'instance');
            const derived = isInst
                ? derivedChainedInstanceFileId(parentEff, localSeg)
                : derivedChainedNodeFileId(parentEff, localSeg);
            const idEntry = info.map.entries.find(e => e.key === 'id');
            if (idEntry && idEntry.value.kind === 'scalar' && typeof idEntry.value.value === 'string') {
                effIds.set(addr, idEntry.value.value);
                usedIds.add(idEntry.value.value);
            } else {
                let candidate = derived;
                let salt = 1;
                while (usedIds.has(candidate) || explicitIds.has(candidate)) {
                    candidate = derivedChainedNodeFileId(derived, `#${salt++}`);
                }
                effIds.set(addr, candidate);
                usedIds.add(candidate);
                missingBlockIds.set(info.key, candidate);
            }
        }
    }

    if (missingTypes.size === 0 && missingBlockIds.size === 0) {
        return { text, fixes: [] };
    }

    const fixes: AppliedFix[] = [];
    const outRoot = new WMap();
    let wroteTypes = false;
    const mergedTypes = new Map<string, string>([...existingTypes, ...missingTypes]);
    const buildTypesMap = () => new WMap([...mergedTypes.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)));

    for (const entry of rootMap.entries) {
        if (entry.key === '$types') {
            outRoot.set('$types', buildTypesMap());
            wroteTypes = true;
            continue;
        }
        if (entry.key === '$objects' && !wroteTypes && missingTypes.size > 0) {
            outRoot.set('$types', buildTypesMap());
            wroteTypes = true;
        }
        const val = yToWValue(entry.value);
        const backfillId = missingBlockIds.get(entry.key);
        if (backfillId && val instanceof WMap) {
            const instIdx = val.entries.findIndex(([k]) => k === 'instance');
            if (instIdx >= 0) val.entries.splice(instIdx + 1, 0, ['id', backfillId]);
            else val.entries.unshift(['id', backfillId]);
            fixes.push({
                file: displayFile,
                pointer: `/${entry.key}/id`,
                code: DiagnosticCode.OVERRIDE_ID_STALE,
                kind: 'backfill-id',
                before: {},
                after: { text: `id: ${backfillId}` },
            });
        }
        outRoot.set(entry.key, val);
    }
    if (!wroteTypes && missingTypes.size > 0) {
        outRoot.set('$types', buildTypesMap());
    }
    for (const [name, cid] of missingTypes) {
        fixes.push({
            file: displayFile,
            pointer: `/$types/${name}`,
            code: DiagnosticCode.TYPE_UNKNOWN,
            kind: 'backfill-types',
            before: {},
            after: { text: `${name}: ${cid}` },
        });
    }
    return { text: writeYamlSubset(outRoot), fixes };
}

export function applyTsceneFixes(
    file: string,
    text: string,
    displayFile: string,
    assets: AssetIndex,
    project: TsceneProject,
    metadata?: MetadataView,
    onWrite?: (path: string) => void,
): { fixedText: string; fixes: AppliedFix[]; normalized?: boolean } {
    const fixes: AppliedFix[] = [];
    const workingBase = text;
    let initial = loadTsceneDocument(file, workingBase, project, { sceneUuid: metaUuidOf(file) });

    if (!initial.ok) {
        initial = loadTsceneDocument(file, workingBase, project, { sceneUuid: metaUuidOf(file), tolerantOverrides: true });
        if (!initial.ok) return { fixedText: workingBase, fixes };
    }

    const norm = normalizeTsceneText(workingBase);
    const normalized = norm?.normalized === true;
    const workingText = normalized ? norm!.text : workingBase;
    const loaded = normalized
        ? loadTsceneDocument(file, workingText, project, { sceneUuid: metaUuidOf(file), tolerantOverrides: true })
        : initial;
    if (!loaded.ok) return { fixedText: workingBase, fixes };
    const fixesBeforeEdits = fixes.length;
    const edits: { start: number; end: number; text: string }[] = [];
    const pointerAt = pointersOf(workingText);
    for (const item of loaded.document.tscene!.diagnostics) {
        if (
            !item.fix
            || (
                item.code !== DiagnosticCode.OVERRIDE_PATH_STALE
                && item.code !== DiagnosticCode.OVERRIDE_ID_STALE
                && item.code !== DiagnosticCode.OVERRIDE_TARGET_UNPACKED
                && item.code !== DiagnosticCode.ASSET_REF_NONCANONICAL
            )
        ) {
            continue;
        }
        if (item.fix.some(change => edits.some(taken => change.start < taken.end && taken.start < change.end))) continue;
        for (const change of item.fix) {
            edits.push(change);
            fixes.push({
                file: displayFile,
                pointer: pointerAt(change.start) ?? '',
                code: item.code as DiagnosticCode,
                kind: item.code === DiagnosticCode.OVERRIDE_PATH_STALE
                    ? 'update-address'
                    : item.code === DiagnosticCode.ASSET_REF_NONCANONICAL
                        ? 'canonical-path'
                        : 'update-id',
                before: { text: workingText.slice(change.start, change.end) },
                after: { text: change.text },
            });
        }
    }
    const candidateText = spliceText(workingText, edits);
    let fixedText = workingText;
    let postCompiler = loaded;
    if (edits.length > 0) {
        const postNorm = normalizeTsceneText(candidateText);
        const normalizedCandidate = postNorm?.normalized ? postNorm.text : candidateText;
        const checked = loadTsceneDocument(file, normalizedCandidate, project, { sceneUuid: metaUuidOf(file), tolerantOverrides: true });
        if (checked.ok) {
            fixedText = normalizedCandidate;
            postCompiler = checked;
        } else {
            fixes.length = fixesBeforeEdits;
        }
    }
    const objectsForRefs = postCompiler.document.objects;
    const resolved = resolveAssetReferences(objectsForRefs as unknown as JsonValue, createAssetIndexLookup(assets), {
        preferProjectAlias: true,
    });
    const decisions = new Map<
        string,
        { path: string; uuid?: string; targetUuid?: string; code: DiagnosticCode; kind: AppliedFix['kind']; before: AppliedFix['before'] }
    >();

    const pinnedTargetDecision = (
        targetUuid: string | undefined,
        fallbackPath: string,
    ): { path: string; uuid?: string; targetUuid?: string } => {
        const looked = targetUuid ? assets.lookup(targetUuid) : assets.lookupPath(fallbackPath);
        if (looked.status === 'found') {
            const entry = looked.entry;
            if (entry.database === 'assets') {
                const aliasRef = assets.ensureAlias(entry, { persist: true, onWrite });
                if (aliasRef) return { path: aliasRef, uuid: undefined, targetUuid: entry.uuid };
            }
            return { path: entry.pathUrl, uuid: entry.uuid, targetUuid: entry.uuid };
        }
        return { path: fallbackPath, uuid: targetUuid, targetUuid };
    };

    for (const item of resolved.diagnostics) {
        const fix = item.fix;
        if (!fix) continue;
        const reference = getValueAtPath(objectsForRefs as unknown as JsonValue, fix.path);
        if (!isObject(reference) || typeof reference.__path__ !== 'string' || decisions.has(reference.__path__)) continue;
        const before = reference.__uuid__ !== undefined
            ? { __path__: reference.__path__, __uuid__: reference.__uuid__ }
            : { __path__: reference.__path__ };
        if (fix.kind === 'update-uuid') {
            decisions.set(reference.__path__, { ...pinnedTargetDecision(fix.newUuid, fix.pathUrl), code: item.code, kind: fix.kind, before });
        } else if (fix.kind === 'update-path') {
            decisions.set(reference.__path__, { ...pinnedTargetDecision(fix.uuid, fix.newPath), code: item.code, kind: fix.kind, before });
        } else {
            decisions.set(reference.__path__, { ...pinnedTargetDecision(fix.newUuid, fix.newPath), code: item.code, kind: fix.kind, before });
        }
    }

    const fragments = new Map<string, Set<string>>();
    for (const occurrence of assetOccurrences(fixedText) ?? []) {
        const uuid = occurrence.fragment !== undefined ? fragmentUuid(occurrence.path, occurrence.fragment) : undefined;
        if (uuid) fragments.set(occurrence.path, (fragments.get(occurrence.path) ?? new Set()).add(uuid));
    }
    for (const [path, uuids] of fragments) {
        if (uuids.size < 2 || decisions.has(path)) continue;
        const found = assets.lookupPath(path);
        const liveTargets = new Set<string>();
        if (found.status === 'found') {
            const normUuid = normalizeAssetUuid(found.entry.uuid);
            if (normUuid) liveTargets.add(normUuid.toLowerCase());
        }
        for (const candidateUuid of uuids) {
            const u = assets.lookup(candidateUuid);
            if (u.status === 'found') {
                const normUuid = normalizeAssetUuid(u.entry.uuid);
                if (normUuid) liveTargets.add(normUuid.toLowerCase());
            }
        }
        if (liveTargets.size > 1) continue;
        const targetUuid = found.status === 'found' ? found.entry.uuid : [...uuids][0];
        decisions.set(path, {
            ...pinnedTargetDecision(targetUuid, path),
            code: DiagnosticCode.UUID_STALE,
            kind: 'update-uuid',
            before: { __path__: path, __uuid__: [...uuids].join(' | ') },
        });
    }

    if (decisions.size) {
        const first = new Map<string, number>();
        for (const occurrence of assetOccurrences(fixedText) ?? []) {
            if (!first.has(occurrence.path)) first.set(occurrence.path, occurrence.range.start);
        }
        const pointerAfterIdFixes = pointersOf(fixedText);
        const rewritten = editTsceneAssets(fixedText, path => decisions.get(path));
        if (rewritten) {
            fixedText = rewritten.text;
            for (const change of rewritten.edits) {
                const decision = decisions.get(change.oldPath)!;
                const reportedUuid = decision.targetUuid ?? decision.uuid;
                fixes.push({
                    file: displayFile,
                    pointer: pointerAfterIdFixes(first.get(change.oldPath) ?? null) ?? '',
                    code: decision.code,
                    kind: decision.kind,
                    before: decision.before,
                    after: { __path__: decision.path, ...(reportedUuid ? { __uuid__: reportedUuid } : {}) },
                });
            }
        }
    }

    const pointerBeforeUuidUpgrade = pointersOf(fixedText);
    const uuidUpgraded = replaceTsceneUuidScalars(fixedText, rawUuid => {
        const found = assets.lookup(rawUuid);
        if (found.status !== 'found' || found.entry.database !== 'assets') return undefined;
        return assets.ensureAlias(found.entry, { persist: true });
    });
    if (uuidUpgraded && uuidUpgraded.replacements.length > 0) {
        fixedText = uuidUpgraded.text;
        for (const rep of uuidUpgraded.replacements) {
            const found = assets.lookup(rep.oldUuid);
            const targetUuid = found.status === 'found' ? found.entry.uuid : rep.oldUuid;
            fixes.push({
                file: displayFile,
                pointer: pointerBeforeUuidUpgrade(rep.offset) ?? '',
                code: DiagnosticCode.ASSET_REF_NONCANONICAL,
                kind: 'canonical-path',
                before: { __uuid__: rep.oldUuid, text: `uuid://${rep.oldUuid}` },
                after: { __path__: rep.newScalar, __uuid__: targetUuid, text: rep.newScalar },
            });
        }
    }
    const anchored = backfillTsceneAnchors(file, fixedText, displayFile, metadata);
    if (anchored.fixes.length > 0 && anchored.text !== fixedText) {
        fixedText = anchored.text;
        fixes.push(...anchored.fixes);
    }
    return { fixedText, fixes, ...(normalized ? { normalized: true } : {}) };
}

export function validateTsceneFile(
    file: string,
    text: string,
    displayFile: string,
    metadata: MetadataView,
    assets: AssetIndex,
    project: TsceneProject,
    projectPath?: string,
): FileReport {
    const strictLoaded = loadTsceneDocument(file, text, project, { sceneUuid: metaUuidOf(file) });
    const strictDiagnostics = strictLoaded.ok ? strictLoaded.document.tscene!.diagnostics : strictLoaded.diagnostics;
    const loaded = strictLoaded.ok
        ? strictLoaded
        : loadTsceneDocument(file, text, project, { sceneUuid: metaUuidOf(file), tolerantOverrides: true });
    const pointerAt = pointersOf(text);
    if (!loaded.ok) {
        const diagnostics = sortDiagnostics(
            strictDiagnostics.map(item => fromCompiler(item, displayFile, loaded.source, metadata, pointerAt)),
        );
        const checked: Rule[] = diagnostics.some(item => item.code === DiagnosticCode.JSON_SYNTAX) ? [] : ['json'];
        const coverage = {
            checked,
            unchecked: RULES.filter(rule => !checked.includes(rule)).map(rule => ({ rule, reason: 'The file does not compile' })),
        };
        return { file: displayFile, status: 'invalid', diagnostics, coverage };
    }
    const { document } = loaded;
    const source = document.json.source;
    const tree = buildSceneTree(document);
    const reporter = new Reporter(displayFile, document, tree);
    const compiled = document.tscene!;
    const mergedCompilerDiags = [...strictDiagnostics];
    if (!strictLoaded.ok) {
        const seen = new Set(strictDiagnostics.map(d => `${d.code}\0${d.offset ?? ''}\0${d.message}`));
        for (const item of compiled.diagnostics) {
            const key = `${item.code}\0${item.offset ?? ''}\0${item.message}`;
            if (!seen.has(key)) {
                seen.add(key);
                // Restore canonical strict severity (fromCompiler maps via DIAGNOSTICS[code].severity)
                // so tolerant-only discoveries (e.g. local REF_BROKEN or inherited FILE_ID_DUPLICATE) never leak as warnings.
                mergedCompilerDiags.push({
                    ...item,
                    severity: item.code in DIAGNOSTICS ? DIAGNOSTICS[item.code as DiagnosticCode].severity : item.severity,
                });
            }
        }
    }
    reporter.diagnostics.push(...mergedCompilerDiags.map(item => fromCompiler(item, displayFile, source, metadata, pointerAt)));
    for (const range of compiled.raw) {
        reporter.diagnostics.push(
            diagnostic(DiagnosticCode.RAW_PASSTHROUGH, '$raw content is passed through unchecked', displayFile, source, range.start, pointerAt(range.start), {
                objectIndex: null,
            }),
        );
    }
    for (const issue of tree.issues) {
        reporter.diagnostics.push(diagnostic(issue.code, issue.message, displayFile, source, issue.offset, issue.pointer));
    }
    const compilerCount = reporter.diagnostics.length;
    checkReferences(reporter, assets);
    dedupeCompilerRefConflicts(reporter, compilerCount);

    const coverage: FileCoverage = {
        checked: ['json', 'structure', 'tree', 'object-references', 'uuid-references', 'fields', 'types'],
        unchecked: [],
    };
    if (!assets.complete) {
        coverage.unchecked.push({
            rule: 'uuid-references',
            reason: `Incomplete asset sources: ${assets.sources.filter(item => !item.complete).map(item => item.database).join(', ')}`,
        });
    }
    if (metadata.info.tier0Status !== 'ok') {
        coverage.unchecked.push({
            rule: 'fields',
            reason: metadata.info.tier0Reason ?? 'Builtin engine manifest unavailable',
        });
    }

    const checker = new FieldChecker(reporter, metadata, assets);
    checker.checkAll(new Set(compiled.unresolvedTypes));
    checkInstanceOverrides(reporter, project.prefabLoader, checker, { targets: false });

    const unavailable = compiled.diagnostics.filter(item => item.code === DiagnosticCode.PREFAB_UNEXPANDED).length;
    if (unavailable) {
        coverage.unchecked.push({
            rule: 'prefab-overrides',
            reason: `${unavailable} source prefab(s) are not available; their instances are kept unresolved`,
        });
    } else {
        coverage.checked.push('prefab-overrides');
    }

    checkSceneSemantics(reporter, tree, projectPath, displayFile);
    const diagnostics = sortDiagnostics(reporter.diagnostics);
    return {
        file: displayFile,
        status: statusOf(diagnostics, coverage),
        diagnostics,
        coverage,
        componentCounts: componentCounts(tree),
        ...(compiled.unknownFields.length ? { unknownFields: compiled.unknownFields } : {}),
    };
}

export function validateJsonSceneFile(
    file: string,
    text: string,
    displayFile: string,
    metadata: MetadataView,
    assets: AssetIndex,
    project: TsceneProject,
    projectPath?: string,
): FileReport {
    const lower = file.toLowerCase();
    if (lower.endsWith('.mtl') || lower.endsWith('.anim')) {
        return validateNonSceneAssetFile(text, displayFile, assets);
    }
    const loaded = loadJsonSceneDocument(file, text);
    if (!loaded.ok) {
        const diagnostics = loaded.errors.map(error =>
            diagnostic(error.code, error.message, displayFile, loaded.source, error.offset, error.pointer),
        );
        const failed = diagnostics[0].code;
        const checked: Rule[] = failed === DiagnosticCode.STRUCTURE ? ['json'] : [];
        const coverage = {
            checked,
            unchecked: RULES.filter(rule => !checked.includes(rule)).map(rule => ({
                rule,
                reason: 'The file could not be parsed into a scene document',
            })),
        };
        return { file: displayFile, status: 'invalid', diagnostics: sortDiagnostics(diagnostics), coverage };
    }
    const { document } = loaded;
    const tree = buildSceneTree(document);
    const reporter = new Reporter(displayFile, document, tree);
    for (const issue of tree.issues) {
        reporter.diagnostics.push(diagnostic(issue.code, issue.message, displayFile, document.json.source, issue.offset, issue.pointer));
    }
    const compilerCount = reporter.diagnostics.length;
    checkReferences(reporter, assets);
    dedupeCompilerRefConflicts(reporter, compilerCount);

    const coverage: FileCoverage = {
        checked: ['json', 'structure', 'tree', 'object-references', 'uuid-references', 'fields', 'types'],
        unchecked: [],
    };
    if (!assets.complete) {
        coverage.unchecked.push({
            rule: 'uuid-references',
            reason: `Incomplete asset sources: ${assets.sources.filter(source => !source.complete).map(source => source.database).join(', ')}`,
        });
    }
    if (metadata.info.tier0Status !== 'ok') {
        coverage.unchecked.push({
            rule: 'fields',
            reason: metadata.info.tier0Reason ?? 'Builtin engine manifest unavailable',
        });
    }

    const checker = new FieldChecker(reporter, metadata, assets);
    checker.checkAll();

    const instances = checkInstanceOverrides(reporter, project.prefabLoader, checker, { targets: true }).unexpanded;
    if (instances) coverage.unchecked.push({ rule: 'prefab-overrides', reason: `${instances} nested prefab instance(s) are not expanded` });
    else coverage.checked.push('prefab-overrides');

    checkSceneSemantics(reporter, tree, projectPath, displayFile);
    const diagnostics = sortDiagnostics(reporter.diagnostics);
    return { file: displayFile, status: statusOf(diagnostics, coverage), diagnostics, coverage, componentCounts: componentCounts(tree) };
}

function scriptDiagToDiagnostic(item: ScriptDiagnostic, projectPath: string): Diagnostic {
    const codeMap: Record<ScriptDiagnostic['code'], DiagnosticCode> = {
        PROPERTY_SERIALIZATION_DROPPED: DiagnosticCode.PROPERTY_SERIALIZATION_DROPPED,
        NOTIFY_DEV_UNSUPPORTED: DiagnosticCode.NOTIFY_DEV_UNSUPPORTED,
        DUPLICATE_COMPONENT: DiagnosticCode.DUPLICATE_COMPONENT,
        BARE_TS_ENUM: DiagnosticCode.BARE_TS_ENUM,
        TS_TYPE_MISMATCH: DiagnosticCode.TS_TYPE_MISMATCH,
    };
    return {
        code: codeMap[item.code],
        severity: item.severity,
        message: item.message,
        file: displayPath(projectPath, item.file),
        line: item.line,
        column: item.column,
        offset: null,
        pointer: null,
        ...(item.field ? { field: item.field } : {}),
    };
}

export function validate(options: ValidateOptions): ValidationResult {
    const resolvedEngine = resolveEngineIdentity({
        projectPath: options.projectPath,
        enginePath: options.enginePath,
    });
    const enginePath = options.enginePath ?? resolvedEngine.enginePath;
    ensureFormatDefaults({ projectPath: options.projectPath, enginePath });

    const files = options.files?.length
        ? options.files.map(file => resolveProjectFile(options.projectPath, file))
        : projectValidatableFiles(options.projectPath);
    const unsupported = files.filter(file => !isValidatableAssetFile(file));
    if (unsupported.length) {
        return {
            status: 'error',
            message: 'Only .tscene, .tprefab, .scene, .fire, .prefab, .mtl and .anim files can be validated',
            files: unsupported.map(file => displayPath(options.projectPath, file)),
        };
    }

    const texts = new Map<string, string>();
    const unreadable: string[] = [];
    for (const file of files) {
        try {
            texts.set(file, readFileSync(file, 'utf8'));
        } catch {
            unreadable.push(displayPath(options.projectPath, file));
        }
    }
    if (unreadable.length) return { status: 'error', message: 'Cannot read the given files', files: unreadable };

    const metadata = options.metadata ?? MetadataProvider.open({ projectPath: options.projectPath, enginePath });
    const assets = options.assets ?? buildAssetIndex({ projectPath: options.projectPath, enginePath });
    let project: TsceneProject | undefined;
    const getProject = () => (project ??= openTsceneProject({ projectPath: options.projectPath, enginePath, metadata, assets }));

    const allFixes: AppliedFix[] = [];
    const normalizedFiles: string[] = [];
    const reports = files.map(file => {
        const displayFile = displayPath(options.projectPath, file);
        let text = texts.get(file)!;
        let fileFixes: AppliedFix[] | undefined;
        let fileNormalized = false;
        const isText = isTextSceneFile(file);
        if (options.fix) {
            const fixed = isText
                ? applyTsceneFixes(file, text, displayFile, assets, getProject(), metadata, options.onWrite)
                : applyJsonReferenceFixes(text, displayFile, assets);
            fileFixes = fixed.fixes;
            fileNormalized = 'normalized' in fixed && fixed.normalized === true;
            if ((fixed.fixes.length > 0 || fileNormalized) && fixed.fixedText !== text) {
                writeFileSync(file, fixed.fixedText, 'utf8');
                options.onWrite?.(file);
                text = fixed.fixedText;
                allFixes.push(...fixed.fixes);
                if (fileNormalized) normalizedFiles.push(displayFile);
                if (isText) project = undefined;
            }
        }
        const report = isText
            ? validateTsceneFile(file, text, displayFile, metadata, assets, getProject(), options.projectPath)
            : validateJsonSceneFile(file, text, displayFile, metadata, assets, getProject(), options.projectPath);
        return fileFixes !== undefined ? { ...report, fixes: fileFixes, ...(fileNormalized ? { normalized: true } : {}) } : report;
    });

    // Coexistence collision checks (ASSET_FORMAT_COLLISION).
    const collisions = options.files?.length
        ? [...new Set(files.map(f => dirname(f)))].flatMap(dir => detectFormatCollisionsInDirectory(dir))
        : detectProjectFormatCollisions(options.projectPath);
    if (collisions.length > 0) {
        const reportByFile = new Map(reports.map(r => [r.file, r]));
        for (const collision of collisions) {
            const relFiles = collision.files.map(f => displayPath(options.projectPath, f));
            const targetFile = relFiles.find(f => isTextSceneFile(f) && reportByFile.has(f))
                ?? relFiles.find(f => reportByFile.has(f))
                ?? relFiles[0];
            const msg = collision.involvesTextFormat
                ? `Conflicting text and JSON ${collision.kind} formats coexist for "${collision.stem}": ${relFiles.join(', ')}`
                : `Legacy ${collision.kind} siblings share stem "${collision.stem}": ${relFiles.join(', ')}`;
            const diag: Diagnostic = {
                code: DiagnosticCode.ASSET_FORMAT_COLLISION,
                severity: collision.severity,
                message: msg,
                file: targetFile,
                line: null,
                column: null,
                offset: null,
                pointer: null,
                candidates: relFiles,
            };
            const existing = reportByFile.get(targetFile);
            if (existing) {
                existing.diagnostics = sortDiagnostics([...existing.diagnostics, diag]);
                existing.status = statusOf(existing.diagnostics, existing.coverage);
            } else {
                const report: FileReport = {
                    file: targetFile,
                    status: collision.severity === 'error' ? 'invalid' : 'valid',
                    diagnostics: [diag],
                    coverage: { checked: ['structure'], unchecked: [] },
                };
                reports.push(report);
                reportByFile.set(targetFile, report);
            }
        }
    }

    // Project-wide alias & script diagnostics when scanning the whole project.
    if (!options.files?.length) {
        const referencedConflictAliases = new Set<string>();
        const referencedInvalidAliases = new Set<string>();
        for (const report of reports) {
            for (const diag of report.diagnostics) {
                if (diag.code === DiagnosticCode.ASSET_ALIAS_CONFLICT) {
                    const match = /^Asset alias "([^"]+)"/.exec(diag.message);
                    if (match) referencedConflictAliases.add(match[1]);
                } else if (diag.code === DiagnosticCode.ASSET_ALIAS_INVALID) {
                    const match = /^Invalid asset alias "([^"]+)"/.exec(diag.message);
                    if (match) referencedInvalidAliases.add(match[1]);
                }
            }
        }
        const metaWarnings = new Map<string, Diagnostic[]>();
        const pushMetaDiag = (file: string, diag: Diagnostic) => {
            const list = metaWarnings.get(file) ?? [];
            list.push(diag);
            metaWarnings.set(file, list);
        };
        for (const conflict of assets.aliasConflicts()) {
            if (referencedConflictAliases.has(conflict.alias)) continue;
            const urls = conflict.entries.map(e => e.url);
            const first = conflict.entries[0];
            const metaDisplay = first.metaFile ? displayPath(options.projectPath, first.metaFile) : first.url;
            pushMetaDiag(metaDisplay, {
                code: DiagnosticCode.ASSET_ALIAS_CONFLICT,
                severity: 'warning',
                message: `Unreferenced asset alias "${conflict.alias}" is claimed by multiple assets: ${urls.join(', ')}`,
                file: metaDisplay,
                line: null,
                column: null,
                offset: null,
                pointer: '/userData/alias',
                candidates: urls,
            });
        }
        for (const bad of assets.invalidAliases()) {
            if (referencedInvalidAliases.has(bad.rawAlias)) continue;
            const metaDisplay = bad.entry.metaFile ? displayPath(options.projectPath, bad.entry.metaFile) : bad.entry.url;
            pushMetaDiag(metaDisplay, {
                code: DiagnosticCode.ASSET_ALIAS_INVALID,
                severity: 'warning',
                message: `Invalid asset alias "${bad.rawAlias}" in ${metaDisplay}: ${bad.reason}`,
                file: metaDisplay,
                line: null,
                column: null,
                offset: null,
                pointer: '/userData/alias',
            });
        }
        for (const [metaDisplay, diags] of metaWarnings) {
            reports.push({
                file: metaDisplay,
                status: 'valid',
                diagnostics: sortDiagnostics(diags),
                coverage: { checked: ['uuid-references'], unchecked: [] },
            });
        }

        // Script-level diagnostics.
        const scriptByFile = new Map<string, Diagnostic[]>();
        for (const sDiag of metadata.diagnostics) {
            const converted = scriptDiagToDiagnostic(sDiag, options.projectPath);
            const list = scriptByFile.get(converted.file) ?? [];
            list.push(converted);
            scriptByFile.set(converted.file, list);
        }
        for (const [scriptFile, diags] of scriptByFile) {
            const sorted = sortDiagnostics(diags);
            reports.push({
                file: scriptFile,
                status: sorted.some(d => d.severity === 'error') ? 'invalid' : 'valid',
                diagnostics: sorted,
                coverage: { checked: ['types'], unchecked: [] },
            });
        }
    }

    const errors = reports.reduce((sum, r) => sum + r.diagnostics.filter(d => d.severity === 'error').length, 0);
    const warnings = reports.reduce((sum, r) => sum + r.diagnostics.filter(d => d.severity === 'warning').length, 0);
    const overallStatus: 'valid' | 'invalid' | 'incomplete' = reports.some(r => r.status === 'invalid')
        ? 'invalid'
        : reports.some(r => r.status === 'incomplete')
            ? 'incomplete'
            : 'valid';

    return {
        status: overallStatus,
        files: reports,
        summary: { files: reports.length, errors, warnings },
        metadata: metadata.info,
        assetSources: assets.sources,
        ...(options.fix ? { fixes: allFixes, ...(normalizedFiles.length ? { normalized: true, normalizedFiles } : {}) } : {}),
    };
}

export function needsRuntimeResolution(result: ValidationResult): boolean {
    if (result.status === 'error') return false;
    for (const file of result.files) {
        if (file.unknownFields && file.unknownFields.length > 0) return true;
        for (const diag of file.diagnostics) {
            if (diag.code === DiagnosticCode.METADATA_INSUFFICIENT && diag.coverageReason && isRuntimeResolvableCoverageReason(diag.coverageReason)) {
                return true;
            }
        }
    }
    return false;
}

export async function validateStrict(
    options: ValidateOptions & { runtimeContext?: RuntimeCompilationContext },
    extract: typeof runIsolatedRuntimeExtraction = runIsolatedRuntimeExtraction,
): Promise<ValidationResult> {
    if (!options.metadata) await MetadataProvider.prepare({ projectPath: options.projectPath, enginePath: options.enginePath });
    await prepareFormatDefaults({ projectPath: options.projectPath, enginePath: options.enginePath });
    const initial = validate(options);
    if (initial.status === 'error') {
        return initial;
    }
    if (!needsRuntimeResolution(initial)) {
        return { ...initial, runtimeResolved: true };
    }

    if (!options.runtimeContext) {
        return { ...initial, runtimeResolved: false };
    }

    const resolvedEngine = resolveEngineIdentity({
        projectPath: options.projectPath,
        enginePath: options.enginePath,
    });
    const runtime = await extract({
        enginePath: resolvedEngine.enginePath,
        projectPath: options.projectPath,
        context: options.runtimeContext,
    });

    const overlayMetadata = MetadataProvider.open({
        projectPath: options.projectPath,
        enginePath: resolvedEngine.enginePath,
        runtimeOverlay: runtime.userClasses,
        runtimeOverlayIncomplete: runtime.failedModules.length > 0,
    });
    const verified = validate({ ...options, fix: false, enginePath: resolvedEngine.enginePath, metadata: overlayMetadata });
    if (verified.status === 'error') return verified;
    return {
        ...verified,
        runtimeResolved: runtime.failedModules.length === 0 && !needsRuntimeResolution(verified),
        ...(options.fix ? { fixes: initial.fixes, normalized: initial.normalized, normalizedFiles: initial.normalizedFiles } : {}),
    };
}
