import type { ClassInfo, FieldType, MetadataView } from '../metadata';
import { AssetIndex, normalizeAssetUuid } from './asset-index';
import { ASSET_FRAGMENT, assetFragment, fragmentUuid, isAssetReference, isReference, splitAssetFragment } from './common';
import { FieldKind, loadFormatDefaults } from './defaults';
import type { JsonObject, JsonValue } from './document/json';

const has = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const hex = (value: number) => value.toString(16).toUpperCase().padStart(2, '0');
const VALUE_MARKER = /^\$(Vec2|Vec3|Vec4|Quat|Size|Rect|Color)$/;
const FULL_UUID_FRAGMENT = /#([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?:@[^@#/\s]+)*)$/;
const MAX_INHERITANCE_DEPTH = 64;

const KNOWN_ASSET_CLASSES = new Set([
    'cc.Asset', 'cc.SpriteFrame', 'cc.Texture2D', 'cc.ImageAsset', 'cc.Prefab', 'cc.SceneAsset',
    'cc.Material', 'cc.EffectAsset', 'cc.AnimationClip', 'cc.Font', 'cc.TTFFont', 'cc.BitmapFont',
    'cc.LabelAtlas', 'cc.SpriteAtlas', 'cc.AudioClip', 'cc.JsonAsset', 'cc.TextAsset', 'cc.BufferAsset',
    'cc.ParticleAsset', 'cc.TiledMapAsset', 'cc.Mesh', 'cc.Skeleton', 'cc.PhysicsMaterial',
    'cc.VideoClip', 'cc.RenderTexture', 'cc.CubeMap', 'sp.SkeletonData',
    'dragonBones.DragonBonesAsset', 'dragonBones.DragonBonesAtlasAsset',
]);

export function sameJson(a: unknown, b: unknown): boolean {
    if (typeof a === 'number' || typeof b === 'number') return Object.is(a, b);
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        const other = b as unknown[];
        return a.length === other.length && a.every((item, index) => sameJson(item, other[index]));
    }
    const keysA = Object.keys(a as object);
    const keysB = Object.keys(b as object);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(key => has(b as object, key) && sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function isValueTypeObject(value: unknown, cid: string, defaults = loadFormatDefaults()): value is JsonObject {
    const keys = defaults.valueTypes[cid];
    if (!keys || !isObject(value) || value.__type__ !== cid) return false;
    const own = Object.keys(value);
    return own.length === keys.length + 1 && keys.every(key => typeof value[key] === 'number' && Number.isFinite(value[key] as number));
}

export function withValueDefaults(value: JsonObject, type: string, defaults = loadFormatDefaults()): JsonObject {
    const keys = defaults.valueTypes[type];
    const table = defaults.classes.get(type);
    if (!keys || !table || keys.every(key => key in value)) return value;
    const out: JsonObject = { __type__: type };
    for (const key of keys) {
        const fallback = table.byName.get(key)?.default;
        if (key in value) out[key] = value[key];
        else if (fallback && 'value' in fallback) out[key] = fallback.value as JsonValue;
        else return value;
    }
    return out;
}

export function colorHex(value: Record<string, unknown>): string | undefined {
    const channels = ['r', 'g', 'b', 'a'].map(key => value[key]);
    if (!channels.every(c => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255 && !Object.is(c, -0))) return undefined;
    const [r, g, b, a] = channels as number[];
    return `#${hex(r)}${hex(g)}${hex(b)}${a === 255 ? '' : hex(a)}`;
}

export function parseColorHex(text: string): JsonObject | undefined {
    const match = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(text);
    if (!match) return undefined;
    const n = (i: number) => parseInt(match[1].slice(i, i + 2), 16);
    return { __type__: 'cc.Color', r: n(0), g: n(2), b: n(4), a: match[2] ? parseInt(match[2], 16) : 255 };
}

export function compactValueType(value: JsonObject, cid: string, defaults = loadFormatDefaults()): number[] | string | undefined {
    if (!isValueTypeObject(value, cid, defaults)) return undefined;
    if (cid === 'cc.Color') return colorHex(value);
    return defaults.valueTypes[cid].map(key => value[key] as number);
}

export function expandValueType(compact: unknown, cid: string, defaults = loadFormatDefaults()): JsonObject | undefined {
    if (cid === 'cc.Color' && typeof compact === 'string') return parseColorHex(compact);
    const keys = defaults.valueTypes[cid];
    if (!keys || !Array.isArray(compact) || compact.length !== keys.length || !compact.every(v => typeof v === 'number' && Number.isFinite(v))) return undefined;
    const out: JsonObject = { __type__: cid };
    keys.forEach((key, index) => { out[key] = compact[index] as number; });
    return out;
}

function unwrapEnumTable(kind: { enum: Record<string, number | string> } | Record<string, number | string>): Record<string, number | string> {
    return typeof (kind as any).enum === 'object' && (kind as any).enum !== null
        ? (kind as { enum: Record<string, number | string> }).enum
        : kind as Record<string, number | string>;
}

function unwrapBitmaskTable(kind: { bitmask: Record<string, number> } | Record<string, number>): Record<string, number> {
    return typeof (kind as any).bitmask === 'object' && (kind as any).bitmask !== null
        ? (kind as { bitmask: Record<string, number> }).bitmask
        : kind as Record<string, number>;
}

export function enumSymbol(kind: { enum: Record<string, number | string> } | Record<string, number | string>, value: unknown): string | undefined {
    if (typeof value !== 'number' && typeof value !== 'string') return undefined;
    const symbols = unwrapEnumTable(kind);
    for (const [name, symbolValue] of Object.entries(symbols)) {
        if (Object.is(symbolValue, value)) return name;
    }
    return undefined;
}

export function bitmaskSymbols(kind: { bitmask: Record<string, number> } | Record<string, number>, value: unknown): string[] | undefined {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff || Object.is(value, -0)) return undefined;
    const table = unwrapBitmaskTable(kind);
    const bits = new Map<number, string>();
    for (const [name, symbolValue] of Object.entries(table)) {
        if (symbolValue > 0 && Number.isInteger(Math.log2(symbolValue)) && !bits.has(symbolValue)) bits.set(symbolValue, name);
    }
    const names: string[] = [];
    let rest = value;
    for (const bit of [...bits.keys()].sort((a, b) => a - b)) {
        if ((rest & bit) >>> 0 === bit) {
            names.push(bits.get(bit)!);
            rest = (rest & ~bit) >>> 0;
        }
    }
    return rest === 0 ? names : undefined;
}

