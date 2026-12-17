import { lookupTranslation, type I18n, type TranslationParameters } from '../base/i18n-class';
import type { IProperty } from '../base/property';

const referencePrefix = 'i18n:';
const enginePrefix = 'ENGINE.';
const automaticDisplayFields = ['displayName', 'tooltip'] as const;

export function translateEngineKey(
    i18n: I18n,
    key: string,
    parameters?: TranslationParameters,
    languages?: readonly string[],
): string | undefined {
    const engineKey = key.startsWith(enginePrefix) ? key : enginePrefix + key;
    if (engineKey.endsWith('.__extends__')) return undefined;
    return lookupTranslation(i18n, engineKey, parameters, languages) ?? undefined;
}

/** Engine-owned fields may use short references such as `i18n:label.font_size`. */
export function translateEngineDisplayText(i18n: I18n, value: string, languages?: readonly string[]): string {
    if (!value.startsWith(referencePrefix)) {
        return value;
    }

    return translateEngineKey(i18n, value.slice(referencePrefix.length), undefined, languages) ?? value;
}

/** Mixed sources (assets, Scene and extensions) must opt in to Engine lookup with a full reference. */
function resolveMixedReference(i18n: I18n, value: string): string | null | undefined {
    const key = value.slice(referencePrefix.length);
    if (key.endsWith('.__extends__')) return undefined;
    const result = lookupTranslation(i18n, key);
    const legacy = 'ENGINE.COMPONENT.dragon_bones.';
    if (result == null && key.startsWith(legacy)) {
        return lookupTranslation(i18n, enginePrefix + key.slice('ENGINE.COMPONENT.'.length)) ?? result;
    }
    return result;
}

export function translateMixedDisplayText(i18n: I18n, value: string): string {
    if (!value.startsWith(referencePrefix + enginePrefix)) return i18n.transI18nName(value);
    return resolveMixedReference(i18n, value) ?? value;
}

export function resolveComponentHelp(i18n: I18n, help: unknown): string {
    if (typeof help !== 'string' || !help) {
        return '';
    }
    const key = help.startsWith(referencePrefix) ? help.slice(referencePrefix.length) : help;
    if (key.startsWith('cc.')) {
        return translateEngineKey(i18n, `help.${key}`) ?? '';
    }
    const link = translateMixedDisplayText(i18n, help);
    return link.startsWith(referencePrefix) ? '' : link;
}

function translateClassProperty(
    i18n: I18n,
    className: string,
    property: string,
    field: typeof automaticDisplayFields[number],
): string | undefined {
    if (className.startsWith('cc.') || className.startsWith('sp.')) {
        return translateEngineKey(i18n, `classes.${className}.properties.${property}.${field}`);
    }
    return undefined;
}

/** A derived Engine class may override an inherited label or inherit only part of it. */
function translatePropertyField(
    i18n: I18n,
    owner: object,
    property: string,
    field: typeof automaticDisplayFields[number],
    getClassName: (value: object) => string | undefined,
): string | undefined {
    const concrete = getClassName(owner);
    const label = concrete ? translateClassProperty(i18n, concrete, property, field) : undefined;
    if (label !== undefined) {
        return label;
    }
    const declaring = findPropertyClassName(owner, property, getClassName);
    return declaring && declaring !== concrete ? translateClassProperty(i18n, declaring, property, field) : undefined;
}

/** Translate display metadata on the dump. The property data and its attributes may share references. */
export function localizePropertyDisplay(
    i18n: I18n,
    dump: IProperty,
    attributes: object,
    owner: unknown,
    getClassName: (value: object) => string | undefined,
): void {
    for (const field of automaticDisplayFields) {
        const text = dump[field];
        if (typeof text !== 'string' || !text.startsWith(referencePrefix)) continue;
        const result = text.startsWith(referencePrefix + enginePrefix)
            ? resolveMixedReference(i18n, text) : i18n.transI18nName(text);
        if (result === null && field === 'tooltip') {
            delete dump.tooltip;
        } else {
            dump[field] = result ?? text;
        }
    }
    if (typeof dump.name === 'string' && owner && typeof owner === 'object') {
        for (const field of automaticDisplayFields) {
            if (!Object.prototype.hasOwnProperty.call(attributes, field)) {
                const translated = translatePropertyField(i18n, owner, dump.name, field, getClassName);
                if (translated !== undefined) {
                    dump[field] = translated;
                }
            }
        }
    }

    if (typeof dump.unit === 'string') {
        dump.unit = translateMixedDisplayText(i18n, dump.unit);
    }
    if (dump.group && typeof dump.group.name === 'string') {
        dump.group = withDisplayName(dump.group, translateMixedDisplayText(i18n, dump.group.name));
    }
    // Enum.getList and BitMask.getList expose identifiers, including dynamic
    // project/asset names. Only a separately declared label is presentation data.
    for (const field of ['enumList', 'bitmaskList'] as const) {
        const items = dump[field];
        if (!Array.isArray(items)) continue;
        dump[field] = items.map(item => {
            if (!item || typeof item !== 'object' || !('value' in item)) return item;
            const copy = { ...item };
            for (const label of ['displayName', 'label'] as const) {
                if (typeof copy[label] === 'string') copy[label] = translateMixedDisplayText(i18n, copy[label]);
            }
            return copy;
        });
    }
}

function withDisplayName<T extends { name: string }>(metadata: T, name: string): T {
    return name === metadata.name ? metadata : { ...metadata, name };
}

function findPropertyClassName(
    owner: object,
    property: string,
    getClassName: (value: object) => string | undefined,
): string | undefined {
    let current = owner;
    for (let depth = 0; current && depth < 10; ++depth) {
        const className = getClassName(current);
        if (className && (className.startsWith('cc.') || className.startsWith('sp.'))
            && Object.prototype.hasOwnProperty.call(current, property)) {
            return className;
        }
        current = Object.getPrototypeOf(current);
    }
    return undefined;
}
