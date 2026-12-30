import lodash from 'lodash';
import i18n from '../../base/i18n';
import type { EnumItem } from '../../base/type';

export interface IFilePresentation {
    editPresentation?: 'filepath';
    editPresentationOptions?: { protocols: ('project' | 'file')[] };
}

export interface ICocosConfigurationPropertySchema {
    editPresentation?: IFilePresentation['editPresentation'];
    editPresentationOptions?: IFilePresentation['editPresentationOptions'];
    type: 'string' | 'number' | 'boolean' | 'object' | 'array';
    default?: unknown;
    title?: string;
    description?: string;
    hidden?: boolean;
    enum?: Array<string | number | boolean>;
    enumDescriptions?: string[];
    minimum?: number;
    maximum?: number;
    step?: number;
    order?: number;
    properties?: Record<string, ICocosConfigurationPropertySchema>;
    items?: ICocosConfigurationPropertySchema | ICocosConfigurationPropertySchema[];
    additionalProperties?: boolean | ICocosConfigurationPropertySchema;
    required?: string[];
    ui?: 'asset-picker' | string;
    assetType?: string;
    valueField?: string;
    displayFields?: string[];
    query?: Record<string, unknown>;
}

export interface ICocosConfigurationNode {
    id: string;
    title: string;
    group: string;
    order?: number;
    properties: Record<string, ICocosConfigurationPropertySchema>;
}

export type ICocosConfigurationMetadataValue = ICocosConfigurationNode[] | Promise<ICocosConfigurationNode[]>;
export type ICocosConfigurationMetadataProvider = () => ICocosConfigurationMetadataValue;
export type ICocosConfigurationMetadataRegistration = ICocosConfigurationNode[] | ICocosConfigurationMetadataProvider;

export interface IConfigurationItemBase extends IFilePresentation {
    label?: string;
    description?: string;
    default?: unknown;
    hidden?: boolean;
}

export type IConfigurationItem =
    | (IConfigurationItemBase & {
        type: 'string';
    })
    | (IConfigurationItemBase & {
        type: 'number';
        minimum?: number;
        maximum?: number;
        step?: number;
    })
    | (IConfigurationItemBase & {
        type: 'boolean';
    })
    | (IConfigurationItemBase & {
        type: 'enum';
        items: EnumItem[];
    })
    | (IConfigurationItemBase & {
        type: 'array';
        items?: IConfigurationItem | IConfigurationItem[];
    })
    | (IConfigurationItemBase & {
        type: 'object';
        properties?: Record<string, IConfigurationItem>;
        additionalProperties?: boolean | ICocosConfigurationPropertySchema;
        required?: string[];
    });

export function createPropertySchema(
    schema: ICocosConfigurationPropertySchema,
    translate: (value: string | undefined) => string | undefined = translateMetadataText,
): ICocosConfigurationPropertySchema {
    const {
        title,
        description,
        enumDescriptions,
        properties,
        items,
        additionalProperties,
        ...base
    } = schema;

    const result: ICocosConfigurationPropertySchema = {
        ...base,
        title: translate(title),
        description: translate(description),
        enumDescriptions: enumDescriptions?.map((value) => translate(value) ?? value),
    };

    if (properties) {
        result.properties = Object.fromEntries(
            Object.entries(properties).map(([key, value]) => [key, createPropertySchema(value, translate)])
        );
    }

    if (items) {
        result.items = Array.isArray(items)
            ? items.map((item) => createPropertySchema(item, translate))
            : createPropertySchema(items, translate);
    }

    if (typeof additionalProperties === 'object') {
        result.additionalProperties = createPropertySchema(additionalProperties, translate);
    } else if (typeof additionalProperties === 'boolean') {
        result.additionalProperties = additionalProperties;
    }

    return result;
}

export function createNode(
    id: string,
    title: string,
    group: string,
    props: Record<string, ICocosConfigurationPropertySchema>,
    order?: number
): ICocosConfigurationNode {
    const properties: Record<string, ICocosConfigurationPropertySchema> = {};
    for (const key of Object.keys(props)) {
        properties[key] = createPropertySchema(props[key]);
    }
    return {
        id,
        title: translateMetadataText(title) ?? title,
        group,
        order,
        properties,
    };
}

export function createTitleFromKey(key: string): string {
    const normalized = key.replace(/\[\d+\]/g, '').split('.').pop() || key;
    return lodash.startCase(normalized);
}

export function translateMetadataText(
    value: string | undefined,
    fallback?: string
): string | undefined {
    if (!value) {
        return fallback;
    }

    if (!value.startsWith('i18n:')) {
        return value;
    }

    const translated = i18n.transI18nName(value);
    const strippedKey = value.slice('i18n:'.length);
    if (translated && translated !== strippedKey) {
        return translated;
    }

    return fallback ?? strippedKey;
}

