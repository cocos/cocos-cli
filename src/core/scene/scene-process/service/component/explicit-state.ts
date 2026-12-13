import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { CCClass, Component, Node, js } from 'cc';
import { queryRegisteredService } from '../core/decorator';

const TEXT_EXTRAS_KEY = 'tscene';
export function isTextSceneFile(path: string): boolean {
    return /\.(?:tscene|tprefab)$/i.test(path);
}

function tracksExplicitFields(): boolean {
    return queryRegisteredService<{ editsTextDocument: boolean }>('Editor')?.editsTextDocument === true;
}

export interface TsceneComponentExtras {
    explicitFields?: string[];
    sourceDigest?: string;
    [key: string]: unknown;
}

const STRUCTURAL_KEYS = new Set([
    '__type__',
    '_name',
    '_objFlags',
    'node',
    '_enabled',
    '__prefab',
    '__editorExtras__',
    '_id',
]);

const COMPONENT_PROP_PATH_RE = /^__comps__\.(\d+)\.([^.]+)/;

export function isUserComponent(component: unknown): component is Component {
    if (!component || typeof component !== 'object') return false;
    const ctor = (component as Component).constructor;
    if (!ctor || typeof js?.getClassId !== 'function') return false;
    const cid = js.getClassId(ctor, false);
    if (!cid || cid.startsWith('cc.')) return false;
    const className = typeof js.getClassName === 'function' ? js.getClassName(ctor) : '';
    if (className === 'cc.MissingScript') return false;
    return true;
}

export function extractComponentFieldName(path: string): string | null {
    const match = COMPONENT_PROP_PATH_RE.exec(path);
    return match ? match[2] : null;
}

function getExtrasContainer(component: any, create: boolean): TsceneComponentExtras | undefined {
    if (!component || typeof component !== 'object') return undefined;
    let editorExtras = component.__editorExtras__;
    if (!editorExtras || typeof editorExtras !== 'object') {
        if (!create) return undefined;
        editorExtras = {};
        component.__editorExtras__ = editorExtras;
    }
    let tscene = editorExtras[TEXT_EXTRAS_KEY];
    if (!tscene || typeof tscene !== 'object') {
        if (!create) return undefined;
        tscene = {};
        editorExtras[TEXT_EXTRAS_KEY] = tscene;
    }
    return tscene as TsceneComponentExtras;
}

export function getExplicitFields(component: unknown): string[] | undefined {
    const tscene = getExtrasContainer(component, false);
    if (!tscene || !Array.isArray(tscene.explicitFields)) return undefined;
    return tscene.explicitFields.filter((item): item is string => typeof item === 'string');
}

export function setExplicitFields(component: unknown, fields: readonly string[]): void {
    if (!isUserComponent(component)) return;
    const tscene = getExtrasContainer(component, true);
    if (!tscene) return;
    tscene.explicitFields = Array.from(new Set(fields)).sort();
}

export function markSet(component: unknown, field: string): void {
    if (!field || !tracksExplicitFields() || !isUserComponent(component)) return;
    const existing = getExplicitFields(component) ?? [];
    if (!existing.includes(field)) {
        setExplicitFields(component, [...existing, field]);
    }
}

export function resetField(component: unknown, field: string): void {
    if (!field || !isUserComponent(component)) return;
    const existing = getExplicitFields(component);
    if (!existing) return;
    setExplicitFields(component, existing.filter(item => item !== field));
}

export function clearExplicitFields(component: unknown): void {
    if (!tracksExplicitFields() || !isUserComponent(component)) return;
    setExplicitFields(component, []);
}

export function getRootSourceDigest(root: unknown): string | undefined {
    const tscene = getExtrasContainer(root, false);
    return typeof tscene?.sourceDigest === 'string' && tscene.sourceDigest.length > 0
        ? tscene.sourceDigest
        : undefined;
}

/**
 * Strips `__editorExtras__.tscene.sourceDigest` from the serialized scene/prefab root payload
 * without mutating the live in-memory scene graph (used by `saveAs` to avoid carrying the source
 * asset's digest onto a different target asset).
 */
export function withoutRootSourceDigest<T extends string | Record<string, any>>(serialized: T): T {
    const isString = typeof serialized === 'string';
    if (isString && !serialized.includes('"sourceDigest"')) {
        return serialized;
    }
    let data: unknown;
    if (isString) {
        try {
            data = JSON.parse(serialized);
        } catch {
            return serialized;
        }
    } else {
        data = serialized;
    }
    if (!Array.isArray(data) || data.length < 2) return serialized;
    const root = data[1];
    if (!root || typeof root !== 'object' || Array.isArray(root)) return serialized;
    const extras = (root as Record<string, unknown>).__editorExtras__;
    if (!extras || typeof extras !== 'object' || Array.isArray(extras)) return serialized;
    const tscene = (extras as Record<string, unknown>)[TEXT_EXTRAS_KEY];
    if (!tscene || typeof tscene !== 'object' || Array.isArray(tscene)) return serialized;
    if (!('sourceDigest' in tscene)) return serialized;
    delete (tscene as Record<string, unknown>).sourceDigest;
    return (isString ? JSON.stringify(data) : data) as T;
}

export function setRootSourceDigest(root: unknown, digest: string | undefined): void {
    if (!root || typeof root !== 'object' || typeof digest !== 'string' || !digest.length) {
        return;
    }
    const tscene = getExtrasContainer(root, true);
    if (tscene) {
        tscene.sourceDigest = digest;
    }
}

