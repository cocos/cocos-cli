import type { I18n } from '../base/i18n-class';
import type { IProperty } from '../base/property';

const referencePrefix = 'i18n:';
const enginePrefix = 'ENGINE.';
const automaticDisplayFields = ['displayName', 'tooltip'] as const;

export function translateEngineKey(
    i18n: I18n,
    key: string,
    parameters?: Record<string, string>,
): string | undefined {
    const engineKey = key.startsWith(enginePrefix) ? key : enginePrefix + key;
    const options = { nsSeparator: false as const, replace: parameters };
    const translated = i18n.instance.t(engineKey, options);
    return translated === engineKey ? undefined : translated;
}

/** Resolve an Engine display field against the resources registered during Engine.init(). */
export function translateEngineDisplayText(i18n: I18n, value: string): string {
    if (!value.startsWith(referencePrefix)) {
        return value;
    }

    return translateEngineKey(i18n, value.slice(referencePrefix.length)) ?? value;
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
        if (typeof dump[field] === 'string') {
            dump[field] = i18n.transI18nName(dump[field]);
        }
    }
    if (typeof dump.name === 'string' && owner && typeof owner === 'object'
        && automaticDisplayFields.some(field => !Object.prototype.hasOwnProperty.call(attributes, field))) {
        const className = findPropertyClassName(owner, dump.name, getClassName);
        if (className) {
            for (const field of automaticDisplayFields) {
                if (!Object.prototype.hasOwnProperty.call(attributes, field)) {
                    const reference = `i18n:ENGINE.classes.${className}.properties.${dump.name}.${field}`;
                    dump[field] = i18n.transI18nName(reference);
                }
            }
        }
    }

    if (typeof dump.unit === 'string') {
        dump.unit = i18n.transI18nName(dump.unit);
    }
    if (dump.group && typeof dump.group.name === 'string') {
        dump.group = localizeDisplayName(i18n, dump.group);
    }
    for (const field of ['enumList', 'bitmaskList'] as const) {
        if (Array.isArray(dump[field])) {
            dump[field] = dump[field].map((item) => (
                item && typeof item === 'object' && 'value' in item && typeof item.name === 'string'
                    ? localizeDisplayName(i18n, item)
                    : item
            ));
        }
    }
}

function localizeDisplayName<T extends { name: string }>(i18n: I18n, metadata: T): T {
    const name = i18n.transI18nName(metadata.name);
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
