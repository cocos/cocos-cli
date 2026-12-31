import { ATTR_DELIMITER, ENGINE_VALUE_TYPE_NAMES, INSTANCE_SNAPSHOT_ASSET_CIDS } from '../constants';
import { ClassRule } from '../rules';
import {
    ClassInfo,
    ClassInstanceInfo,
    InstanceDefault,
    InstanceFieldInfo,
    InstanceFieldSymbols,
    JsonValue,
} from '../types';

type Constructor = any;
type SerializedObject = Record<string, JsonValue>;

export type RuntimeSerialize = (value: unknown, options?: object) => unknown;

export interface InstanceCaptureEntry {
    ctor: Constructor;
    cls: ClassInfo;
    rule: ClassRule;
}

const SELF_REFERENCE = '$unknown';

function expandOwnedObjects(objects: SerializedObject[], value: JsonValue, seen: ReadonlySet<number>): JsonValue {
    if (Array.isArray(value)) return value.map(item => expandOwnedObjects(objects, item, seen));
    if (value && typeof value === 'object') {
        if (typeof value.__id__ === 'number' && Object.keys(value).length === 1) {
            const index = value.__id__;
            if (index === 0 || seen.has(index)) return { [SELF_REFERENCE]: 'self or shared reference' };
            const target = objects[index];
            if (!target) return { [SELF_REFERENCE]: 'dangling reference' };
            return { $object: expandOwnedObjects(objects, target, new Set([...seen, index])) };
        }
        const out: Record<string, JsonValue> = {};
        for (const [key, item] of Object.entries(value)) out[key] = expandOwnedObjects(objects, item, seen);
        return out;
    }
    return value;
}

function serializeFreshInstance(ctor: Constructor, serialize: RuntimeSerialize): SerializedObject[] | undefined {
    const saved = serialize(new ctor(), { stringify: false, dontStripDefault: true });
    const list = JSON.parse(JSON.stringify(Array.isArray(saved) ? saved : [saved])) as SerializedObject[];
    return list.length > 0 && list[0] && typeof list[0] === 'object' ? list : undefined;
}

function hasAccessorPair(ctor: Constructor, key: string): boolean {
    for (let proto = ctor.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, key);
        if (descriptor) return Boolean(descriptor.get && descriptor.set);
    }
    return false;
}

function resolvePublicNames(ctor: Constructor, values: string[], rule: ClassRule): Map<string, string> {
    const taken = new Set<string>(values);
    const publicNames = new Map<string, string>();
    for (const name of values) {
        const rulePublic = ctor[Symbol.for('cc.sceneProperties')]?.[name]?.name ?? rule.fields[name]?.public;
        if (rulePublic && rulePublic !== name) {
            publicNames.set(name, rulePublic);
            taken.add(rulePublic);
        }
    }
    for (const name of values) {
        if (publicNames.has(name)) continue;
        const stripped = name.replace(/^_+/, '');
        if (stripped !== name && stripped && !taken.has(stripped) && hasAccessorPair(ctor, stripped)) {
            publicNames.set(name, stripped);
            taken.add(stripped);
        } else {
            publicNames.set(name, name);
        }
    }
    return publicNames;
}

function readDeclaredSymbols(attrs: Record<string, any>, keys: string[]): InstanceFieldSymbols | undefined {
    for (const [list, kind] of [['bitmaskList', 'bitmask'], ['enumList', 'enum']] as const) {
        for (const key of keys) {
            const raw = attrs[`${key}${ATTR_DELIMITER}${list}`];
            if (!Array.isArray(raw) || raw.length === 0) continue;
            const seen = new Set<string>();
            const entries: { name: string; value: number }[] = [];
            for (const entry of raw) {
                if (typeof entry?.name !== 'string' || typeof entry.value !== 'number' || !Number.isFinite(entry.value) || seen.has(entry.name)) continue;
                seen.add(entry.name);
                entries.push({ name: entry.name, value: entry.value });
            }
            if (entries.length > 0) return { kind, entries };
        }
    }
    return undefined;
}

function readDeclaredDefault(cc: any, attrs: Record<string, any>, name: string): InstanceDefault | undefined {
    const raw = attrs[`${name}${ATTR_DELIMITER}default`];
    if (raw === undefined) return undefined;
    let value: unknown;
    try {
        value = typeof raw === 'function' ? raw() : raw;
    } catch {
        return undefined;
    }
    const isPrimitive = (item: unknown) =>
        item === null || typeof item === 'boolean' || typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item));
    if (isPrimitive(value)) return { kind: 'static', json: JSON.stringify(value) };
    if (Array.isArray(value) && value.every(isPrimitive)) return { kind: 'static', json: JSON.stringify(value) };
    if (value && typeof value === 'object') {
        const ctor = (value as { constructor?: Constructor }).constructor;
        const cid = ctor ? cc.js.getClassId(ctor, false) as string | undefined : undefined;
        if (cid && cid.startsWith('cc.') && ENGINE_VALUE_TYPE_NAMES.has(cid.slice(3)) && Array.isArray(ctor.__values__)) {
            const out: Record<string, JsonValue> = { __type__: cid };
            for (const key of ctor.__values__ as string[]) {
                const component = (value as Record<string, unknown>)[key];
                if (typeof component !== 'number' || !Number.isFinite(component)) return undefined;
                out[key] = component;
            }
            return { kind: 'static', json: JSON.stringify(out) };
        }
    }
    return undefined;
}

