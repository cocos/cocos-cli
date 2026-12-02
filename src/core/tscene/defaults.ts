import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI_ROOT } from '../metadata/identity';

export type DefaultJson = null | boolean | number | string | DefaultJson[] | { [key: string]: DefaultJson };

export type FieldDefault = { value: DefaultJson } | { absent: true } | { unknown: string };

export type FieldKind =
    | { value: string }
    | { arrayOf: string }
    | { object: string }
    | { arrayOfObject: string }
    | { enum: Record<string, number>; open?: boolean }
    | { bitmask: Record<string, number>; open?: boolean }
    | null;

export interface FormatField {
    name: string;
    public: string;
    default: FieldDefault;
    kind: FieldKind;
    alias?: string;
}

export interface FormatClass {
    cid: string;
    short: string;
    kind: 'component' | 'node' | 'value' | 'object' | 'asset';
    base: string | null;
    constructible: boolean;
    custom?: boolean;
    fields: FormatField[];
}

export interface DefaultsTable {
    format: number;
    engineVersion: string;
    valueTypes: Record<string, string[]>;
    classes: Record<string, FormatClass>;
}

export interface ClassTable extends FormatClass {
    byName: Map<string, FormatField>;
    byPublic: Map<string, FormatField>;
    byAlias: Map<string, FormatField>;
}

export interface FormatDefaults {
    version: number;
    hash: string;
    classes: Map<string, ClassTable>;
    byShort: Map<string, string>;
    valueTypes: Record<string, string[]>;
}

const DEFAULTS_FILE = join(CLI_ROOT, 'static/tscene/defaults.json');

let cachedDefaults: FormatDefaults | undefined;

export function loadFormatDefaults(): FormatDefaults {
    if (cachedDefaults) return cachedDefaults;
    const text = readFileSync(DEFAULTS_FILE, 'utf8').replace(/\r\n/g, '\n');
    const hash = createHash('sha256').update(text).digest('hex');
    const table = JSON.parse(text) as DefaultsTable;
    const classes = new Map<string, ClassTable>();
    const byShort = new Map<string, string>();
    for (const info of Object.values(table.classes)) {
        classes.set(info.cid, {
            ...info,
            byName: new Map(info.fields.map(field => [field.name, field])),
            byPublic: new Map(info.fields.map(field => [field.public, field])),
            byAlias: new Map(info.fields.flatMap(field => (field.alias ? [[field.alias, field] as const] : []))),
        });
        if (info.kind === 'component') {
            byShort.set(info.short, info.cid);
        }
    }
    cachedDefaults = { version: table.format, hash, classes, byShort, valueTypes: table.valueTypes };
    return cachedDefaults;
}