export function normalizeDisplayText(value: string | undefined, fallback: string): string {
    return translateMetadataText(value, fallback) ?? fallback;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function hasConfigItemShape(value: unknown): value is IConfigurationItem {
    return !!value
        && typeof value === 'object'
        && 'type' in value
        && typeof (value as { type?: unknown }).type === 'string';
}

function normalizeEnumValue(value: string | number): string | number | boolean {
    if (value === 'true') {
        return true;
    }
    if (value === 'false') {
        return false;
    }
    return value;
}

function resolveEnumItems(items: EnumItem[]): {
    values: Array<string | number | boolean>;
    descriptions?: string[];
} {
    const descriptions: string[] = [];
    const values = items.map((item) => {
        if (typeof item === 'string') {
            descriptions.push(createTitleFromKey(item));
            return normalizeEnumValue(item);
        }

        descriptions.push(normalizeDisplayText(item.label, String(item.value)));
        return normalizeEnumValue(item.value);
    });

    return {
        values,
        descriptions: descriptions.length ? descriptions : undefined,
    };
}

function inferEnumType(
    values: Array<string | number | boolean>,
    fallback: unknown
): ICocosConfigurationPropertySchema['type'] {
    const types = new Set(values.map((value) => typeof value));
    if (types.size === 1) {
        if (types.has('number')) {
            return 'number';
        }
        if (types.has('boolean')) {
            return 'boolean';
        }
    }

    if (typeof fallback === 'number') {
        return 'number';
    }

    if (typeof fallback === 'boolean') {
        return 'boolean';
    }

    return 'string';
}

function getDefaultFromSchema(schema: ICocosConfigurationPropertySchema): unknown {
    if (schema.default !== undefined) {
        return schema.default;
    }

    if (schema.type === 'array') {
        return [];
    }

    if (schema.type === 'object') {
        if (!schema.properties) {
            return {};
        }

        const result: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(schema.properties)) {
            result[key] = getDefaultFromSchema(value);
        }
        return result;
    }

    return undefined;
}

// 按顶层 childKey 递归剔除命中 hiddenKeys 的条目,使 default 与 properties 的过滤结果保持一致。
// hiddenKeys 为空或 value 非 plain object 时原样返回(不克隆),避免无谓的引用变更。
function omitHiddenKeysDeep<T>(value: T, hiddenKeys?: string[]): T {
    if (!hiddenKeys?.length || !isPlainObject(value)) {
        return value;
    }
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
        if (hiddenKeys.includes(childKey)) continue;
        result[childKey] = omitHiddenKeysDeep(childValue, hiddenKeys);
    }
    return result as T;
}

export function objectSchema(
    properties?: Record<string, ICocosConfigurationPropertySchema>,
    overrides: Partial<ICocosConfigurationPropertySchema> = {}
): ICocosConfigurationPropertySchema {
    const schema: ICocosConfigurationPropertySchema = {
        type: 'object',
        ...overrides,
    };

    if (properties && Object.keys(properties).length) {
        schema.properties = properties;
    }

    if (schema.default === undefined) {
        schema.default = schema.properties ? getDefaultFromSchema(schema) : {};
    }

    if (!schema.properties && schema.additionalProperties === undefined) {
        schema.additionalProperties = true;
    }

    return schema;
}

export function arraySchema(
    items?: ICocosConfigurationPropertySchema | ICocosConfigurationPropertySchema[],
    overrides: Partial<ICocosConfigurationPropertySchema> = {}
): ICocosConfigurationPropertySchema {
    const schema: ICocosConfigurationPropertySchema = {
        type: 'array',
        default: [],
        ...overrides,
    };

    if (items) {
        schema.items = items;
    }

    return schema;
}

export function inferSchemaFromValue(
    value: unknown,
    key: string,
    hiddenKeys?: string[]
): ICocosConfigurationPropertySchema {
    const title = createTitleFromKey(key);

    if (Array.isArray(value)) {
        const firstItem = value.find((item) => item !== undefined);
        return arraySchema(
            firstItem === undefined ? undefined : inferSchemaFromValue(firstItem, `${key}.item`, hiddenKeys),
            { title, default: value }
        );
    }

    if (isPlainObject(value)) {
        const properties = Object.fromEntries(
            Object.entries(value)
                .filter(([childKey]) => !(hiddenKeys?.length && hiddenKeys.includes(childKey)))
                .map(([childKey, childValue]) => [childKey, inferSchemaFromValue(childValue, childKey, hiddenKeys)])
        );
        return objectSchema(properties, { title, default: omitHiddenKeysDeep(value, hiddenKeys) });
    }

    if (typeof value === 'number') {
        return { type: 'number', default: value, title };
    }

    if (typeof value === 'boolean') {
        return { type: 'boolean', default: value, title };
    }

    return { type: 'string', default: value ?? '', title };
}