function captureClassInstance(cc: any, entry: InstanceCaptureEntry, serialize: RuntimeSerialize): ClassInstanceInfo | undefined {
    const { ctor, cls, rule } = entry;
    const values: string[] = Array.isArray(ctor.__values__) ? ctor.__values__ : [];
    if (values.length === 0 || (cls.kind === 'asset' && !INSTANCE_SNAPSHOT_ASSET_CIDS.has(cls.cid))) return undefined;

    let first: SerializedObject[] | undefined;
    let second: SerializedObject[] | undefined;
    try {
        first = serializeFreshInstance(ctor, serialize);
        second = serializeFreshInstance(ctor, serialize);
    } catch {
        first = second = undefined;
    }

    const attrs = cc.CCClass.Attr.getClassAttrs(ctor);
    const publicNames = resolvePublicNames(ctor, values, rule);
    const annotations = ctor[Symbol.for('cc.sceneProperties')];
    const fields: InstanceFieldInfo[] = [];
    for (const name of values) {
        const publicName = publicNames.get(name)!;
        const projection = annotations && publicName !== name ? annotations[name]?.projection ?? 'direct' : undefined;
        if (projection && cls.fields[name]) cls.fields[name].public = publicName;
        let fieldDefault: InstanceDefault;
        if (first && second && Object.prototype.hasOwnProperty.call(first[0], name) && first[0][name] !== undefined) {
            const a = expandOwnedObjects(first, first[0][name], new Set([0]));
            const b = Object.prototype.hasOwnProperty.call(second[0], name) && second[0][name] !== undefined
                ? expandOwnedObjects(second, second[0][name], new Set([0]))
                : undefined;
            const text = JSON.stringify(a);
            fieldDefault = text === JSON.stringify(b) && !text.includes(SELF_REFERENCE)
                ? { kind: 'static', json: text }
                : { kind: 'unknown', reason: 'instance-specific' };
        } else if (first) {
            fieldDefault = { kind: 'absent' };
        } else {
            fieldDefault = readDeclaredDefault(cc, attrs, name) ?? { kind: 'unknown', reason: 'not constructible' };
        }
        const alias = attrs[`${name}${ATTR_DELIMITER}formerlySerializedAs`];
        const declaredType = cls.fields[name]?.type;
        const typed = declaredType && (
            declaredType.kind === 'class' || declaredType.kind === 'enum' || declaredType.kind === 'bitmask'
            || (declaredType.kind === 'array' && declaredType.element.kind === 'class')
        );
        const symbols = typed ? undefined : readDeclaredSymbols(attrs, publicName !== name ? [name, publicName] : [name]);
        if (projection && symbols?.kind === 'enum' && cls.fields[name]) {
            cls.fields[name].type = {
                kind: 'enum', dynamic: false,
                symbols: Object.fromEntries(symbols.entries.map(item => [item.name, item.value])),
            };
        }
        fields.push({
            name,
            ...(projection ? { projection } : {}),
            public: publicName,
            default: fieldDefault,
            ...(typeof alias === 'string' && alias ? { alias } : {}),
            ...(symbols ? { symbols } : {}),
        });
    }

    const customSerialization = Boolean(
        ctor.prototype?.[cc.deserializeTag]
        || typeof ctor.prototype?._deserialize === 'function'
        || values[values.length - 1] === '_$erialized',
    );
    return {
        constructible: Boolean(first),
        ...(customSerialization ? { customSerialization: true as const } : {}),
        fields,
    };
}

export function captureInstanceSnapshots(cc: any, entries: InstanceCaptureEntry[], serialize: RuntimeSerialize): void {
    const captured = new Map<string, ClassInfo>();
    for (const entry of [...entries].sort((a, b) => (a.cls.cid < b.cls.cid ? -1 : a.cls.cid > b.cls.cid ? 1 : 0))) {
        const instance = captureClassInstance(cc, entry, serialize);
        if (!instance) continue;
        entry.cls.instance = instance;
        captured.set(entry.cls.cid, entry.cls);
    }

    for (const cls of captured.values()) {
        if (cls.instance!.constructible) continue;
        for (let base = cls.base ? captured.get(cls.base) : undefined; base; base = base.base ? captured.get(base.base) : undefined) {
            if (!base.instance!.constructible) continue;
            for (const field of cls.instance!.fields) {
                if (field.default.kind !== 'unknown') continue;
                const inherited = base.instance!.fields.find(candidate => candidate.name === field.name);
                if (inherited) field.default = inherited.default;
            }
            break;
        }
    }
}
