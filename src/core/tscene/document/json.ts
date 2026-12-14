import { DiagnosticCode } from '../codes';

/**
 * Strict JSON (RFC 8259) that keeps source ranges. Offsets are 0-based UTF-16 indices into the decoded
 * text; comments, trailing commas and duplicate keys are rejected. No engine or Node dependencies.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }
export interface Range { start: number; end: number }
export interface MemberRange { key: Range; value: Range }

export interface JsonError {
    code: typeof DiagnosticCode.JSON_SYNTAX | typeof DiagnosticCode.DUPLICATE_KEY;
    message: string;
    offset: number;
    pointer: string | null;
}

export type ParseResult = { ok: true; document: JsonDocument } | { ok: false; source: SourceText; errors: JsonError[] };

const MAX_DEPTH = 1000;
const MAX_SHARED_STRING = 64;
const ESCAPES: Record<string, string> = Object.assign(Object.create(null), { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' });

/** Line and column lookup for diagnostics. `\r\n`, `\n` and `\r` end a line, as in LSP. */
export class SourceText {
    private lineStarts?: number[];
    constructor(readonly text: string) {}

    /** 1-based line and 1-based column counted in UTF-16 code units. */
    position(offset: number): { line: number; column: number } {
        if (!this.lineStarts) {
            const starts = [0];
            const text = this.text;
            for (let i = 0; i < text.length; i++) {
                const code = text.charCodeAt(i);
                if (code === 10 || (code === 13 && text.charCodeAt(i + 1) !== 10)) starts.push(i + 1);
            }
            this.lineStarts = starts;
        }
        const starts = this.lineStarts;
        let low = 0, high = starts.length - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (starts[middle] <= offset) low = middle; else high = middle - 1;
        }
        return { line: low + 1, column: offset - starts[low] + 1 };
    }
}

/** Growable Int32 storage, so that source ranges of a large file need no object per member. */
class IntBuffer {
    private data = new Int32Array(4096);
    length = 0;

    push(value: number) {
        if (this.length === this.data.length) {
            const grown = new Int32Array(this.data.length * 2);
            grown.set(this.data);
            this.data = grown;
        }
        this.data[this.length++] = value;
    }

    get values(): Int32Array {
        return this.data;
    }

    /** Moves the entries from `start` on to `target`. */
    moveFrom(start: number, target: IntBuffer) {
        for (let i = start; i < this.length; i++) target.push(this.data[i]);
        this.length = start;
    }
}

/**
 * Source ranges of every container. Each container has a slot of four integers (start, end, first entry,
 * entry count); entries are object members (key start/end, value start/end, with the key in `keys`) or
 * array items (start/end). Objects get non-negative slot numbers, arrays negative ones.
 */
class RangeTables {
    readonly slots = new WeakMap<object, number>();
    readonly containers = new IntBuffer();
    readonly members = new IntBuffer();
    readonly keys: string[] = [];
    readonly items = new IntBuffer();

    add(container: object, start: number, end: number, first: number, count: number, array: boolean) {
        const slot = this.containers.length / 4;
        this.containers.push(start);
        this.containers.push(end);
        this.containers.push(first);
        this.containers.push(count);
        this.slots.set(container, array ? -slot - 1 : slot);
    }
}

export class JsonDocument {
    constructor(readonly source: SourceText, readonly value: JsonValue, private readonly tables: RangeTables) {}

    private slot(container: object): number | undefined {
        const id = this.tables.slots.get(container);
        return id === undefined ? undefined : (id < 0 ? -id - 1 : id) * 4;
    }

    rangeOf(container: JsonObject | JsonValue[]): Range | undefined {
        const slot = this.slot(container);
        const containers = this.tables.containers.values;
        return slot === undefined ? undefined : { start: containers[slot], end: containers[slot + 1] };
    }

    memberRange(object: JsonObject, key: string): MemberRange | undefined {
        const id = this.tables.slots.get(object);
        if (id === undefined || id < 0) return undefined;
        const containers = this.tables.containers.values;
        const first = containers[id * 4 + 2];
        const last = first + containers[id * 4 + 3];
        for (let member = first; member < last; member++) {
            if (this.tables.keys[member] !== key) continue;
            const ranges = this.tables.members.values;
            return { key: { start: ranges[member * 4], end: ranges[member * 4 + 1] }, value: { start: ranges[member * 4 + 2], end: ranges[member * 4 + 3] } };
        }
        return undefined;
    }