export function updateRootSourceDigest(root: unknown, filePath: string | undefined): void {
    if (
        !root ||
        typeof root !== 'object' ||
        !filePath ||
        !isTextSceneFile(filePath) ||
        typeof existsSync !== 'function' ||
        typeof readFileSync !== 'function' ||
        typeof createHash !== 'function' ||
        !existsSync(filePath)
    ) {
        return;
    }
    try {
        const digest = createHash('sha256').update(readFileSync(filePath, 'utf8'), 'utf8').digest('hex');
        setRootSourceDigest(root, digest);
    } catch {
        // Ignore transient read errors after save; conflict check will fall back cleanly.
    }
}

export function captureTsceneExtras(component: unknown): TsceneComponentExtras | undefined {
    const tscene = getExtrasContainer(component, false);
    if (!tscene) return undefined;
    return JSON.parse(JSON.stringify(tscene)) as TsceneComponentExtras;
}

export function restoreTsceneExtras(component: unknown, extras: TsceneComponentExtras | undefined): void {
    if (!component || typeof component !== 'object') return;
    const target = component as any;
    if (!extras) {
        if (target.__editorExtras__ && typeof target.__editorExtras__ === 'object') {
            delete target.__editorExtras__[TEXT_EXTRAS_KEY];
        }
        return;
    }
    if (!target.__editorExtras__ || typeof target.__editorExtras__ !== 'object') {
        target.__editorExtras__ = {};
    }
    target.__editorExtras__[TEXT_EXTRAS_KEY] = JSON.parse(JSON.stringify(extras));
}

function valuesEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (a == null || b == null) return false;
    if (typeof a !== typeof b) return false;
    if (typeof a !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (!valuesEqual(a[i], b[i])) return false;
        }
        return true;
    }
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    if (typeof objA.equals === 'function') {
        try {
            return Boolean((objA as any).equals(objB));
        } catch {
            // Fall through to structural comparison.
        }
    }
    const keysA = Object.keys(objA);
    const keysB = Object.keys(objB);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
        if (!valuesEqual(objA[key], objB[key])) return false;
    }
    return true;
}

function serializedPropertyKeys(ctor: any): string[] {
    const props = (ctor?.__props__ as string[] | undefined) ?? [];
    if (typeof CCClass?.Attr?.getClassAttrs !== 'function') return [];
    const attrs = (CCClass.Attr.getClassAttrs(ctor) ?? {}) as Record<string, unknown>;
    const delim = CCClass.Attr.DELIMETER ?? '$_$';
    const out: string[] = [];
    for (const prop of props) {
        if (STRUCTURAL_KEYS.has(prop)) continue;
        if (attrs[`${prop}${delim}serializable`] === false) continue;
        if (attrs[`${prop}${delim}editorOnly`] === true) continue;
        out.push(prop);
    }
    return out;
}

function defaultInstanceOf(ctor: any, cache: Map<any, any>): any {
    if (cache.has(ctor)) return cache.get(ctor);
    let instance: any = null;
    try {
        instance = new ctor();
    } catch {
        instance = null;
    }
    cache.set(ctor, instance);
    return instance;
}

/**
 * Ensures any user-component property whose current value differs from a fresh instance's default
 * is recorded in `__editorExtras__.tscene.explicitFields` before serialization.
 */
export function mergeNonDefaultFields(root: Node | null | undefined): void {
    if (!root || !tracksExplicitFields()) return;
    const defaultCache = new Map<any, any>();
    const visit = (node: Node) => {
        for (const component of Array.isArray(node.components) ? node.components : []) {
            if (!isUserComponent(component)) continue;
            const current = getExplicitFields(component);
            if (!current) continue;
            const baseline = defaultInstanceOf(component.constructor, defaultCache);
            if (!baseline) continue;
            const merged = new Set(current);
            for (const prop of serializedPropertyKeys(component.constructor)) {
                if (merged.has(prop)) continue;
                try {
                    if (!valuesEqual((component as any)[prop], baseline[prop])) {
                        merged.add(prop);
                    }
                } catch {
                    // Skip getters that throw during comparison.
                }
            }
            if (merged.size !== current.length) {
                setExplicitFields(component, [...merged]);
            }
        }
        for (const child of Array.isArray(node.children) ? node.children : []) {
            visit(child);
        }
    };
    visit(root);
}

/**
 * Strips non-explicit user-component fields from serialized scene/prefab data prior to
 * script-reload hydration so updated script defaults flow into fields that were never explicitly authored.
 */
export function withoutInheritedFields<T extends string | Record<string, any>>(serialized: T): T {
    const isString = typeof serialized === 'string';
    if (!tracksExplicitFields() || (isString && !serialized.includes(`"${TEXT_EXTRAS_KEY}"`))) {
        return serialized;
    }
    let data: unknown;
    if (isString) {
        try {
            data = JSON.parse(serialized);
        } catch {
            return serialized;
        }
    } else {
        data = serialized;
    }
    if (!Array.isArray(data)) return serialized;

    let changed = false;
    for (const item of data) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        const type = record.__type__;
        if (typeof type !== 'string' || type.startsWith('cc.')) continue;
        const extras = record.__editorExtras__ as Record<string, unknown> | undefined;
        const tscene = extras?.[TEXT_EXTRAS_KEY] as TsceneComponentExtras | undefined;
        if (!tscene || !Array.isArray(tscene.explicitFields)) continue;
        const explicit = new Set(tscene.explicitFields.filter((f): f is string => typeof f === 'string'));
        for (const key of Object.keys(record)) {
            if (STRUCTURAL_KEYS.has(key) || explicit.has(key)) continue;
            delete record[key];
            changed = true;
        }
    }
    if (!isString) return serialized;
    return (changed ? JSON.stringify(data) : serialized) as T;
}
