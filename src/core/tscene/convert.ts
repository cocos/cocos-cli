import { createHash, randomUUID, type Hash } from 'node:crypto';
import {
    closeSync,
    Dirent,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    rmdirSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { MetadataView } from '../metadata';
import { acquireProjectConversionAccessSync, ProjectBackendError } from '../project-backend/ownership';
import { editTextYamlAssetScalars } from './asset-paths';
import { backfillAssetUuids } from './backfill';
import { DiagnosticCode } from './codes';
import { splitAssetFragment, type JsonObject, type SceneKind } from './common';
import { DecodeDiagnostic, tsceneToSceneJson } from './decode';
import { ensureFormatDefaults } from './defaults';
import { buildSceneTree } from './document';
import { checkObjectReferences, FieldChecker, SCRIPT_DRIFT_CODES } from './validation/checks';
import { Reporter } from './validation/diagnostic';
import { checkInstanceOverrides } from './validation/overrides';
import { assetNameOf, loadTsceneDocument, metaUuidOf, openTsceneProject, ProjectLookups, TsceneProject } from './document-loader';
import { EncodeError, QuantizeReport, sceneJsonToTscene } from './encode';
import { semanticDifferences } from './equivalence';
import { parseYamlSubset } from './yaml-subset';
import { FORMAT_HEADER, parseFormatHeader, textSceneKindOf, clearProjectFormatModeCache, findConflictingSiblings, isTextSceneFile, TEXT_EXTRAS_KEY, TEXT_PREFAB_EXT, TEXT_SCENE_EXT } from './format-registry';
import type { PrefabLoader } from './prefab-tree';
import { createAssetIndexLookup, ReferenceLookup, ResolvedTarget } from './ref-resolver';

export interface ConvertTarget {
    projectPath: string;
    enginePath: string;
}

export type ConvertFormat = 'text' | 'json';

export type ConvertProgressPhase = 'scanning' | 'preflight' | 'converting' | 'committing' | 'complete';

export interface ConvertProgressEvent {
    phase: ConvertProgressPhase;
    /** Relative path from the project root, with POSIX slashes. */
    relativePath?: string;
    /** Completed items in the current phase, when known. */
    completed?: number;
    total?: number;
    message?: string;
}

export interface ConvertArgs {
    target?: string;
    out?: string;
    to?: ConvertFormat;
    quantize?: boolean;
    inPlace?: boolean;
    /** Only apply the whole-project plan confirmed by the caller. */
    expectedPlanId?: string;
    dryRun?: boolean;
    /** Require a complete plan before writing and preflight retained text assets on project migration. */
    requireComplete?: boolean;
    /** Synchronous notifications. Listener errors do not affect the conversion. */
    onProgress?: (event: ConvertProgressEvent) => void;
}

export interface ConvertedFile {
    from: string;
    to?: string;
    status: 'ok' | 'incomplete' | 'error';
    message?: string;
    unnamedTypes?: string[];
    kept?: number;
    quantize?: QuantizeReport;
}

export interface ProjectFormatConversionRecovery {
    journalPath?: string;
    backupDir?: string;
    writtenFiles?: string[];
}

export interface ProjectConversionSummary {
    /** Scene files scheduled for conversion, including legacy .fire scenes. */
    scenes: number;
    /** Prefab files scheduled for conversion. */
    prefabs: number;
    /** Individual reference occurrences rewritten across project files. */
    references: number;
    /** Distinct files containing rewrites, excluding configuration-only edits. */
    referenceFiles: number;
    /** Distinct asset metadata files whose contents will be edited. */
    metaFiles: number;
    /** Project configuration files scheduled for update. */
    configFiles: number;
    /** Only project configuration needs updating. */
    configOnly: boolean;
}

export interface ConvertResult {
    /** True only when the export or migration was committed to disk. */
    committed: boolean;
    /** True only if a whole-project conversion needed neither asset nor configuration changes. */
    alreadySatisfied?: boolean;
    /** Surviving written or un-restored file paths when an export rollback is incomplete. */
    writtenFiles?: string[];
    /** Surviving recovery paths, when present. */
    backupDir?: string;
    journalPath?: string;
    status: 'ok' | 'incomplete' | 'not-found' | 'error';
    message?: string;
    files: ConvertedFile[];
    text?: string;
    diagnostics: (DecodeDiagnostic & { file: string })[];
    quantize?: QuantizeReport;
    migration?: {
        scope: 'project' | 'partial';
        dryRun: boolean;
        rekeyed: boolean;
        updatedFiles: string[];
        /** Stable identifier for the project conversion scope and inputs. */
        planId?: string;
        summary?: ProjectConversionSummary;
        stalePlan?: boolean;
        expectedPlanId?: string;
        /** Files still on disk after an incomplete rollback, if reported by the migration. */
        writtenFiles?: string[];
    };
}

const SOURCE_MAP: Readonly<Record<string, { kind: SceneKind; format: ConvertFormat; to: string }>> = {
    '.scene': { kind: 'scene', format: 'json', to: TEXT_SCENE_EXT },
    '.fire': { kind: 'scene', format: 'json', to: TEXT_SCENE_EXT },
    '.prefab': { kind: 'prefab', format: 'json', to: TEXT_PREFAB_EXT },
    [TEXT_SCENE_EXT]: { kind: 'scene', format: 'text', to: '.scene' },
    [TEXT_PREFAB_EXT]: { kind: 'prefab', format: 'text', to: '.prefab' },
};

const SKIP_ROOT_DIRS = new Set(['library', 'temp', 'build', 'node_modules', 'local', 'profiles']);
const JSON_REFERENCE_EXTS = new Set(['.json', '.scene', '.fire', '.prefab', '.mtl', '.anim']);
const REFERENCE_TEXT_EXTS = new Set(['.scene', '.fire', '.prefab', TEXT_SCENE_EXT, TEXT_PREFAB_EXT, '.mtl', '.anim']);
const SCENE_CONFIG_FILES = [
    'settings/cocos.config.json',
    'settings/v2/packages/project.json',
    'settings/project.json',
    'build-config.json',
] as const;

function display(projectPath: string, file: string): string {
    // The migration walker follows real paths, while config edits use the caller's project path.
    const base = isPathInside(file, projectPath) ? projectPath : safeRealpath(projectPath);
    return relative(base, file).replace(/\\/g, '/');
}

// Report after each item, including checks that short-circuit with `continue`.
function* trackFiles<T extends string | { file: string }>(
    items: readonly T[], projectPath: string, onProgress: ConvertArgs['onProgress'],
    phase: 'preflight' | 'converting' | 'committing', total = items.length, completed = 0,
): Iterable<T> {
    for (const item of items) {
        yield item;
        onProgress?.({ phase, completed: ++completed, total, relativePath: display(projectPath, typeof item === 'string' ? item : item.file) });
    }
}

const overall = (files: ConvertedFile[]): ConvertResult['status'] =>
    files.some(f => f.status === 'error') ? 'error' : files.some(f => f.status === 'incomplete') ? 'incomplete' : 'ok';

function isPathInside(childPath: string, parentPath: string): boolean {
    const rel = relative(parentPath, childPath);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function safeRealpath(filePath: string): string {
    try {
        return realpathSync.native(filePath);
    } catch {
        return resolve(filePath);
    }
}

function walk(
    directory: string,
    accept: (file: string) => boolean,
    projectPath: string,
    out: string[] = [],
    errors: string[] = [],
): string[] {
    let entries: Dirent[];
    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
        errors.push(`Cannot read directory ${display(projectPath, directory) || '.'}: ${error instanceof Error ? error.message : String(error)}`);
        return out;
    }
    const atRoot = resolve(directory) === resolve(projectPath);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) {
            if (!(atRoot && SKIP_ROOT_DIRS.has(entry.name)) && !entry.name.startsWith('.')) {
                walk(full, accept, projectPath, out, errors);
            }
        } else if (accept(full)) {
            out.push(full);
        }
    }
    return out;
}

function quantizeTotal(files: readonly ConvertedFile[]): QuantizeReport | undefined {
    const reports = files.map(file => file.quantize).filter((r): r is QuantizeReport => !!r);
    if (!reports.length) return undefined;
    return {
        changedFields: reports.reduce((sum, r) => sum + r.changedFields, 0),
        maxAbsoluteError: Math.max(...reports.map(r => r.maxAbsoluteError)),
    };
}

function countKeptUnresolved(objects: readonly JsonObject[], kind: SceneKind): number {
    const rootRef = objects[0]?.[kind === 'scene' ? 'scene' : 'data'] as { __id__: number } | undefined;
    const root = rootRef ? objects[rootRef.__id__] : undefined;
    const extras = root?.__editorExtras__ as JsonObject | undefined;
    const tsceneExtras = extras?.[TEXT_EXTRAS_KEY] as JsonObject | undefined;
    return Array.isArray(tsceneExtras?.unresolved) ? tsceneExtras.unresolved.length : 0;
}

type RewriteUrl = (url: string) => string | undefined;

function createUrlRewriter(renames: readonly [string, string][], mainUrls?: ReadonlySet<string>): RewriteUrl {
    const replacements = new Map(renames);
    return url => {
        const { path, fragment } = splitAssetFragment(url);
        const suffixFrag = fragment !== undefined ? `#${fragment}` : '';
        // Match the longest real filename first. An '@' may belong to the name or start a sub-asset chain.
        for (let end = path.length; end > 0; end = path.lastIndexOf('@', end - 1)) {
            const main = path.slice(0, end);
            const replacement = replacements.get(main);
            if (replacement !== undefined) return replacement + path.slice(end) + suffixFrag;
            if (mainUrls?.has(main)) return;
        }
    };
}

function skipJsonWhitespaceAndComments(text: string, start: number): number {
    let i = start;
    while (i < text.length) {
        const ch = text[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i++;
        } else if (ch === '/' && text[i + 1] === '/') {
            i += 2;
            while (i < text.length && text[i] !== '\n') i++;
        } else if (ch === '/' && text[i + 1] === '*') {
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
            if (i < text.length) i += 2;
        } else {
            break;
        }
    }
    return i;
}

