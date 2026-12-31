import { DEFAULT_FLOAT_TOLERANCE, sameNumberWithin } from './baseline';
import {
    afterEntryValueEnd, anyFlowYaml, applyOrderedSplices, blockEntryBoundStart, blockEntryLineStart, detectEol,
    entryNextLineOffset, flowEntryBoundStart, flowEntryStart, insertAfterFlowEntry, lineStartOf, type OrderedSplice, yToWValue,
} from './validation/surgical-fix';
import { parseYamlSubset, scalarText, WMap, type WValue, writeYamlSubset, type YEntry, type YMap, type YSeq, type YValue } from './yaml-subset';

/** The authored text cannot take the edit in place. The caller must not fall back to rewriting the file. */
export class TextPatchError extends Error {
    readonly code = 'TEXT_PATCH_UNSUPPORTED';
    constructor(message: string) {
        super(message);
        this.name = 'TextPatchError';
    }
}

function sameValue(a: YValue, b: YValue): boolean {
    if (a.kind === 'scalar' && b.kind === 'scalar') {
        if (typeof a.value === 'number' && typeof b.value === 'number') return sameNumberWithin(a.value, b.value, DEFAULT_FLOAT_TOLERANCE);
        return a.value === b.value;
    }
    if (a.kind === 'seq' && b.kind === 'seq') {
        return a.items.length === b.items.length && a.items.every((item, i) => sameValue(item, b.items[i]));
    }
    if (a.kind === 'map' && b.kind === 'map') {
        if (a.entries.length !== b.entries.length) return false;
        const other = new Map(b.entries.map(e => [e.key, e.value]));
        return a.entries.every(e => other.has(e.key) && sameValue(e.value, other.get(e.key)!));
    }
    return false;
}

function parseMap(text: string, label: string): YMap {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok) throw new TextPatchError(`The ${label} is not valid YAML: ${parsed.errors[0]?.message ?? 'unknown error'}`);
    if (parsed.value.kind !== 'map') throw new TextPatchError(`The ${label} is not a YAML map`);
    return parsed.value;
}

const find = (map: YMap, key: string): YValue | undefined => map.entries.find(e => e.key === key)?.value;

/** What `after` adds or changes relative to `before`, for a map the author never wrote. */
function addedValue(before: YValue | undefined, after: YMap): WMap;
function addedValue(before: YValue | undefined, after: YValue): WValue;
function addedValue(before: YValue | undefined, after: YValue): WValue {
    if (before?.kind !== 'map' || after.kind !== 'map') return yToWValue(after);
    return new WMap(after.entries
        .filter(e => {
            const old = find(before, e.key);
            return !old || !sameValue(old, e.value);
        })
        .map(e => [e.key, addedValue(find(before, e.key), e.value)]));
}

class Patcher {
    private readonly splices: OrderedSplice[] = [];
    private readonly eol: string;

    constructor(private readonly text: string) {
        this.eol = detectEol(text);
    }

    apply(): string {
        const out = applyOrderedSplices(this.text, this.splices);
        if (out === undefined) throw new TextPatchError('The edits overlap in the source text');
        return out;
    }

    private splice(start: number, end: number, text: string): void {
        this.splices.push({ start, end, text, order: this.splices.length });
    }

    private isFlow(node: YValue): boolean {
        return this.text[node.range.start] === '{' || this.text[node.range.start] === '[';
    }

    /** `key: value` as block lines at `column`, in the project's canonical style. */
    private block(key: string, value: WValue, column: number): string {
        // The marker keeps the writer from folding the wrapper map into a compact inline form.
        const lines = writeYamlSubset(new WMap([['x', new WMap([['marker', 0], [key, value]])]])).trimEnd().split('\n').slice(2);
        const pad = ' '.repeat(column);
        return lines.map(line => (line.trim() ? pad + line.slice(2) : '')).join(this.eol);
    }

    private column(entry: YEntry): number {
        const line = lineStartOf(this.text, entry.keyRange.start);
        return entry.keyRange.start - line - (this.text[line] === '\ufeff' ? 1 : 0);
    }

