import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MAX_UNPACKED_FOLD_CHAIN_LENGTH, normalizeMaxUnpackedFoldChainLength } from './unpacked-id';

export type SceneKind = 'scene' | 'prefab';
export type ProjectFormatMode = 'text' | 'json';

export const TEXT_SCENE_EXT = '.tscene';
export const TEXT_PREFAB_EXT = '.tprefab';
const JSON_SCENE_EXTS = ['.scene', '.fire'] as const;
const JSON_PREFAB_EXT = '.prefab';

export const ALL_SCENE_EXTS: readonly string[] = [...JSON_SCENE_EXTS, TEXT_SCENE_EXT];
export const ALL_PREFAB_EXTS: readonly string[] = [JSON_PREFAB_EXT, TEXT_PREFAB_EXT];
export const ALL_VALIDATABLE_EXTS: readonly string[] = [
    ...ALL_SCENE_EXTS,
    ...ALL_PREFAB_EXTS,
    '.mtl',
    '.anim',
];

export const FORMAT_HEADER: Readonly<Record<SceneKind, string>> = {
    scene: 'tscene',
    prefab: 'tprefab',
};

export const TEXT_EXTRAS_KEY = 'tscene';
export const UNRESOLVED_TYPES_KEY = 'tsceneUnresolvedTypes';
export const UNKNOWN_FIELDS_KEY = 'tsceneUnknownFields';
export const CONSUMED_FACTS_KEY = 'tsceneConsumedFacts';

export function isTextSceneFile(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return lower.endsWith(TEXT_SCENE_EXT) || lower.endsWith(TEXT_PREFAB_EXT);
}

export function textSceneKindOf(filePath: string): SceneKind | undefined {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(TEXT_SCENE_EXT)) return 'scene';
    if (lower.endsWith(TEXT_PREFAB_EXT)) return 'prefab';
    return undefined;
}

export function sceneKindOfAny(filePath: string): SceneKind | undefined {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(TEXT_SCENE_EXT) || lower.endsWith('.scene') || lower.endsWith('.fire')) return 'scene';
    if (lower.endsWith(TEXT_PREFAB_EXT) || lower.endsWith(JSON_PREFAB_EXT)) return 'prefab';
    return undefined;
}

export function isValidatableAssetFile(filePath: string): boolean {
    return ALL_VALIDATABLE_EXTS.includes(extname(filePath).toLowerCase());
}

export function extensionForKind(kind: SceneKind, mode: ProjectFormatMode): string {
    if (mode === 'text') {
        return kind === 'scene' ? TEXT_SCENE_EXT : TEXT_PREFAB_EXT;
    }
    return kind === 'scene' ? '.scene' : JSON_PREFAB_EXT;
}

export function toRuntimeSceneUrl(url: string): string {
    return url.replace(/\.tscene$/i, '.scene');
}

export function parseFormatHeader(value: unknown): { kind: SceneKind } | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed === 'tscene') return { kind: 'scene' };
    if (trimmed === 'tprefab') return { kind: 'prefab' };
    return undefined;
}

const FORMAT_CONFIG_PATHS = [
    'settings/cocos.config.json',
    'settings/v2/packages/project.json',
] as const;

interface FormatConfigStamp {
    exists: boolean;
    mtimeMs: number;
    ctimeMs: number;
    size: number;
}

interface ProjectFormatConfig {
    stamps: FormatConfigStamp[];
    explicit: ProjectFormatMode | undefined;
    maxUnpackedFoldChainLength: number;
}

const projectFormatModeCache = new Map<string, ProjectFormatConfig>();

function statFormatConfig(file: string): FormatConfigStamp {
    try {
        const st = statSync(file);
        return { exists: true, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size };
    } catch {
        return { exists: false, mtimeMs: 0, ctimeMs: 0, size: 0 };
    }
}

function sameStamps(a: readonly FormatConfigStamp[], b: readonly FormatConfigStamp[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].exists !== b[i].exists || a[i].mtimeMs !== b[i].mtimeMs || a[i].ctimeMs !== b[i].ctimeMs || a[i].size !== b[i].size) {
            return false;
        }
    }
    return true;
}

