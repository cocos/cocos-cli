import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Valid `.meta` alias grammar:
 * - Matches `/^[A-Za-z_][A-Za-z0-9_./-]{0,127}$/`
 * - No `..`, no leading/trailing `/`, no consecutive `//`, no `@`, `#`, `:`, whitespace
 * - Not a YAML 1.2 Core literal (`true`, `false`, `null`, `~`), case-insensitively.
 */
const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_./-]{0,127}$/;
const YAML_CORE_LITERAL = /^(?:true|false|null|~)$/i;
const SCRIPT_EXT_RE = /\.(?:[cm]?ts|[cm]?js|tsx|jsx|d\.ts)$/i;

export function isValidAlias(alias: string): boolean {
    if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias)) return false;
    if (alias.includes('..') || alias.endsWith('/') || alias.includes('//')) return false;
    if (YAML_CORE_LITERAL.test(alias)) return false;
    return true;
}

export function aliasInvalidReason(raw: unknown): string {
    if (typeof raw !== 'string') return `expected a string, got ${typeof raw}`;
    if (raw.length === 0) return 'alias must not be empty';
    if (raw.length > 128) return 'alias exceeds maximum length of 128 characters';
    if (YAML_CORE_LITERAL.test(raw)) return `"${raw}" is a reserved YAML core literal`;
    if (raw.includes('..')) return 'alias must not contain ".."';
    if (raw.startsWith('/') || raw.endsWith('/')) return 'alias must not start or end with "/"';
    if (raw.includes('//')) return 'alias must not contain consecutive "//"';
    if (/[@#:\s]/.test(raw)) return 'alias must not contain "@", "#", ":", or whitespace';
    if (!/^[A-Za-z_]/.test(raw)) return 'alias must start with an ASCII letter or "_"';
    return 'alias must match /^[A-Za-z_][A-Za-z0-9_./-]{0,127}$/';
}

/** Preserve exact spellings for lookup while reserving each case-insensitive group once. */
export function addAliasSpelling(index: Map<string, Set<string>>, alias: string): void {
    const lower = alias.toLowerCase();
    const spellings = index.get(lower);
    if (spellings) spellings.add(alias);
    else index.set(lower, new Set([alias]));
}

export function removeAliasSpelling(index: Map<string, Set<string>>, alias: string): void {
    const lower = alias.toLowerCase();
    const spellings = index.get(lower);
    if (spellings?.delete(alias) && !spellings.size) index.delete(lower);
}

export interface ParsedAliasRef {
    alias: string;
    subSuffix: string;
    hasAt: boolean;
    valid: boolean;
    reason?: string;
}

/**
 * Parse an `asset://<alias>[@<subSuffix>]` string. Splits on the first `@` only
 * so nested sub-asset chains like `asset://hero@a@b` keep `subSuffix = "a@b"`.
 */
export function parseAssetAliasRef(text: string): ParsedAliasRef | undefined {
    if (typeof text !== 'string' || !text.startsWith('asset://')) return undefined;
    const rest = text.slice('asset://'.length);
    const at = rest.indexOf('@');
    const alias = at === -1 ? rest : rest.slice(0, at);
    const subSuffix = at === -1 ? '' : rest.slice(at + 1);
    const valid = isValidAlias(alias);
    return {
        alias,
        subSuffix,
        hasAt: at !== -1,
        valid,
        ...(valid ? {} : { reason: aliasInvalidReason(alias) }),
    };
}

/**
 * Read the raw alias declaration from a root `.meta` JSON object.
 * Prefers `meta.userData.alias`, falling back to top-level `meta.alias` for hand-edited files.
 */
export function readRawMetaAlias(meta: unknown): { present: boolean; value: unknown } {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { present: false, value: undefined };
    const record = meta as Record<string, unknown>;
    const ud = record.userData && typeof record.userData === 'object' && !Array.isArray(record.userData)
        ? (record.userData as Record<string, unknown>)
        : undefined;
    if (ud && Object.prototype.hasOwnProperty.call(ud, 'alias') && ud.alias !== undefined) {
        return { present: true, value: ud.alias };
    }
    if (Object.prototype.hasOwnProperty.call(record, 'alias') && record.alias !== undefined) {
        return { present: true, value: record.alias };
    }
    return { present: false, value: undefined };
}

/** Read a validated alias string from a root `.meta` JSON object (`userData.alias ?? alias`). */
export function readMetaAlias(meta: unknown): string | undefined {
    const raw = readRawMetaAlias(meta);
    return raw.present && typeof raw.value === 'string' && isValidAlias(raw.value) ? raw.value : undefined;
}

/**
 * Produce updated `.meta` JSON text with ONLY `userData.alias` merged, preserving existing
 * JSON keys, indentation, line endings (LF/CRLF), and trailing newline.
 */
export function formatMetaWithAlias(rawText: string, alias: string): string {
    const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
    const trailingNewline = rawText.endsWith('\n');
    const indent = /\r?\n([ \t]+)"/.exec(rawText)?.[1] ?? '  ';
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid .meta JSON object');
    }
    const existingUserData = parsed.userData;
    const userData: Record<string, unknown> = existingUserData && typeof existingUserData === 'object' && !Array.isArray(existingUserData)
        ? { ...(existingUserData as Record<string, unknown>) }
        : {};
    userData.alias = alias;
    parsed.userData = userData;
    let out = JSON.stringify(parsed, null, indent);
    if (eol !== '\n') out = out.replace(/\n/g, eol);
    if (trailingNewline) out += eol;
    return out;
}

/** Atomically merge `userData.alias` into a `.meta` file on disk via temp file + rename. */
export function writeMetaAlias(metaFile: string, alias: string): { previousText: string; nextText: string } {
    const previousText = readFileSync(metaFile, 'utf8');
    const nextText = formatMetaWithAlias(previousText, alias);
    if (nextText === previousText) return { previousText, nextText };
    const tmp = join(dirname(metaFile), `.meta-alias-${process.pid}-${randomUUID()}.tmp`);
    try {
        writeFileSync(tmp, nextText, 'utf8');
        renameSync(tmp, metaFile);
    } catch (error) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
        throw error;
    }
    return { previousText, nextText };
}

