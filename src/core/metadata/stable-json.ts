import { createHash } from 'node:crypto';

export function stableJson(value: unknown): string {
    return serialize(value);
}

function serialize(value: unknown): string {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return JSON.stringify(value);
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error(`Non-finite number in canonical JSON: ${value}`);
        }
        return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(item => (item === undefined ? 'null' : serialize(item))).join(',')}]`;
    }
    if (typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, entry]) => entry !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${serialize(entry)}`).join(',')}}`;
    }
    throw new Error(`Unsupported value in canonical JSON: ${typeof value}`);
}

export function sha256(content: string | Buffer): string {
    return createHash('sha256').update(content).digest('hex');
}