export function clearProjectFormatModeCache(projectPath?: string): void {
    if (projectPath === undefined) {
        projectFormatModeCache.clear();
        return;
    }
    projectFormatModeCache.delete(resolve(projectPath));
}

export type ProjectFormatSource =
    | 'settings/cocos.config.json'
    | 'settings/v2/packages/project.json'
    | 'cocos.config.json'
    | 'none';

export type ProjectFormatHealth =
    | 'ok'
    | 'missing'
    | 'corrupt'
    | 'invalid'
    | 'conflict';

export type ProjectFormatDiagnosticCode =
    | 'READ_FAILED'
    | 'INVALID_JSON'
    | 'INVALID_ROOT'
    | 'INVALID_MODE'
    | 'CONFLICTING_MODE'
    | 'LEGACY_ROOT_PENDING';

export interface ProjectFormatDiagnostic {
    code: ProjectFormatDiagnosticCode;
    severity: 'warning' | 'error';
    file: Exclude<ProjectFormatSource, 'none'>;
    field?: 'sceneFormat' | 'project.sceneFormat';
    message: string;
}

export interface ProjectFormatInspection {
    /** Effective runtime mode right now — MUST always equal `resolveFreshProjectFormatMode(projectPath)`. */
    mode: ProjectFormatMode;
    /** Winning valid explicit declaration across the 3 candidates (`null` if none; includes legacy root `cocos.config.json` when neither `settings/*` declares a valid mode). */
    explicitMode: ProjectFormatMode | null;
    /** Candidate file that supplied `explicitMode`, or `'none'`. */
    source: ProjectFormatSource;
    /** Deterministic aggregate health: `corrupt > invalid > conflict > missing > ok`. */
    health: ProjectFormatHealth;
    diagnostics: ProjectFormatDiagnostic[];
}

type ConfigFile = Exclude<ProjectFormatSource, 'none'>;

function stripUtf8Bom(text: string): { text: string; hasBom: boolean } {
    const hasBom = text.startsWith('\uFEFF');
    return { text: hasBom ? text.slice(1) : text, hasBom };
}

function readFormatCandidate(projectPath: string, file: ConfigFile, diagnostics: ProjectFormatDiagnostic[] = []) {
    const modes: { field: 'sceneFormat' | 'project.sceneFormat'; value: ProjectFormatMode }[] = [];
    let limit = MAX_UNPACKED_FOLD_CHAIN_LENGTH;
    let body: string;
    try {
        body = stripUtf8Bom(readFileSync(join(projectPath, file), 'utf8')).text;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        diagnostics.push({ code: 'READ_FAILED', file, severity: 'error', message: 'Cannot read project configuration' });
        return { modes, limit };
    }
    let parsed;
    try {
        parsed = JSON.parse(body);
    } catch {
        diagnostics.push({ code: 'INVALID_JSON', file, severity: 'error', message: 'Invalid JSON configuration' });
        return { modes, limit };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        diagnostics.push({ code: 'INVALID_ROOT', file, severity: 'error', message: 'Expected a configuration object' });
        return { modes, limit };
    }
    limit = normalizeMaxUnpackedFoldChainLength(parsed.tscene?.maxUnpackedFoldChainLength);
    for (const field of ['sceneFormat', 'project.sceneFormat'] as const) {
        const value = field === 'sceneFormat' ? parsed.sceneFormat : parsed.project?.sceneFormat;
        if (value === 'json' || value === 'text') modes.push({ field, value });
        else if (value !== undefined) {
            diagnostics.push({ code: 'INVALID_MODE', file, field, severity: 'error', message: 'Expected text or json' });
        }
    }
    return { modes, limit };
}

