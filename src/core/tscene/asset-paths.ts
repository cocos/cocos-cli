import { ASSET_FRAGMENT, assetFragment, fragmentUuid, splitAssetFragment } from './common';
import { parseYamlSubset, Range, scalarText, WMap, WValue, writeYamlSubset, YValue } from './yaml-subset';

function yValueToWValue(node: YValue, seenAssetUuids?: Map<string, string>): WValue {
    if (node.kind === 'scalar') {
        const value = node.value;
        if (seenAssetUuids && typeof value === 'string' && value.startsWith('db://')) {
            const { path, fragment } = splitAssetFragment(value);
            if (fragment !== undefined && !ASSET_FRAGMENT.test(path)) {
                const uuid = fragmentUuid(path, fragment);
                if (uuid !== undefined) {
                    const known = seenAssetUuids.get(path);
                    if (known === undefined) seenAssetUuids.set(path, uuid);
                    else if (known === uuid) return path;
                }
            }
        }
        return value;
    }
    if (node.kind === 'seq') return node.items.map(item => yValueToWValue(item, seenAssetUuids));
    return new WMap(node.entries.map(entry => [
        entry.key,
        entry.key === '$raw' || entry.key === '$types' ? yValueToWValue(entry.value) : yValueToWValue(entry.value, seenAssetUuids),
    ]));
}

/**
 * When `text` uses YAML anchors or aliases, expands them into canonical anchor-free `.tscene` / `.tprefab` text
 * using the deterministic writer so position-based edits act on independent values.
 */
export function normalizeTsceneText(text: string): { text: string; normalized: boolean } | undefined {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok || parsed.value.kind !== 'map') return undefined;
    if (!parsed.anchored) return { text, normalized: false };
    const root = yValueToWValue(parsed.value, new Map()) as WMap;
    return { text: writeYamlSubset(root), normalized: true };
}

/** A `db://` or `asset://` scalar of a `.tscene` text: the path/alias, optional fragment (db:// only), and whether it is in flow context. */
export interface AssetOccurrence { range: Range; path: string; fragment?: string; flow: boolean }

/** Asset path and alias scalars (`db://` and `asset://`) in document order, as the compiler reads them (not in `$types` or `$raw`); undefined when the text does not parse. */
export function assetOccurrences(text: string): AssetOccurrence[] | undefined {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok) return undefined;
    const out: AssetOccurrence[] = [];
    const visit = (value: YValue, flow: boolean) => {
        if (value.kind === 'scalar') {
            if (typeof value.value === 'string') {
                if (value.value.startsWith('db://')) {
                    out.push({ range: value.range, ...splitAssetFragment(value.value), flow });
                } else if (value.value.startsWith('asset://')) {
                    out.push({ range: value.range, path: value.value, flow });
                }
            }
            return;
        }
        const inner = flow || text[value.range.start] === '{' || text[value.range.start] === '[';
        if (value.kind === 'seq') value.items.forEach(item => visit(item, inner));
        else for (const entry of value.entries) if (entry.key !== '$raw' && entry.key !== '$types') visit(entry.value, inner);
    };
    visit(parsed.value, false);
    return out;
}

/** The UUID a text gives each path: the first occurrence that carries a valid fragment. */
export function assetUuids(occurrences: readonly AssetOccurrence[]): Map<string, string> {
    const uuids = new Map<string, string>();
    for (const { path, fragment } of occurrences) {
        if (fragment === undefined || uuids.has(path)) continue;
        const uuid = fragmentUuid(path, fragment);
        if (uuid) uuids.set(path, uuid);
    }
    return uuids;
}

export interface AssetEdit { oldPath: string; newPath: string; occurrences: number }

export interface UuidScalarReplacement {
    oldUuid: string;
    newScalar: string;
    offset: number;
}

/**
 * Replace `uuid://<uuid>` scalars with arbitrary replacement scalars (e.g. `asset://<alias>[@sub]` or `uuid://<new>`).
 * Returns undefined when the text does not parse.
 */
