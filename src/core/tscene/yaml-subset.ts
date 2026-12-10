import type { Node as YamlNode } from 'yaml';
import { DiagnosticCode } from './codes';
import { jsonPointer } from './document/json';
import { canonicalYaml } from './canonical-yaml';
import { syntaxHint } from './syntax-hints';

/**
 * The YAML 1.2 Core Schema subset of `.tscene` / `.tprefab`: an order-preserving data model with
 * UTF-16 source ranges, and a deterministic writer whose output parses back to the same model.
 * Non-cyclic anchors and aliases are resolved by value (deep copy semantics); undefined aliases,
 * cyclic aliases, expansion blowups, merge keys, explicit tags and document markers are rejected.
 */
export interface Range { start: number; end: number }
export type YValue = YScalar | YMap | YSeq;
export interface YScalar { kind: 'scalar'; value: null | boolean | number | string; range: Range }
export interface YEntry { key: string; keyRange: Range; value: YValue }
export interface YMap { kind: 'map'; entries: YEntry[]; range: Range }
export interface YSeq { kind: 'seq'; items: YValue[]; range: Range }

export interface YamlError {
    code: typeof DiagnosticCode.JSON_SYNTAX | typeof DiagnosticCode.DUPLICATE_KEY | typeof DiagnosticCode.STRUCTURE;
    message: string;
    offset: number;
}
export type YamlParseResult = { ok: true; value: YValue; anchored?: boolean } | { ok: false; errors: YamlError[] };

const syntax = (message: string, offset: number): YamlError => ({ code: DiagnosticCode.JSON_SYNTAX, message, offset });

const MAX_EXPANDED_NODES_CAP = 100_000;
const EXPANSION_FACTOR = 10;

