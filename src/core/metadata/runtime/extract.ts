import { readFileSync } from 'node:fs';
import { ATTR_DELIMITER } from '../constants';
import {
    applyAccessorTypeFallback,
    inferTypeFromRuntimeAttrs,
    projectRuntimeDefault,
    resolvePublicFieldName,
} from '../projection';
import { MetadataRules, resolveEditorAccessors, resolveInheritedRules } from '../rules';
import { sha256 } from '../stable-json';
import { captureInstanceSnapshots, InstanceCaptureEntry, RuntimeSerialize } from './instance';
import { ClassInfo, ClassKind, ComponentEditorInfo, EditorAccessorInfo, FieldInfo, FieldType } from '../types';

export interface RuntimeModuleSource {
    uuid: string;
    path: string;
    file: string;
    isPlugin?: boolean;
}

type Constructor = any;

function extractEditorStatics(
    ctor: Constructor,
    cidOf: (ctor: Constructor) => string | undefined,
): ComponentEditorInfo | undefined {
    const info: ComponentEditorInfo = {};
    const required = ctor._requireComponent;
    const reqList = (Array.isArray(required) ? required : [required])
        .filter(Boolean)
        .map(cidOf)
        .filter((cid): cid is string => Boolean(cid));
    if (reqList.length > 0) info.requireComponent = reqList;
    const disallow = ctor._disallowMultiple ? cidOf(ctor._disallowMultiple) : undefined;
    if (disallow) info.disallowMultiple = disallow;
    if (ctor._executeInEditMode) info.executeInEditMode = true;
    const menus = (globalThis as any).EditorExtends?.Component?.getMenus?.() as { component: unknown; menuPath: string }[] | undefined;
    const menu = menus?.find(item => item.component === ctor);
    if (menu && typeof menu.menuPath === 'string') info.menu = menu.menuPath;
    return Object.keys(info).length > 0 ? info : undefined;
}

function resolveClassKind(cc: any, ctor: Constructor): ClassKind {
    const derived = (base: Constructor) => ctor === base || (typeof base === 'function' && ctor.prototype instanceof base);
    if (derived(cc.Asset)) return 'asset';
    if (derived(cc.Node)) return 'node';
    if (derived(cc.Component)) return 'component';
    if (derived(cc.ValueType)) return 'value';
    return 'object';
}

function readEnumSource(cc: any, enumSource: string): Record<string, number> {
    let table: any = cc;
    for (const segment of enumSource.split('.')) {
        table = table?.[segment];
    }
    if (!table || typeof table !== 'object') {
        throw new Error(`Missing enum source on engine runtime: ${enumSource}`);
    }
    const symbols: Record<string, number> = Object.create(null);
    for (const [key, value] of Object.entries(table)) {
        if (!/^[-+]?\d+$/.test(key) && typeof value === 'number') {
            symbols[key] = value;
        }
    }
    return symbols;
}