    private entryStartsLine(map: YMap, index: number): boolean {
        const entry = map.entries[index];
        const start = blockEntryLineStart(this.text, entry, blockEntryBoundStart(this.text, map, map.entries, index));
        return /^\s*$/.test(this.text.slice(start, entry.keyRange.start));
    }

    private replace(map: YMap, index: number, value: WValue): void {
        const entry = map.entries[index];
        if (this.isFlow(map)) {
            const hasText = entry.value.range.end > entry.value.range.start;
            if (!hasText) throw new TextPatchError(`"${entry.key}" has no value to replace`);
            this.assertNoComment(entry.value.range.start, entry.value.range.end, `"${entry.key}"`);
            this.splice(entry.value.range.start, entry.value.range.end, anyFlowYaml(value));
            return;
        }
        const old = entry.value;
        if (old.kind === 'scalar' && old.range.end > old.range.start && (value === null || typeof value !== 'object')) {
            this.splice(old.range.start, old.range.end, scalarText(value, false));
            return;
        }
        const end = afterEntryValueEnd(this.text, entry);
        const colon = this.text.indexOf(':', entry.keyRange.end);
        if (colon < 0 || colon > end || this.text.slice(entry.keyRange.end, colon).trim()) {
            throw new TextPatchError(`"${entry.key}" is not written as a plain "key: value" entry`);
        }
        const rendered = this.block(entry.key, value, this.column(entry));
        const newline = rendered.indexOf(this.eol);
        // `key: {} # note` keeps its comment on the key line when the value becomes a block.
        const lineEnd = this.text.indexOf('\n', colon);
        const keyLineEnd = lineEnd < 0 ? this.text.length : lineEnd - (this.text[lineEnd - 1] === '\r' ? 1 : 0);
        if (newline >= 0 && end <= keyLineEnd) {
            if (this.text.slice(colon + 1, end).trim()) this.splice(colon + 1, end, '');
            this.splice(keyLineEnd, keyLineEnd, rendered.slice(newline));
            return;
        }
        const stop = this.trimmedEnd(colon + 1, end);
        this.assertNoComment(colon + 1, stop, `"${entry.key}"`);
        const headEnd = this.block(entry.key, null, 0).length - ' null'.length + this.column(entry);
        this.splice(colon + 1, stop, rendered.slice(headEnd));
    }

    private insert(map: YMap, additions: readonly [string, WValue][]): void {
        if (!additions.length) return;
        const last = map.entries.at(-1);
        if (!last) throw new TextPatchError('Cannot insert into an empty map');
        if (this.isFlow(map)) {
            const pairs = anyFlowYaml(new WMap([...additions])).slice(1, -1);
            const at = insertAfterFlowEntry(this.text, map.range.end, map.range.end, last, pairs);
            this.splice(at.pos, at.pos, at.text);
            return;
        }
        const column = this.column(last);
        const { offset, needsLeadingEol } = entryNextLineOffset(this.text, last);
        const separator = column === 0 ? this.eol : '';
        const body = additions.map(([key, value]) => separator + this.block(key, value, column) + this.eol).join('');
        this.splice(offset, offset, (needsLeadingEol ? this.eol : '') + body);
    }

    private remove(map: YMap, index: number): void {
        const entry = map.entries[index];
        if (this.isFlow(map)) {
            const start = flowEntryStart(this.text, flowEntryBoundStart(this.text, map.range.start, map.entries, index), entry);
            if (index + 1 < map.entries.length) {
                const next = map.entries[index + 1];
                this.splice(start, flowEntryStart(this.text, flowEntryBoundStart(this.text, map.range.start, map.entries, index + 1), next), '');
            } else {
                this.splice(index > 0 ? afterEntryValueEnd(this.text, map.entries[index - 1]) : start, afterEntryValueEnd(this.text, entry), '');
            }
            return;
        }
        if (!this.entryStartsLine(map, index)) throw new TextPatchError(`"${entry.key}" shares its line with other content`);
        const start = blockEntryLineStart(this.text, entry, blockEntryBoundStart(this.text, map, map.entries, index));
        this.splice(start, entryNextLineOffset(this.text, entry).offset, '');
    }