/** Inspect all declarations without populating the runtime cache or migrating legacy settings. */
export function inspectProjectFormatConfig(projectPath: string): ProjectFormatInspection {
    const diagnostics: ProjectFormatDiagnostic[] = [];
    let source: ProjectFormatSource = 'none';
    let explicitMode: ProjectFormatMode | null = null;
    for (const file of [...FORMAT_CONFIG_PATHS, 'cocos.config.json'] as const) {
        const candidate = readFormatCandidate(projectPath, file, diagnostics);
        if (!candidate) continue;
        if (file === 'cocos.config.json') {
            diagnostics.push({
                code: 'LEGACY_ROOT_PENDING', file, severity: 'warning',
                message: 'ConfigurationManager will migrate this file to settings/cocos.config.json and profiles/cocos.config.json',
            });
        }
        for (const { field, value } of candidate.modes) {
            if (!explicitMode) {
                explicitMode = value;
                source = file;
            } else if (explicitMode !== value) {
                diagnostics.push({ code: 'CONFLICTING_MODE', file, field, severity: 'warning', message: 'Conflicts with sceneFormat in ' + source });
            }
        }
    }
    const codes = new Set(diagnostics.map(d => d.code));
    const health = codes.has('READ_FAILED') || codes.has('INVALID_JSON') ? 'corrupt'
        : codes.has('INVALID_ROOT') || codes.has('INVALID_MODE') ? 'invalid'
            : codes.has('CONFLICTING_MODE') ? 'conflict' : explicitMode ? 'ok' : 'missing';
    const mode = source === 'cocos.config.json' ? 'json' : explicitMode ?? 'json';
    return { mode, explicitMode, source, health, diagnostics };
}

function readProjectFormatConfig(projectPath: string): ProjectFormatConfig {
    const key = resolve(projectPath);
    const files = FORMAT_CONFIG_PATHS.map((rel) => join(key, rel));
    const stamps = files.map(statFormatConfig);
    const cached = projectFormatModeCache.get(key);
    if (cached && sameStamps(cached.stamps, stamps)) {
        return cached;
    }
    let explicit: ProjectFormatMode | undefined;
    let maxUnpackedFoldChainLength = MAX_UNPACKED_FOLD_CHAIN_LENGTH;
    for (let i = 0; i < files.length; i++) {
        if (!stamps[i].exists) continue;
        const candidate = readFormatCandidate(key, FORMAT_CONFIG_PATHS[i]);
        if (!candidate) continue;
        if (i === 0) maxUnpackedFoldChainLength = candidate.limit;
        explicit = candidate.modes[0]?.value;
        if (explicit) break;
    }
    const config = { stamps, explicit, maxUnpackedFoldChainLength };
    projectFormatModeCache.set(key, config);
    return config;
}

export function readExplicitProjectFormatMode(projectPath: string): ProjectFormatMode | undefined {
    return readProjectFormatConfig(projectPath).explicit;
}

export function resolveProjectMaxUnpackedFoldChainLength(projectPath: string): number {
    return readProjectFormatConfig(projectPath).maxUnpackedFoldChainLength;
}

/**
 * Resolves project format mode with config-first semantics:
 * - Explicit `sceneFormat` config in `settings/cocos.config.json` or `settings/v2/packages/project.json` wins.
 * - Unconfigured projects stay in `json` mode (even if an individual `.tprefab`/`.tscene` is present)
 *   until explicitly migrated.
 */
export function resolveProjectFormatMode(projectPath: string): ProjectFormatMode {
    return readExplicitProjectFormatMode(projectPath) ?? 'json';
}

/** Enforcement and live tool discovery cannot trust equal file timestamps and sizes. */
export function resolveFreshProjectFormatMode(projectPath: string): ProjectFormatMode {
    clearProjectFormatModeCache(projectPath);
    return resolveProjectFormatMode(projectPath);
}

function isScenePathUnderProjectAssets(projectPath: string, filePath?: string, dbUrl?: string): boolean {
    const path = filePath || dbUrl;
    if (!path || !sceneKindOfAny(path)) return false;
    const url = dbUrl?.startsWith('db://') ? dbUrl : path;
    if (url.startsWith('db://')) return url.startsWith('db://assets/');
    if (!projectPath) return false;
    const local = relative(resolve(projectPath, 'assets'), resolve(projectPath, path));
    return !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep);
}

export function isPathAllowedByProjectFormat(
    mode: ProjectFormatMode, projectPath: string, filePath?: string, dbUrl?: string,
): boolean {
    return !isScenePathUnderProjectAssets(projectPath, filePath, dbUrl)
        || isTextSceneFile(filePath || dbUrl!) === (mode === 'text');
}