function rewriteJsonStringUrls(text: string, rewrite: RewriteUrl): string {
    let out = '';
    let lastPos = 0;
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '/' && text[i + 1] === '/') {
            i += 2;
            while (i < text.length && text[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
            if (i < text.length) i += 2;
            continue;
        }
        if (ch !== '"') {
            i++;
            continue;
        }
        const tokenStart = i;
        i++;
        while (i < text.length) {
            if (text[i] === '\\') {
                i += 2;
                continue;
            }
            if (text[i] === '"') {
                i++;
                break;
            }
            i++;
        }
        const tokenEnd = i;
        // Skip object property keys (strings followed by ':')
        const nextNonWs = skipJsonWhitespaceAndComments(text, tokenEnd);
        if (text[nextNonWs] === ':') continue;

        const rawToken = text.slice(tokenStart, tokenEnd);
        let decoded: unknown;
        try {
            decoded = JSON.parse(rawToken);
        } catch {
            continue;
        }
        if (typeof decoded !== 'string') continue;
        const rewritten = rewrite(decoded);
        if (rewritten !== undefined && rewritten !== decoded) {
            out += text.slice(lastPos, tokenStart) + JSON.stringify(rewritten);
            lastPos = tokenEnd;
        }
    }
    return lastPos === 0 ? text : out + text.slice(lastPos);
}