    /** Items edited, inserted and removed in place, or false when the sequence has to be replaced as a whole. */
    private patchSeq(source: YSeq, before: YSeq, after: YSeq): boolean {
        const [old, next] = [before.items, after.items];
        if (source.items.length !== old.length || !old.length || !next.length) return false;
        const shorter = Math.min(old.length, next.length);
        let head = 0;
        while (head < shorter && sameValue(old[head], next[head])) head++;
        let tail = 0;
        while (tail < shorter - head && sameValue(old[old.length - 1 - tail], next[next.length - 1 - tail])) tail++;
        const paired = shorter - tail;
        const mark = this.splices.length;
        try {
            for (let i = head; i < paired; i++) this.patchItem(source, i, old[i], next[i]);
            if (old.length > next.length) this.removeItems(source, paired, old.length - tail);
            else if (next.length > old.length) this.insertItems(source, paired, next.slice(paired, next.length - tail).map(yToWValue));
            return true;
        } catch (error) {
            if (!(error instanceof TextPatchError)) throw error;
            this.splices.length = mark;
            return false;
        }
    }

    private patchItem(source: YSeq, index: number, before: YValue, after: YValue): void {
        const item = source.items[index];
        if (sameValue(before, after)) return;
        if (item.kind === 'map' && after.kind === 'map' && before.kind === 'map') {
            if (after.entries.length) {
                this.patchMap(item, before, after);
                return;
            }
            const end = this.trimmedEnd(item.range.start, item.range.end);
            this.assertNoComment(item.range.start, end, 'a list item');
            this.splice(item.range.start, end, '{}');
        } else if (item.kind === 'scalar' && after.kind === 'scalar' && item.range.end > item.range.start) {
            this.splice(item.range.start, item.range.end, scalarText(after.value, this.isFlow(source)));
        } else {
            throw new TextPatchError('A list item changes its kind');
        }
    }

    private removeItems(source: YSeq, from: number, to: number): void {
        const { items } = source;
        if (this.isFlow(source)) {
            if (to < items.length) this.splice(items[from].range.start, items[to].range.start, '');
            else this.splice(items[from - 1].range.end, items[to - 1].range.end, '');
            return;
        }
        for (let i = from; i < to; i++) this.splice(this.itemLine(items[i]).start, this.itemNextLine(items[i]).offset, '');
    }