export function assertProjectFormatAllowsPath(projectPath: string, filePath: string, dbUrl?: string): void {
    if (!isScenePathUnderProjectAssets(projectPath, filePath, dbUrl)) return;
    const mode = resolveFreshProjectFormatMode(projectPath);
    if (isTextSceneFile(filePath) !== (mode === 'text')) {
        throw new Error('[ASSET_FORMAT_MISMATCH] ' + (dbUrl || filePath) + ' is incompatible with sceneFormat=' + mode);
    }
}

export interface FormatCollision {
    directory: string;
    stem: string;
    kind: SceneKind;
    files: string[];
    involvesTextFormat: boolean;
    sameUuid: boolean;
    severity: 'error' | 'warning';
}

function readMetaUuidSilent(filePath: string): string | undefined {
    const metaPath = `${filePath}.meta`;
    if (!existsSync(metaPath)) return undefined;
    try {
        const parsed = JSON.parse(stripUtf8Bom(readFileSync(metaPath, 'utf8')).text) as { uuid?: string };
        return typeof parsed.uuid === 'string' && parsed.uuid.trim() ? parsed.uuid.trim().toLowerCase() : undefined;
    } catch {
        return undefined;
    }
}

export function detectFormatCollisionsInDirectory(directory: string): FormatCollision[] {
    if (!existsSync(directory)) return [];
    let entries;
    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch {
        return [];
    }

    const groups = new Map<string, { kind: SceneKind; stem: string; files: string[] }>();
    for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const kind = sceneKindOfAny(entry.name);
        if (!kind) continue;
        const ext = extname(entry.name);
        const stem = basename(entry.name, ext);
        const key = `${kind}:${stem.toLowerCase()}`;
        const group = groups.get(key) ?? { kind, stem, files: [] };
        group.files.push(join(directory, entry.name));
        groups.set(key, group);
    }

    const collisions: FormatCollision[] = [];
    for (const group of groups.values()) {
        if (group.files.length < 2) continue;
        group.files.sort();
        const involvesTextFormat = group.files.some(file => isTextSceneFile(file));
        const uuids = group.files.map(readMetaUuidSilent).filter((u): u is string => Boolean(u));
        const sameUuid = uuids.length === group.files.length && new Set(uuids).size === 1;
        collisions.push({
            directory,
            stem: group.stem,
            kind: group.kind,
            files: group.files,
            involvesTextFormat,
            sameUuid,
            severity: involvesTextFormat ? 'error' : 'warning',
        });
    }
    return collisions;
}

export function detectProjectFormatCollisions(projectPath: string): FormatCollision[] {
    const assetsDir = join(projectPath, 'assets');
    if (!existsSync(assetsDir)) return [];
    const results: FormatCollision[] = [];
    const stack = [assetsDir];
    while (stack.length > 0) {
        const current = stack.pop()!;
        results.push(...detectFormatCollisionsInDirectory(current));
        let entries;
        try {
            entries = readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) {
                stack.push(join(current, entry.name));
            }
        }
    }
    return results;
}

export function findConflictingSiblings(targetFilePath: string, excludeFilePath?: string): string[] {
    const abs = resolve(targetFilePath);
    const excludeAbs = excludeFilePath ? resolve(excludeFilePath) : undefined;
    const kind = sceneKindOfAny(abs);
    if (!kind) return [];
    const dir = dirname(abs);
    if (!existsSync(dir)) return [];
    const targetStemLower = basename(abs, extname(abs)).toLowerCase();
    const siblingExts = kind === 'scene' ? ALL_SCENE_EXTS : ALL_PREFAB_EXTS;

    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return [];
    }

    const conflicts: string[] = [];
    for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const ext = extname(entry.name).toLowerCase();
        if (!siblingExts.includes(ext)) continue;
        const stemLower = basename(entry.name, extname(entry.name)).toLowerCase();
        if (stemLower !== targetStemLower) continue;
        const full = resolve(dir, entry.name);
        if (excludeAbs && full === excludeAbs) continue;
        if (!excludeAbs && full === abs) continue;
        conflicts.push(full);
    }
    return conflicts.sort();
}

export function findConflictingSibling(targetFilePath: string, excludeFilePath?: string): string | undefined {
    return findConflictingSiblings(targetFilePath, excludeFilePath)[0];
}