export function convertConfigItem(
    item: IConfigurationItem,
    key: string,
    hiddenKeys?: string[]
): ICocosConfigurationPropertySchema | undefined {
    // Drop (delete) any option whose key is listed for the current platform.
    // Returning undefined lets the caller skip this key entirely; the check
    // applies at every depth because the recursive calls below thread
    // `hiddenKeys` through `convertConfigItem` itself.
    if (hiddenKeys?.length && hiddenKeys.includes(key)) {
        return undefined;
    }
    // `hidden: true` 在源头删除整个节点(配置系统 schema 不保留 hidden 字段),
    // 其作用与 hiddenKeys 相同:返回 undefined 让所有调用方整体跳过该 key。
    if (item.hidden) {
        return undefined;
    }
    return convertConfigItemSchema(item, key, hiddenKeys);
}

function convertConfigItemSchema(
    item: IConfigurationItem,
    key: string,
    hiddenKeys?: string[]
): ICocosConfigurationPropertySchema {
    const title = normalizeDisplayText(item.label, createTitleFromKey(key));
    const description = translateMetadataText(item.description);

    switch (item.type) {
    case 'string':
        return {
            type: 'string',
            ...(item.editPresentation && {
                editPresentation: item.editPresentation,
                editPresentationOptions: item.editPresentationOptions,
            }),
            default: item.default,
            title,
            description,
            hidden: item.hidden,
        };

    case 'number':
        return {
            type: 'number',
            default: item.default,
            title,
            description,
            hidden: item.hidden,
            minimum: item.minimum,
            maximum: item.maximum,
            step: item.step,
        };

    case 'boolean':
        return {
            type: 'boolean',
            default: item.default,
            title,
            description,
            hidden: item.hidden,
        };

    case 'enum': {
        const { values, descriptions } = resolveEnumItems(item.items);
        const defaultValue = item.default === undefined ? undefined : normalizeEnumValue(item.default as string | number);
        return {
            type: inferEnumType(values, defaultValue),
            default: defaultValue,
            title,
            description,
            hidden: item.hidden,
            enum: values,
            enumDescriptions: descriptions,
        };
    }

    case 'array': {
        const inferredItem: ICocosConfigurationPropertySchema | ICocosConfigurationPropertySchema[] | undefined =
            Array.isArray(item.items)
                ? item.items.filter(hasConfigItemShape)
                    .map((subItem, index) => convertConfigItem(subItem, `${key}[${index}]`, hiddenKeys))
                    .filter((subSchema): subSchema is ICocosConfigurationPropertySchema => !!subSchema)
                : hasConfigItemShape(item.items)
                    ? convertConfigItem(item.items, `${key}.item`, hiddenKeys)
                    : Array.isArray(item.default) && item.default.length
                        ? inferSchemaFromValue(item.default[0], `${key}.item`, hiddenKeys)
                        : undefined;

        return arraySchema(inferredItem, {
            default: Array.isArray(item.default) ? item.default : [],
            title,
            description,
            hidden: item.hidden,
        });
    }

    case 'object': {
        const declaredProperties: Record<string, ICocosConfigurationPropertySchema> = {};

        for (const [childKey, childItem] of Object.entries(item.properties ?? {})) {
            if (hiddenKeys?.length && hiddenKeys.includes(childKey)) continue;
            if (hasConfigItemShape(childItem)) {
                const childSchema = convertConfigItem(childItem, childKey, hiddenKeys);
                if (childSchema) {
                    declaredProperties[childKey] = childSchema;
                }
            }
        }

        if (isPlainObject(item.default)) {
            for (const [childKey, childValue] of Object.entries(item.default)) {
                if (hiddenKeys?.length && hiddenKeys.includes(childKey)) continue;
                if (!declaredProperties[childKey]) {
                    declaredProperties[childKey] = inferSchemaFromValue(childValue, childKey, hiddenKeys);
                }
            }
        }

        return objectSchema(
            Object.keys(declaredProperties).length ? declaredProperties : undefined,
            {
                default: omitHiddenKeysDeep(item.default, hiddenKeys),
                title,
                description,
                hidden: item.hidden,
                required: item.required,
                additionalProperties: item.additionalProperties,
            }
        );
    }
    }
}