export function decodeBitmask(kind: { bitmask: Record<string, number> } | Record<string, number>, names: unknown[]): number | undefined {
    const table = unwrapBitmaskTable(kind);
    let value = 0;
    for (const name of names) {
        if (typeof name !== 'string' || !has(table, name)) return undefined;
        value = (value | table[name]) >>> 0;
    }
    return value;
}

export function fieldTypeFromFormatKind(kind: FieldKind | undefined): FieldType | undefined {
    if (!kind) return undefined;
    if ('value' in kind) return { kind: 'class', cid: kind.value };
    if ('arrayOf' in kind) return { kind: 'array', element: { kind: 'class', cid: kind.arrayOf } };
    if ('object' in kind) return { kind: 'class', cid: kind.object };
    if ('arrayOfObject' in kind) return { kind: 'array', element: { kind: 'class', cid: kind.arrayOfObject } };
    if ('enum' in kind) return { kind: 'enum', symbols: kind.enum, dynamic: Boolean(kind.open) };
    if ('bitmask' in kind) return { kind: 'bitmask', symbols: kind.bitmask, dynamic: Boolean(kind.open) };
    return undefined;
}

export function classKindOf(cid: string, metadata?: MetadataView, defaults = loadFormatDefaults()): ClassInfo['kind'] | undefined {
    if (cid === 'cc.Node' || cid === 'cc.Scene') return 'node';
    if (defaults.valueTypes[cid]) return 'value';
    if (KNOWN_ASSET_CLASSES.has(cid)) return 'asset';
    const cls = metadata?.classes[cid];
    if (cls) return cls.kind;
    const table = defaults.classes.get(cid);
    if (table) return table.kind;
    return undefined;
}

function derivesFrom(cid: string, base: string, metadata?: MetadataView, defaults = loadFormatDefaults()): boolean {
    if (cid === base) return true;
    for (let current: string | null = cid, guard = 0; current && guard < MAX_INHERITANCE_DEPTH; guard++) {
        if (current === base) return true;
        const cls: ClassInfo | undefined = metadata?.classes[current];
        if (cls) {
            current = cls.base;
            continue;
        }
        const table = defaults.classes.get(current);
        if (table) {
            current = table.base;
            continue;
        }
        if (KNOWN_ASSET_CLASSES.has(current) && base === 'cc.Asset') return true;
        break;
    }
    return false;
}

