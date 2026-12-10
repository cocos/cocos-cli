import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

export type SceneKind = 'scene' | 'prefab';
export type ProjectFormatMode = 'text' | 'json';

export const TEXT_SCENE_EXT = '.tscene';
export const TEXT_PREFAB_EXT = '.tprefab';
export const LEGACY_SCENE_EXTS = ['.scene', '.fire'] as const;
export const LEGACY_PREFAB_EXT = '.prefab';

export const ALL_SCENE_EXTS: readonly string[] = [...LEGACY_SCENE_EXTS, TEXT_SCENE_EXT];
export const ALL_PREFAB_EXTS: readonly string[] = [LEGACY_PREFAB_EXT, TEXT_PREFAB_EXT];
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

export const FORMAT_VERSION = 1;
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
    if (lower.endsWith(TEXT_PREFAB_EXT) || lower.endsWith(LEGACY_PREFAB_EXT)) return 'prefab';
    return undefined;
}

export function isValidatableAssetFile(filePath: string): boolean {
    return ALL_VALIDATABLE_EXTS.includes(extname(filePath).toLowerCase());
}

export function extensionForKind(kind: SceneKind, mode: ProjectFormatMode): string {
    if (mode === 'text') {
        return kind === 'scene' ? TEXT_SCENE_EXT : TEXT_PREFAB_EXT;
    }
    return kind === 'scene' ? '.scene' : LEGACY_PREFAB_EXT;
}

export function toRuntimeSceneUrl(url: string): string {
    return url.replace(/\.tscene$/i, '.scene');
}

export function parseFormatHeader(value: unknown): { kind: SceneKind; version: number } | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed === 'tscene' || trimmed === 'tscene-v1') return { kind: 'scene', version: 1 };
    if (trimmed === 'tprefab' || trimmed === 'tprefab-v1') return { kind: 'prefab', version: 1 };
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

const projectFormatModeCache = new Map<string, { stamps: FormatConfigStamp[]; explicit: ProjectFormatMode | undefined }>();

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

export function readExplicitProjectFormatMode(projectPath: string): ProjectFormatMode | undefined {
    const key = resolve(projectPath);
    const files = FORMAT_CONFIG_PATHS.map((rel) => join(key, rel));
    const stamps = files.map(statFormatConfig);
    const cached = projectFormatModeCache.get(key);
    if (cached && sameStamps(cached.stamps, stamps)) {
        return cached.explicit;
    }
    let explicit: ProjectFormatMode | undefined;
    for (let i = 0; i < files.length; i++) {
        if (!stamps[i].exists) continue;
        try {
            const parsed = JSON.parse(readFileSync(files[i], 'utf8')) as Record<string, unknown>;
            const direct = parsed.sceneFormat;
            if (direct === 'text' || direct === 'json') {
                explicit = direct;
                break;
            }
            const nested = (parsed.project as Record<string, unknown> | undefined)?.sceneFormat;
            if (nested === 'text' || nested === 'json') {
                explicit = nested;
                break;
            }
        } catch {
            continue;
        }
    }
    projectFormatModeCache.set(key, { stamps, explicit });
    return explicit;
}

/**
 * Resolves project format mode with config-first semantics:
 * - Explicit `sceneFormat` config in `settings/cocos.config.json` or `settings/v2/packages/project.json` wins.
 * - Unconfigured legacy projects stay in `json` mode (even if an individual `.tprefab`/`.tscene` is present)
 *   until explicitly migrated.
 */
export function resolveProjectFormatMode(projectPath: string): ProjectFormatMode {
    return readExplicitProjectFormatMode(projectPath) ?? 'json';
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
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { uuid?: string };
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
