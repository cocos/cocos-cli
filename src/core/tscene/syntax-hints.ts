/**
 * Concrete fixes for YAML syntax errors hand-written `.tscene` / `.tprefab` text hits most:
 * unquoted text containing `: `, an unquoted `#` value (a comment), tab indentation. The parser's own
 * message names the symptom, often on the line after the cause; the hint names the line to change.
 */

const quote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const plain = (value: string) => value !== '' && !/^["'{[]/.test(value);

/** Unquoted `key: value` pairs in a block line (`key: value`) or a flow map (`{key: value, ...}`). */
function pairs(line: string): { key: string; value: string; start: number; end: number }[] {
    const found: { key: string; value: string; start: number; end: number }[] = [];
    const block = /^(\s*(?:-\s+)?)([^\s:{}[\],#"']+):[ ]+(.*?)\s*$/.exec(line);
    if (block && !block[3].startsWith('{') && !block[3].startsWith('[')) {
        const start = line.indexOf(block[3], block[1].length + block[2].length + 1);
        found.push({ key: block[2], value: block[3], start, end: start + block[3].length });
        return found;
    }
    // Flow map entries: the value runs to the next `,` or `}` at this level.
    const flow = /([{,]\s*)([^\s:{}[\],#"']+):[ ]+/g;
    for (let match; (match = flow.exec(line));) {
        const start = match.index + match[0].length;
        let end = start;
        while (end < line.length && line[end] !== ',' && line[end] !== '}') end++;
        const value = line.slice(start, end).trimEnd();
        found.push({ key: match[2], value, start, end: start + value.length });
    }
    return found;
}

function hintForLine(line: string, lineNumber: number): string | undefined {
    if (/^\s*\t/.test(line)) return `line ${lineNumber}: indent with spaces, not tabs`;
    for (const pair of pairs(line)) {
        if (!plain(pair.value)) continue;
        const rewritten = `${line.slice(0, pair.start)}${quote(pair.value)}${line.slice(pair.end)}`.trim();
        if (pair.value.startsWith('#') || /\s#/.test(pair.value)) {
            return `line ${lineNumber}: "#" starts a comment; quote the value: ${rewritten}`;
        }
        if (/:(\s|$)/.test(pair.value)) return `line ${lineNumber}: text containing ": " must be quoted: ${rewritten}`;
    }
    return undefined;
}

/** A fix for a syntax error at `offset`: checks its line, then the previous non-blank line. */
export function syntaxHint(text: string, offset: number): string | undefined {
    const lines = text.split(/\r?\n/);
    let index = text.slice(0, Math.max(0, Math.min(offset, text.length))).split(/\r?\n/).length - 1;
    for (let checked = 0; index >= 0 && checked < 2; index--) {
        const line = lines[index];
        if (line === undefined || !line.trim()) continue;
        const hint = hintForLine(line, index + 1);
        if (hint) return hint;
        checked++;
    }
    return undefined;
}