export function resolveFieldType(cid: string, fieldKey: string, metadata?: MetadataView, defaults = loadFormatDefaults()): FieldType {
    const cls = metadata?.classes[cid];
    let metaField = cls?.fields[fieldKey];
    if (!metaField && cls) {
        metaField = Object.values(cls.fields).find(f => f.public === fieldKey || f.aliases.includes(fieldKey));
    }
    const isUserClass = Boolean(cls?.source);
    const table = isUserClass ? undefined : defaults.classes.get(cid);
    const formatField = table?.byName.get(fieldKey) ?? table?.byPublic.get(fieldKey) ?? table?.byAlias.get(fieldKey);
    const fromFormat = fieldTypeFromFormatKind(formatField?.kind);
    if (fromFormat && (fromFormat.kind === 'enum' || fromFormat.kind === 'bitmask') && metaField?.type.kind !== 'enum' && metaField?.type.kind !== 'bitmask') {
        return fromFormat;
    }
    if (metaField && metaField.type.kind !== 'unknown') {
        return metaField.type;
    }
    if (fromFormat) return fromFormat;
    if (formatField && 'value' in formatField.default) {
        const def = formatField.default.value;
        if (typeof def === 'string') return { kind: 'primitive', name: 'string' };
        if (typeof def === 'number') return { kind: 'primitive', name: 'number' };
        if (typeof def === 'boolean') return { kind: 'primitive', name: 'boolean' };
        if (isObject(def) && isObject(def.$object) && typeof def.$object.__type__ === 'string') {
            return { kind: 'class', cid: def.$object.__type__ };
        }
    }
    return metaField?.type ?? { kind: 'unknown', reason: 'unmapped' };
}

export class ValueCodecError extends Error {
    readonly status: 'error' | 'not-found' | 'ambiguous';
    readonly code?: string;
    readonly candidates?: string[];
    constructor(message: string, options: { status?: 'error' | 'not-found' | 'ambiguous'; code?: string; candidates?: string[] } = {}) {
        super(message);
        this.name = 'ValueCodecError';
        this.status = options.status ?? 'error';
        this.code = options.code;
        this.candidates = options.candidates;
    }
}

export interface ValueCodecContext {
    metadata?: MetadataView;
    assets?: AssetIndex;
    current?: JsonValue;
    fallback?: JsonValue;
    fieldName?: string;
}

function formatAssetString(path: string, uuid: string | undefined): JsonValue {
    if (uuid !== undefined) {
        const fragment = assetFragment(path, uuid);
        return fragment !== undefined ? `${path}#${fragment}` : `${path}#${uuid}`;
    }
    if (ASSET_FRAGMENT.test(path)) return { $raw: { __path__: path } };
    return path;
}

function encodeAssetValue(raw: JsonObject, ctx?: ValueCodecContext): JsonValue {
    const rawUuid = typeof raw.__uuid__ === 'string' ? raw.__uuid__ : undefined;
    const rawPath = typeof raw.__path__ === 'string' ? raw.__path__ : undefined;
    const assets = ctx?.assets;
    if (assets) {
        if (rawPath !== undefined && rawPath.startsWith('asset://')) {
            const byAlias = assets.lookupAlias(rawPath);
            if (byAlias.status === 'found') return byAlias.canonicalRef;
            if (rawUuid === undefined) return { $raw: raw };
        } else if (rawPath !== undefined) {
            const byUrl = assets.values().filter(item => item.url === rawPath);
            const byPath = byUrl.length === 1 ? { status: 'found' as const, entry: byUrl[0] } : assets.lookupPath(rawPath);
            if (byPath.status === 'found') {
                if (rawUuid !== undefined) {
                    const byUuid = assets.lookup(rawUuid);
                    if (byUuid.status === 'found') {
                        const normPath = normalizeAssetUuid(byPath.entry.uuid);
                        const normUuid = normalizeAssetUuid(byUuid.entry.uuid);
                        if (normPath && normUuid && normPath.toLowerCase() !== normUuid.toLowerCase()) {
                            return { $raw: raw };
                        }
                    }
                }
                return formatAssetString(byPath.entry.pathUrl || rawPath, byPath.entry.uuid);
            }
            if (rawUuid === undefined) return formatAssetString(rawPath, undefined);
        }
        if (rawUuid !== undefined) {
            const byUuid = assets.lookup(rawUuid);
            if (byUuid.status === 'found') return formatAssetString(byUuid.entry.pathUrl, byUuid.entry.uuid);
            if (rawPath !== undefined && rawPath.startsWith('db://')) return formatAssetString(rawPath, rawUuid);
            return `uuid://${rawUuid}`;
        }
    }
    if (rawPath) {
        if (!rawPath.startsWith('db://')) return { $raw: raw };
        return formatAssetString(rawPath, rawUuid);
    }
    if (rawUuid !== undefined) return `uuid://${rawUuid}`;
    return { $raw: raw };
}

