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
import { AliasCaseGroup, AssetIndex, buildAssetIndex, IndexSource, normalizeAssetUuid, parseAssetAliasRef } from '../asset-index';
import {
    assetOccurrences,
    editTsceneAssets,
    normalizeTsceneText,
    replaceTsceneUuidScalars,
    spliceText,
} from '../asset-paths';
import { COVERAGE_CODES, DiagnosticCode, DIAGNOSTICS } from '../codes';
import { assetFragment, fragmentUuid } from '../common';
import { parseAssetMappingNode } from '../decode';
import { ensureFormatDefaults, prepareFormatDefaults } from '../defaults';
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
import {
    detectFormatCollisionsInDirectory,
    detectProjectFormatCollisions,
    isTextSceneFile,
    isValidatableAssetFile,
} from '../format-registry';
import { createAssetIndexLookup, resolveAssetReferences } from '../ref-resolver';
import { parseYamlSubset, scalarText, YValue, yamlPointerAt } from '../yaml-subset';
import { checkJsonAssetReferences, checkReferences, FieldChecker } from './checks';
import { Diagnostic, diagnostic, Reporter, sortDiagnostics } from './diagnostic';
import { checkInstanceOverrides } from './overrides';
import { checkComponentRequirements, checkSceneSemantics } from './scene-semantics';
import {
    __getSurgicalFallbackCountForTest,
    __resetSurgicalFallbackCountForTest,
    backfillTsceneAnchors,
    projectAnchoredAssetScalarEdits,
    recordSurgicalFallback,
    SurgicalFixOptions,
    verifySurgicalSemanticEquivalence,
} from './surgical-fix';

export {
    __getSurgicalFallbackCountForTest,
    __resetSurgicalFallbackCountForTest,
    backfillTsceneAnchors,
} from './surgical-fix';
export type { SurgicalFixOptions } from './surgical-fix';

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
        summary: { files: number; errors: number; warnings: number; incomplete: number };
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
    strictSurgical?: boolean;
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

