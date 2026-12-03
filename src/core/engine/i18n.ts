import i18n from '../base/i18n';

/** Resolve an Engine display field against the resources registered during Engine.init(). */
export function translateEngineDisplayText(value: string): string {
    const prefix = 'i18n:';
    if (!value.startsWith(prefix)) {
        return value;
    }

    const key = value.slice(prefix.length);
    // Render configs can also refer to a key relative to the Engine's dictionary.
    const keys = key.startsWith('ENGINE.') ? key : [key, `ENGINE.${key}`];
    return i18n.instance.t(keys, { defaultValue: value });
}