export function encode(raw: JsonValue, fieldType?: FieldType | null, ctx?: ValueCodecContext): JsonValue {
    const type: FieldType = fieldType ?? { kind: 'unknown', reason: 'unspecified' };
    if (raw === null || typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') {
        if (type.kind === 'enum') {
            const sym = enumSymbol(type.symbols, raw);
            if (sym !== undefined) return sym;
        }
        if (type.kind === 'bitmask') {
            const syms = bitmaskSymbols(type.symbols, raw);
            if (syms !== undefined) return syms;
        }
        return raw;
    }
    if (typeof raw === 'string') {
        if (type.kind === 'enum') {
            const sym = enumSymbol(type.symbols, raw);
            if (sym !== undefined) return sym;
            return { $raw: raw };
        }
        if (type.kind === 'bitmask') return { $raw: raw };
        if (type.kind === 'class' && type.cid === 'cc.Color' && /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(raw)) {
            return { $raw: raw };
        }
        const isAssetField = type.kind === 'class' && classKindOf(type.cid, ctx?.metadata) === 'asset';
        if ((type.kind === 'unknown' || isAssetField) && (raw.startsWith('db://') || raw.startsWith('uuid://') || raw.startsWith('asset://'))) {
            return { $raw: raw };
        }
        return raw;
    }
    if (Array.isArray(raw)) {
        const elementType: FieldType = type.kind === 'array' ? type.element : { kind: 'unknown', reason: 'untyped-array-element' };
        return raw.map(item => encode(item, elementType, ctx));
    }
    if (isObject(raw)) {
        if (isReference(raw)) {
            return raw.__id__ === 0 ? { $ref: { asset: true } } : { $ref: { objectIndex: raw.__id__ } };
        }
        if (isAssetReference(raw)) {
            return encodeAssetValue(raw, ctx);
        }
        const defaults = loadFormatDefaults();
        const objType = typeof raw.__type__ === 'string' ? raw.__type__ : undefined;
        if (objType) {
            if (objType === 'TypedArray' || objType === 'TypedArrayRef') return { $raw: raw };
            if (defaults.valueTypes[objType]) {
                const compact = compactValueType(withValueDefaults(raw, objType, defaults), objType, defaults);
                if (compact !== undefined) {
                    if (type.kind === 'class' && type.cid === objType) return compact;
                    return { [`$${objType.slice(3)}`]: compact };
                }
                return { $raw: raw };
            }
            const cls = ctx?.metadata?.classes[objType];
            const table = cls?.source ? undefined : defaults.classes.get(objType);
            const hasKnownFields = (cls && cls.fieldCoverage !== 'opaque' && cls.fieldCoverage !== 'reference-only' && Object.keys(cls.fields).length > 0)
                || (table && !table.custom && table.fields.length > 0);
            if (type.kind === 'class' && type.cid === objType && hasKnownFields) {
                const out: JsonObject = {};
                for (const [key, item] of Object.entries(raw)) {
                    if (key === '__type__') continue;
                    const ft = resolveFieldType(objType, key, ctx?.metadata, defaults);
                    out[key.startsWith('$') ? `$${key}` : key] = encode(item, ft, ctx);
                }
                return out;
            }
            return { $raw: raw };
        }
        if (type.kind === 'object') {
            const out: JsonObject = {};
            for (const [key, item] of Object.entries(raw)) {
                const ft = type.fields[key] ?? { kind: 'unknown', reason: 'unmapped-object-field' };
                out[key.startsWith('$') ? `$${key}` : key] = encode(item, ft, ctx);
            }
            return out;
        }
        const keys = Object.keys(raw);
        if (keys.length === 1 && (keys[0] === '$raw' || keys[0] === '$ref' || VALUE_MARKER.test(keys[0]))) {
            return { $raw: raw };
        }
        const out: JsonObject = {};
        for (const [key, item] of Object.entries(raw)) {
            out[key] = encode(item, { kind: 'unknown', reason: 'plain-object' }, ctx);
        }
        return out;
    }
    return raw;
}