/** Eligible collision population: file assets only under `db://assets/`, excluding directories and scripts. */
export function isEligibleAliasAsset(entry: { database: string; url: string; mainUrl?: string; importer: string }): boolean {
    if (entry.database !== 'assets' || entry.mainUrl !== undefined) return false;
    if (!entry.url.startsWith('db://assets/')) return false;
    if (entry.importer === 'directory' || entry.importer === 'typescript' || entry.importer === 'javascript') return false;
    if (SCRIPT_EXT_RE.test(entry.url)) return false;
    return true;
}

function sanitizeSegment(raw: string): string {
    let seg = raw.replace(/[^A-Za-z0-9_.-]/g, '_');
    while (seg.includes('..')) seg = seg.replace(/\.\./g, '__');
    if (!seg) seg = '_';
    return seg;
}

function enforceGrammar(raw: string, maxLen = 120): string {
    let s = raw.replace(/[^A-Za-z0-9_./-]/g, '_');
    while (s.includes('..')) s = s.replace(/\.\./g, '__');
    while (s.includes('//')) s = s.replace(/\/\//g, '/');
    s = s.replace(/^\/+|\/+$/g, '');
    if (!s || !/^[A-Za-z_]/.test(s) || YAML_CORE_LITERAL.test(s)) {
        s = `_${s}`;
    }
    if (s.length > maxLen) {
        s = s.slice(0, maxLen).replace(/\/+$/g, '');
        if (!s || !/^[A-Za-z_]/.test(s) || YAML_CORE_LITERAL.test(s)) {
            s = `_${s}`.slice(0, maxLen).replace(/\/+$/g, '');
        }
    }
    return s;
}

interface ParsedAssetPath {
    url: string;
    uuid: string;
    dirs: string[];
    stem: string;
    rawStem: string;
    ext: string;
    existingAlias?: string;
}

function parseAssetPathForAlias(entry: { url: string; uuid: string; alias?: string }): ParsedAssetPath {
    const rel = entry.url.startsWith('db://assets/') ? entry.url.slice('db://assets/'.length) : entry.url;
    const parts = rel.split('/').filter(Boolean);
    const fileName = parts.pop() ?? 'asset';
    const dot = fileName.lastIndexOf('.');
    const rawStemPart = dot > 0 ? fileName.slice(0, dot) : fileName;
    const rawExtPart = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : '';
    const rawStem = sanitizeSegment(rawStemPart);
    const stem = enforceGrammar(rawStem);
    const ext = rawExtPart ? sanitizeSegment(rawExtPart).replace(/\./g, '_') : '';
    const dirs = parts.map(sanitizeSegment);
    return { url: entry.url, uuid: entry.uuid, dirs, stem, rawStem, ext, existingAlias: entry.alias };
}

function candidateAt(info: ParsedAssetPath, depth: number, withExt: boolean): string {
    const leaf = withExt && info.ext ? `${info.rawStem}_${info.ext}` : info.rawStem;
    if (depth <= 0 || info.dirs.length === 0) return enforceGrammar(leaf);
    const prefix = info.dirs.slice(-depth).join('/');
    return enforceGrammar(`${prefix}/${leaf}`);
}

export interface AliasCandidateEntry {
    url: string;
    uuid: string;
    database: string;
    mainUrl?: string;
    importer: string;
    alias?: string;
}

/**
 * Deterministic stem-first alias allocator across the eligible project file asset population.
 * Returns a map `url -> allocatedAlias` for every unaliased eligible entry in sorted `db://` URL order.
 * Pure in memory: never touches disk or mutates existing valid aliases.
 */
export function computeDeterministicAliases(
    allEntries: readonly AliasCandidateEntry[],
    extraReserved: ReadonlySet<string> = new Set(),
): Map<string, string> {
    const eligible = allEntries
        .filter(isEligibleAliasAsset)
        .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));

    // Step 1: Reserve all existing valid aliases first (immutable!).
    const reserved = new Set<string>(extraReserved);
    for (const entry of allEntries) {
        if (entry.database === 'assets' && entry.mainUrl === undefined && entry.alias && isValidAlias(entry.alias)) {
            reserved.add(entry.alias);
        }
    }

    const reservedLower = new Set([...reserved].map(alias => alias.toLowerCase()));
    const available = (alias: string) => !reservedLower.has(alias.toLowerCase()) && isValidAlias(alias);
    const parsed = eligible.map(parseAssetPathForAlias);

    // Precompute stem counts and (depth, withExt) candidate counts across ALL eligible project file assets.
    const bareStemCounts = new Map<string, number>();
    const bareExtCounts = new Map<string, number>();
    const depthCounts = new Map<number, Map<string, number>>();
    const depthExtCounts = new Map<number, Map<string, number>>();

    const bump = (map: Map<string, number>, candidate: string) => {
        const key = candidate.toLowerCase();
        map.set(key, (map.get(key) ?? 0) + 1);
    };
    let maxDepth = 0;
    for (const info of parsed) {
        if (info.dirs.length > maxDepth) maxDepth = info.dirs.length;
        bump(bareStemCounts, info.stem);
        if (info.ext) bump(bareExtCounts, candidateAt(info, 0, true));
    }
    for (let d = 1; d <= maxDepth; d++) {
        const noExt = new Map<string, number>();
        const withExt = new Map<string, number>();
        for (const info of parsed) {
            if (info.dirs.length >= d) {
                bump(noExt, candidateAt(info, d, false));
                if (info.ext) bump(withExt, candidateAt(info, d, true));
            }
        }
        depthCounts.set(d, noExt);
        depthExtCounts.set(d, withExt);
    }

    const assigned = new Map<string, string>();
    for (const info of parsed) {
        if (info.existingAlias && isValidAlias(info.existingAlias)) continue;

        let chosen: string | undefined;

        // 1. Bare <stem> if unique across ALL eligible project file assets AND not reserved.
        if ((bareStemCounts.get(info.stem.toLowerCase()) ?? 0) === 1 && available(info.stem)) {
            chosen = info.stem;
        }

        // 2. Progressively prepend parent folder segments (<parent>/<stem>, <grand>/<parent>/<stem>...).
        if (!chosen) {
            for (let d = 1; d <= info.dirs.length; d++) {
                const cand = candidateAt(info, d, false);
                const count = depthCounts.get(d)?.get(cand.toLowerCase()) ?? 0;
                if (count === 1 && available(cand)) {
                    chosen = cand;
                    break;
                }
            }
        }

        // 3. Extension clash disambiguation (<stem>_<ext>, then <parent>/<stem>_<ext>...).
        if (!chosen && info.ext) {
            const bareExt = candidateAt(info, 0, true);
            if ((bareExtCounts.get(bareExt.toLowerCase()) ?? 0) === 1 && available(bareExt)) {
                chosen = bareExt;
            }
            if (!chosen) {
                for (let d = 1; d <= info.dirs.length; d++) {
                    const cand = candidateAt(info, d, true);
                    const count = depthExtCounts.get(d)?.get(cand.toLowerCase()) ?? 0;
                    if (count === 1 && available(cand)) {
                        chosen = cand;
                        break;
                    }
                }
            }
        }

        // 4. Final tie-breaker: _<uuid4>, extending to _<uuid8> (and full hex / numeric suffix) until unique.
        if (!chosen) {
            const baseCandidate = info.ext
                ? candidateAt(info, info.dirs.length, true)
                : candidateAt(info, info.dirs.length, false);
            const hex = info.uuid.replace(/[^0-9a-fA-F]/g, '').toLowerCase() || '00000000';
            for (const len of [4, 5, 6, 7, 8, 12, 16, hex.length]) {
                const suffix = `_${hex.slice(0, Math.min(len, hex.length))}`;
                const base = enforceGrammar(baseCandidate, Math.max(1, 120 - suffix.length));
                const cand = `${base}${suffix}`;
                if (available(cand)) {
                    chosen = cand;
                    break;
                }
            }
            for (let n = 2; !chosen; n++) {
                const suffix = `_${hex.slice(0, 8)}_${n}`;
                const base = enforceGrammar(baseCandidate, Math.max(1, 120 - suffix.length));
                const cand = `${base}${suffix}`;
                if (available(cand)) {
                    chosen = cand;
                }
            }
        }

        reservedLower.add(chosen.toLowerCase());
        assigned.set(info.url, chosen);
    }

    return assigned;
}

