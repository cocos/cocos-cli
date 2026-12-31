import { ATTR_DELIMITER, ENGINE_VALUE_TYPE_NAMES } from './constants';
import { ClassInfo, DefaultValue, FieldInfo, FieldType, JsonValue } from './types';

export function resolvePublicFieldName(serialized: string, rulePublic?: string): string {
    return rulePublic ?? serialized;
}

export function applyAccessorTypeFallback(
    fieldName: string,
    currentType: FieldType,
    lookupAccessorType: (accessorName: string) => FieldType | undefined,
): FieldType {
    const element = currentType.kind === 'array' ? currentType.element : currentType;
    if (element.kind !== 'unknown' || !fieldName.startsWith('_') || fieldName.length < 2) {
        return currentType;
    }
    const accessorName = fieldName.slice(1);
    const accessorType = lookupAccessorType(accessorName);
    if (!accessorType) return currentType;
    const resolvedElement = accessorType.kind === 'array' ? accessorType.element : accessorType;
    if (resolvedElement.kind !== 'class') return currentType;
    return currentType.kind === 'array' || accessorType.kind === 'array'
        ? { kind: 'array', element: resolvedElement }
        : resolvedElement;
}

export function unwrapFieldClass(type: FieldType): { cid: string; isArray: boolean } | undefined {
    if (type.kind === 'class') {
        return { cid: type.cid, isArray: false };
    }
    if (type.kind === 'array' && type.element.kind === 'class') {
        return { cid: type.element.cid, isArray: true };
    }
    return undefined;
}

export function serializeRuntimeValueType(
    cc: any,
    value: unknown,
    cidOf: (ctor: any) => string | undefined,
): JsonValue | undefined {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : undefined;
    }
    if (Array.isArray(value)) {
        const items: JsonValue[] = [];
        for (const item of value) {
            const converted = serializeRuntimeValueType(cc, item, cidOf);
            if (converted === undefined) return undefined;
            items.push(converted);
        }
        return items;
    }
    if (typeof value === 'object') {
        const ctor = (value as { constructor?: any }).constructor;
        const cid = ctor ? cidOf(ctor) : undefined;
        if (cid && cid.startsWith('cc.') && ENGINE_VALUE_TYPE_NAMES.has(cid.slice(3)) && Array.isArray(ctor.__values__)) {
            const out: Record<string, JsonValue> = { __type__: cid };
            for (const key of ctor.__values__ as string[]) {
                const propVal = (value as Record<string, unknown>)[key];
                if (typeof propVal !== 'number' || !Number.isFinite(propVal)) return undefined;
                out[key] = Object.is(propVal, -0) ? 0 : propVal;
            }
            return out;
        }
        if (Object.getPrototypeOf(value) === Object.prototype) {
            const out: Record<string, JsonValue> = {};
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                const converted = serializeRuntimeValueType(cc, v, cidOf);
                if (converted === undefined) return undefined;
                out[k] = converted;
            }
            return out;
        }
    }
    return undefined;
}

export function projectRuntimeDefault(
    cc: any,
    rawDefault: unknown,
    hasDefaultAttr: boolean,
    cidOf: (ctor: any) => string | undefined,
): DefaultValue {
    if (!hasDefaultAttr || rawDefault === undefined) {
        return { kind: 'absent' };
    }
    if (typeof rawDefault === 'function') {
        return { kind: 'factory' };
    }
    const serialized = serializeRuntimeValueType(cc, rawDefault, cidOf);
    if (serialized !== undefined) {
        return { kind: 'static', value: serialized };
    }
    return { kind: 'unknown', reason: 'Non-serializable runtime default' };
}