export function extractPureRuntimeMetadata(
    cc: any,
    rules: MetadataRules,
    sources: Map<Constructor, RuntimeModuleSource>,
    options: { onlyUserSources?: boolean; captureInstances?: RuntimeSerialize } = {},
): Record<string, ClassInfo> {
    const byConstructor = new Map<Constructor, string[]>();
    for (const [id, ctor] of Object.entries(cc.js._idToClass)) {
        if (typeof ctor !== 'function') continue;
        if (!cc.js._getClassId(ctor, false)) continue;
        const list = byConstructor.get(ctor) ?? [];
        list.push(id);
        byConstructor.set(ctor, list);
    }

    const cidOf = (ctor: Constructor): string | undefined => {
        if (!ctor || !byConstructor.has(ctor)) return undefined;
        return cc.js._getClassId(ctor, false) || undefined;
    };

    const allClasses: Record<string, ClassInfo> = Object.create(null);
    for (const [ctor, ids] of byConstructor) {
        const cid = cidOf(ctor);
        if (!cid) continue;
        const source = sources.get(ctor);
        const name = cc.js.getClassName(ctor) ?? '';
        const parent = cc.js.getSuper(ctor);
        const base = cidOf(parent) ?? null;
        const kind = resolveClassKind(cc, ctor);

        const cls: ClassInfo = {
            cid,
            cidAliases: ids.filter(id => id !== cid).sort(),
            name,
            short: !source && name.startsWith('cc.') ? name.slice(3) : name,
            kind,
            base,
            fieldCoverage: 'complete',
            fields: Object.create(null),
        };

        if (source) {
            cls.source = {
                uuid: source.uuid,
                path: source.path,
                hash: sha256(readFileSync(source.file)),
                ...(source.isPlugin ? { isPlugin: true as const } : {}),
            };
        }
        if (source && kind === 'component') {
            cls.editor = extractEditorStatics(ctor, cidOf) ?? {};
        }

        allClasses[cid] = cls;
    }

    const result: Record<string, ClassInfo> = Object.create(null);
    const instanceEntries: InstanceCaptureEntry[] = [];
    const pendingAccessors: {
        cls: ClassInfo;
        accessors: Record<string, EditorAccessorInfo>;
        curated: ClassInfo['editorAccessors'];
    }[] = [];

    for (const [ctor] of byConstructor) {
        const cid = cidOf(ctor);
        if (!cid) continue;
        const source = sources.get(ctor);
        if (options.onlyUserSources && !source) continue;

        const cls = allClasses[cid];
        result[cid] = cls;

        const rule = resolveInheritedRules(cid, allClasses, rules);
        if (!source) instanceEntries.push({ ctor, cls, rule });

        if (cls.kind === 'asset') {
            cls.fieldCoverage = 'reference-only';
            cls.coverageReason = 'Assets are serialized as external references';
            continue;
        }

        const customTag = ctor.prototype?.[cc.serializeTag];
        const nodeAdapter = rule.serializer === 'node' && customTag === cc.Node.prototype[cc.serializeTag];
        if (ctor.prototype?._serialize || (customTag && !nodeAdapter)) {
            cls.fieldCoverage = 'opaque';
            cls.coverageReason = 'Custom serializer has no verified field adapter';
            continue;
        }
        if (!Array.isArray(ctor.__values__)) {
            cls.fieldCoverage = 'opaque';
            cls.coverageReason = 'No registered serializable field list';
            continue;
        }

        const fieldSet = new Set<string>(ctor.__values__);
        for (const [fieldName, fieldRule] of Object.entries(rule.fields)) {
            if (fieldRule.structural) {
                fieldSet.add(fieldName);
            }
        }

        const attrs = cc.CCClass.Attr.getClassAttrs(ctor);
        const accessors: Record<string, EditorAccessorInfo> = Object.create(null);
        // The engine links class attributes through prototypes. Include inherited
        // getters/setters without reading the properties or creating instances.
        for (const key in attrs) {
            const separator = key.lastIndexOf(ATTR_DELIMITER);
            if (separator <= 0 || attrs[key] !== true) continue;
            const tag = key.slice(separator + ATTR_DELIMITER.length);
            if (tag !== 'hasGetter' && tag !== 'hasSetter') continue;
            const name = key.slice(0, separator);
            if (!fieldSet.has(name)) accessors[name] = {};
        }
        for (const fieldName of fieldSet) {
            const fieldRule = rule.fields[fieldName] ?? {};
            const metaKey = fieldRule.metadataFrom ?? fieldName;
            let fieldType: FieldType = fieldRule.type ?? inferTypeFromRuntimeAttrs(cc, attrs, metaKey, cidOf);

            if (!fieldRule.type && !fieldRule.metadataFrom) {
                fieldType = applyAccessorTypeFallback(fieldName, fieldType, accessor => {
                    if (!attrs[`${accessor}${ATTR_DELIMITER}ctor`]) return undefined;
                    return inferTypeFromRuntimeAttrs(cc, attrs, accessor, cidOf);
                });
            }

            if (fieldRule.enumSource) {
                const symbols = readEnumSource(cc, fieldRule.enumSource);
                fieldType = {
                    kind: fieldRule.bitmask ? 'bitmask' : 'enum',
                    symbols,
                    dynamic: fieldRule.dynamic ?? false,
                };
            }

            const alias = attrs[`${fieldName}${ATTR_DELIMITER}formerlySerializedAs`];
            const defaultAttrKey = `${fieldName}${ATTR_DELIMITER}default`;
            const hasDefaultAttr = Object.prototype.hasOwnProperty.call(attrs, defaultAttrKey);

            const fieldInfo: FieldInfo = {
                public: resolvePublicFieldName(fieldName, fieldRule.public),
                aliases: typeof alias === 'string' ? [alias] : [],
                editorOnly: attrs[`${fieldName}${ATTR_DELIMITER}editorOnly`] === true,
                type: fieldRule.textType ?? fieldType,
                ...(fieldRule.textType ? { jsonType: fieldType } : {}),
                default: fieldRule.defaultUnknown
                    ? { kind: 'unknown', reason: fieldRule.defaultUnknown }
                    : projectRuntimeDefault(cc, attrs[defaultAttrKey], hasDefaultAttr, cidOf),
            };
            cls.fields[fieldName] = fieldInfo;
        }
        if (Object.keys(accessors).length) pendingAccessors.push({ cls, accessors, curated: rule.editorAccessors });
    }

    if (options.captureInstances) {
        captureInstanceSnapshots(cc, instanceEntries, options.captureInstances);
    }
    // Instance snapshots also expose writable names derived from getter/setter pairs.
    for (const { cls, accessors, curated } of pendingAccessors) {
        cls.editorAccessors = resolveEditorAccessors(cls.fields, accessors, curated, cls.instance?.fields.map(field => field.public));
    }

    return result;
}