/**
 * Allocate a single fresh unique alias for a copied or newly imported asset given its target `db://assets/...` URL,
 * UUID, and either a mutable `Set<string>` of reserved aliases (mutated in place) or an O(1) `isReserved(alias)` predicate.
 */
export function allocateFreshCopyAlias(
    targetUrl: string,
    newUuid: string,
    reserved: Set<string> | ((alias: string) => boolean),
): string {
    const info = parseAssetPathForAlias({ url: targetUrl, uuid: newUuid });

    const reservedLower = typeof reserved === 'function' ? undefined : new Set([...reserved].map(alias => alias.toLowerCase()));
    const tryPick = (cand: string): string | undefined => {
        if (!isValidAlias(cand)) return undefined;
        if (typeof reserved === 'function') {
            return reserved(cand) ? undefined : cand;
        }
        if (!reservedLower?.has(cand.toLowerCase())) {
            reserved.add(cand);
            return cand;
        }
        return undefined;
    };

    const bare = tryPick(info.stem);
    if (bare) return bare;

    for (let d = 1; d <= info.dirs.length; d++) {
        const hit = tryPick(candidateAt(info, d, false));
        if (hit) return hit;
    }

    if (info.ext) {
        const bareExt = tryPick(candidateAt(info, 0, true));
        if (bareExt) return bareExt;
        for (let d = 1; d <= info.dirs.length; d++) {
            const hit = tryPick(candidateAt(info, d, true));
            if (hit) return hit;
        }
    }

    const baseCandidate = info.ext
        ? candidateAt(info, info.dirs.length, true)
        : candidateAt(info, info.dirs.length, false);
    const hex = newUuid.replace(/[^0-9a-fA-F]/g, '').toLowerCase() || '00000000';
    for (const len of [4, 5, 6, 7, 8, 12, 16, hex.length]) {
        const suffix = `_${hex.slice(0, Math.min(len, hex.length))}`;
        const base = enforceGrammar(baseCandidate, Math.max(1, 120 - suffix.length));
        const hit = tryPick(`${base}${suffix}`);
        if (hit) return hit;
    }
    for (let n = 2; ; n++) {
        const suffix = `_${hex.slice(0, 8)}_${n}`;
        const base = enforceGrammar(baseCandidate, Math.max(1, 120 - suffix.length));
        const hit = tryPick(`${base}${suffix}`);
        if (hit) return hit;
    }
}