    itemRange(array: JsonValue[], index: number): Range | undefined {
        const id = this.tables.slots.get(array);
        if (id === undefined || id >= 0) return undefined;
        const containers = this.tables.containers.values;
        const slot = (-id - 1) * 4;
        if (!Number.isInteger(index) || index < 0 || index >= containers[slot + 3]) return undefined;
        const item = containers[slot + 2] + index;
        const ranges = this.tables.items.values;
        return { start: ranges[item * 2], end: ranges[item * 2 + 1] };
    }
}

/** RFC 6901 pointer, `~` and `/` escaped as `~0` and `~1`. */
export function jsonPointer(segments: readonly (string | number)[]): string {
    return segments.map(segment => '/' + String(segment).replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}

class SyntaxFailure {
    constructor(readonly offset: number, readonly message: string) {}
}

class Parser {
    private pos = 0;
    private depth = 0;
    private readonly path: (string | number)[] = [];
    readonly tables = new RangeTables();
    readonly duplicates: JsonError[] = [];
    // Entries of the containers still open; a container's entries move to the tables when it closes.
    private readonly pending = new IntBuffer();
    private readonly pendingKeys: string[] = [];
    // Short strings without escapes repeat throughout a scene (keys, class names); reuse them instead of slicing.
    private readonly strings = new Map<number, string>();

    constructor(private readonly text: string) {}

    parse(): JsonValue {
        if (this.text.charCodeAt(0) === 0xfeff) this.pos = 1;
        this.whitespace();
        const value = this.value();
        this.whitespace();
        if (this.pos < this.text.length) this.fail(this.pos, 'Unexpected content after the JSON value');
        return value;
    }

    pointer(): string {
        return jsonPointer(this.path);
    }

    private fail(offset: number, message: string): never {
        throw new SyntaxFailure(offset, offset >= this.text.length ? 'Unexpected end of input' : message);
    }

    private whitespace() {
        const text = this.text;
        let i = this.pos;
        for (; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code !== 32 && code !== 10 && code !== 13 && code !== 9) break;
        }
        this.pos = i;
    }

    private value(): JsonValue {
        const code = this.text.charCodeAt(this.pos);
        if (code === 123) return this.object();
        if (code === 91) return this.array();
        if (code === 34) return this.string();
        if (code === 45 || (code >= 48 && code <= 57)) return this.number();
        const literal = code === 116 ? 'true' : code === 102 ? 'false' : code === 110 ? 'null' : '';
        if (literal && this.text.startsWith(literal, this.pos)) {
            this.pos += literal.length;
            return code === 116 ? true : code === 102 ? false : null;
        }
        return this.fail(this.pos, `Unexpected character '${this.text[this.pos]}'`);
    }

    private enter(offset: number) {
        if (++this.depth > MAX_DEPTH) this.fail(offset, `Nesting deeper than ${MAX_DEPTH} levels`);
    }

    private object(): JsonObject {
        const start = this.pos;
        this.enter(start);
        const object: JsonObject = {};
        const mark = this.pending.length;
        const keyMark = this.pendingKeys.length;
        this.pos++;
        this.whitespace();
        if (this.text.charCodeAt(this.pos) === 125) {
            this.pos++;
        } else {
            for (;;) {
                if (this.text.charCodeAt(this.pos) !== 34) this.fail(this.pos, 'Expected a double-quoted property name');
                const keyStart = this.pos;
                const key = this.string();
                const keyEnd = this.pos;
                this.whitespace();
                if (this.text.charCodeAt(this.pos) !== 58) this.fail(this.pos, "Expected ':' after the property name");
                this.pos++;
                this.whitespace();
                const valueStart = this.pos;
                this.path.push(key);
                const value = this.value();
                if (Object.prototype.hasOwnProperty.call(object, key)) {
                    this.duplicates.push({ code: DiagnosticCode.DUPLICATE_KEY, message: `Duplicate property "${key}"`, offset: keyStart, pointer: this.pointer() });
                } else {
                    this.pending.push(keyStart);
                    this.pending.push(keyEnd);
                    this.pending.push(valueStart);
                    this.pending.push(this.pos);
                    this.pendingKeys.push(key);
                    if (key === '__proto__') Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
                    else object[key] = value;
                }
                this.path.pop();
                this.whitespace();
                const code = this.text.charCodeAt(this.pos);
                if (code === 44) { this.pos++; this.whitespace(); continue; }
                if (code === 125) { this.pos++; break; }
                this.fail(this.pos, "Expected ',' or '}'");
            }
        }
        this.depth--;
        const tables = this.tables;
        tables.add(object, start, this.pos, tables.keys.length, this.pendingKeys.length - keyMark, false);
        this.pending.moveFrom(mark, tables.members);
        for (let i = keyMark; i < this.pendingKeys.length; i++) tables.keys.push(this.pendingKeys[i]);
        this.pendingKeys.length = keyMark;
        return object;
    }

    private array(): JsonValue[] {
        const start = this.pos;
        this.enter(start);
        const array: JsonValue[] = [];
        const mark = this.pending.length;
        this.pos++;
        this.whitespace();
        if (this.text.charCodeAt(this.pos) === 93) {
            this.pos++;
        } else {
            for (;;) {
                const itemStart = this.pos;
                this.path.push(array.length);
                array.push(this.value());
                this.path.pop();
                this.pending.push(itemStart);
                this.pending.push(this.pos);
                this.whitespace();
                const code = this.text.charCodeAt(this.pos);
                if (code === 44) { this.pos++; this.whitespace(); continue; }
                if (code === 93) { this.pos++; break; }
                this.fail(this.pos, "Expected ',' or ']'");
            }
        }
        this.depth--;
        const tables = this.tables;
        tables.add(array, start, this.pos, tables.items.length / 2, (this.pending.length - mark) / 2, true);
        this.pending.moveFrom(mark, tables.items);
        return array;
    }

    private string(): string {
        const text = this.text;
        let i = this.pos + 1;
        let chunk = i;
        let out = '';
        let hash = 0;
        for (;;) {
            if (i >= text.length) this.fail(i, 'Unterminated string');
            const code = text.charCodeAt(i);
            if (code === 34) {
                this.pos = i + 1;
                if (out || i - chunk > MAX_SHARED_STRING) return out + text.slice(chunk, i);
                const key = (hash * 64 + i - chunk) | 0;
                const shared = this.strings.get(key);
                if (shared !== undefined && shared.length === i - chunk && text.startsWith(shared, chunk)) return shared;
                const value = text.slice(chunk, i);
                if (shared === undefined) this.strings.set(key, value);
                return value;
            }
            hash = (hash * 31 + code) | 0;
            if (code === 92) {
                out += text.slice(chunk, i);
                const escape = text[i + 1];
                if (escape !== undefined && escape in ESCAPES) {
                    out += ESCAPES[escape];
                    i += 2;
                } else if (escape === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
                    out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
                    i += 6;
                } else {
                    this.fail(i, 'Invalid escape sequence');
                }
                chunk = i;
                continue;
            }
            if (code < 0x20) this.fail(i, 'Unescaped control character in string');
            i++;
        }
    }

    private number(): number {
        const text = this.text;
        const start = this.pos;
        let i = start;
        const digits = () => { const from = i; while (text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++; return i - from; };
        const negative = text.charCodeAt(i) === 45;
        if (negative) i++;
        const integerStart = i;
        if (text.charCodeAt(i) === 48) {
            i++;
            if (text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) this.fail(i, 'Leading zeros are not allowed');
        } else if (!digits()) {
            this.fail(i, 'Expected a digit');
        }
        if (text.charCodeAt(i) === 46) {
            i++;
            if (!digits()) this.fail(i, 'Expected a digit after the decimal point');
        }
        if (text.charCodeAt(i) === 101 || text.charCodeAt(i) === 69) {
            i++;
            if (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45) i++;
            if (!digits()) this.fail(i, 'Expected a digit in the exponent');
        }
        this.pos = i;
        // Integers of up to 15 digits are exact in a double: computed without slicing the text.
        if (i - integerStart <= 15 && i > integerStart) {
            let value = 0;
            let j = integerStart;
            for (; j < i; j++) {
                const code = text.charCodeAt(j);
                if (code < 48 || code > 57) break;
                value = value * 10 + code - 48;
            }
            if (j === i) return negative ? -value : value;
        }
        return Number(text.slice(start, i));
    }
}

/** Parse strict JSON. A syntax error stops parsing; every duplicate key is reported. */
export function parseJson(text: string): ParseResult {
    const source = new SourceText(text);
    const parser = new Parser(text);
    let value: JsonValue;
    try {
        value = parser.parse();
    } catch (error) {
        if (!(error instanceof SyntaxFailure)) throw error;
        return { ok: false, source, errors: [{ code: DiagnosticCode.JSON_SYNTAX, message: error.message, offset: error.offset, pointer: null }] };
    }
    if (parser.duplicates.length) return { ok: false, source, errors: parser.duplicates };
    return { ok: true, document: new JsonDocument(source, value, parser.tables) };
}
