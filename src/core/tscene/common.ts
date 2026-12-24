import { createHash } from 'node:crypto';
import utils from '../base/utils';
import { FORMAT_HEADER, SceneKind, textSceneKindOf } from './format-registry';

export { FORMAT_HEADER, SceneKind, textSceneKindOf };

export type Json = null | boolean | number | string | Json[] | JsonObject;
export interface JsonObject {
    [key: string]: Json;
}

export const HEAD_TYPE: Readonly<Record<SceneKind, string>> = { scene: 'cc.SceneAsset', prefab: 'cc.Prefab' };
export const HEAD_FIELD: Readonly<Record<SceneKind, string>> = { scene: 'scene', prefab: 'data' };
export const ROOT_TYPE: Readonly<Record<SceneKind, string>> = { scene: 'cc.Scene', prefab: 'cc.Node' };

export const RESERVED_BLOCK_KEYS = new Set([
    'id',
    'parentId',
    '_id',
    'instance',
    'rotation',
    '-Components',
    '$fields',
    '$editorExtras',
    '$asset',
    '$raw',
    '$instance',
]);

export const TAIL_KEYS = ['$types', '$objects'] as const;
export const TOP_LEVEL_RESERVED_KEYS: ReadonlySet<string> = new Set(['format', 'version', ...TAIL_KEYS]);

export function blockAddressKey(address: string): string {
    return TOP_LEVEL_RESERVED_KEYS.has(address) ? `"${address}"` : address;
}

export const DEFAULT_LAYER = 1073741824;
export const ASSET_PREFIXES: readonly string[] = ['db://', 'uuid://', 'asset://'];

export const isObject = (value: unknown): value is JsonObject =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export const isReference = (value: unknown): value is { __id__: number } =>
    isObject(value) && Object.keys(value).length === 1 && typeof value.__id__ === 'number';

export const isAssetReference = (value: unknown): boolean =>
    isObject(value) &&
    (typeof value.__uuid__ === 'string' || typeof value.__path__ === 'string') &&
    Object.keys(value).every(key => key === '__uuid__' || key === '__path__' || key === '__expectedType__');

export function derivedObjectId(kind: SceneKind, sceneUuid: string, address: string, component?: string): string {
    if (kind === 'prefab') return '';
    return createHash('sha256')
        .update(`${sceneUuid}\0${address}${component === undefined ? '' : `\0${component}`}`)
        .digest('base64url')
        .slice(0, 22);
}

const HEX_UUID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})((?:@[^@]+)*)$/;
export const ASSET_FRAGMENT = /#([0-9a-zA-Z+/]{22}(?:@[^@#/\s]*)*)$/;
const HEX_ASSET_FRAGMENT = /#([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?:@[^@#/\s]*)*)$/;

export function normalizeAssetUuid(uuid: string): string {
    const atIndex = uuid.indexOf('@');
    if (atIndex === -1) return uuid.toLowerCase();
    // Preserve case of symbolic sub-asset suffix (e.g., `@spriteFrame`).
    return uuid.slice(0, atIndex).toLowerCase() + uuid.slice(atIndex);
}

export function subAssetId(name: string): string {
    const hash = createHash('md5').update(name).digest('hex');
    return hash[0] + hash[6] + hash[16] + hash[25] + hash[31];
}

export function assetFragment(path: string, uuid: string): string | undefined {
    const normalized = normalizeAssetUuid(uuid);
    const match = HEX_UUID.exec(normalized);
    if (!match) return undefined;
    const ids = match[2] ? match[2].slice(1).split('@') : [];
    const names = path.split('@').slice(1).slice(-ids.length);
    const parts = ids.map((id, i) => (names.length === ids.length && subAssetId(names[i]) === id ? '' : id));
    return utils.UUID.compressUUID(match[1], true) + parts.map(part => `@${part}`).join('');
}

export function splitAssetFragment(text: string): { path: string; fragment?: string } {
    const match = ASSET_FRAGMENT.exec(text) ?? HEX_ASSET_FRAGMENT.exec(text);
    return match ? { path: text.slice(0, match.index), fragment: match[1] } : { path: text };
}

export function fragmentUuid(path: string, fragment: string): string | undefined {
    const [base, ...ids] = fragment.split('@');
    const uuid = HEX_UUID.test(base.toLowerCase()) ? base.toLowerCase() : utils.UUID.decompressUUID(base);
    if (!HEX_UUID.test(uuid) || /@/.test(uuid)) return undefined;
    const names = path.split('@').slice(1).slice(-ids.length);
    if (ids.some(id => id === '') && names.length !== ids.length) return undefined;
    return uuid + ids.map((id, i) => `@${id === '' ? subAssetId(names[i]) : id}`).join('');
}

export function parseComponentKey(key: string): { type: string; occurrence: number; tag?: string } | undefined {
    const tilde = key.lastIndexOf('~');
    if (tilde === -1) {
        return key.length > 0 ? { type: key, occurrence: 1 } : undefined;
    }
    const type = key.slice(0, tilde);
    const suffix = key.slice(tilde + 1);
    if (!type || !suffix) return undefined;
    if (/^[1-9][0-9]*$/.test(suffix)) {
        const occurrence = Number(suffix);
        if (occurrence < 2 || !Number.isSafeInteger(occurrence)) return undefined;
        return { type, occurrence };
    }
    if (/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(suffix)) {
        return { type, occurrence: 1, tag: suffix };
    }
    return undefined;
}

export const componentKey = (type: string, occurrence: number, tag?: string): string =>
    tag !== undefined ? `${type}~${tag}` : (occurrence === 1 ? type : `${type}~${occurrence}`);

export const looksLikeCid = (text: string): boolean =>
    /^[0-9a-zA-Z+/]{22,23}$/.test(text) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text);
