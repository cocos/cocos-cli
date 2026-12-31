import type { YEntry, YMap, YScalar, YValue } from './yaml-subset';

/** A bounded fast path for the writer's indentation/flow syntax. Any other YAML
 * spelling falls back to the full YAML 1.2 parser, including malformed input.
 * Ranges use the same UTF-16 offsets as the general parser. */
export function canonicalYaml(text: string): YValue | undefined {
    // eslint-disable-next-line no-control-regex
    if (!/^format: (tscene|tprefab)\n/.test(text) || /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ufeff\u2028\u2029]/.test(text)) return undefined;
    const unsupported = Symbol();
    const fail = (): never => { throw unsupported; };
    const lines: { start: number; end: number; indent: number }[] = [];
    for (let start = 0; start < text.length;) {
        let end = text.indexOf('\n', start); if (end < 0) end = text.length;
        let indent = 0; while (text[start + indent] === ' ') indent++;
        if (start + indent === end) {
            // Skip canonical blank lines between top-level blocks and `$objects` entries.
            if (indent > 0) return undefined;
            start = end + 1;
            continue;
        }
        lines.push({ start, end, indent }); start = end + 1;
    }
    if (lines.length === 0) return undefined;
    let line = 0, pos = 0;
    const plain = (raw: string): YScalar['value'] => {
        if (!raw || raw !== raw.trim() || /(?:^|\s)#|:(?:\s|$)|^[?:,[\]{}#&*!|>'"%@`]|^-(?:\s|$)/.test(raw)) return fail();
        if (raw === 'null') return null;
        if (raw === 'true' || raw === 'false') return raw === 'true';
        if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw)) {
            const n = Number(raw); if (!Number.isFinite(n)) return fail(); return n;
        }
        if (/^(?:~|Null|NULL|True|TRUE|False|FALSE|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|0o[0-7]+|0x[\da-fA-F]+|[-+]?\d+|[-+]?(?:\.\d+|\d+\.\d*)(?:[eE][-+]?\d+)?|[-+]?\d+[eE][-+]?\d+|---|\.\.\.)$/.test(raw)) return fail();
        return raw;
    };
    const quoted = (): string => {
        const start = pos, quote = text[pos++];
        if (quote === '"') {
            while (pos < text.length && text[pos] !== '"') {
                if (text[pos] === '\n') return fail();
                pos += text[pos] === '\\' ? 2 : 1;
            }
            if (text[pos++] !== '"') return fail();
            try { return JSON.parse(text.slice(start, pos)); } catch { return fail(); }
        }
        let value = '';
        while (pos < text.length) {
            if (text[pos] === '\n') return fail();
            if (text[pos] === "'") {
                pos++; if (text[pos] !== "'") return value;
            }
            value += text[pos++];
        }
        return fail();
    };
    const spaces = () => {
        while (text[pos] === ' ' || text[pos] === '\n') {
            if (text[pos++] === '\n') {
                const start = pos; while (text[pos] === ' ') pos++;
                if (pos - start <= lines[line].indent) return fail();
            }
        }
    };
    const key = (): { key: string; identity: unknown; keyRange: { start: number; end: number } } => {
        const start = pos;
        let name: string, identity: unknown;
        if (text[pos] === '"' || text[pos] === "'") name = identity = quoted();
        else {
            while (pos < text.length && !(text[pos] === ':' && /[ \n]/.test(text[pos + 1] ?? '\n'))) {
                if (text[pos] === '\n' || /[{},[\]]/.test(text[pos])) return fail(); pos++;
            }
            name = text.slice(start, pos); if (name === '<<') return fail(); identity = plain(name);
        }
        const end = pos;
        if (text[pos++] !== ':') return fail();
        if (text[pos] === ' ') pos++;
        else if (text[pos] !== '\n') return fail();
        return { key: name, identity, keyRange: { start, end } };
    };
    // Keys are unique by YAML value (`1` and `1.0`) and by the text they are stored under (`0` and "0");
    // any collision leaves the decision and its diagnostic to the full parser.
    const unique = (keys: { values: Set<unknown>; texts: Set<string> }, k: { key: string; identity: unknown }) => {
        if (keys.values.has(k.identity) || keys.texts.has(k.key)) return fail();
        keys.values.add(k.identity); keys.texts.add(k.key);
    };
    const flowValue = (flow: boolean): YValue => {
        const start = pos;
        if (text[pos] === '[') {
            pos++; spaces(); const items: YValue[] = [];
            while (text[pos] !== ']') {
                items.push(flowValue(true)); spaces();
                if (text[pos] !== ',') break; pos++; spaces();
            }
            if (text[pos++] !== ']') return fail();
            return { kind: 'seq', items, range: { start, end: pos } };
        }
        if (text[pos] === '{') {
            pos++; spaces(); const entries: YEntry[] = [], keys = { values: new Set<unknown>(), texts: new Set<string>() };
            while (text[pos] !== '}') {
                const k = key(); unique(keys, k);
                entries.push({ key: k.key, keyRange: k.keyRange, value: flowValue(true) }); spaces();
                if (text[pos] !== ',') break; pos++; spaces();
            }
            if (text[pos++] !== '}') return fail();
            return { kind: 'map', entries, range: { start, end: pos } };
        }
        if (text[pos] === '"' || text[pos] === "'") return { kind: 'scalar', value: quoted(), range: { start, end: pos } };
        while (pos < text.length && text[pos] !== '\n' && (!flow || !',]}'.includes(text[pos]))) pos++;
        let end = pos; while (text[end - 1] === ' ') end--;
        if (flow && /[{}[\],]/.test(text.slice(start, end))) return fail();
        return { kind: 'scalar', value: plain(text.slice(start, end)), range: { start, end } };
    };
    const inline = (): YValue => {
        const value = flowValue(false);
        while (line < lines.length && lines[line].end < pos) line++;
        if (line >= lines.length || pos !== lines[line].end) return fail();
        line++; return value;
    };
    const endOfBlock = () => Math.min(text.length, lines[line - 1].end + 1);
    const block = (indent: number, firstPosition?: number): YValue => {
        const start = firstPosition ?? lines[line].start + indent;
        if (firstPosition === undefined && text.slice(start, start + 2) === '- ') {
            const items: YValue[] = [];
            while (line < lines.length && lines[line].indent === indent) {
                pos = lines[line].start + indent;
                if (text.slice(pos, pos + 2) !== '- ') return fail(); pos += 2;
                const valueStart = pos;
                // Writer emits block maps as "- key: value" followed by indented entries.
                const remainder = text.slice(pos, lines[line].end);
                if (!/^[{[]/.test(remainder) && /:\s/.test(remainder)) items.push(block(indent + 2, valueStart));
                else items.push(inline());
            }
            return { kind: 'seq', items, range: { start, end: endOfBlock() } };
        }
        const entries: YEntry[] = [], keys = { values: new Set<unknown>(), texts: new Set<string>() };
        let first = firstPosition;
        while (line < lines.length && (first !== undefined || lines[line].indent === indent)) {
            pos = first ?? lines[line].start + indent; first = undefined;
            const k = key(); unique(keys, k);
            let value: YValue;
            if (pos === lines[line].end) {
                line++;
                if (line >= lines.length || lines[line].indent !== indent + 2) return fail();
                value = block(indent + 2);
            } else value = inline();
            entries.push({ key: k.key, keyRange: k.keyRange, value });
        }
        if (!entries.length) return fail();
        return { kind: 'map', entries, range: { start, end: endOfBlock() } } as YMap;
    };
    try { const result = block(0); return line === lines.length ? result : undefined; }
    catch (error) { if (error === unsupported || error instanceof RangeError) return undefined; throw error; }
}