function recordCoverageAndStatus(diagnostics: Diagnostic[], coverage: FileCoverage): FileReport['status'] {
    const seen = new Set(coverage.unchecked.map(item => item.reason));
    for (const item of diagnostics) {
        if (!COVERAGE_CODES.has(item.code)) continue;
        const rule: Rule = item.code === DiagnosticCode.PREFAB_UNEXPANDED ? 'prefab-overrides'
            : item.code === DiagnosticCode.REFERENCE_UNDETERMINED ? 'uuid-references' : 'fields';
        if (rule !== 'fields' && coverage.unchecked.some(entry => entry.rule === rule)) continue;
        const reason = item.pointer ? `${item.pointer}: ${item.message}` : item.message;
        if (!seen.has(reason)) {
            coverage.unchecked.push({ rule, reason });
            seen.add(reason);
        }
    }
    if (diagnostics.some(item => item.severity === 'error')) return 'invalid';
    return coverage.unchecked.length ? 'incomplete' : 'valid';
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
    const pointer = pointerAt(item.offset);
    // A repaired or unused $types entry has no unresolved component in the document.
    if (!metadata.info.rosterOpen && item.code === DiagnosticCode.TYPE_UNKNOWN && item.severity === 'warning' && pointer?.startsWith('/$types/')) {
        return diagnostic(DiagnosticCode.TYPE_UNKNOWN, message, displayFile, source, item.offset, pointer, {
            objectIndex: null, severity: 'warning', ...extra,
            ...(item.message.includes(', using ') ? { fixable: true } : {}),
        });
    }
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
    const segments = pointer ? pointer.slice(1).split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~')) : [];
    const leafField = ([
        DiagnosticCode.FIELD_UNKNOWN,
        DiagnosticCode.TYPE_MISMATCH,
        DiagnosticCode.ENUM_OUT_OF_RANGE,
        DiagnosticCode.OVERRIDE_FIELD_INVALID,
    ] as readonly string[]).includes(item.code) && segments.length >= 2
        ? [...segments].reverse().find(seg => seg && !/^\d+$/.test(seg) && seg !== '$fields')
        : undefined;
    if (leafField) extra.field = leafField;
    if (item.code in DIAGNOSTICS) {
        return diagnostic(item.code as DiagnosticCode, message, displayFile, source, item.offset, pointer, {
            objectIndex: null,
            ...(item.code === DiagnosticCode.PIPELINE_SETTINGS_UNAVAILABLE ? { severity: item.severity } : {}),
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
    return { file: displayFile, status: recordCoverageAndStatus(diagnostics, coverage), diagnostics, coverage };
}

export function applyJsonReferenceFixes(
    text: string,
    displayFile: string,
    assets: AssetIndex,
): { fixedText: string; fixes: AppliedFix[] } {
    const parsed = parseJson(text);
    if (!parsed.ok) return { fixedText: text, fixes: [] };
    const json = parsed.document;
    const resolved = resolveAssetReferences(json.value, createAssetIndexLookup(assets), { requirePinnedUuidForAlias: true });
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

export function applyTsceneFixes(
    file: string,
    text: string,
    displayFile: string,
    assets: AssetIndex,
    project: TsceneProject,
    metadata?: MetadataView,
    onWrite?: (path: string) => void,
    surgicalOptions?: SurgicalFixOptions,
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
    const assetLookup = createAssetIndexLookup(assets);
    const resolved = resolveAssetReferences(objectsForRefs as unknown as JsonValue, assetLookup, {
        preferProjectAlias: true,
        allowBareInternalPath: true,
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

    // Rewrite non-conflicting asset-reference mappings (flow & block, including asset:// + __uuid__)
    // to canonical scalars once resolveAssetReferences confirms there is no ASSET_REF_CONFLICT.
    const mappingOffsets = new Set(
        postCompiler.document.tscene!.diagnostics
            .filter(d => d.code === DiagnosticCode.ASSET_REF_NONCANONICAL && d.offset !== null)
            .map(d => d.offset!),
    );
    if (mappingOffsets.size > 0) {
        const parsedFixed = parseYamlSubset(fixedText);
        if (parsedFixed.ok) {
            const pointerBeforeMappings = pointersOf(fixedText);
            const mappingEdits: { start: number; end: number; text: string }[] = [];
            const mappingFixes: AppliedFix[] = [];
            const visitMappings = (node: YValue, parentColonOffset?: number) => {
                if (node.kind === 'scalar') return;
                if (node.kind === 'seq') {
                    for (const item of node.items) visitMappings(item);
                    return;
                }
                if (mappingOffsets.has(node.range.start)) {
                    const parsed = parseAssetMappingNode(node);
                    if (parsed) {
                        if (parsed.rawType !== undefined) return;
                        const ref: Record<string, string> = {};
                        if (parsed.path !== undefined) ref.__path__ = parsed.path;
                        const refUuid = (parsed.path !== undefined && parsed.fragment !== undefined
                            ? fragmentUuid(parsed.path, parsed.fragment)
                            : undefined) ?? parsed.validUuid;
                        if (refUuid !== undefined) ref.__uuid__ = refUuid;
                        const refCheck = resolveAssetReferences([ref], assetLookup, {
                            preferProjectAlias: true,
                            allowBareInternalPath: true,
                        });
                        const hasConflict = refCheck.diagnostics.some(d => d.code === DiagnosticCode.ASSET_REF_CONFLICT);
                        const hasUnresolvedError = refUuid !== undefined && refCheck.diagnostics.some(d => d.severity === 'error');
                        if (!hasConflict && !hasUnresolvedError) {
                            const refDiag = refCheck.diagnostics.find(d => d.fix !== undefined);
                            let decision: { path: string; uuid?: string; targetUuid?: string };
                            let fixCode: DiagnosticCode = DiagnosticCode.ASSET_REF_NONCANONICAL;
                            let fixKind: AppliedFix['kind'] = 'canonical-path';
                            if (refDiag?.fix) {
                                fixCode = refDiag.code;
                                fixKind = refDiag.fix.kind;
                                decision = refDiag.fix.kind === 'update-uuid'
                                    ? pinnedTargetDecision(refDiag.fix.newUuid, refDiag.fix.pathUrl)
                                    : refDiag.fix.kind === 'update-path'
                                        ? pinnedTargetDecision(refDiag.fix.uuid, refDiag.fix.newPath)
                                        : pinnedTargetDecision(refDiag.fix.newUuid, refDiag.fix.newPath);
                            } else if (parsed.path !== undefined) {
                                decision = pinnedTargetDecision(refUuid, parsed.path);
                            } else {
                                const looked = refUuid ? assets.lookup(refUuid) : undefined;
                                if (looked?.status === 'found') {
                                    decision = pinnedTargetDecision(looked.entry.uuid, looked.entry.pathUrl);
                                } else {
                                    decision = { path: `uuid://${refUuid}`, uuid: refUuid, targetUuid: refUuid };
                                }
                            }
                            const isAliasOrUuid = decision.path.startsWith('asset://') || decision.path.startsWith('uuid://');
                            const frag = !isAliasOrUuid && decision.uuid !== undefined
                                ? assetFragment(decision.path, decision.uuid)
                                : undefined;
                            const targetScalar = frag !== undefined ? `${decision.path}#${frag}` : decision.path;
                            let end = node.range.end;
                            while (end > node.range.start && (fixedText[end - 1] === '\n' || fixedText[end - 1] === '\r')) end--;
                            const isFlowNode = fixedText[node.range.start] === '{';
                            let start = node.range.start;
                            let replacement = scalarText(targetScalar, isFlowNode);
                            if (
                                !isFlowNode
                                && parentColonOffset !== undefined
                                && /^[ \t\r\n]*$/.test(fixedText.slice(parentColonOffset + 1, node.range.start))
                            ) {
                                start = parentColonOffset + 1;
                                replacement = ` ${replacement}`;
                            }
                            if (!mappingEdits.some(taken => start < taken.end && taken.start < end)) {
                                mappingEdits.push({ start, end, text: replacement });
                                const reportedUuid = decision.targetUuid ?? decision.uuid;
                                mappingFixes.push({
                                    file: displayFile,
                                    pointer: pointerBeforeMappings(node.range.start) ?? '',
                                    code: fixCode,
                                    kind: fixKind,
                                    before: {
                                        ...(parsed.path !== undefined ? { __path__: parsed.path } : {}),
                                        ...(refUuid !== undefined ? { __uuid__: refUuid } : {}),
                                        text: fixedText.slice(node.range.start, end),
                                    },
                                    after: {
                                        __path__: decision.path,
                                        ...(reportedUuid ? { __uuid__: reportedUuid } : {}),
                                        text: targetScalar,
                                    },
                                });
                            }
                        }
                        return;
                    }
                }
                for (const entry of node.entries) {
                    if (entry.key === '$raw' || entry.key === '$types') continue;
                    const colon = fixedText.indexOf(':', entry.keyRange.end);
                    const colonOffset = colon !== -1 && colon < entry.value.range.start ? colon : undefined;
                    visitMappings(entry.value, colonOffset);
                }
            };
            visitMappings(parsedFixed.value);
            if (mappingEdits.length > 0) {
                fixedText = spliceText(fixedText, mappingEdits);
                fixes.push(...mappingFixes);
            }
        }
    }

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
        return assets.ensureAlias(found.entry, { persist: true, onWrite });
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

    const postRefExpandedText = fixedText;
    const hasCompilerEdits = fixes.some(fix => fix.kind === 'update-address' || fix.kind === 'update-id');

    if (normalized && !hasCompilerEdits) {
        // When the file contains YAML `&anchor` / `*alias` and no compiler override-ID/address
        // edits required full anchor expansion, project changed reference scalars directly onto
        // the original unexpanded `text` and then run surgical backfill on top of it so all
        // comments, flow `{...}` maps, blank lines, and YAML anchors stay intact.
        const refBackfill = backfillTsceneAnchors(file, postRefExpandedText, displayFile, metadata, surgicalOptions);
        const referenceText = refBackfill.fixes.length > 0 ? refBackfill.astReferenceText : postRefExpandedText;
        const projectedRefs = fixes.length > 0
            ? projectAnchoredAssetScalarEdits(text, workingText, postRefExpandedText)
            : text;
        if (projectedRefs !== undefined) {
            const surgicalAnchored = backfillTsceneAnchors(file, projectedRefs, displayFile, metadata, surgicalOptions);
            const candidateSurgical = surgicalAnchored.fixes.length > 0 ? surgicalAnchored.text : projectedRefs;
            if (candidateSurgical === text && fixes.length === 0 && surgicalAnchored.fixes.length === 0) {
                return { fixedText: text, fixes };
            }
            const verified = verifySurgicalSemanticEquivalence(file, candidateSurgical, referenceText, project);
            if (verified.ok) {
                if (surgicalAnchored.fixes.length > 0 && surgicalAnchored.text !== projectedRefs) {
                    fixes.push(...surgicalAnchored.fixes);
                }
                return { fixedText: candidateSurgical, fixes };
            }
            recordSurgicalFallback(verified.reason, surgicalOptions);
        } else {
            recordSurgicalFallback('failed to project asset reference edits onto anchored YAML source', surgicalOptions);
        }
        if (refBackfill.fixes.length > 0) {
            fixes.push(...refBackfill.fixes);
        }
        return { fixedText: referenceText, fixes, normalized: true };
    }

    const anchored = backfillTsceneAnchors(file, fixedText, displayFile, metadata, surgicalOptions);
    if (anchored.fixes.length > 0 && anchored.text !== fixedText) {
        fixes.push(...anchored.fixes);
        const verified = verifySurgicalSemanticEquivalence(file, anchored.text, anchored.astReferenceText, project);
        if (verified.ok) {
            fixedText = anchored.text;
        } else {
            recordSurgicalFallback(verified.reason, surgicalOptions);
            fixedText = anchored.astReferenceText;
        }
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
    const mergedCompilerDiags = [...strictDiagnostics];
    if (!strictLoaded.ok) {
        const seen = new Set(strictDiagnostics.map(d => `${d.code}\0${d.offset ?? ''}\0${d.message}`));
        // The tolerant pass can reach typed fields even when an earlier override
        // stopped strict decoding. Keep those diagnostics even if both passes fail.
        const additional = loaded.ok ? loaded.document.tscene!.diagnostics : loaded.diagnostics;
        for (const item of additional) {
            const key = `${item.code}\0${item.offset ?? ''}\0${item.message}`;
            if (!seen.has(key)) {
                seen.add(key);
                // fromCompiler restores the strict severity for tolerated overrides.
                mergedCompilerDiags.push(item);
            }
        }
    }
    if (!loaded.ok) {
        const diagnostics = sortDiagnostics(
            mergedCompilerDiags.map(item => fromCompiler(item, displayFile, loaded.source, metadata, pointerAt)),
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

    // Nested decoded objects can have a source range without a flat object path.
    for (const item of reporter.diagnostics) {
        if (item.code === DiagnosticCode.METADATA_INSUFFICIENT && !item.pointer) item.pointer = pointerAt(item.offset);
    }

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
    checkComponentRequirements(reporter, tree, metadata, projectPath);
    const diagnostics = sortDiagnostics(reporter.diagnostics);
    return {
        file: displayFile,
        status: recordCoverageAndStatus(diagnostics, coverage),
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
    checkComponentRequirements(reporter, tree, metadata, projectPath);
    const diagnostics = sortDiagnostics(reporter.diagnostics);
    return {
        file: displayFile,
        status: recordCoverageAndStatus(diagnostics, coverage),
        diagnostics,
        coverage,
        componentCounts: componentCounts(tree),
    };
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

function aliasCaseMessage(group: AliasCaseGroup): string {
    return `Asset aliases differ only by case: ${group.entries.map(entry => `asset://${entry.alias} (${entry.url})`).join(', ')}`;
}

/** Check final text against the index after all files have had a chance to create aliases. */
function reportAliasCaseCollisions(
    assets: AssetIndex,
    groups: ReadonlyMap<string, AliasCaseGroup>,
    report: FileReport,
    text: string,
    referenced: Set<string>,
): void {
    // Double-quoted YAML may escape characters in the scheme.
    if (!text.includes('asset://') && !text.includes('\\')) return;
    const seen = new Set<string>();
    const checkedRefs = new Set<string>();
    const source = new SourceText(text);
    const pointerAt = pointersOf(text);
    const warn = (key: string, offset: number, message: string, candidates: string[]) => {
        seen.add(key);
        report.diagnostics.push(diagnostic(DiagnosticCode.ASSET_ALIAS_CASE_COLLISION, message,
            report.file, source, offset, pointerAt(offset), { candidates }));
    };
    for (const { path, range } of assetOccurrences(text) ?? []) {
        if (checkedRefs.has(path)) continue;
        const parsed = parseAssetAliasRef(path);
        if (!parsed?.valid) continue;
        checkedRefs.add(path);
        const { alias, subSuffix } = parsed;
        const group = groups.get(alias.toLowerCase());
        if (group && !seen.has(group.lowerAlias) && group.aliases.includes(alias)) {
            warn(group.lowerAlias, range.start, aliasCaseMessage(group), group.entries.map(entry => entry.url));
            referenced.add(group.lowerAlias);
        }
        if (!subSuffix) continue;
        const key = `${alias}@${subSuffix.toLowerCase()}`;
        if (seen.has(key)) continue;
        const siblings = assets.subAssetCaseCollisions(alias, subSuffix);
        if (!siblings.length) continue;
        const refs = [path, ...siblings];
        const details = refs.map(ref => {
            const lookup = assets.lookupAlias(ref);
            return lookup.status === 'found' ? `${ref} (${lookup.entry.pathUrl})` : ref;
        });
        warn(key, range.start, `Sub-asset selectors differ only by case: ${details.join(', ')}`, refs);
    }
    if (seen.size) report.diagnostics = sortDiagnostics(report.diagnostics);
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
                ? applyTsceneFixes(
                    file,
                    text,
                    displayFile,
                    assets,
                    getProject(),
                    metadata,
                    options.onWrite,
                    options.strictSurgical ? { strictSurgical: true } : undefined,
                )
                : applyJsonReferenceFixes(text, displayFile, assets);
            fileFixes = fixed.fixes;
            fileNormalized = 'normalized' in fixed && fixed.normalized === true;
            if ((fixed.fixes.length > 0 || fileNormalized) && fixed.fixedText !== text) {
                writeFileSync(file, fixed.fixedText, 'utf8');
                options.onWrite?.(file);
                text = fixed.fixedText;
                texts.set(file, text);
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

    const caseGroups = new Map(assets.aliasCaseCollisions().map(group => [group.lowerAlias, group]));
    const referencedCaseGroups = new Set<string>();
    files.forEach((file, i) => {
        if (isTextSceneFile(file)) reportAliasCaseCollisions(assets, caseGroups, reports[i], texts.get(file)!, referencedCaseGroups);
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
                existing.status = recordCoverageAndStatus(existing.diagnostics, existing.coverage);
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
        for (const group of caseGroups.values()) {
            if (referencedCaseGroups.has(group.lowerAlias)) continue;
            const first = group.entries[0];
            const file = first.metaFile ? displayPath(options.projectPath, first.metaFile) : first.url;
            pushMetaDiag(file, diagnostic(DiagnosticCode.ASSET_ALIAS_CASE_COLLISION, aliasCaseMessage(group),
                file, null, null, '/userData/alias', { candidates: group.entries.map(entry => entry.url) }));
        }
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
    const incomplete = reports.filter(r => r.status === 'incomplete').length;
    const overallStatus: 'valid' | 'invalid' | 'incomplete' = reports.some(r => r.status === 'invalid')
        ? 'invalid'
        : incomplete > 0
            ? 'incomplete'
            : 'valid';

    return {
        status: overallStatus,
        files: reports,
        summary: { files: reports.length, errors, warnings, incomplete },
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