export function parseYamlSubset(text: string, fastPath = true): YamlParseResult {
    const canonical = fastPath ? canonicalYaml(text) : undefined;
    if (canonical) return { ok: true, value: canonical };
    const { isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, Scalar } = require('yaml') as typeof import('yaml');
    const lineCounter = new LineCounter();
    // The library scans earlier pairs for every key (quadratic on a large scene's
    // top-level address map). Enforce the identical scalar-key uniqueness below with a Set.
    const documents = parseAllDocuments(text, { version: '1.2', schema: 'core', uniqueKeys: false, merge: false, strict: true, prettyErrors: false, lineCounter });
    const list = Array.isArray(documents) ? documents : [];
    if (!list.length) return { ok: false, errors: [syntax('The file is empty', 0)] };
    if (list.length > 1) return { ok: false, errors: [syntax('Multiple YAML documents are not allowed', list[1].range[0])] };
    const document = list[0];
    const errors: YamlError[] = document.errors.map(error => {
        const message = error.message.split('\n')[0];
        if (error.code === 'DUPLICATE_KEY') return { code: DiagnosticCode.DUPLICATE_KEY, message, offset: error.pos[0] };
        const hint = syntaxHint(text, error.pos[0]);
        return { code: DiagnosticCode.JSON_SYNTAX, message: hint ? `${message}; fix: ${hint}` : message, offset: error.pos[0] };
    });
    if (errors.length) return { ok: false, errors };
    if (document.directives.docStart || /^\s*%/m.test(text.slice(0, document.range[0]))) return { ok: false, errors: [syntax('YAML directives and document markers are not allowed', document.range[0])] };
    if (document.contents === null) return { ok: false, errors: [syntax('The file is empty', 0)] };
    let anchored = false;
    const anchors = new Map<string, YamlNode>();
    const activeNodes = new Set<YamlNode>();
    const converted = new Map<YamlNode, YValue>();
    let maxExpandedNodes = 0;
    let expandedNodes = 0;
    const getMaxExpandedNodes = () => {
        if (maxExpandedNodes > 0) return maxExpandedNodes;
        let sourceNodes = 0;
        const countAst = (n: unknown): void => {
            if (!n || typeof n !== 'object') return;
            sourceNodes++;
            if (isSeq(n)) n.items.forEach(countAst);
            else if (isMap(n)) for (const pair of n.items) { countAst(pair.key); countAst(pair.value); }
        };
        countAst(document.contents);
        maxExpandedNodes = Math.min(MAX_EXPANDED_NODES_CAP, Math.max(64, sourceNodes * EXPANSION_FACTOR));
        return maxExpandedNodes;
    };
    const cloneWithRange = (value: YValue, range: Range, aliasName: string): YValue => {
        if (++expandedNodes > getMaxExpandedNodes()) {
            throw syntax(`YAML alias expansion limit exceeded at *${aliasName} (more than ${maxExpandedNodes} expanded nodes)`, range.start);
        }
        if (value.kind === 'scalar') return { kind: 'scalar', value: value.value, range };
        if (value.kind === 'seq') return { kind: 'seq', items: value.items.map(item => cloneWithRange(item, range, aliasName)), range };
        return {
            kind: 'map',
            entries: value.entries.map(entry => ({
                key: entry.key,
                keyRange: range,
                value: cloneWithRange(entry.value, range, aliasName),
            })),
            range,
        };
    };
    const convert = (node: unknown): YValue => {
        if (isAlias(node)) {
            anchored = true;
            const aliasRange = { start: node.range![0], end: node.range![1] };
            const target = anchors.get(node.source);
            if (!target) throw syntax(`Undefined YAML alias *${node.source}`, aliasRange.start);
            if (activeNodes.has(target)) throw syntax(`Cyclic YAML alias *${node.source}`, aliasRange.start);
            const resolved = converted.get(target);
            if (!resolved) throw syntax(`Undefined YAML alias *${node.source}`, aliasRange.start);
            return cloneWithRange(resolved, aliasRange, node.source);
        }
        const yamlNode = node as YamlNode;
        if (yamlNode.tag) throw syntax('YAML tags are not allowed', yamlNode.range![0]);
        if (yamlNode.anchor) {
            anchored = true;
            anchors.set(yamlNode.anchor, yamlNode);
            activeNodes.add(yamlNode);
        }
        try {
            const range = { start: yamlNode.range![0], end: yamlNode.range![1] };
            let out: YValue;
            if (isScalar(node)) {
                const value = node.value;
                if (typeof value === 'number' && !Number.isFinite(value)) throw { code: DiagnosticCode.STRUCTURE, message: 'Numbers must be finite', offset: range.start } as YamlError;
                if (value !== null && !['boolean', 'number', 'string'].includes(typeof value)) throw syntax('Unsupported scalar', range.start);
                out = { kind: 'scalar', value: value as YScalar['value'], range };
            } else if (isSeq(node)) {
                out = { kind: 'seq', items: node.items.map(convert), range };
            } else if (isMap(node)) {
                const entries: YEntry[] = [];
                const keys = new Set<unknown>(), keyTexts = new Set<string>();
                for (const pair of node.items) {
                    const key = pair.key;
                    let keyValue: unknown;
                    let keyText: string;
                    let keyRange: Range;
                    let plainKey = false;
                    if (isAlias(key)) {
                        anchored = true;
                        keyRange = { start: key.range![0], end: key.range![1] };
                        const target = anchors.get(key.source);
                        if (!target) throw syntax(`Undefined YAML alias *${key.source}`, keyRange.start);
                        if (activeNodes.has(target)) throw syntax(`Cyclic YAML alias *${key.source}`, keyRange.start);
                        const resolved = converted.get(target);
                        if (!resolved || resolved.kind !== 'scalar') throw syntax('Mapping keys must be scalars', keyRange.start);
                        if (++expandedNodes > getMaxExpandedNodes()) {
                            throw syntax(`YAML alias expansion limit exceeded at *${key.source} (more than ${maxExpandedNodes} expanded nodes)`, keyRange.start);
                        }
                        keyValue = resolved.value;
                        plainKey = isScalar(target) && target.type === Scalar.PLAIN;
                        keyText = plainKey ? text.slice(target.range![0], target.range![1]) : String(resolved.value);
                    } else {
                        if (!isScalar(key)) throw syntax('Mapping keys must be scalars', (key as YamlNode | null)?.range?.[0] ?? range.start);
                        if (key.tag) throw syntax('YAML tags are not allowed', key.range![0]);
                        keyRange = { start: key.range![0], end: key.range![1] };
                        if (key.anchor) {
                            anchored = true;
                            anchors.set(key.anchor, key);
                            converted.set(key, { kind: 'scalar', value: key.value as YScalar['value'], range: keyRange });
                        }
                        keyValue = key.value;
                        plainKey = key.type === Scalar.PLAIN;
                        // Plain keys keep their text (`1.0` stays "1.0"); quoted keys use their decoded value.
                        keyText = plainKey ? text.slice(keyRange.start, keyRange.end) : String(key.value);
                    }
                    // Unique as YAML values (`1` and `1.0`) and as the text entries are stored under (`0` and "0").
                    if (keys.has(keyValue) || keyTexts.has(keyText)) throw { code: DiagnosticCode.DUPLICATE_KEY, message: 'Map keys must be unique', offset: keyRange.start } as YamlError;
                    keys.add(keyValue); keyTexts.add(keyText);
                    if (keyText === '<<' && plainKey) throw syntax('YAML merge keys are not allowed', keyRange.start);
                    const value = pair.value === null ? { kind: 'scalar', value: null, range: { start: keyRange.end, end: keyRange.end } } as YScalar : convert(pair.value);
                    entries.push({ key: keyText, keyRange, value });
                }
                out = { kind: 'map', entries, range };
            } else {
                throw syntax('Unsupported YAML node', range.start);
            }
            if (yamlNode.anchor) converted.set(yamlNode, out);
            return out;
        } finally {
            if (yamlNode.anchor) activeNodes.delete(yamlNode);
        }
    };
    try {
        const value = convert(document.contents);
        return { ok: true, value, ...(anchored ? { anchored: true } : {}) };
    } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && 'offset' in error) return { ok: false, errors: [error as YamlError] };
        throw error;
    }
}

