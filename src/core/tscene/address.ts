/** Reversible addresses in one ordered tree snapshot. No engine dependencies. */
export interface AddressSegment { name: string; occurrence: number; tag?: string }
export const SEMANTIC_TAG_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export function isValidStickyTag(tag: string): boolean {
    if (/^[1-9][0-9]*$/.test(tag)) {
        const n = Number(tag);
        return Number.isSafeInteger(n) && n >= 2;
    }
    return SEMANTIC_TAG_PATTERN.test(tag);
}

export const AddressErrorCode = {
    UNTERMINATED_QUOTE: 'ADDRESS_UNTERMINATED_QUOTE',
    INVALID_ESCAPE: 'ADDRESS_INVALID_ESCAPE',
    EMPTY_SEGMENT: 'ADDRESS_EMPTY_SEGMENT',
    INVALID_OCCURRENCE: 'ADDRESS_INVALID_OCCURRENCE',
    INVALID_SLASH: 'ADDRESS_INVALID_SLASH',
    RESERVED_CHARACTER: 'ADDRESS_RESERVED_CHARACTER',
    UNEXPECTED_CHARACTER: 'ADDRESS_UNEXPECTED_CHARACTER',
    UNPAIRED_SURROGATE: 'ADDRESS_UNPAIRED_SURROGATE',
} as const;

export type AddressErrorCode = typeof AddressErrorCode[keyof typeof AddressErrorCode];

export class AddressSyntaxError extends Error {
    constructor(public readonly code: AddressErrorCode, public readonly offset: number, message: string,
        public readonly segmentIndex?: number) {
        super(message);
        this.name = 'AddressSyntaxError';
    }
}

const control = (code: number) => code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
const high = (code: number) => code >= 0xd800 && code <= 0xdbff;
const low = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const fail = (code: AddressErrorCode, offset: number, message: string, segmentIndex?: number): never => {
    throw new AddressSyntaxError(code, offset, message, segmentIndex);
};

function checkSurrogates(name: string, origins?: { offset: number; escaped: boolean }[], segmentIndex?: number) {
    for (let i = 0; i < name.length; i++) {
        const code = name.charCodeAt(i);
        if (high(code) && low(name.charCodeAt(i + 1))) { i++; continue; }
        if (high(code) || low(code)) {
            const origin = origins?.[i];
            fail(
                origin?.escaped ? AddressErrorCode.INVALID_ESCAPE : AddressErrorCode.UNPAIRED_SURROGATE,
                origin?.offset ?? i,
                'Unpaired UTF-16 surrogate',
                segmentIndex,
            );
        }
    }
}

function bareViolation(name: string): number {
    if (['.', '..', '$'].includes(name) || /^[+\-%]/.test(name)) return 0;
    for (let i = 0; i < name.length; i++) {
        if ('/~"\\:'.includes(name[i]) || control(name.charCodeAt(i))) return i;
        if ((i === 0 || i >= name.trimEnd().length) && name[i].trim() === '') return i;
    }
    return -1;
}