export function splitAssetRefInput(text: string): { path?: string; alias?: string; uuid?: string } {
    if (text.startsWith('asset://')) return { alias: text };
    if (text.startsWith('uuid://')) return { uuid: text.slice('uuid://'.length) };
    if (text.startsWith('db://')) {
        const split = splitAssetFragment(text);
        if (split.fragment !== undefined) {
            const uuid = fragmentUuid(split.path, split.fragment);
            if (uuid !== undefined) return { path: split.path, uuid };
        }
        const fullMatch = FULL_UUID_FRAGMENT.exec(text);
        if (fullMatch) return { path: text.slice(0, fullMatch.index), uuid: fullMatch[1] };
        return { path: text };
    }
    return { uuid: text };
}

export function decode(input: unknown, fieldType?: FieldType | null, ctx?: ValueCodecContext): JsonValue {
    const type: FieldType = fieldType ?? { kind: 'unknown', reason: 'unspecified' };
    const label = ctx?.fieldName ?? 'field';

    if (isObject(input)) {
        const keys = Object.keys(input);
        if (keys.length === 1 && keys[0] === '$raw') return input.$raw as JsonValue;
        if (keys.length === 1 && VALUE_MARKER.test(keys[0])) {
            const cid = `cc.${keys[0].slice(1)}`;
            const inner = input[keys[0]];
            const defaults = loadFormatDefaults();
            if (Array.isArray(inner) && inner.length > 0 && inner.every(item => Array.isArray(item) || typeof item === 'string')) {
                return inner.map(item => {
                    const expanded = expandValueType(item, cid, defaults);
                    if (!expanded) throw new ValueCodecError(`Invalid ${cid} value`);
                    return expanded;
                });
            }
            const expanded = expandValueType(inner, cid, defaults);
            if (!expanded) throw new ValueCodecError(`Invalid ${cid} value`);
            return expanded;
        }
    }

    switch (type.kind) {
        case 'primitive':
            if (input === null) return null;
            if (type.name === 'number' && typeof input === 'number' && Number.isFinite(input)) return input;
            if (type.name === 'boolean' && typeof input === 'boolean') return input;
            if (type.name === 'string' && typeof input === 'string') return input;
            throw new ValueCodecError(`${label} expects ${type.name}, got ${JSON.stringify(input)}`);
        case 'enum': {
            if (input === null) return null;
            if (typeof input === 'string' && has(type.symbols, input.trim())) return type.symbols[input.trim()];
            if (typeof input === 'number' && Number.isFinite(input)) return input;
            throw new ValueCodecError(`Invalid enum value ${JSON.stringify(input)} for ${label}`);
        }
        case 'bitmask': {
            if (input === null) return null;
            if (typeof input === 'number' && Number.isInteger(input)) return input;
            if (typeof input === 'string' && has(type.symbols, input.trim())) return type.symbols[input.trim()];
            if (Array.isArray(input)) {
                const decoded = decodeBitmask(type.symbols, input);
                if (decoded !== undefined) return decoded;
            }
            throw new ValueCodecError(`Invalid bitmask value ${JSON.stringify(input)} for ${label}`);
        }
        case 'class': {
            const defaults = loadFormatDefaults();
            if (defaults.valueTypes[type.cid]) {
                if (input === null) return null;
                const expanded = expandValueType(input, type.cid, defaults);
                if (expanded) return expanded;
            }
            if (typeof input === 'string' && derivesFrom(type.cid, 'cc.Asset', ctx?.metadata, defaults)) {
                const split = splitAssetRefInput(input);
                const out: JsonObject = {};
                if (split.uuid) out.__uuid__ = split.uuid;
                if (split.alias) out.__path__ = split.alias;
                else if (split.path) out.__path__ = split.path;
                out.__expectedType__ = type.cid;
                return out;
            }
            return input as JsonValue;
        }
        case 'array':
            if (input === null) return null;
            if (!Array.isArray(input)) throw new ValueCodecError(`Expected array for ${label}`);
            return input.map((item, i) => decode(item, type.element, { ...ctx, fieldName: `${label}[${i}]` }));
        default:
            return input as JsonValue;
    }
}