    private insertItems(source: YSeq, at: number, values: readonly WValue[]): void {
        const { items } = source;
        if (this.isFlow(source)) {
            const text = values.map(anyFlowYaml).join(', ');
            if (at < items.length) this.splice(items[at].range.start, items[at].range.start, `${text}, `);
            else this.splice(items[at - 1].range.end, items[at - 1].range.end, `, ${text}`);
            return;
        }
        const { column } = this.itemLine(items[Math.min(at, items.length - 1)]);
        const pad = ' '.repeat(column);
        const body = values.map(value => {
            const lines = this.block('x', [value], 0).split(this.eol).slice(1);
            return (lines.length ? lines.map(line => (line.trim() ? pad + line.slice(2) : '')) : [`${pad}- ${anyFlowYaml(value)}`]).join(this.eol) + this.eol;
        }).join('');
        if (at > 0) {
            const { offset, needsLeadingEol } = this.itemNextLine(items[at - 1]);
            this.splice(offset, offset, (needsLeadingEol ? this.eol : '') + body);
            return;
        }
        // Comments right above the first item describe that item.
        let offset = this.itemLine(items[0]).start;
        while (offset > 0) {
            const previous = lineStartOf(this.text, offset - 1);
            if (!/^\s*#/.test(this.text.slice(previous, offset))) break;
            offset = previous;
        }
        this.splice(offset, offset, body);
    }

    /** The line of a `- value` item, which has to hold nothing before the dash. */
    private itemLine(item: YValue): { start: number; column: number } {
        const start = lineStartOf(this.text, item.range.start);
        const lead = /^( *)-[ \t]+$/.exec(this.text.slice(start, item.range.start));
        if (!lead) throw new TextPatchError('A list item does not start on a line of its own');
        return { start, column: lead[1].length };
    }

    private itemNextLine(item: YValue): { offset: number; needsLeadingEol: boolean } {
        if (item.kind === 'map' && item.entries.length && !this.isFlow(item)) return entryNextLineOffset(this.text, item.entries.at(-1)!);
        if (item.kind === 'seq' && item.items.length && !this.isFlow(item)) return this.itemNextLine(item.items.at(-1)!);
        if (this.text[item.range.end - 1] === '\n') return { offset: item.range.end, needsLeadingEol: false };
        const newline = this.text.indexOf('\n', item.range.end);
        return newline < 0 ? { offset: this.text.length, needsLeadingEol: true } : { offset: newline + 1, needsLeadingEol: false };
    }

    private trimmedEnd(start: number, end: number): number {
        let stop = end;
        while (stop > start && /\s/.test(this.text[stop - 1])) stop--;
        return stop;
    }

    /** A value that has to be written anew would take the author's comments with it. */
    private assertNoComment(start: number, end: number, name: string): void {
        const code = this.text.slice(start, end).replace(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'/g, '""');
        if (/(?:^|\s)#/.test(code)) {
            throw new TextPatchError(`${name} has to be rewritten as a whole, which would delete the comments inside it. Move those comments above it, then run the tool again.`);
        }
    }

    patchMap(source: YMap, before: YMap, after: YMap): void {
        const removed = source.entries
            .map((entry, index) => ({ entry, index }))
            .filter(({ entry }) => find(before, entry.key) && !find(after, entry.key));
        const additions: [string, WValue][] = [];
        const changed: Array<{ index: number; before: YValue | undefined; after: YValue }> = [];
        for (const entry of after.entries) {
            const old = find(before, entry.key);
            if (old && sameValue(old, entry.value)) continue;
            const index = source.entries.findIndex(e => e.key === entry.key);
            if (index < 0) additions.push([entry.key, addedValue(old, entry.value)]);
            else changed.push({ index, before: old, after: entry.value });
        }
        if (removed.length && additions.length && removed.length === source.entries.length) {
            throw new TextPatchError('Every authored field of a map would be replaced');
        }
        for (const { index } of removed) this.remove(source, index);
        for (const change of changed) {
            const current = source.entries[change.index].value;
            const { before: old, after: next } = change;
            // The canonical form leaves out a map that holds only defaults, even one the author spelled out.
            const known = old ?? { ...current, entries: [] };
            if (current.kind === 'map' && known.kind === 'map' && next.kind === 'map' && current.entries.length > 0
                && !this.emptiesMap(current, known, next)) {
                this.patchMap(current, known, next);
            } else if (current.kind === 'map' && next.kind === 'map' && !addedValue(old, next).entries.length
                && this.clearBlock(source.entries[change.index], current)) {
                // Emptied in place.
            } else if (current.kind === 'map' && next.kind === 'map' && old?.kind === 'map') {
                this.replace(source, change.index, addedValue(old, next));
            } else if (!(current.kind === 'seq' && old?.kind === 'seq' && next.kind === 'seq' && this.patchSeq(current, old, next))) {
                this.replace(source, change.index, yToWValue(next));
            }
        }
        this.insert(source, additions);
    }

    /** `key: # note` with all its fields removed becomes `key: {} # note`. */
    private clearBlock(entry: YEntry, map: YMap): boolean {
        if (this.isFlow(map) || !map.entries.length || !map.entries.every((_, i) => this.entryStartsLine(map, i))) return false;
        const colon = this.text.indexOf(':', entry.keyRange.end);
        if (colon < 0 || this.text.slice(entry.keyRange.end, colon).trim()) return false;
        this.splice(colon + 1, colon + 1, ' {}');
        map.entries.forEach((_, i) => this.remove(map, i));
        return true;
    }

    private emptiesMap(source: YMap, before: YMap, after: YMap): boolean {
        return source.entries.every(entry => find(before, entry.key) && !find(after, entry.key));
    }
}

/**
 * Applies to `source` only what changed between two canonical encodings of the same document. Comments, key order,
 * explicit defaults and every untouched line of `source` are kept as the author wrote them.
 */
export function patchTextDocument(source: string, before: string, after: string): string {
    const patcher = new Patcher(source);
    patcher.patchMap(parseMap(source, 'source file'), parseMap(before, 'state before the operation'), parseMap(after, 'state after the operation'));
    return patcher.apply();
}

const EMPTY_MAP = Symbol('empty map');
const POPULATED_MAP = Symbol('populated map');
type Leaves = Map<string, null | boolean | number | string | typeof EMPTY_MAP | typeof POPULATED_MAP>;

const pointerPart = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');

function collectLeaves(node: YValue, path: string, out: Leaves): Leaves {
    if (node.kind === 'scalar') out.set(path, node.value);
    else if (node.kind === 'seq') {
        out.set(`${path}/#length`, node.items.length);
        node.items.forEach((item, i) => collectLeaves(item, `${path}/${i}`, out));
    } else {
        // Keep the marker distinct from a real YAML key named "{}".
        out.set(path, node.entries.length ? POPULATED_MAP : EMPTY_MAP);
        for (const entry of node.entries) collectLeaves(entry.value, `${path}/${pointerPart(entry.key)}`, out);
    }
    return out;
}

function sameLeaf(a: Leaves, b: Leaves, path: string): boolean {
    if (a.has(path) !== b.has(path)) return false;
    const x = a.get(path);
    const y = b.get(path);
    return typeof x === 'number' && typeof y === 'number' ? sameNumberWithin(x, y, DEFAULT_FLOAT_TOLERANCE) : x === y;
}

function changedLeaves(a: Leaves, b: Leaves, exact = false): string[] {
    return [...new Set([...a.keys(), ...b.keys()])].filter(path => {
        const x = a.get(path);
        const y = b.get(path);
        // Filling or emptying a map is already covered by its children. Adding or deleting an
        // empty map, on the other hand, is a real edit even though it has no children.
        if (x === POPULATED_MAP && (y === undefined || y === EMPTY_MAP)) return false;
        if (y === POPULATED_MAP && (x === undefined || x === EMPTY_MAP)) return false;
        return exact ? x !== y : !sameLeaf(a, b, path);
    });
}

export interface TextEditCheck {
    /** Leaves, as JSON pointers, whose value in the file differs from what the operation produced. */
    mismatches: string[];
    /** Fields the operation changed: a changed list is reported once, not once per element. */
    changed: string[];
}

/**
 * Proves that the file received the operation's edit and nothing else. All four arguments are canonical encodings:
 * the live document before and after the operation, and the file before and after the patch. Loading a document may
 * itself normalize values, so the live and file encodings are compared by their edits, never with each other as a whole.
 */
export function checkTextEdit(live: { before: string; after: string }, file: { before: string; after: string }): TextEditCheck {
    const leaves = (text: string, label: string) => collectLeaves(parseMap(text, label), '', new Map());
    const liveBefore = leaves(live.before, 'state before the operation');
    const liveAfter = leaves(live.after, 'state after the operation');
    const fileBefore = leaves(file.before, 'source file');
    const fileAfter = leaves(file.after, 'patched file');
    const wanted = new Set(changedLeaves(liveBefore, liveAfter));
    const actual = changedLeaves(fileBefore, fileAfter, true);
    // An unrelated normalization can give a file leaf exactly the live value. It still
    // must not be written, even for drift smaller than the live float tolerance.
    const mismatches = new Set([...wanted].filter(path => !sameLeaf(fileAfter, liveAfter, path)));
    for (const path of actual) if (!wanted.has(path)) mismatches.add(path);
    // Clearing the last field must not drop the component itself (or leave an empty
    // component when it was removed). Both actions have identical child edits.
    for (const [path, original] of fileBefore) {
        if (original !== POPULATED_MAP) continue;
        if ((fileAfter.get(path) === EMPTY_MAP && !liveAfter.has(path))
            || (liveAfter.get(path) === EMPTY_MAP && !fileAfter.has(path))) mismatches.add(path);
    }
    return {
        mismatches: [...mismatches],
        changed: [...new Set([...wanted].map(path => path.slice(1).replace(/\/(?:#length|\d+)(?:\/.*)?$/, '').replace(/~1/g, '/').replace(/~0/g, '~')))],
    };
}