/**
 * JSON Pointer, in the YAML data model, of the key or value at `offset`: the deepest entry or item whose key or value
 * holds it. Null when the offset lies outside the document.
 */
export function yamlPointerAt(root: YValue, offset: number | null): string | null {
    if (offset === null || offset < root.range.start || offset > root.range.end) return null;
    const path: (string | number)[] = [];
    const inside = (range: Range) => offset >= range.start && offset < Math.max(range.end, range.start + 1);
    let node: YValue = root;
    for (;;) {
        if (node.kind === 'map') {
            const entry = node.entries.find(item => (offset >= item.keyRange.start && offset <= item.keyRange.end) || inside(item.value.range));
            if (!entry) break;
            path.push(entry.key);
            if (offset <= entry.keyRange.end && offset >= entry.keyRange.start) break;
            node = entry.value;
        } else if (node.kind === 'seq') {
            const index = node.items.findIndex(item => inside(item.range));
            if (index < 0) break;
            path.push(index);
            node = node.items[index];
        } else break;
    }
    return jsonPointer(path);
}

/** The plain JSON-like value of a node, without ranges. */
export function plainValue(node: YValue): unknown {
    if (node.kind === 'scalar') return node.value;
    if (node.kind === 'seq') return node.items.map(plainValue);
    const object: Record<string, unknown> = {};
    for (const entry of node.entries) Object.defineProperty(object, entry.key, { value: plainValue(entry.value), enumerable: true, writable: true, configurable: true });
    return object;
}

// ---------------------------------------------------------------------------------------------
// Writer

/** A value to write: scalars, arrays and ordered maps (`[key, value][]` entries). */
export type WValue = null | boolean | number | string | WValue[] | WMap;
export class WMap {
    constructor(readonly entries: [string, WValue][] = []) {}
    set(key: string, value: WValue): this { this.entries.push([key, value]); return this; }
    get size() { return this.entries.length; }
}

const CORE_NON_STRING = [
    /^(?:~|null|Null|NULL)$/,
    /^(?:true|True|TRUE|false|False|FALSE)$/,
    /^[-+]?[0-9]+$/, /^0o[0-7]+$/, /^0x[0-9a-fA-F]+$/,
    /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/,
    /^[-+]?\.(?:inf|Inf|INF)$/, /^\.(?:nan|NaN|NAN)$/,
];
const INDICATOR_START = /^[?:,[\]{}#&*!|>'"%@`]/;
const UNSAFE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\ufeff\\ud800-\\udfff]');

/** Whether `text` can be written as a plain scalar and read back as the same string. */
/**
 * Whether `text` reads back as itself when written plain. In flow context a value may contain `:` that is not
 * followed by whitespace (`db://...`), as YAML 1.2 plain scalars do; keys stay strict.
 */