export function encodeAddress(segments: readonly AddressSegment[]): string {
    return segments.length === 0 ? '.' : segments.map(({ name, occurrence, tag }, segmentIndex) => {
        checkSurrogates(name, undefined, segmentIndex);
        if (tag !== undefined) {
            if (!SEMANTIC_TAG_PATTERN.test(tag)) {
                fail(AddressErrorCode.INVALID_OCCURRENCE, 0, `Invalid semantic tag "${tag}"`, segmentIndex);
            }
        } else if (!Number.isSafeInteger(occurrence) || occurrence < 1) {
            fail(AddressErrorCode.INVALID_OCCURRENCE, 0, 'Occurrence must be a positive safe integer', segmentIndex);
        }
        const quoted = name.length === 0 || bareViolation(name) !== -1;
        let text = name;
        if (quoted) {
            text = '"';
            for (const char of name) {
                const escapes: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
                text += escapes[char] ?? (control(char.charCodeAt(0)) ? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}` : char);
            }
            text += '"';
        }
        if (tag !== undefined) return `${text}~${tag}`;
        return text + (occurrence === 1 ? '' : `~${occurrence}`);
    }).join('/');
}

export function decodeAddress(text: string): AddressSegment[] {
    if (text === '.') return [];
    if (!text.length) fail(AddressErrorCode.EMPTY_SEGMENT, 0, 'Empty address');
    if (text[0] === '/') fail(AddressErrorCode.INVALID_SLASH, 0, 'Leading slash is not an internal address');
    const result: AddressSegment[] = [];
    let i = 0;
    while (i < text.length) {
        const start = i;
        if (text[i] === '/') fail(AddressErrorCode.EMPTY_SEGMENT, i, 'Empty segment');
        let name = '';
        const origins: { offset: number; escaped: boolean }[] = [];
        const append = (value: string, offset: number, escaped: boolean) => {
            name += value;
            for (let j = 0; j < value.length; j++) origins.push({ offset: offset + (escaped ? 0 : j), escaped });
        };
        if (text[i] === '"') {
            i++;
            while (i < text.length && text[i] !== '"') {
                const offset = i;
                const char = text[i++];
                if (char === '\\') {
                    const escape = text[i++];
                    const escapes: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t' };
                    if (escape === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i, i + 4))) {
                        append(String.fromCharCode(parseInt(text.slice(i, i + 4), 16)), offset, true);
                        i += 4;
                    } else if (Object.prototype.hasOwnProperty.call(escapes, escape)) {
                        append(escapes[escape], offset, true);
                    } else {
                        checkSurrogates(name, origins);
                        fail(AddressErrorCode.INVALID_ESCAPE, offset, 'Invalid escape');
                    }
                } else {
                    if (control(char.charCodeAt(0))) {
                        checkSurrogates(name, origins);
                        fail(AddressErrorCode.RESERVED_CHARACTER, offset, 'Control character must be escaped');
                    }
                    append(char, offset, false);
                }
                // A low surrogate without a preceding high surrogate is already invalid.
                const last = name.charCodeAt(name.length - 1);
                if (low(last) && !high(name.charCodeAt(name.length - 2))) checkSurrogates(name, origins);
                if (name.length > 1 && high(name.charCodeAt(name.length - 2)) && !low(last)) checkSurrogates(name, origins);
            }
            checkSurrogates(name, origins);
            if (i === text.length) fail(AddressErrorCode.UNTERMINATED_QUOTE, start, 'Unterminated quoted name');
            i++;
            if (i < text.length && text[i] !== '~' && text[i] !== '/') {
                fail(AddressErrorCode.UNEXPECTED_CHARACTER, i, 'Unexpected character after quoted name');
            }
        } else {
            while (i < text.length && text[i] !== '/' && text[i] !== '~') {
                const char = text[i];
                const code = text.charCodeAt(i);
                if (high(code) && !low(text.charCodeAt(i + 1)) || low(code) && !high(text.charCodeAt(i - 1))) {
                    fail(AddressErrorCode.UNPAIRED_SURROGATE, i, 'Unpaired UTF-16 surrogate');
                }
                if ('"\\:'.includes(char) || control(code) || (i === start && (/^[+\-%]$/.test(char) || char.trim() === ''))) {
                    fail(AddressErrorCode.RESERVED_CHARACTER, i, 'Reserved character in bare name');
                }
                append(char, i++, false);
            }
            if (!name.length) fail(AddressErrorCode.EMPTY_SEGMENT, start, 'Empty segment');
            const violation = bareViolation(name);
            if (violation !== -1) fail(AddressErrorCode.RESERVED_CHARACTER, start + violation, 'Reserved bare name or edge whitespace');
        }
        let occurrence = 1;
        let tag: string | undefined;
        if (text[i] === '~') {
            const offset = i++;
            const suffixStart = i;
            while (i < text.length && text[i] !== '/') i++;
            const suffix = text.slice(suffixStart, i);
            if (/^[1-9][0-9]*$/.test(suffix)) {
                occurrence = Number(suffix);
                if (!Number.isSafeInteger(occurrence) || occurrence < 2) {
                    fail(AddressErrorCode.INVALID_OCCURRENCE, offset, 'Invalid occurrence suffix');
                }
            } else if (SEMANTIC_TAG_PATTERN.test(suffix)) {
                tag = suffix;
            } else {
                fail(AddressErrorCode.INVALID_OCCURRENCE, offset, 'Invalid occurrence or semantic tag suffix');
            }
        }
        result.push(tag !== undefined ? { name, occurrence: 1, tag } : { name, occurrence });
        if (i < text.length) {
            if (i === text.length - 1) fail(AddressErrorCode.INVALID_SLASH, i, 'Trailing slash is not an internal address');
            i++;
        }
    }
    return result;
}

function withOffset<T>(offset: number, action: () => T): T {
    try { return action(); } catch (error) {
        if (error instanceof AddressSyntaxError) throw new AddressSyntaxError(error.code, error.offset + offset, error.message, error.segmentIndex);
        throw error;
    }
}

export function normalizeAddressInput(text: string): string {
    if (['/', '$', '$/', '.'].includes(text)) return '.';
    const prefix = text.startsWith('$/') ? 2 : text.startsWith('/') ? 1 : 0;
    return withOffset(prefix, () => encodeAddress(decodeAddress(text.slice(prefix))));
}

export function parseOperationAddress(text: string, { normalizeInput = false } = {}) {
    const operation = text[0] === '+' || text[0] === '-' ? text[0] as '+' | '-' : null;
    return withOffset(operation ? 1 : 0, () => {
        const input = operation ? text.slice(1) : text;
        const address = normalizeInput ? normalizeAddressInput(input) : encodeAddress(decodeAddress(input));
        return { operation, address, path: decodeAddress(address) };
    });
}
