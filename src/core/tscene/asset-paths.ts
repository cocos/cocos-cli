import { ASSET_FRAGMENT, assetFragment, componentKey, fragmentUuid, parseComponentKey, RESERVED_BLOCK_KEYS, splitAssetFragment } from './common';
import { keyText, parseYamlSubset, Range, scalarText, WMap, WValue, writeYamlSubset, YMap, YValue } from './yaml-subset';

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

function trimScalarTrailingNewline(text: string, range: Range): Range {
    let end = range.end;
    while (end > range.start && (text[end - 1] === '\n' || text[end - 1] === '\r')) {
        end--;
    }
    return end === range.end ? range : { start: range.start, end };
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
                const range = trimScalarTrailingNewline(workingText, value.range);
                if (workingText.slice(range.start, range.end) !== formatted) {
                    changes.push({ range, text: formatted });
                    replacements.push({ oldUuid, newScalar: next, offset: range.start });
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

/** Remap class identifiers at their original YAML ranges, leaving aliases, opaque data and unrelated strings intact. */
export function remapTsceneClassIds(text: string, cidMap: ReadonlyMap<string, string>): { text: string; count: number } | undefined {
    if (!cidMap.size) return { text, count: 0 };
    const parsed = parseYamlSubset(text);
    if (!parsed.ok || parsed.value.kind !== 'map') return undefined;

    const edits = new Map<string, Range & { text: string }>();
    const isAliasNode = (range: Range) => text[range.start] === '*';
    const isFlow = (node: YValue) => text[node.range.start] === '{' || text[node.range.start] === '[';
    function remapSelector(raw: string): string | undefined {
        const prefix = raw.startsWith('+') ? '+' : '';
        const selector = parseComponentKey(raw.slice(prefix.length));
        if (!selector) return;
        const type = cidMap.get(selector.type);
        if (type !== undefined && type !== selector.type) return prefix + componentKey(type, selector.occurrence, selector.tag);
    }
    function replace(range: Range, formatted: string) {
        if (isAliasNode(range)) return;
        const { start, end } = range;
        const anchor = text.slice(start, end).match(/^&[^\s[\]{},:]+\s+/)?.[0] ?? '';
        edits.set(`${start}:${end}`, { start, end, text: anchor + formatted });
    }
    function replaceScalar(node: YValue, flow: boolean, selector = false) {
        if (node.kind !== 'scalar' || typeof node.value !== 'string') return;
        const next = selector ? remapSelector(node.value) : cidMap.get(node.value);
        if (next !== undefined && next !== node.value) replace(node.range, scalarText(next, flow));
    }
    function visit(node: YValue, flow: boolean) {
        if (node.kind === 'scalar' || isAliasNode(node.range)) return;
        const inner = flow || isFlow(node);
        if (node.kind === 'seq') {
            for (const item of node.items) visit(item, inner);
            return;
        }
        const asset = node.entries.some(entry => entry.key === '__uuid__' || entry.key === '__path__');
        for (const { key, value } of node.entries) {
            if (key === '$raw') continue;
            if (key === '$type' || key === '$inline' || key === '__expectedType__' || (asset && key === 'type')) {
                replaceScalar(value, inner);
            } else if (key === 'component') {
                replaceScalar(value, inner, true);
            }
            visit(value, inner);
        }
    }
    function visitBlock(block: YMap, flow: boolean, removals = false) {
        for (const { key, keyRange, value } of block.entries) {
            if (key === '$raw') continue;
            if (!removals && key === '-Components') {
                if (isAliasNode(value.range)) continue;
                const inner = flow || isFlow(value);
                if (value.kind === 'seq') {
                    for (const item of value.items) replaceScalar(item, inner, true);
                } else if (value.kind === 'map') {
                    visitBlock(value, inner, true);
                }
                continue;
            }
            if (removals || !RESERVED_BLOCK_KEYS.has(key)) {
                const next = remapSelector(key);
                if (next !== undefined) replace(keyRange, keyText(next, flow));
            }
            visit(value, flow);
        }
    }

    const flow = isFlow(parsed.value);
    for (const { key, value } of parsed.value.entries) {
        if (key === 'format' || key === 'version' || key === '$raw' || isAliasNode(value.range)) continue;
        const inner = flow || isFlow(value);
        if (key === '$types') {
            if (value.kind !== 'map') continue;
            for (const entry of value.entries) {
                if (entry.key === '$raw') continue;
                const next = cidMap.get(entry.key);
                if (next !== undefined && next !== entry.key) replace(entry.keyRange, keyText(next, inner));
                replaceScalar(entry.value, inner);
            }
        } else if (key === '$objects') {
            visit(value, flow);
        } else if (value.kind === 'map') {
            visitBlock(value, inner);
        }
    }
    return { text: spliceText(text, [...edits.values()]), count: edits.size };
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
        const range = trimScalarTrailingNewline(workingText, occurrence.range);
        if (workingText.slice(range.start, range.end) === replacement) continue;
        changes.push({ range, text: replacement });
        const key = `${occurrence.path}\n${decision.path}`;
        const known = edits.get(key);
        if (known) known.occurrences++;
        else edits.set(key, { oldPath: occurrence.path, newPath: decision.path, occurrences: 1 });
    }
    if (!changes.length) return { text, edits: [] };
    return { text: spliceText(workingText, changes.map(change => ({ ...change.range, text: change.text }))), edits: [...edits.values()], ...(norm.normalized ? { normalized: true } : {}) };
}

export interface TextYamlScalarRefOccurrence {
    range: Range;
    value: string;
    scheme: 'asset' | 'db' | 'uuid';
    flow: boolean;
    yamlPath: (string | number)[];
}

export interface TextYamlScalarSpliceTarget {
    range: Range;
    newValue: string;
    flow?: boolean;
}

export interface TextYamlScalarEdit {
    range: Range;
    oldValue: string;
    newValue: string;
    yamlPath: (string | number)[];
}

export function textYamlAssetOccurrences(text: string): TextYamlScalarRefOccurrence[] | undefined {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok) return undefined;
    const out: TextYamlScalarRefOccurrence[] = [];
    const pathStack: (string | number)[] = [];

    const visit = (value: YValue, flow: boolean, containerAliasRange?: Range) => {
        if (value.kind === 'scalar') {
            if (
                containerAliasRange
                && value.range.start === containerAliasRange.start
                && value.range.end === containerAliasRange.end
            ) {
                return;
            }
            if (typeof value.value === 'string') {
                let scheme: 'asset' | 'db' | 'uuid' | undefined;
                if (value.value.startsWith('asset://')) scheme = 'asset';
                else if (value.value.startsWith('db://')) scheme = 'db';
                else if (value.value.startsWith('uuid://')) scheme = 'uuid';
                if (scheme) {
                    out.push({
                        range: value.range,
                        value: value.value,
                        scheme,
                        flow,
                        yamlPath: [...pathStack],
                    });
                }
            }
            return;
        }
        const isContainerAlias = text[value.range.start] === '*';
        const nextAliasRange = containerAliasRange ?? (isContainerAlias ? value.range : undefined);
        const inner = flow || text[value.range.start] === '{' || text[value.range.start] === '[';
        if (value.kind === 'seq') {
            for (let i = 0; i < value.items.length; i++) {
                pathStack.push(i);
                visit(value.items[i], inner, nextAliasRange);
                pathStack.pop();
            }
            return;
        }
        for (const entry of value.entries) {
            if (entry.key === '$raw' || entry.key === '$types') continue;
            pathStack.push(entry.key);
            visit(entry.value, inner, nextAliasRange);
            pathStack.pop();
        }
    };

    visit(parsed.value, false);
    return out;
}