function rewriteYamlLineUrls(line: string, rewrite: RewriteUrl): string {
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith('#')) return line;

    const edits: { start: number; end: number; replacement: string }[] = [];
    let flowDepth = 0;

    const tryRewriteValueAt = (pos: number): number => {
        let i = pos;
        while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
        if (i >= line.length || line[i] === '#') return line.length;

        const ch = line[i];
        if (ch === '{' || ch === '[') {
            flowDepth++;
            return scanFlow(i + 1);
        }
        if (ch === '"') {
            const start = i;
            i++;
            while (i < line.length) {
                if (line[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (line[i] === '"') {
                    i++;
                    break;
                }
                i++;
            }
            const raw = line.slice(start, i);
            try {
                const decoded = JSON.parse(raw);
                if (typeof decoded === 'string') {
                    const rewritten = rewrite(decoded);
                    if (rewritten !== undefined && rewritten !== decoded) {
                        edits.push({ start, end: i, replacement: JSON.stringify(rewritten) });
                    }
                }
            } catch {
                // Leave non-JSON-escaped quoted string untouched.
            }
            return i;
        }
        if (ch === '\'') {
            const start = i;
            i++;
            while (i < line.length) {
                if (line[i] === '\'' && line[i + 1] === '\'') {
                    i += 2;
                    continue;
                }
                if (line[i] === '\'') {
                    i++;
                    break;
                }
                i++;
            }
            if (i > start + 1 && line[i - 1] === '\'') {
                const decoded = line.slice(start + 1, i - 1).replace(/''/g, '\'');
                const rewritten = rewrite(decoded);
                if (rewritten !== undefined && rewritten !== decoded) {
                    edits.push({ start, end: i, replacement: `'${rewritten.replace(/'/g, '\'\'')}'` });
                }
            }
            return i;
        }

        // Unquoted YAML scalar: runs to flow delimiter (when inside flow) or inline comment / EOL.
        const start = i;
        while (i < line.length) {
            const c = line[i];
            if (flowDepth > 0 && (c === ',' || c === '}' || c === ']')) break;
            if (c === '#' && i > start && (line[i - 1] === ' ' || line[i - 1] === '\t')) break;
            i++;
        }
        let end = i;
        while (end > start && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
        if (end > start) {
            const scalar = line.slice(start, end);
            const rewritten = rewrite(scalar);
            if (rewritten !== undefined && rewritten !== scalar) {
                edits.push({ start, end, replacement: rewritten });
            }
        }
        return i;
    };

    const scanFlow = (startPos: number): number => {
        let i = startPos;
        while (i < line.length && flowDepth > 0) {
            while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
            if (i >= line.length) break;
            const c = line[i];
            if (c === '}' || c === ']') {
                flowDepth--;
                i++;
                continue;
            }
            if (c === ',') {
                i++;
                continue;
            }
            if (c === '{' || c === '[') {
                flowDepth++;
                i++;
                continue;
            }
            // Check whether the next item in flow is a key ("k": / 'k': / k:) or a value
            if (c === '"') {
                let end = i + 1;
                while (end < line.length) {
                    if (line[end] === '\\') {
                        end += 2;
                        continue;
                    }
                    if (line[end] === '"') {
                        end++;
                        break;
                    }
                    end++;
                }
                let after = end;
                while (after < line.length && (line[after] === ' ' || line[after] === '\t')) after++;
                if (line[after] === ':') {
                    i = tryRewriteValueAt(after + 1);
                } else {
                    i = tryRewriteValueAt(i);
                }
                continue;
            }
            if (c === '\'') {
                let end = i + 1;
                while (end < line.length) {
                    if (line[end] === '\'' && line[end + 1] === '\'') {
                        end += 2;
                        continue;
                    }
                    if (line[end] === '\'') {
                        end++;
                        break;
                    }
                    end++;
                }
                let after = end;
                while (after < line.length && (line[after] === ' ' || line[after] === '\t')) after++;
                if (line[after] === ':') {
                    i = tryRewriteValueAt(after + 1);
                } else {
                    i = tryRewriteValueAt(i);
                }
                continue;
            }
            // Unquoted token in flow: see if a mapping colon precedes delimiter (ignoring '://')
            let colonIdx = -1;
            let j = i;
            while (j < line.length) {
                const cj = line[j];
                if (cj === ',' || cj === '}' || cj === ']' || cj === '{' || cj === '[') break;
                if (cj === ':' && (j + 1 >= line.length || line[j + 1] === ' ' || line[j + 1] === '\t' || line[j + 1] === ',' || line[j + 1] === '}' || line[j + 1] === ']')) {
                    colonIdx = j;
                    break;
                }
                j++;
            }
            if (colonIdx !== -1) {
                i = tryRewriteValueAt(colonIdx + 1);
            } else {
                i = tryRewriteValueAt(i);
            }
        }
        return i;
    };

    const indent = line.length - trimmed.length;
    if (trimmed.startsWith('- ') || trimmed.startsWith('-\t')) {
        tryRewriteValueAt(indent + 2);
    } else {
        // Find block mapping key separator ':' followed by space, tab, or EOL (outside quotes).
        let i = indent;
        let colonPos = -1;
        if (line[i] === '"') {
            i++;
            while (i < line.length) {
                if (line[i] === '\\') { i += 2; continue; }
                if (line[i] === '"') { i++; break; }
                i++;
            }
            if (line[i] === ':' && (i + 1 >= line.length || line[i + 1] === ' ' || line[i + 1] === '\t')) {
                colonPos = i;
            }
        } else if (line[i] === '\'') {
            i++;
            while (i < line.length) {
                if (line[i] === '\'' && line[i + 1] === '\'') { i += 2; continue; }
                if (line[i] === '\'') { i++; break; }
                i++;
            }
            if (line[i] === ':' && (i + 1 >= line.length || line[i + 1] === ' ' || line[i + 1] === '\t')) {
                colonPos = i;
            }
        } else {
            while (i < line.length) {
                if (line[i] === ':' && (i + 1 >= line.length || line[i + 1] === ' ' || line[i + 1] === '\t')) {
                    colonPos = i;
                    break;
                }
                i++;
            }
        }
        if (colonPos !== -1 && colonPos + 1 < line.length) {
            tryRewriteValueAt(colonPos + 1);
        }
    }

    if (!edits.length) return line;
    let out = '';
    let cursor = 0;
    for (const edit of edits) {
        out += line.slice(cursor, edit.start) + edit.replacement;
        cursor = edit.end;
    }
    return out + line.slice(cursor);
}

export function rewriteAssetUrlReferences(
    text: string,
    fileExt: string,
    renames: readonly [oldUrl: string, newUrl: string][],
): string {
    return renames.length ? rewriteFileUrls(text, fileExt, createUrlRewriter(renames)) : text;
}

function rewriteFileUrls(text: string, fileExt: string, rewrite: RewriteUrl | undefined): string {
    if (!rewrite) return text;
    const lowerExt = fileExt.toLowerCase();
    if (JSON_REFERENCE_EXTS.has(lowerExt)) {
        return rewriteJsonStringUrls(text, rewrite);
    }
    if (lowerExt === TEXT_SCENE_EXT || lowerExt === TEXT_PREFAB_EXT) {
        const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
        const body = text.slice(bom.length);
        const edited = editTextYamlAssetScalars(body, occ => {
            if (occ.scheme !== 'db' || body[occ.range.start] === '*') return undefined;
            const next = rewrite(occ.value);
            return next !== undefined && next !== occ.value ? next : undefined;
        });
        if (edited) {
            return edited.edits.length > 0 ? bom + edited.text : text;
        }
        const parts = text.split(/(\r?\n)/);
        let changed = false;
        for (let i = 0; i < parts.length; i += 2) {
            const next = rewriteYamlLineUrls(parts[i], rewrite);
            if (next !== parts[i]) {
                parts[i] = next;
                changed = true;
            }
        }
        return changed ? parts.join('') : text;
    }
    return text;
}

export function migratedReferenceLookup(lookups: ProjectLookups, renames: [oldUrl: string, newUrl: string][]): ReferenceLookup {
    return migrationPaths(lookups, renames).references;
}

function migrationPaths(lookups: ProjectLookups, renames: [string, string][]) {
    const base = createAssetIndexLookup(lookups.assets);
    const mainUrls = new Set<string>();
    for (const entry of lookups.assets.all()) {
        if (!entry.mainUrl && entry.url.includes('@')) mainUrls.add(entry.url);
    }
    const toNew = createUrlRewriter(renames, mainUrls);
    const toOld = createUrlRewriter(renames.map(([from, to]) => [to, from]), mainUrls);
    const renamed = (target: ResolvedTarget): ResolvedTarget => {
        const mainUrl = toNew(target.mainUrl);
        if (mainUrl === undefined) return target;
        return { ...target, mainUrl, pathUrl: mainUrl + target.pathUrl.slice(target.mainUrl.length) };
    };
    const references: ReferenceLookup = {
        resolvePath(url) {
            if (toNew(url) !== undefined) {
                return { status: 'missing', mainUrl: null, candidates: [] };
            }
            const old = toOld(url);
            const res = base.resolvePath(old ?? url);
            return res.status === 'found' || res.status === 'case-mismatch' ? { ...res, target: renamed(res.target) } : res;
        },
        resolveUuid(uuid) {
            const res = base.resolveUuid(uuid);
            return res.status === 'found' ? { ...res, target: renamed(res.target) } : res;
        },
    };
    return { toNew, toOld, references };
}

interface TextFileEdit {
    file: string;
    existed: boolean;
    before: string;
    after: string;
    /** Present only for project configuration edits, including reference-only rewrites. */
    sceneFormatChanged?: boolean;
}

function createProjectPlan(projectPath: string, args: ConvertArgs) {
    const sources: string[] = [];
    const rewrites = new Map<string, { count: number; hash: Hash }>();
    let scenes = 0;
    return {
        source(file: string, kind: SceneKind, uuid: string, text: string, rekey: boolean) {
            if (kind === 'scene') scenes++;
            sources.push(JSON.stringify([display(projectPath, file), uuid, rekey, createHash('sha256').update(text).digest('hex')]));
        },
        // Count actual substitutions only. Resolution, verification and configuration sync also
        // call the URL lookup, but do not represent additional edits to project files.
        track(file: string, rewrite: RewriteUrl): RewriteUrl {
            return url => {
                const next = rewrite(url);
                if (next !== undefined && next !== url) {
                    let row = rewrites.get(file);
                    if (!row) {
                        row = { count: 0, hash: createHash('sha256') };
                        rewrites.set(file, row);
                    }
                    row.count++;
                    row.hash.update(JSON.stringify([url, next]));
                }
                return next;
            };
        },
        finish(edits: TextFileEdit[], stagedMetas: Iterable<TextFileEdit> = []) {
            // Include edits that move with a converted source. Generated aliases can vary between runs.
            const metas = Array.from(stagedMetas, edit => JSON.stringify([
                display(projectPath, edit.file), createHash('sha256').update(edit.before).digest('hex'),
            ])).sort();
            const configs = edits.filter(e => e.sceneFormatChanged !== undefined)
                .map(e => JSON.stringify([display(projectPath, e.file), e.sceneFormatChanged])).sort();
            const references = [...rewrites].map(([file, row]) =>
                JSON.stringify([display(projectPath, file), row.count, row.hash.digest('hex')])).sort();
            const summary: ProjectConversionSummary = {
                scenes, prefabs: sources.length - scenes,
                references: [...rewrites.values()].reduce((total, row) => total + row.count, 0),
                referenceFiles: rewrites.size, metaFiles: metas.length, configFiles: configs.length,
                configOnly: !sources.length && !rewrites.size && !metas.length && configs.length > 0,
            };
            const planId = createHash('sha256').update(JSON.stringify({
                to: args.to ?? 'text', quantize: Boolean(args.quantize), sources: sources.sort(), references, configs, metas,
            })).digest('hex');
            return { planId, summary };
        },
    };
}

function staleProjectPlan(args: ConvertArgs, result: ConvertResult): ConvertResult | undefined {
    const { migration } = result;
    if (args.dryRun || args.expectedPlanId === undefined || migration?.scope !== 'project'
        || args.expectedPlanId === migration.planId) return;
    return {
        ...result, status: 'error', committed: false,
        message: 'STALE_CONVERSION_PLAN: Project conversion scope changed since preview; please review and confirm again.',
        migration: { ...migration, rekeyed: false, stalePlan: true, expectedPlanId: args.expectedPlanId },
    };
}

function planConfigAndAssetRewrites(
    projectPath: string,
    rewrite: ((file: string) => RewriteUrl) | undefined,
    excludedFiles: Set<string>,
    targetProjectFormat?: ConvertFormat,
): { edits: TextFileEdit[]; errors: string[] } {
    const edits: TextFileEdit[] = [];
    const errors: string[] = [];
    const canonicalConfigRel = 'settings/cocos.config.json';
    const v2ProjectConfigRel = 'settings/v2/packages/project.json';
    let hasExplicitModeDeclaration = false;

    for (const rel of SCENE_CONFIG_FILES) {
        const file = join(projectPath, rel);
        if (!existsSync(file)) continue;
        let before: string;
        try {
            before = readFileSync(file, 'utf8');
        } catch (error) {
            errors.push(`Cannot read config ${rel}: ${error instanceof Error ? error.message : String(error)}`);
            continue;
        }
        const bom = before.startsWith('\uFEFF') ? '\uFEFF' : '';
        let after = rewriteFileUrls(before.slice(bom.length), extname(file), rewrite?.(file));
        let configChanged = false;
        if (targetProjectFormat && (rel === canonicalConfigRel || rel === v2ProjectConfigRel)) {
            let parsed: unknown;
            try {
                parsed = JSON.parse(after);
            } catch (error) {
                errors.push(`Cannot parse ${rel} to update sceneFormat: ${error instanceof Error ? error.message : String(error)}`);
                continue;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                errors.push(`Cannot update sceneFormat in ${rel}: top-level JSON value must be an object`);
                continue;
            }
            const record = parsed as Record<string, unknown>;
            const nested = record.project && typeof record.project === 'object' && !Array.isArray(record.project)
                ? (record.project as Record<string, unknown>)
                : undefined;
            const hasDirect = record.sceneFormat === 'text' || record.sceneFormat === 'json';
            const hasNested = nested !== undefined && (nested.sceneFormat === 'text' || nested.sceneFormat === 'json');
            if (hasDirect || hasNested) hasExplicitModeDeclaration = true;

            if (rel === canonicalConfigRel) {
                if (record.sceneFormat !== targetProjectFormat) {
                    record.sceneFormat = targetProjectFormat;
                    configChanged = true;
                }
                if (hasNested && nested!.sceneFormat !== targetProjectFormat) {
                    nested!.sceneFormat = targetProjectFormat;
                    configChanged = true;
                }
                hasExplicitModeDeclaration = true;
            } else {
                // Only update v2/packages/project.json if it already explicitly declares sceneFormat.
                if (hasDirect && record.sceneFormat !== targetProjectFormat) {
                    record.sceneFormat = targetProjectFormat;
                    configChanged = true;
                }
                if (hasNested && nested!.sceneFormat !== targetProjectFormat) {
                    nested!.sceneFormat = targetProjectFormat;
                    configChanged = true;
                }
            }
            if (configChanged) {
                after = `${JSON.stringify(record, null, 2)}\n`;
            }
        }
        after = bom + after;
        if (after !== before) edits.push({ file, existed: true, before, after, sceneFormatChanged: configChanged });
    }

    // If whole-project conversion requested a mode and neither config declared one, create canonical settings/cocos.config.json.
    if (targetProjectFormat && !hasExplicitModeDeclaration && !errors.length) {
        const canonicalFile = join(projectPath, canonicalConfigRel);
        if (!existsSync(canonicalFile)) {
            edits.push({
                file: canonicalFile,
                sceneFormatChanged: true,
                existed: false,
                before: '',
                after: `${JSON.stringify({ sceneFormat: targetProjectFormat }, null, 2)}\n`,
            });
        }
    }

    if (rewrite) {
        const walkErrors: string[] = [];
        const assetFiles = walk(
            join(projectPath, 'assets'),
            file => REFERENCE_TEXT_EXTS.has(extname(file).toLowerCase()) && !excludedFiles.has(resolve(file)),
            projectPath,
            [],
            walkErrors,
        );
        errors.push(...walkErrors);
        for (const file of assetFiles) {
            let before: string;
            try {
                before = readFileSync(file, 'utf8');
            } catch (error) {
                errors.push(`Cannot read ${display(projectPath, file)}: ${error instanceof Error ? error.message : String(error)}`);
                continue;
            }
            const after = rewriteFileUrls(before, extname(file), rewrite(file));
            if (after !== before) edits.push({ file, existed: true, before, after });
        }
    }
    return { edits, errors };
}

const JOURNAL_PREFIX = 'tscene-convert-journal-';
const BACKUP_PREFIX = 'tscene-convert-backup-';

/** Inspect surviving migration artifacts without claiming a request or replaying the journal. */
export function inspectConversionRecovery(projectPath: string): ProjectFormatConversionRecovery | null {
    return scanConversionRecovery(projectPath)?.recovery ?? null;
}

function survivingDestinations(projectPath: string, plan: { to: string }[]): string[] {
    const assets = safeRealpath(resolve(projectPath, 'assets'));
    const files: string[] = [];
    for (const entry of plan) {
        if (typeof entry?.to !== 'string') continue;
        const file = resolve(projectPath, entry.to);
        const normalizedFile = join(safeRealpath(dirname(file)), basename(file));
        if (!isPathInside(normalizedFile, assets)) continue;
        if (existsSync(file)) files.push(file);
        if (existsSync(file + '.meta')) files.push(file + '.meta');
    }
    return files;
}

function scanConversionRecovery(projectPath: string) {
    const tempDir = resolve(projectPath, 'temp');
    let entries: Dirent[];
    try {
        entries = readdirSync(tempDir, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    const journals: string[] = [];
    const backups = new Set(entries.filter(e => e.isDirectory() && e.name.startsWith(BACKUP_PREFIX))
        .map(e => join(tempDir, e.name)).sort());
    const recovery: ProjectFormatConversionRecovery = {};
    const candidates = entries.filter(e => e.name.startsWith(JOURNAL_PREFIX) && e.name.endsWith('.json'))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of candidates) {
        const path = join(tempDir, entry.name);
        const runId = basename(entry.name, '.json').slice(JOURNAL_PREFIX.length);
        const paired = join(tempDir, BACKUP_PREFIX + runId);
        let journal;
        try {
            if (entry.isFile()) journal = JSON.parse(readFileSync(path, 'utf8'));
        } catch {
            // A truncated or unreadable journal is itself sufficient to block startup.
        }
        if (journal?.status === 'committed') {
            // Only the matching run's backup is safe to ignore, regardless of the recorded paths.
            backups.delete(paired);
            continue;
        }
        journals.push(path);
        if (recovery.journalPath) continue;
        recovery.journalPath = path;
        if (backups.has(paired)) recovery.backupDir = paired;
        const written = new Set<string>();
        if (Array.isArray(journal?.writtenFiles)) {
            for (const file of journal.writtenFiles) if (typeof file === 'string' && file) written.add(file);
        }
        // Pending journals list destinations before writing them. Only report survivors.
        if (Array.isArray(journal?.plan)) {
            for (const file of survivingDestinations(projectPath, journal.plan)) written.add(file);
        }
        if (written.size) recovery.writtenFiles = [...written];
    }
    if (!journals.length && !backups.size) return null;
    if (!recovery.backupDir && backups.size) recovery.backupDir = backups.values().next().value;
    return { recovery, paths: [...journals, ...backups] };
}

function takeConversionLock(projectPath: string): { release(): void } | string {
    const lock = join(projectPath, 'temp', 'tscene-convert.lock');
    let createdTemp: string | undefined;
    try {
        createdTemp = mkdirSync(dirname(lock), { recursive: true });
    } catch (error) {
        return 'Cannot create conversion lock directory: ' + String(error);
    }
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    for (let attempt = 0; attempt < 3; attempt++) {
        let handle: number | undefined;
        try {
            handle = openSync(lock, 'wx');
            writeFileSync(handle, token, 'utf8');
            closeSync(handle);
            handle = undefined;
            return {
                release: () => {
                    try {
                        if (readFileSync(lock, 'utf8') === token) {
                            rmSync(lock, { force: true });
                        }
                    } catch {
                        // Lock already removed or unreadable.
                    }
                    if (createdTemp) {
                        try { rmdirSync(dirname(lock)); } catch { /* Never remove a non-empty temp directory. */ }
                    }
                },
            };
        } catch (error) {
            if (handle !== undefined) {
                try { closeSync(handle); } catch { /* ignore */ }
                try {
                    if (!existsSync(lock) || readFileSync(lock, 'utf8') === token || readFileSync(lock, 'utf8') === '') {
                        rmSync(lock, { force: true });
                    }
                } catch { /* ignore */ }
            }
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return `Cannot take conversion lock: ${String(error)}`;
            let existing: string;
            try {
                existing = readFileSync(lock, 'utf8').trim();
            } catch (readErr) {
                if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') continue;
                return `Cannot inspect conversion lock: ${String(readErr)}`;
            }
            const pid = Number(existing.split(':')[0]);
            if (Number.isInteger(pid) && pid > 0) {
                if (pid === process.pid) {
                    return `Another conversion in this process (${pid}) is already running on this project`;
                }
                let alive = false;
                try {
                    process.kill(pid, 0);
                    alive = true;
                } catch (probe) {
                    alive = (probe as NodeJS.ErrnoException).code === 'EPERM';
                }
                if (alive) return `Another conversion (process ${pid}) is running on this project`;
            }
            // Atomically claim stale lock via rename so we never unlink a fresh lock created by a racing contender.
            const claimed = `${lock}.stale-${process.pid}-${Date.now()}-${attempt}`;
            try {
                renameSync(lock, claimed);
                rmSync(claimed, { force: true });
            } catch (claimErr) {
                if ((claimErr as NodeJS.ErrnoException).code !== 'ENOENT') {
                    return `Cannot reclaim stale conversion lock: ${String(claimErr)}`;
                }
            }
        }
    }
    return 'Cannot take conversion lock';
}

function writeFileExclusively(filePath: string, content: string, onOpened: () => void): void {
    const fd = openSync(filePath, 'wx');
    onOpened();
    try {
        writeFileSync(fd, content, 'utf8');
    } finally {
        closeSync(fd);
    }
}

function writeEditAtomicallyTracked(edit: TextFileEdit, onOpened: () => void): void {
    if (!edit.existed) {
        mkdirSync(dirname(edit.file), { recursive: true });
    }
    const fd = openSync(edit.file, edit.existed ? 'w' : 'wx');
    onOpened();
    try {
        writeFileSync(fd, edit.after, 'utf8');
    } finally {
        closeSync(fd);
    }
}

function findMissingScriptMetaDiagnostics(objects: readonly JsonObject[], metadata: MetadataView): DecodeDiagnostic[] {
    const seen = new Set<string>();
    const diagnostics: DecodeDiagnostic[] = [];
    for (const obj of objects) {
        const cid = typeof obj.__type__ === 'string' ? obj.__type__ : undefined;
        if (!cid || cid.startsWith('cc.') || seen.has(cid)) continue;
        seen.add(cid);
        const found = metadata.getClass({ cid });
        if (found.status === 'ok' && found.value.missingMetaScript) {
            diagnostics.push({
                code: DiagnosticCode.PENDING_IMPORT,
                severity: 'error',
                message: `Component "${found.value.name || cid}" (${found.value.missingMetaScript}) has no .meta UUID yet; import the project or create its .meta before converting to JSON to avoid runtime Error 3817`,
                offset: null,
            });
        }
    }
    return diagnostics;
}

function createStageAliasCallback(
    lookups: ProjectLookups,
    stagedMetaEdits: Map<string, TextFileEdit>,
    enableStaging: boolean,
): (uuid: string) => string | undefined {
    return (uuid: string): string | undefined => {
        const found = lookups.assets.lookup(uuid);
        if (found.status !== 'found') return undefined;
        const existing = lookups.assets.canonicalAliasFor(found.entry);
        if (existing) return existing;
        if (!enableStaging) return undefined;
        const staged = lookups.assets.stageAlias(found.entry);
        if (!staged) return undefined;
        const key = resolve(staged.metaFile);
        const prior = stagedMetaEdits.get(key);
        if (!prior) {
            stagedMetaEdits.set(key, {
                file: key,
                existed: true,
                before: staged.previousText,
                after: staged.nextText,
            });
        } else {
            prior.after = staged.nextText;
        }
        return staged.aliasRef;
    };
}

function verifySceneText(
    context: TsceneProject,
    file: string,
    kind: SceneKind,
    sceneUuid: string | undefined,
    text: string,
    options: {
        prefabLoader?: PrefabLoader;
        references?: ReferenceLookup;
        assetUuid?: ProjectLookups['assetUuid'];
        rekeyed?: boolean;
        tolerance?: number;
    },
): { message: string; diagnostics: DecodeDiagnostic[] } | undefined {
    const { lookups, maxUnpackedFoldChainLength } = context;
    const prefabLoader = options.prefabLoader ?? context.prefabLoader;
    const out = tsceneToSceneJson(text, {
        kind, maxUnpackedFoldChainLength, sceneUuid, assetName: assetNameOf(file),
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
    });
    if (!out.ok) return { message: 'The converted file does not compile', diagnostics: out.diagnostics };
    backfillAssetUuids(out.objects, options.references ?? lookups, { mode: 'compile' });
    // Compare against the source on disk, before backfill or quantization changed it.
    const differences = semanticDifferences(JSON.parse(readFileSync(file, 'utf8')), out.objects, {
        prefabLoader: [context.prefabLoader, prefabLoader],
        userField: lookups.userFieldInfo,
        rekeyed: options.rekeyed,
        assetUuid: options.assetUuid ?? (url => url.startsWith('asset://') ? lookups.resolveAlias(url) : lookups.assetUuid(url)),
        limit: 3,
        tolerance: options.tolerance,
    });
    if (differences.length) return { message: `Converted file differs semantically: ${differences.join('; ')}`, diagnostics: [] };
}

interface FileConversion {
    text?: string;
    file: Omit<ConvertedFile, 'from' | 'to'>;
    diagnostics: DecodeDiagnostic[];
}

function convertTextToJson(
    context: TsceneProject,
    file: string,
    sceneUuid: string | undefined,
    migration?: { rewrite: (value: unknown) => unknown; references: ReferenceLookup },
    rawText = readFileSync(file, 'utf8'),
): FileConversion {
    const loaded = loadTsceneDocument(file, rawText, context, { sceneUuid, unresolved: 'keep', tolerantOverrides: true });
    if (!loaded.ok) return { file: { status: 'error', message: 'The file does not compile' }, diagnostics: loaded.diagnostics };

    // Check the authored fields while source ranges and the original asset names still match.
    const { document } = loaded;
    const compiled = document.tscene!;
    const { lookups } = context;
    const reporter = new Reporter(file, document, buildSceneTree(document));
    const checker = new FieldChecker(reporter, lookups.metadata, lookups.assets, { userScriptDriftSeverity: 'warning' });
    checkObjectReferences(reporter);
    checker.checkAll(new Set(compiled.unresolvedTypes));
    checkInstanceOverrides(reporter, context.prefabLoader, checker, { targets: false });
    const diagnostics: DecodeDiagnostic[] = compiled.diagnostics.map(item =>
        item.code === DiagnosticCode.FILE_ID_DUPLICATE || item.code === DiagnosticCode.FIELD_UNKNOWN
            ? { ...item, severity: 'error' } : item,
    );
    for (const { code, message, offset, severity, candidates } of reporter.diagnostics) {
        if (severity === 'error' || (severity === 'warning' && SCRIPT_DRIFT_CODES.has(code))) {
            diagnostics.push({ code, message, offset, severity, ...(candidates ? { candidates } : {}) });
        }
    }

    const objects = migration ? migration.rewrite(document.objects) as JsonObject[] : [...document.objects];
    const backfilled = backfillAssetUuids(objects, migration?.references ?? lookups, { mode: 'author-json', offsetSource: rawText });
    diagnostics.push(...backfilled.diagnostics, ...findMissingScriptMetaDiagnostics(objects, lookups.metadata));
    const error = diagnostics.find(d => d.severity === 'error');
    if (error || !backfilled.ok) return {
        file: { status: 'error', message: backfilled.message ?? error?.message ?? 'Cannot resolve asset references to persistent UUIDs' },
        diagnostics,
    };
    const kept = countKeptUnresolved(objects, document.kind);
    const incomplete = kept > 0 || compiled.unresolvedTypes.length > 0 || hasTolerantOverrideWarnings(diagnostics);
    return {
        text: `${JSON.stringify(objects, null, 2)}\n`,
        file: {
            status: incomplete ? 'incomplete' : 'ok',
            ...(kept ? { kept } : {}),
            ...(compiled.unresolvedTypes.length ? { unnamedTypes: [...compiled.unresolvedTypes] } : {}),
        },
        diagnostics,
    };
}

function convertSingleToTextOrJson(
    context: TsceneProject,
    file: string,
    quantize: boolean,
    assetAlias: (uuid: string) => string | undefined,
): FileConversion {
    const source = SOURCE_MAP[extname(file).toLowerCase()];
    const sceneUuid = metaUuidOf(file);
    const { lookups, prefabLoader } = context;
    try {
        if (source.format === 'json') {
            const objects = JSON.parse(readFileSync(file, 'utf8')) as JsonObject[];
            backfillAssetUuids(objects, lookups, { mode: 'compile' });
            const result = sceneJsonToTscene(objects, {
                kind: source.kind,
                sceneUuid,
                assetUrl: lookups.assetUrl,
                assetUuid: lookups.assetUuid,
                assetAlias,
                typeName: lookups.typeName,
                userField: lookups.userFieldInfo,
                layers: lookups.layers,
                prefabLoader,
                quantize,
            });
            const diagnostics = result.issues.map(issue => ({
                code: issue.code,
                severity: 'warning' as const,
                message: issue.message,
                offset: null,
            }));
            const failure = verifySceneText(context, file, source.kind, sceneUuid, result.text, {
                tolerance: result.quantize?.maxAbsoluteError || undefined,
            });
            if (failure) return {
                file: { status: 'error', message: failure.message },
                diagnostics: [...diagnostics, ...failure.diagnostics],
            };
            const droppedRecords = hasDroppedInstanceRecords(result.issues);
            return {
                text: result.text,
                file: {
                    status: result.unnamedTypes.length || droppedRecords ? 'incomplete' : 'ok',
                    ...(result.unnamedTypes.length ? { unnamedTypes: result.unnamedTypes } : {}),
                    ...(result.quantize ? { quantize: result.quantize } : {}),
                },
                diagnostics,
            };
        }

        return convertTextToJson(context, file, sceneUuid);
    } catch (error) {
        return {
            file: { status: 'error', message: error instanceof EncodeError || error instanceof SyntaxError ? error.message : String(error) },
            diagnostics: [],
        };
    }
}

export function convertAssets(target: ConvertTarget, args: ConvertArgs): ConvertResult {
    const { onProgress } = args;
    if (!onProgress) return runConversion(target, args);
    const warn = (error: unknown) => console.warn('[TScene] Conversion progress listener failed:', error);
    const report = (event: ConvertProgressEvent) => {
        try {
            const response: unknown = onProgress(event);
            if (response instanceof Promise) void response.catch(warn);
        } catch (error) {
            warn(error);
        }
    };
    report({ phase: 'scanning' });
    try {
        return runConversion(target, { ...args, onProgress: report });
    } finally {
        report({ phase: 'complete' });
    }
}

function runConversion(target: ConvertTarget, args: ConvertArgs): ConvertResult {
    if (args.expectedPlanId !== undefined) {
        const wholeProject = !args.target
            || safeRealpath(resolve(target.projectPath, args.target)) === safeRealpath(resolve(target.projectPath, 'assets'));
        if (!args.inPlace || !wholeProject) {
            return {
                committed: false, status: 'error', files: [], diagnostics: [],
                message: 'expectedPlanId is only supported for whole-project in-place conversions',
            };
        }
    }
    if (args.inPlace && args.out) {
        return { committed: false, status: 'error', message: '--out and --in-place are mutually exclusive', files: [], diagnostics: [] };
    }
    try {
        ensureFormatDefaults({ projectPath: target.projectPath, enginePath: target.enginePath });
    } catch (error) {
        return { committed: false, status: 'error', message: error instanceof Error ? error.message : String(error), files: [], diagnostics: [] };
    }
    if (args.inPlace) {
        return convertInPlace(target, args);
    }
    if (!args.target) {
        return { committed: false, status: 'error', message: 'A file or directory to convert is required (or pass --in-place)', files: [], diagnostics: [] };
    }
    const targetPath = isAbsolute(args.target) ? args.target : resolve(target.projectPath, args.target);
    if (!existsSync(targetPath)) {
        return { committed: false, status: 'not-found', message: `No such file or directory: ${args.target}`, files: [], diagnostics: [] };
    }
    const isDir = statSync(targetPath).isDirectory();
    const wanted = (file: string) => {
        const source = SOURCE_MAP[extname(file).toLowerCase()];
        return !!source && (!args.to || source.format !== args.to);
    };
    if (!isDir && !SOURCE_MAP[extname(targetPath).toLowerCase()]) {
        return { committed: false, status: 'error', message: `Not a scene or prefab file: ${args.target}`, files: [], diagnostics: [] };
    }
    if (!isDir && args.to && SOURCE_MAP[extname(targetPath).toLowerCase()].format === args.to) {
        return { committed: false, status: 'error', message: `${args.target} is already in ${args.to} format`, files: [], diagnostics: [] };
    }
    if (isDir && !args.out) {
        return { committed: false, status: 'error', message: 'Converting a directory requires --out <directory> or --in-place', files: [], diagnostics: [] };
    }

    const walkErrors: string[] = [];
    const sources = isDir ? walk(targetPath, wanted, target.projectPath, [], walkErrors) : [targetPath];
    if (walkErrors.length) {
        return { committed: false, status: 'error', message: walkErrors.join('; '), files: [], diagnostics: [] };
    }

    // Precompute export destinations and reject duplicate targets or input aliasing before encoding/writing.
    const plannedExports: { file: string; destination?: string }[] = [];
    if (args.out) {
        const outPath = resolve(args.out);
        const outIsDir = isDir || (existsSync(outPath) && statSync(outPath).isDirectory());
        const inputSet = new Set(sources.map(f => safeRealpath(f)));
        const seenDestinations = new Map<string, string>();
        for (const file of trackFiles(sources, target.projectPath, args.onProgress, 'preflight')) {
            const destination = isDir
                ? resolve(join(outPath, relative(targetPath, file)).replace(/\.[^.\\/]+$/, SOURCE_MAP[extname(file).toLowerCase()].to))
                : outIsDir
                    ? resolve(join(outPath, basename(file).replace(/\.[^.]+$/, SOURCE_MAP[extname(file).toLowerCase()].to)))
                    : outPath;
            const canonDest = safeRealpath(destination);
            const destKey = join(dirname(canonDest), basename(canonDest).toLowerCase());
            if (inputSet.has(canonDest) || inputSet.has(resolve(destination))) {
                return {
                    committed: false, status: 'error',
                    message: `Export destination ${destination} aliases an input source file; use --in-place or a separate --out directory`,
                    files: [],
                    diagnostics: [],
                };
            }
            const prev = seenDestinations.get(destKey);
            if (prev) {
                return {
                    committed: false, status: 'error',
                    message: `Multiple inputs (${display(target.projectPath, prev)}, ${display(target.projectPath, file)}) map to the same output destination ${destination}`,
                    files: [],
                    diagnostics: [],
                };
            }
            seenDestinations.set(destKey, file);
            plannedExports.push({ file, destination });
        }
    } else {
        for (const file of sources) plannedExports.push({ file });
    }

    const context = openTsceneProject({ ...target, useCache: !args.dryRun && !args.requireComplete });
    const files: ConvertedFile[] = [];
    const diagnostics: ConvertResult['diagnostics'] = [];
    const stagedMetaEdits = new Map<string, TextFileEdit>();
    const pendingWrites: { destination: string; text: string }[] = [];
    let text: string | undefined;
    const stageAliases = Boolean(args.out);
    const assetAlias = createStageAliasCallback(context.lookups, stagedMetaEdits, stageAliases);

    for (const { file, destination } of trackFiles(plannedExports, target.projectPath, args.onProgress, 'converting')) {
        const converted = convertSingleToTextOrJson(context, file, !!args.quantize, assetAlias);
        const from = display(target.projectPath, file);
        diagnostics.push(...converted.diagnostics.map(d => ({ ...d, file: from })));
        if (converted.text === undefined) {
            files.push({ from, ...converted.file });
            continue;
        }
        if (!destination) {
            text = converted.text;
            files.push({ from, ...converted.file });
            continue;
        }
        pendingWrites.push({ destination, text: converted.text });
        files.push({ from, to: destination, ...converted.file });
    }

    const status = overall(files);
    // A failed prefab expansion leaves a placeholder, not an exportable instance.
    const placeholder = diagnostics.some(item => item.code === DiagnosticCode.PREFAB_UNEXPANDED);
    const committed = status !== 'error' && !placeholder && !(args.requireComplete && status === 'incomplete')
        && !args.dryRun && pendingWrites.length > 0;
    if (committed) {
        args.onProgress?.({ phase: 'committing' });
        const appliedMetaEdits: TextFileEdit[] = [];
        const appliedOutputs: Array<{ file: string; before: Buffer | undefined }> = [];
        const createdDirs: string[] = [];
        try {
            for (const item of pendingWrites) {
                const missing: string[] = [];
                for (let dir = dirname(item.destination); !existsSync(dir) && dir !== dirname(dir); dir = dirname(dir)) {
                    missing.push(dir);
                }
                for (const dir of missing.reverse()) {
                    if (mkdirSync(dir, { recursive: true })) createdDirs.push(dir);
                }
                const before = existsSync(item.destination) && statSync(item.destination).isFile()
                    ? readFileSync(item.destination) : undefined;
                writeFileSync(item.destination, item.text, 'utf8');
                appliedOutputs.push({ file: item.destination, before });
            }
            for (const edit of stagedMetaEdits.values()) {
                writeEditAtomicallyTracked(edit, () => appliedMetaEdits.push(edit));
            }
        } catch (error) {
            const surviving = new Set<string>();
            for (const edit of appliedMetaEdits.reverse()) {
                try { writeFileSync(edit.file, edit.before, 'utf8'); } catch { surviving.add(edit.file); }
            }
            for (const { file, before } of appliedOutputs.reverse()) {
                try {
                    if (before !== undefined) {
                        writeFileSync(file, before);
                    } else {
                        rmSync(file, { force: true });
                        if (existsSync(file)) surviving.add(file);
                    }
                } catch {
                    surviving.add(file);
                }
            }
            for (const dir of createdDirs.reverse()) {
                try { rmdirSync(dir); } catch { /* Keep non-empty directories. */ }
            }
            return {
                committed: false, status: 'error',
                message: `Export failed${surviving.size ? ' (incomplete rollback)' : ''}: ${error instanceof Error ? error.message : String(error)}`,
                files,
                diagnostics,
                ...(surviving.size ? { writtenFiles: [...surviving] } : {}),
            };
        }
    }

    const quantize = args.quantize ? quantizeTotal(files) ?? { changedFields: 0, maxAbsoluteError: 0 } : undefined;
    return { committed, status, files, diagnostics, ...(quantize ? { quantize } : {}), ...(text !== undefined ? { text } : {}) };
}

function convertInPlace(target: ConvertTarget, args: ConvertArgs): ConvertResult {
    const { projectPath } = target;
    try {
        if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
            return {
                committed: false, status: 'not-found',
                message: `Project directory does not exist: ${projectPath}`,
                files: [],
                diagnostics: [],
            };
        }
        const assetsDir = resolve(projectPath, 'assets');
        if (!existsSync(assetsDir) || !statSync(assetsDir).isDirectory()) {
            return {
                committed: false, status: 'not-found',
                message: 'Project assets directory does not exist',
                files: [],
                diagnostics: [],
            };
        }
    } catch (error) {
        return {
            committed: false, status: 'not-found',
            message: `Cannot access project directory ${projectPath}: ${error instanceof Error ? error.message : String(error)}`,
            files: [],
            diagnostics: [],
        };
    }
    let access: ReturnType<typeof acquireProjectConversionAccessSync> | undefined;
    let lock: ReturnType<typeof takeConversionLock> | undefined;
    try {
        if (args.dryRun) return conversionRecoveryError(projectPath) ?? runInPlaceConversion(target, args);
        access = acquireProjectConversionAccessSync(projectPath);
        lock = takeConversionLock(projectPath);
        if (typeof lock === 'string') {
            return { committed: false, status: 'error', message: lock, files: [], diagnostics: [] };
        }
        // Synchronous work can keep the timer from running. Renew between files as well.
        const { refresh } = access;
        return conversionRecoveryError(projectPath) ?? runInPlaceConversion(target, {
            ...args,
            onProgress(event) {
                refresh();
                args.onProgress?.(event);
                // A blocking host callback may itself outlast the marker lease.
                refresh();
            },
        });
    } catch (error) {
        let message = error instanceof Error ? error.message : String(error);
        if (error instanceof ProjectBackendError) {
            // Retain the synchronous SDK's PROJECT_BUSY diagnostic for existing clients.
            message = `Project is busy (PROJECT_BUSY): ${message}`;
            if (error.code === 'PROJECT_CONVERTING') message = `${error.code}: ${message}`;
        }
        return { committed: false, status: 'error', message, files: [], diagnostics: [] };
    } finally {
        clearProjectFormatModeCache();
        if (typeof lock !== 'string') lock?.release();
        access?.release();
    }
}

export function conversionRecoveryError(projectPath: string): ConvertResult | undefined {
    const scan = scanConversionRecovery(projectPath);
    if (!scan) return;
    return {
        committed: false, status: 'error', files: [], diagnostics: [], ...scan.recovery,
        message: `CONVERSION_RECOVERY_REQUIRED: Unresolved conversion journal or backup found (${scan.paths.join(', ')}). Recover the interrupted migration before opening the project.`,
    };
}

function validateRetainedTextAssets(projectPath: string, retained: Iterable<string>): ConvertResult | undefined {
    const files: ConvertedFile[] = [];
    const diagnostics: ConvertResult['diagnostics'] = [];
    for (const path of retained) {
        const file = display(projectPath, path);
        const fail = (message: string, offset: number | null, code: DiagnosticCode = DiagnosticCode.STRUCTURE) => {
            files.push({ from: file, status: 'error', message });
            diagnostics.push({ file, code, severity: 'error', message, offset });
        };
        try {
            const parsed = parseYamlSubset(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
            if (!parsed.ok) {
                const [error] = parsed.errors;
                fail(error.message, error.offset, error.code);
                continue;
            }
            const doc = parsed.value;
            if (doc.kind !== 'map') {
                fail('The document must be a mapping', doc.range.start);
                continue;
            }
            const kind = textSceneKindOf(path)!;
            const first = doc.entries[0];
            if (first?.key !== 'format' || first.value.kind !== 'scalar' || parseFormatHeader(first.value.value)?.kind !== kind) {
                fail('The first key must be format: ' + FORMAT_HEADER[kind], first?.keyRange.start ?? 0, DiagnosticCode.FORMAT_HEADER_INVALID);
                continue;
            }
            const bad = doc.entries.find(e => e.key === 'version' && (e.value.kind !== 'scalar' || e.value.value !== 1));
            if (bad) fail('Unsupported format version (expected version: 1)', bad.value.range.start, DiagnosticCode.FORMAT_HEADER_INVALID);
        } catch (error) {
            fail(String(error), null);
        }
    }
    if (files.length) return { committed: false, status: 'error', message: 'Invalid retained text assets', files, diagnostics };
}

function runInPlaceConversion(target: ConvertTarget, args: ConvertArgs): ConvertResult {
    const { projectPath } = target;
    const assetsDir = resolve(projectPath, 'assets');
    if (!existsSync(assetsDir)) {
        return { committed: false, status: 'not-found', message: 'Project assets directory does not exist', files: [], diagnostics: [] };
    }
    const targetFormat: ConvertFormat = args.to ?? 'text';
    const rawTarget = args.target ? (isAbsolute(args.target) ? args.target : resolve(projectPath, args.target)) : assetsDir;
    if (!existsSync(rawTarget)) {
        return { committed: false, status: 'not-found', message: `No such file or directory: ${args.target ?? 'assets'}`, files: [], diagnostics: [] };
    }
    const realAssetsDir = safeRealpath(assetsDir);
    const realTarget = safeRealpath(rawTarget);
    if (!isPathInside(realTarget, realAssetsDir)) {
        return {
            committed: false, status: 'error',
            message: `In-place conversion target must be inside assets/: ${args.target ?? rawTarget}`,
            files: [],
            diagnostics: [],
        };
    }

    const isDir = statSync(realTarget).isDirectory();
    if (!isDir && !SOURCE_MAP[extname(realTarget).toLowerCase()]) {
        return { committed: false, status: 'error', message: `Not a scene or prefab file: ${args.target}`, files: [], diagnostics: [] };
    }
    const isWholeProject = isDir && realTarget === realAssetsDir;
    const projectPlan = isWholeProject ? createProjectPlan(projectPath, args) : undefined;
    const requireComplete = args.requireComplete || (isWholeProject && args.expectedPlanId !== undefined);
    const wantForwardRekey = isWholeProject && targetFormat === 'text';
    const quantize = isWholeProject && targetFormat === 'text' && Boolean(args.quantize);

    // Both SDK entry points and the CLI commit here. Reuse the plan's exact URL lookup,
    // including real filenames containing '@'. Personal profiles are outside the migration.
    const syncCommittedConversion = (result: ConvertResult, rewriteUrl?: RewriteUrl): ConvertResult => {
        if (!result.committed) return result;
        const updatedFiles = result.migration?.updatedFiles ?? [];
        const mode = isWholeProject && (
            updatedFiles.includes('settings/cocos.config.json')
            || updatedFiles.includes('settings/v2/packages/project.json')
        ) ? targetFormat : undefined;
        if (mode || rewriteUrl) {
            let configurationManager: (typeof import('../configuration'))['configurationManager'] | undefined;
            try {
                ({ configurationManager } = require('../configuration') as typeof import('../configuration'));
            } catch {
                // Standalone conversion can run without the configuration service.
            }
            if (configurationManager) {
                try {
                    configurationManager.syncProjectSceneFormat(projectPath, mode, rewriteUrl);
                } catch (err) {
                    console.warn('[TScene] Failed to synchronize committed conversion with Configuration:', err);
                }
            }
        }
        return result;
    };

    const walkErrors: string[] = [];
    const wanted = (file: string) => {
        const source = SOURCE_MAP[extname(file).toLowerCase()];
        return !!source && source.format !== targetFormat;
    };
    const sources = isDir ? walk(realTarget, wanted, projectPath, [], walkErrors) : wanted(realTarget) ? [realTarget] : [];
    if (walkErrors.length) {
        return { committed: false, status: 'error', message: walkErrors.join('; '), files: [], diagnostics: [] };
    }

    // Check if pre-existing text assets already exist outside `sources` so we don't rekey prefabs they may reference.
    let hasPreexistingTextAssets = false;
    let retainedCount = 0;
    if (wantForwardRekey) {
        const sourceSet = new Set(sources.map(f => safeRealpath(f)));
        const existingTextErrors: string[] = [];
        const existingText = walk(
            realAssetsDir,
            file => isTextSceneFile(file) && !sourceSet.has(safeRealpath(file)),
            projectPath,
            [],
            existingTextErrors,
        );
        if (existingTextErrors.length) {
            return { committed: false, status: 'error', message: existingTextErrors.join('; '), files: [], diagnostics: [] };
        }
        if (requireComplete) {
            retainedCount = existingText.length;
            const retained = trackFiles(existingText, projectPath, args.onProgress, 'preflight', retainedCount + sources.length);
            const invalid = validateRetainedTextAssets(safeRealpath(projectPath), retained);
            if (invalid) return invalid;
        }
        hasPreexistingTextAssets = existingText.length > 0;
    }

    if (!sources.length) {
        if (projectPlan) {
            const configPlan = planConfigAndAssetRewrites(projectPath, undefined, new Set(), targetFormat);
            if (configPlan.errors.length) {
                return { committed: false, status: 'error', message: `Nothing was changed: ${configPlan.errors.join('; ')}`, files: [], diagnostics: [] };
            }
            const migration = {
                scope: 'project' as const,
                dryRun: Boolean(args.dryRun),
                rekeyed: false,
                updatedFiles: configPlan.edits.map(e => display(projectPath, e.file)),
                ...projectPlan.finish(configPlan.edits),
            };
            const result: ConvertResult = { committed: false, status: 'ok', files: [], diagnostics: [], migration };
            const stale = staleProjectPlan(args, result);
            if (stale) return stale;
            if (!configPlan.edits.length) {
                return { ...result, alreadySatisfied: true, message: `No files needed conversion to ${targetFormat}` };
            }
            result.alreadySatisfied = false;
            result.message = 'Updated project scene format configuration' + (args.dryRun ? ' (dry-run)' : '');
            if (args.dryRun) return result;
            return syncCommittedConversion(commitMigration(projectPath, result, configPlan.edits, [], args.onProgress));
        }
        return {
            committed: false, status: 'ok',
            message: `No files needed conversion to ${targetFormat}`,
            files: [],
            diagnostics: [],
            migration: { scope: 'partial', dryRun: Boolean(args.dryRun), rekeyed: false, updatedFiles: [] },
        };
    }

    const context = openTsceneProject({ ...target, useCache: !args.dryRun && !requireComplete });
    const { lookups, prefabLoader, maxUnpackedFoldChainLength } = context;

    const plan = sources.map(file => {
        const ext = extname(file).toLowerCase();
        const source = SOURCE_MAP[ext];
        const uuid = metaUuidOf(file);
        const oldUrl = uuid ? lookups.assetUrl(uuid) : undefined;
        const to = file.replace(/\.[^.\\/]+$/, source.to);
        const newUrl = oldUrl ? oldUrl.replace(/\.[^./]+$/, source.to) : undefined;
        return { file, to, source, uuid, oldUrl, newUrl };
    });

    const files: ConvertedFile[] = [];
    const diagnostics: ConvertResult['diagnostics'] = [];
    const plannedDestKeys = new Map<string, string>();

    for (const entry of trackFiles(plan, projectPath, args.onProgress, 'preflight', retainedCount + plan.length, retainedCount)) {
        const conflicts = findConflictingSiblings(entry.to, entry.file);
        if (conflicts.length > 0) {
            files.push({
                from: display(projectPath, entry.file),
                status: 'error',
                message: `Conflicting format sibling ${display(projectPath, conflicts[0])} already exists`,
            });
            continue;
        }
        if (existsSync(entry.to) || existsSync(`${entry.to}.meta`)) {
            files.push({
                from: display(projectPath, entry.file),
                status: 'error',
                message: `${display(projectPath, entry.to)} already exists`,
            });
            continue;
        }
        if (!entry.uuid || !entry.oldUrl || !entry.newUrl) {
            files.push({
                from: display(projectPath, entry.file),
                status: 'error',
                message: 'The file has no .meta UUID in the asset index',
            });
            continue;
        }
        // Verify indexed URL points to the exact canonical file being migrated (blocks copied-UUID mismatches).
        const expectedDiskPath = safeRealpath(resolve(projectPath, entry.oldUrl.replace(/^db:\/\//, '')));
        if (expectedDiskPath !== safeRealpath(entry.file)) {
            files.push({
                from: display(projectPath, entry.file),
                status: 'error',
                message: `UUID ${entry.uuid} is indexed at ${entry.oldUrl}, which does not match source file ${display(projectPath, entry.file)}`,
            });
            continue;
        }
        const destKey = `${dirname(resolve(entry.to))}:${entry.source.kind}:${basename(entry.to, extname(entry.to)).toLowerCase()}`;
        const prevSource = plannedDestKeys.get(destKey);
        if (prevSource) {
            files.push({
                from: display(projectPath, entry.file),
                status: 'error',
                message: `Destination ${display(projectPath, entry.to)} collides with ${display(projectPath, prevSource)}`,
            });
            continue;
        }
        plannedDestKeys.set(destKey, entry.file);
    }
    if (files.length) return { committed: false, status: 'error', message: 'Nothing was changed', files, diagnostics };

    const renames: [string, string][] = plan.map(entry => [entry.oldUrl!, entry.newUrl!]);
    const { toNew, toOld, references: migratedLookups } = migrationPaths(lookups, renames);

    const byUuid = new Map(plan.map(entry => [entry.uuid!, entry]));
    const newUrls = new Map(plan.map(entry => [entry.newUrl!, entry.uuid!]));
    const assetUrl = (uuid: string) => byUuid.get(uuid)?.newUrl ?? lookups.assetUrl(uuid);
    const assetUuid = (url: string) => {
        if (toNew(url) !== undefined) return undefined;
        const exact = newUrls.get(url);
        if (exact !== undefined) return exact;
        const old = toOld(url);
        return lookups.assetUuid(old ?? url);
    };
    const resolveToSourceKey = (key: string): string => {
        const direct = newUrls.get(key);
        if (direct !== undefined) return direct;
        const old = toOld(key);
        return old ?? key;
    };
    const sourceLoader: PrefabLoader = Object.assign(
        (key: string) => prefabLoader(resolveToSourceKey(key)),
        { identify: (key: string) => newUrls.get(key) ?? prefabLoader.identify?.(resolveToSourceKey(key)) },
    );

    const rewriteMigratedPaths = (value: unknown, rewrite: RewriteUrl): unknown => {
        if (Array.isArray(value)) return value.map(item => rewriteMigratedPaths(item, rewrite));
        if (value && typeof value === 'object') {
            const obj = value as Record<string, unknown>;
            const out: Record<string, unknown> = {};
            for (const key of Object.keys(obj)) {
                if (key === '__path__' && typeof obj[key] === 'string') {
                    const rewritten = rewrite(obj[key] as string);
                    out[key] = rewritten ?? obj[key];
                } else {
                    out[key] = rewriteMigratedPaths(obj[key], rewrite);
                }
            }
            return out;
        }
        return value;
    };

    const stagedMetaEdits = new Map<string, TextFileEdit>();
    // Stage aliases in memory even during dryRun for exact preview/apply parity.
    const migrateAssetAlias = createStageAliasCallback(lookups, stagedMetaEdits, true);

    const rekeyForEntry = (kind: SceneKind): boolean => wantForwardRekey && (kind !== 'prefab' || !hasPreexistingTextAssets);
    const anyRekeyed = plan.some(entry => rekeyForEntry(entry.source.kind));

    const texts = new Map<string, string>();
    for (const entry of trackFiles(plan, projectPath, args.onProgress, 'converting')) {
        try {
            const rawText = readFileSync(entry.file, 'utf8');
            projectPlan?.source(entry.file, entry.source.kind, entry.uuid!, rawText, rekeyForEntry(entry.source.kind));
            const rewrite = projectPlan?.track(entry.file, toNew) ?? toNew;
            if (targetFormat === 'text') {
                const objects = rewriteMigratedPaths(JSON.parse(rawText), rewrite) as JsonObject[];
                backfillAssetUuids(objects, migratedLookups, { mode: 'compile' });
                const result = sceneJsonToTscene(objects, {
                    kind: entry.source.kind,
                    sceneUuid: entry.uuid,
                    assetUrl,
                    assetUuid,
                    assetAlias: migrateAssetAlias,
                    typeName: lookups.typeName,
                    userField: lookups.userFieldInfo,
                    layers: lookups.layers,
                    prefabLoader: sourceLoader,
                    rekey: rekeyForEntry(entry.source.kind),
                    quantize,
                });
                texts.set(entry.uuid!, result.text);
                diagnostics.push(...result.issues.map(issue => ({
                    code: issue.code,
                    severity: 'warning' as const,
                    message: issue.message,
                    offset: null,
                    file: display(projectPath, entry.file),
                })));
                const droppedRecords = hasDroppedInstanceRecords(result.issues);
                files.push({
                    from: display(projectPath, entry.file),
                    to: display(projectPath, entry.to),
                    status: result.unnamedTypes.length || droppedRecords ? 'incomplete' : 'ok',
                    ...(result.unnamedTypes.length ? { unnamedTypes: result.unnamedTypes } : {}),
                    ...(result.quantize ? { quantize: result.quantize } : {}),
                });
            } else {
                const converted = convertTextToJson({ ...context, prefabLoader: sourceLoader }, entry.file, entry.uuid!, {
                    rewrite: value => rewriteMigratedPaths(value, rewrite), references: migratedLookups,
                }, rawText);
                const from = display(projectPath, entry.file);
                diagnostics.push(...converted.diagnostics.map(d => ({ ...d, file: from })));
                if (converted.text === undefined) {
                    files.push({ from, ...converted.file });
                    continue;
                }
                texts.set(entry.uuid!, converted.text);
                files.push({ from, to: display(projectPath, entry.to), ...converted.file });
            }
        } catch (error) {
            files.push({
                from: display(projectPath, entry.file),
                status: 'error',
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }

    // Round-trip verification for text conversion before touching any files on disk.
    const quantizeReport = quantize ? quantizeTotal(files) ?? { changedFields: 0, maxAbsoluteError: 0 } : undefined;
    if (targetFormat === 'text') {
        const compiled = new Map<string, JsonObject[] | undefined>();
        const resolveMigratedKeyToUuid = (key: string): string | undefined => {
            if (key.startsWith('asset://')) return lookups.resolveAlias(key);
            if (key.startsWith('db://')) return assetUuid(key);
            return key;
        };
        const migratedLoader: PrefabLoader = Object.assign(
            (key: string) => {
                const uuid = resolveMigratedKeyToUuid(key);
                if (!uuid || !texts.has(uuid)) return prefabLoader(resolveToSourceKey(key));
                if (!compiled.has(uuid)) {
                    compiled.set(uuid, undefined);
                    const entry = byUuid.get(uuid)!;
                    const out = tsceneToSceneJson(texts.get(uuid)!, {
                        kind: 'prefab',
                        maxUnpackedFoldChainLength,
                        sceneUuid: uuid,
                        assetName: assetNameOf(entry.file),
                        typeCid: lookups.typeCid,
                        typeCidCandidates: lookups.typeCidCandidates,
                        typeName: lookups.typeName,
                        fieldClass: lookups.fieldClass,
                        fieldIsPrimitive: lookups.fieldIsPrimitive,
                        userField: lookups.resolveUserField,
                        assetClass: lookups.assetClass,
                        resolveAlias: lookups.resolveAlias,
                        layers: lookups.layers,
                        prefabLoader: migratedLoader,
                        unresolved: 'keep',
                        tolerantOverrides: true,
                    });
                    if (out.ok) backfillAssetUuids(out.objects, migratedLookups, { mode: 'compile' });
                    compiled.set(uuid, out.ok ? out.objects : undefined);
                }
                return compiled.get(uuid);
            },
            {
                identify: (key: string) => {
                    if (key.startsWith('asset://')) return lookups.resolveAlias(key);
                    if (key.startsWith('db://')) return assetUuid(key);
                    return key;
                },
            },
        );
        const compareUuid = (url: string) =>
            url.startsWith('asset://') ? lookups.resolveAlias(url) : assetUuid(url);
        const tolerance = quantizeReport?.maxAbsoluteError || undefined;
        for (const [index, entry] of plan.entries()) {
            const row = files[index];
            if (row.status === 'error') continue;
            const failure = verifySceneText(context, entry.file, entry.source.kind, entry.uuid, texts.get(entry.uuid!)!, {
                prefabLoader: migratedLoader,
                references: migratedLookups,
                rekeyed: rekeyForEntry(entry.source.kind),
                assetUuid: compareUuid,
                tolerance,
            });
            if (failure) {
                Object.assign(row, { status: 'error', message: failure.message });
                diagnostics.push(...failure.diagnostics.map(d => ({ ...d, file: row.to! })));
            }
        }
    }

    const status = overall(files);
    const excluded = new Set(plan.map(entry => resolve(entry.file)));
    const rewritePlan = planConfigAndAssetRewrites(
        projectPath, file => projectPlan?.track(file, toNew) ?? toNew, excluded, isWholeProject ? targetFormat : undefined,
    );
    const edits = rewritePlan.edits;
    const migratedMetaMap = new Map(plan.map(entry => [safeRealpath(`${entry.file}.meta`), resolve(`${entry.to}.meta`)]));
    const stagedMetaByRealpath = new Map<string, TextFileEdit>();
    const updatedFiles = edits.map(e => display(projectPath, e.file));
    for (const [metaFile, edit] of stagedMetaEdits) {
        const realMeta = safeRealpath(metaFile);
        stagedMetaByRealpath.set(realMeta, edit);
        const movedTo = migratedMetaMap.get(realMeta);
        if (movedTo) {
            updatedFiles.push(display(projectPath, movedTo));
        } else {
            edits.push(edit);
            updatedFiles.push(display(projectPath, edit.file));
        }
    }

    const migration = {
        scope: isWholeProject ? 'project' as const : 'partial' as const,
        dryRun: Boolean(args.dryRun),
        rekeyed: anyRekeyed,
        ...projectPlan?.finish(edits, stagedMetaByRealpath.values()),
        updatedFiles,
    };
    const result = { committed: false, status, files, diagnostics, migration, ...(quantizeReport ? { quantize: quantizeReport } : {}) };
    if (rewritePlan.errors.length > 0) {
        return { ...result, status: 'error', message: `Nothing was changed: ${rewritePlan.errors.join('; ')}` };
    }
    const stale = staleProjectPlan(args, result);
    if (stale) return stale;
    // Never replace text sources with partial JSON that kept edits only in editor extras.
    if (status === 'error' || (status === 'incomplete' && (requireComplete || targetFormat === 'json'))) {
        return { ...result, message: 'Nothing was changed' };
    }
    if (args.dryRun) return result;
    const committed = commitMigration(projectPath, result, edits, plan, args.onProgress, texts, stagedMetaByRealpath);
    return syncCommittedConversion(committed, toNew);
}

function commitMigration(
    projectPath: string,
    result: ConvertResult,
    edits: TextFileEdit[],
    plan: { file: string; to: string; uuid?: string | null }[],
    onProgress: ConvertArgs['onProgress'],
    texts = new Map<string, string>(),
    stagedMetaByRealpath = new Map<string, TextFileEdit>(),
): ConvertResult {
    const { diagnostics } = result;
    const runId = `${process.pid}-${randomUUID()}`;
    const journalPath = resolve(projectPath, 'temp', `${JOURNAL_PREFIX}${runId}.json`);
    const backup = resolve(projectPath, 'temp', `${BACKUP_PREFIX}${runId}`);
    const journal = {
        version: 1,
        status: 'pending',
        backupDir: plan.length ? backup : undefined,
        plan: plan.map(p => ({ from: p.file, to: p.to })),
        edits: edits.map(e => ({ file: e.file, existed: e.existed, before: e.before })),
    };
    const replaceJournal = (update: { status: 'committed' } | { writtenFiles: string[] }) => {
        const temporary = journalPath + '.tmp';
        try {
            writeFileSync(temporary, JSON.stringify({ ...journal, ...update }, null, 2), { flag: 'wx' });
            renameSync(temporary, journalPath);
        } catch (error) {
            try { rmSync(temporary, { force: true }); } catch { /* Preserve the original error. */ }
            throw error;
        }
    };
    const cleanup = () => {
        const options = { recursive: true, force: true, maxRetries: 4, retryDelay: 25 };
        // Keep the journal if backup removal fails so the next startup can identify its status.
        if (plan.length) rmSync(backup, options);
        rmSync(journalPath, options);
    };
    const recovery = () => ({
        ...(plan.length && existsSync(backup) ? { backupDir: backup } : {}),
        ...(existsSync(journalPath) ? { journalPath } : {}),
    });
    const writtenSources: string[] = [];
    const movedMetas: [oldMeta: string, newMeta: string][] = [];
    const appliedEdits: TextFileEdit[] = [];
    const setAsideSources: [oldFile: string, aside: string][] = [];

    const total = plan.length + edits.length;
    onProgress?.({ phase: 'committing', completed: 0, total });
    try {
        mkdirSync(dirname(journalPath), { recursive: true });
        writeFileSync(journalPath, JSON.stringify(journal, null, 2), 'utf8');
        for (const entry of trackFiles(plan, projectPath, onProgress, 'committing', total)) {
            writeFileExclusively(entry.to, texts.get(entry.uuid!)!, () => writtenSources.push(entry.to));
        }
        for (const entry of plan) {
            const oldMeta = resolve(`${entry.file}.meta`);
            const newMeta = resolve(`${entry.to}.meta`);
            const staged = stagedMetaByRealpath.get(safeRealpath(oldMeta));
            renameSync(oldMeta, newMeta);
            movedMetas.push([oldMeta, newMeta]);
            if (staged) writeFileSync(newMeta, staged.after, 'utf8');
        }
        for (const edit of trackFiles(edits, projectPath, onProgress, 'committing', total, plan.length)) {
            writeEditAtomicallyTracked(edit, () => appliedEdits.push(edit));
        }
        if (plan.length) mkdirSync(backup, { recursive: true });
        for (const entry of plan) {
            const aside = join(backup, String(setAsideSources.length));
            renameSync(entry.file, aside);
            setAsideSources.push([entry.file, aside]);
        }
    } catch (error) {
        const rollbackFailures: string[] = [];
        const unrestoredEdits: string[] = [];
        for (const [oldFile, aside] of [...setAsideSources].reverse()) {
            try {
                renameSync(aside, oldFile);
            } catch (rbErr) {
                rollbackFailures.push(`restore source ${display(projectPath, oldFile)} from ${aside}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
            }
        }
        for (const edit of [...appliedEdits].reverse()) {
            try {
                if (edit.existed) writeFileSync(edit.file, edit.before, 'utf8');
                else rmSync(edit.file, { force: true });
            } catch (rbErr) {
                unrestoredEdits.push(edit.file);
                rollbackFailures.push(`restore ${display(projectPath, edit.file)}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
            }
        }
        for (const [oldMeta, newMeta] of [...movedMetas].reverse()) {
            try {
                const staged = stagedMetaByRealpath.get(oldMeta);
                renameSync(newMeta, oldMeta);
                if (staged) writeFileSync(oldMeta, staged.before, 'utf8');
            } catch (rbErr) {
                if (existsSync(oldMeta)) unrestoredEdits.push(oldMeta);
                rollbackFailures.push(`restore meta ${display(projectPath, oldMeta)}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
            }
        }
        for (const file of [...writtenSources].reverse()) {
            try {
                rmSync(file, { force: true });
            } catch (rbErr) {
                rollbackFailures.push(`remove ${display(projectPath, file)}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
            }
        }

        if (rollbackFailures.length === 0) {
            try { cleanup(); } catch { /* Report any surviving artifacts below. */ }
            return { ...result, ...recovery(), status: 'error', message: 'Nothing was changed: ' + String(error) };
        }
        const writtenFiles = [...new Set([...unrestoredEdits, ...survivingDestinations(projectPath, journal.plan)])];
        let artifacts: ProjectFormatConversionRecovery | undefined;
        try {
            replaceJournal({ writtenFiles });
            artifacts = scanConversionRecovery(projectPath)?.recovery;
        } catch (journalError) {
            rollbackFailures.push(`update recovery journal: ${String(journalError)}`);
        }
        return {
            ...result, ...(artifacts ?? { ...recovery(), writtenFiles }), status: 'error',
            message: 'Conversion failed and rollback was incomplete: ' + String(error) + '; rollback errors: ' + rollbackFailures.join('; '),
        };
    }

    // Post-commit cleanup: never fail an already-committed migration if temp cleanup throws.
    try {
        replaceJournal({ status: 'committed' });
        cleanup();
    } catch (cleanupErr) {
        diagnostics.push({
            code: DiagnosticCode.STRUCTURE,
            severity: 'warning',
            message: `Migration succeeded, but temporary cleanup failed (${backup} / ${journalPath}): ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
            offset: null,
            file: display(projectPath, journalPath),
        });
    }
    return { ...result, committed: true, ...recovery() };
}

function hasDroppedInstanceRecords(issues: readonly { code: DiagnosticCode; message: string }[]): boolean {
    return issues.some(issue => issue.code === DiagnosticCode.OVERRIDE_TARGET_MISSING);
}

function hasTolerantOverrideWarnings(diagnostics: readonly { code: string }[]): boolean {
    return diagnostics.some(item =>
        item.code === DiagnosticCode.OVERRIDE_TARGET_MISSING
        || item.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT
        || item.code === DiagnosticCode.REF_BROKEN
        || item.code === DiagnosticCode.MOUNT_CONFLICT
        || item.code === DiagnosticCode.PARENT_BLOCK_MISSING,
    );
}