export function isPlainSafe(text: string, flow: boolean, value = false): boolean {
    if (text === '' || text !== text.trim() || /\s/.test(text[0]) || /\s$/.test(text)) return false;
    if (UNSAFE.test(text) || /\t/.test(text)) return false;
    if (INDICATOR_START.test(text)) return false;
    if (text[0] === '-' && (text.length === 1 || /\s/.test(text[1]))) return false;
    if (text.includes(': ') || text.includes(' #') || text.endsWith(':')) return false;
    if (flow && (value ? /[,[\]{}]/.test(text) || /:(\s|$)/.test(text) : /[,[\]{}:]/.test(text))) return false;
    if (text.startsWith('---') || text.startsWith('...')) return false;
    if (CORE_NON_STRING.some(pattern => pattern.test(text))) return false;
    return true;
}

const ESCAPE: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\0': '\\0' };
export function doubleQuoted(text: string): string {
    let out = '"';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const code = text.charCodeAt(i);
        if (ESCAPE[ch]) out += ESCAPE[ch];
        else if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfeff || (code >= 0xd800 && code <= 0xdfff)) out += `\\u${code.toString(16).padStart(4, '0')}`;
        else out += ch;
    }
    return out + '"';
}

export function formatNumber(value: number): string {
    if (!Number.isFinite(value)) throw new Error(`Cannot write a non-finite number: ${value}`);
    return Object.is(value, -0) ? '-0' : String(value);
}

/** A scalar as the writer writes it in a flow (`{}` / `[]`) or block context. */
export function scalarText(value: null | boolean | number | string, flow: boolean): string {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return formatNumber(value);
    return isPlainSafe(value, flow, true) ? value : doubleQuoted(value);
}

/** Map keys: plain when safe, single-quoted when the text starts with `"` (address-layer quotes), else double-quoted. */
export function keyText(key: string, flow = false): string {
    if (isPlainSafe(key, flow)) return key;
    if (key.startsWith('"') && !UNSAFE.test(key) && !/[\n\r\t]/.test(key)) return `'${key.replace(/'/g, "''")}'`;
    return doubleQuoted(key);
}

const isScalarValue = (value: WValue): value is null | boolean | number | string => value === null || typeof value !== 'object';
const NUMERIC_WRAP_COL = 100;
const COMPACT_VALUE_KEY = /^\$(Vec2|Vec3|Vec4|Quat|Size|Rect|Color)$/;
const ROTATION_KEYS = new Set(['euler', 'quaternion', 'editorEuler']);

/** Flow text of a compact structural value (vectors, $ref, rotation, compact value wrappers). */
function flowText(value: WValue, depth = 0): string | undefined {
    if (isScalarValue(value)) return scalarText(value, true);
    if (depth > 2) return undefined;
    if (Array.isArray(value)) {
        const parts: string[] = [];
        for (const item of value) {
            const text = flowText(item, depth + 1);
            if (text === undefined) return undefined;
            parts.push(text);
        }
        return `[${parts.join(', ')}]`;
    }
    const parts: string[] = [];
    for (const [key, item] of value.entries) {
        const text = flowText(item, depth + 1);
        if (text === undefined) return undefined;
        parts.push(`${keyText(key, true)}: ${text}`);
    }
    return `{${parts.join(', ')}}`;
}

function isFlatNumericVector(value: WValue): value is number[] {
    return Array.isArray(value) && value.length > 0 && value.length <= 16 && value.every(item => typeof item === 'number');
}

function isCompactInlineMap(value: WMap, allowIdOnly = false): boolean {
    if (value.size === 0) return true;
    // {id: "fileId"} or {id: ["instId", "leafId"]}
    if (allowIdOnly && value.size === 1 && value.entries[0][0] === 'id') {
        const inner = value.entries[0][1];
        return isScalarValue(inner) || (Array.isArray(inner) && inner.length > 0 && inner.every(isScalarValue));
    }
    // {$ref: {node: ..., component: ..., id: ..., object: ..., asset: ...}}
    if (value.size === 1 && value.entries[0][0] === '$ref') {
        const inner = value.entries[0][1];
        if (!(inner instanceof WMap)) return false;
        return inner.entries.every(([, v]) =>
            isScalarValue(v) || (Array.isArray(v) && v.every(isScalarValue)),
        );
    }
    // {euler: [x, y, z]} or {quaternion: [x, y, z, w], editorEuler?: [x, y, z]}
    if (value.entries.every(([k, v]) => ROTATION_KEYS.has(k) && isFlatNumericVector(v))) {
        return true;
    }
    // {$Vec3: [x, y, z]}, {$Color: "#FFFFFF"}, {$Size: [w, h]}, etc. (single-value compact wrapper)
    if (value.size === 1 && COMPACT_VALUE_KEY.test(value.entries[0][0])) {
        const inner = value.entries[0][1];
        return isScalarValue(inner) || isFlatNumericVector(inner);
    }
    return false;
}