export function replaceTsceneUuidScalars(
    text: string,
    map: (uuid: string) => string | undefined,
): { text: string; replacements: UuidScalarReplacement[]; normalized?: boolean } | undefined {
    const norm = normalizeTsceneText(text);
    if (!norm) return undefined;
    const workingText = norm.text;
    const parsed = parseYamlSubset(workingText);
    if (!parsed.ok) return undefined;
    const changes: { range: Range; text: string }[] = [];
    const replacements: UuidScalarReplacement[] = [];
    const visit = (value: YValue, flow: boolean) => {
        if (value.kind === 'scalar') {
            if (typeof value.value !== 'string' || !value.value.startsWith('uuid://')) return;
            const oldUuid = value.value.slice('uuid://'.length);
            const next = map(oldUuid);
            if (next !== undefined) {
                const formatted = scalarText(next, flow);
                if (workingText.slice(value.range.start, value.range.end) !== formatted) {
                    changes.push({ range: value.range, text: formatted });
                    replacements.push({ oldUuid, newScalar: next, offset: value.range.start });
                }
            }
            return;
        }
        const inner = flow || workingText[value.range.start] === '{' || workingText[value.range.start] === '[';
        if (value.kind === 'seq') value.items.forEach(item => visit(item, inner));
        else for (const entry of value.entries) if (entry.key !== '$raw' && entry.key !== '$types') visit(entry.value, inner);
    };
    visit(parsed.value, false);
    if (!changes.length) return { text, replacements: [] };
    return {
        text: spliceText(workingText, changes.map(change => ({ ...change.range, text: change.text }))),
        replacements,
        ...(norm.normalized ? { normalized: true } : {}),
    };
}

/** `uuid://<uuid>` scalars (references written by UUID alone) mapped through `map`; undefined when the text does not parse. */
export function remapTsceneUuidValues(text: string, map: (uuid: string) => string | undefined): { text: string; count: number; normalized?: boolean } | undefined {
    const res = replaceTsceneUuidScalars(text, uuid => {
        const next = map(uuid);
        return next !== undefined ? `uuid://${next}` : undefined;
    });
    if (!res) return undefined;
    return { text: res.text, count: res.replacements.length, ...(res.normalized ? { normalized: true } : {}) };
}

/** `text` with non-overlapping ranges replaced, built in one pass (one copy, however many changes). */
export function spliceText(text: string, changes: readonly { start: number; end: number; text: string }[]): string {
    if (!changes.length) return text;
    const parts: string[] = [];
    let cursor = 0;
    for (const change of [...changes].sort((a, b) => a.start - b.start)) {
        parts.push(text.slice(cursor, change.start), change.text);
        cursor = change.end;
    }
    parts.push(text.slice(cursor));
    return parts.join('');
}

/**
 * Changes asset paths/aliases and their UUID fragments in a `.tscene` text in place. `edit` gets each path/alias
 * with the UUID the text gives it (for `db://`) and returns the new path/alias and optional UUID, or undefined to
 * leave it as it is. `asset://` outputs never carry `#<uuid>` fragments; `db://` outputs place `#<uuid>` at first
 * occurrence. Every other byte of the text is kept (anchored files are normalized before patching).
 */
export function editTsceneAssets(text: string, edit: (path: string, uuid: string | undefined) => { path: string; uuid?: string } | undefined): { text: string; edits: AssetEdit[]; normalized?: boolean } | undefined {
    const norm = normalizeTsceneText(text);
    if (!norm) return undefined;
    const workingText = norm.text;
    const occurrences = assetOccurrences(workingText);
    if (!occurrences) return undefined;
    const uuids = assetUuids(occurrences);
    const decisions = new Map<string, { path: string; uuid?: string } | undefined>();
    const placed = new Set<string>();
    const changes: { range: Range; text: string }[] = [];
    const edits = new Map<string, AssetEdit>();
    for (const occurrence of occurrences) {
        if (!decisions.has(occurrence.path)) decisions.set(occurrence.path, edit(occurrence.path, uuids.get(occurrence.path)));
        const decision = decisions.get(occurrence.path);
        if (!decision) continue;
        const isAliasOutput = decision.path.startsWith('asset://');
        const fragment = isAliasOutput || decision.uuid === undefined ? undefined : assetFragment(decision.path, decision.uuid);
        // A path that itself ends like a fragment carries its UUID everywhere, so it does not read as one.
        const write = fragment !== undefined && (ASSET_FRAGMENT.test(decision.path) || !placed.has(decision.path));
        placed.add(decision.path);
        const value = write ? `${decision.path}#${fragment}` : decision.path;
        const replacement = scalarText(value, occurrence.flow);
        if (workingText.slice(occurrence.range.start, occurrence.range.end) === replacement) continue;
        changes.push({ range: occurrence.range, text: replacement });
        const key = `${occurrence.path}\n${decision.path}`;
        const known = edits.get(key);
        if (known) known.occurrences++;
        else edits.set(key, { oldPath: occurrence.path, newPath: decision.path, occurrences: 1 });
    }
    if (!changes.length) return { text, edits: [] };
    return { text: spliceText(workingText, changes.map(change => ({ ...change.range, text: change.text }))), edits: [...edits.values()], ...(norm.normalized ? { normalized: true } : {}) };
}