export function inferTypeFromRuntimeAttrs(
    cc: any,
    attrs: Record<string, any>,
    field: string,
    cidOf: (ctor: any) => string | undefined,
    seen = new Set<any>(),
): FieldType {
    const attr = (key: string) => attrs[`${field}${ATTR_DELIMITER}${key}`];
    const runtimeDefault = attr('default');
    const attrType = attr('type');
    let baseType: FieldType;

    if (attrType === 'Enum' || attrType === 'BitMask') {
        const list = attr('enumList') ?? attr('bitmaskList') ?? [];
        const symbols: Record<string, number | string> = Object.create(null);
        for (const entry of list) {
            if (entry && typeof entry.name === 'string') {
                symbols[entry.name] = entry.value;
            }
        }
        baseType = attrType === 'Enum'
            ? { kind: 'enum', symbols, dynamic: false }
            : { kind: 'bitmask', symbols: symbols as Record<string, number>, dynamic: false };
    } else if (attr('ctor')) {
        const ctor = attr('ctor');
        const cid = cidOf(ctor);
        if (cid) {
            baseType = { kind: 'class', cid };
        } else if (Array.isArray(ctor.__values__) && !seen.has(ctor)) {
            const nextSeen = new Set(seen);
            nextSeen.add(ctor);
            const ctorAttrs = cc.CCClass.Attr.getClassAttrs(ctor);
            const nestedFields: Record<string, FieldType> = Object.create(null);
            for (const nestedKey of ctor.__values__ as string[]) {
                nestedFields[nestedKey] = inferTypeFromRuntimeAttrs(cc, ctorAttrs, nestedKey, cidOf, nextSeen);
            }
            baseType = { kind: 'object', fields: nestedFields };
        } else {
            baseType = { kind: 'unknown', reason: 'Unregistered or recursive field constructor' };
        }
    } else if (attrType === 'String') {
        baseType = { kind: 'primitive', name: 'string' };
    } else if (attrType === 'Boolean') {
        baseType = { kind: 'primitive', name: 'boolean' };
    } else if (attrType === 'Number' || attrType === 'Integer' || attrType === 'Float') {
        baseType = { kind: 'primitive', name: 'number' };
    } else if (typeof runtimeDefault === 'string' || typeof runtimeDefault === 'number' || typeof runtimeDefault === 'boolean') {
        baseType = { kind: 'primitive', name: typeof runtimeDefault as 'string' | 'number' | 'boolean' };
    } else if (runtimeDefault && typeof runtimeDefault === 'object' && !Array.isArray(runtimeDefault)) {
        const defaultCid = cidOf((runtimeDefault as { constructor?: unknown }).constructor);
        baseType = defaultCid
            ? { kind: 'class', cid: defaultCid }
            : { kind: 'unknown', reason: 'No confirmed serialized field type' };
    } else if (typeof runtimeDefault === 'function') {
        try {
            const sample = runtimeDefault();
            if (Array.isArray(sample)) {
                baseType = { kind: 'array', element: { kind: 'unknown', reason: 'Untyped factory array default' } };
            } else if (sample && typeof sample === 'object') {
                const sampleCid = cidOf((sample as { constructor?: unknown }).constructor);
                baseType = sampleCid
                    ? { kind: 'class', cid: sampleCid }
                    : { kind: 'unknown', reason: 'No confirmed serialized field type' };
            } else if (typeof sample === 'string' || typeof sample === 'number' || typeof sample === 'boolean') {
                baseType = { kind: 'primitive', name: typeof sample as 'string' | 'number' | 'boolean' };
            } else {
                baseType = { kind: 'unknown', reason: 'No confirmed serialized field type' };
            }
        } catch {
            baseType = { kind: 'unknown', reason: 'Runtime default factory threw' };
        }
    } else {
        baseType = { kind: 'unknown', reason: 'No confirmed serialized field type' };
    }

    if (Array.isArray(runtimeDefault)) {
        return baseType.kind === 'array' ? baseType : { kind: 'array', element: baseType };
    }
    if (typeof runtimeDefault === 'function' && baseType.kind !== 'array') {
        try {
            if (Array.isArray(runtimeDefault())) {
                return { kind: 'array', element: baseType };
            }
        } catch {
            // Keep inferred baseType when factory cannot execute safely.
        }
    }
    return baseType;
}

export function isSubclassOf(
    classes: Readonly<Record<string, ClassInfo>>,
    candidateCid: string,
    targetCid: string,
): boolean {
    let current: string | null = candidateCid;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
        if (current === targetCid) return true;
        seen.add(current);
        current = classes[current]?.base ?? null;
    }
    return false;
}

export function resolveFieldOnClass(
    cls: ClassInfo,
    selector: { serialized: string } | { public: string } | { alias: string },
): { serialized: string; field: FieldInfo }[] {
    if ('serialized' in selector) {
        const direct = cls.fields[selector.serialized];
        if (direct) return [{ serialized: selector.serialized, field: direct }];
        return Object.entries(cls.fields)
            .filter(([, field]) => field.aliases.includes(selector.serialized))
            .map(([serialized, field]) => ({ serialized, field }));
    }
    if ('public' in selector) {
        const primary = cls.instance?.fields.find(field => field.projection === 'hdr' && field.public === selector.public);
        if (primary) return [{ serialized: primary.name, field: cls.fields[primary.name] }];
        return Object.entries(cls.fields)
            .filter(([, field]) => field.public === selector.public)
            .map(([serialized, field]) => ({ serialized, field }));
    }
    return Object.entries(cls.fields)
        .filter(([, field]) => field.aliases.includes(selector.alias))
        .map(([serialized, field]) => ({ serialized, field }));
}