/**
 * Pure type-driven inline formatting (zero length thresholds):
 * - Scalars, empty `[]`, empty `{}` -> inline
 * - 1D numeric vectors (length <= 16: Vec2/Vec3/Vec4/Quat/Size/Rect/Mat) -> inline
 * - `$ref`, rotation `{euler/quaternion}`, compact `$Vec*`/`$Color` wrappers, id-only `{id: ...}` maps, and `id`/`parentId`/`-Components` id chains -> inline
 * - Other non-empty arrays (strings, refs, assets, objects) -> multi-line `- item`
 * - Other non-empty maps (nodes, non-empty components, plain objects, `$types`, `$objects`) -> multi-line block
 */
function inline(value: WValue, allowIdOnly = false): string | undefined {
    if (isScalarValue(value)) return scalarText(value, false);
    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        if (isFlatNumericVector(value)) return flowText(value);
        return undefined;
    }
    if (value.size === 0) return '{}';
    if (isCompactInlineMap(value, allowIdOnly)) return flowText(value);
    return undefined;
}

/** Long arrays of numbers, or arrays of number tuples (vertex lists): written as flow wrapped at 100 cols. */
function longNumericArray(value: WValue): value is WValue[] {
    if (!Array.isArray(value) || value.length < 2) return false;
    if (value.every(item => typeof item === 'number')) return true;
    return value.every(item => Array.isArray(item) && item.length > 0 && item.every(part => typeof part === 'number'));
}

function writeValue(lines: string[], prefix: string, value: WValue, indent: string, blankBetweenEntries = false, inlineIdChains = false, allowIdOnly = false): void {
    const text = inlineIdChains && Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string')
        ? flowText(value)
        : inline(value, allowIdOnly);
    if (text !== undefined) { lines.push(`${prefix} ${text}`); return; }
    if (longNumericArray(value)) {
        let line = `${prefix} [`;
        value.forEach((item, index) => {
            const part = flowText(item, 1)!;
            if (index === 0) line += part;
            else if (line.length + part.length + 2 > NUMERIC_WRAP_COL) { lines.push(`${line},`); line = `${indent}${part}`; }
            else line += `, ${part}`;
        });
        lines.push(`${line}]`);
        return;
    }
    lines.push(prefix);
    writeBlock(lines, value as WValue[] | WMap, indent, blankBetweenEntries, inlineIdChains);
}

function writeBlock(lines: string[], value: WValue[] | WMap, indent: string, blankBetweenEntries = false, inlineIdChains = false): void {
    if (Array.isArray(value)) {
        for (const item of value) {
            const text = inline(item);
            if (text !== undefined) { lines.push(`${indent}- ${text}`); continue; }
            if (Array.isArray(item)) { lines.push(`${indent}-`); writeBlock(lines, item, indent + '  '); continue; }
            const start = lines.length;
            writeBlock(lines, item as WMap, indent + '  ');
            lines[start] = `${indent}- ${lines[start].slice(indent.length + 2)}`;
        }
        return;
    }
    value.entries.forEach(([key, item], index) => {
        if (blankBetweenEntries && index > 0) lines.push('');
        const separateChildren = indent === '' && key === '$objects' && item instanceof WMap;
        const inlineChain = inlineIdChains || key === 'id' || key === 'parentId' || key === '-Components';
        writeValue(lines, `${indent}${keyText(key)}:`, item, indent + '  ', separateChildren, inlineChain, indent !== '');
    });
}

/** Deterministic YAML text of a top-level map, `\n` line endings, blank lines between top-level blocks, trailing newline. */
export function writeYamlSubset(root: WMap): string {
    const lines: string[] = [];
    writeBlock(lines, root, '', true);
    return lines.join('\n') + '\n';
}