export function spliceTextYamlScalars(
    text: string,
    replacements: readonly TextYamlScalarSpliceTarget[],
): { text: string; count: number } {
    if (replacements.length === 0) return { text, count: 0 };
    const candidates: { start: number; end: number; text: string }[] = [];
    for (const item of replacements) {
        const { start: rawStart, end: rawEnd } = item.range;
        if (rawStart < 0 || rawEnd < rawStart || rawEnd > text.length) {
            throw new RangeError(`Invalid scalar splice range [${rawStart}, ${rawEnd}) for text of length ${text.length}`);
        }
        const { start, end } = trimScalarTrailingNewline(text, item.range);
        const orig = text.slice(start, end);
        const formatted = orig.length >= 2 && orig.startsWith('\'') && orig.endsWith('\'') && !/[\r\n\t]/.test(item.newValue)
            ? `'${item.newValue.replace(/'/g, '\'\'')}'`
            : scalarText(item.newValue, Boolean(item.flow));
        if (orig === formatted) continue;
        candidates.push({ start, end, text: formatted });
    }
    if (candidates.length === 0) return { text, count: 0 };
    candidates.sort((a, b) => a.start - b.start || a.end - b.end);

    const deduped: { start: number; end: number; text: string }[] = [];
    for (const change of candidates) {
        const prev = deduped[deduped.length - 1];
        if (prev) {
            if (prev.start === change.start && prev.end === change.end && prev.text === change.text) {
                continue;
            }
            if (change.start < prev.end) {
                throw new Error(
                    `Overlapping scalar splice ranges [${prev.start}, ${prev.end}) and [${change.start}, ${change.end})`,
                );
            }
        }
        deduped.push(change);
    }

    return { text: spliceText(text, deduped), count: deduped.length };
}

export function editTextYamlAssetScalars(
    text: string,
    edit: (occurrence: TextYamlScalarRefOccurrence) => string | undefined,
): { text: string; edits: TextYamlScalarEdit[] } | undefined {
    const occurrences = textYamlAssetOccurrences(text);
    if (!occurrences) return undefined;
    const targets: TextYamlScalarSpliceTarget[] = [];
    const edits: TextYamlScalarEdit[] = [];
    for (const occ of occurrences) {
        const next = edit(occ);
        if (next === undefined) continue;
        const formatted = scalarText(next, occ.flow);
        const range = trimScalarTrailingNewline(text, occ.range);
        if (text.slice(range.start, range.end) === formatted) continue;
        targets.push({ range, newValue: next, flow: occ.flow });
        edits.push({
            range: occ.range,
            oldValue: occ.value,
            newValue: next,
            yamlPath: occ.yamlPath,
        });
    }
    if (targets.length === 0) return { text, edits: [] };
    const spliced = spliceTextYamlScalars(text, targets);
    return { text: spliced.text, edits };
}
