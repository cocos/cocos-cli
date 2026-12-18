'use strict';

import type { i18n as I18Next, InterpolationOptions, TOptions } from 'i18next';
import type { I18nKeys } from '../../i18n/types/generated';

// Engine and CLI catalogs both use single braces, including in Scene RPC bundles.
export const interpolation: InterpolationOptions = {
    escapeValue: false,
    formatSeparator: ',',
    unescapeSuffix: '',
    unescapePrefix: '',
    prefix: '{',
    suffix: '}',
    format: value => value,
};

/**
 * 通用 I18n 封装：接受一个 i18next 实例，提供翻译/资源管理 API。
 *
 * 主进程通过 base/i18n.ts 注入 fs-loaded 的全局 i18next 单例；
 * scene-process (WebView) 通过 createInstance() 构造本地实例，从 RPC 注入数据。
 *
 * 拆分理由：本文件不引用任何 fs/Node-only 模块，可被 WebView 端 bundle 复用。
 */
export class I18n {
    _lang: string;
    private _instance: I18Next;

    constructor(instance: I18Next) {
        this._instance = instance;
        this._lang = instance.language || 'en';
    }

    /** Underlying i18next instance (for advanced init/configuration). */
    get instance(): I18Next {
        return this._instance;
    }

    /**
     * 设置当前语言。返回 Promise，调用方需要在切换完成后立即查询时应 await。
     */
    async setLanguage(language: string): Promise<void> {
        this._lang = language;
        await this._instance.changeLanguage(language);
    }

    /**
     * 翻译一个 key，允许传插值参数
     */
    t(key: I18nKeys, obj?: { [key: string]: string }) {
        return this._instance.t(key, obj);
    }

    /**
     * 翻译 name：未带 i18n: 前缀或查不到时原样返回
     */
    transI18nName(name: string): string {
        if (!name || typeof name !== 'string') {
            return '';
        }
        const prefix = 'i18n:';
        if (!name.startsWith(prefix)) {
            return name;
        }
        const key = name.slice(prefix.length);
        if (!key) {
            return name;
        }
        if (!this._instance.exists(key)) {
            return name;
        }
        return this._instance.t(key) || name;
    }

    /**
     * 导出所有语言的原始翻译资源（i18next 内部 nested 结构），供远端进程重建本地实例。
     *
     * 返回 `{ lang: 当前语言, data: { en: <raw bundle>, zh: <raw bundle> } }`。
     * 接收方负责 flatten / 注入 i18next（见 scene-process/i18n.ts）。
     */
    getBundle(): { lang: string; data: Record<string, Record<string, any>> } {
        const result: Record<string, Record<string, any>> = {};
        for (const lang of ['en', 'zh']) {
            result[lang] = (this._instance.getResourceBundle(lang, 'translation') ?? {}) as Record<string, any>;
        }
        return { lang: this._lang, data: result };
    }

    /**
     * 动态注册语言包补丁内容
     */
    registerLanguagePatch(language: string, patchPath: string, languageData: Record<string, any>) {
        if (!language || typeof language !== 'string') {
            console.warn('[i18n] registerLanguagePatch: invalid language', language);
            return;
        }
        if (typeof patchPath !== 'string') {
            console.warn('[i18n] registerLanguagePatch: invalid patch path', patchPath);
            return;
        }
        if (!languageData || typeof languageData !== 'object') {
            console.warn('[i18n] registerLanguagePatch: invalid language data', languageData);
            return;
        }

        const normalizedPrefix = patchPath.replace(/^\.+/, '').trim();
        const entries: Record<string, any> = {};

        function flatten(obj: Record<string, any>, prefix: string) {
            Object.keys(obj).forEach((key) => {
                const value = obj[key];
                const currentKey = prefix ? `${prefix}.${key}` : key;
                if (value && typeof value === 'object' && !Array.isArray(value)) {
                    flatten(value, currentKey);
                } else {
                    entries[currentKey] = value;
                }
            });
        }

        flatten(languageData, normalizedPrefix);

        if (Object.keys(entries).length === 0) {
            return;
        }

        this._instance.addResources(language, 'translation', entries);
    }
}

export type TranslationParameters = Readonly<Record<string, string | number>>;

/**
 * Look up a display reference without formatting missing keys or diagnostics.
 * An empty string is valid. undefined means absent, null an invalid reference.
 */
export function lookupTranslation(
    i18n: I18n,
    key: string,
    parameters?: TranslationParameters,
    languages: readonly string[] = i18n.instance.languages ?? [i18n._lang, 'en'],
): string | null | undefined {
    const runtime = i18n.instance;
    if (!key || !runtime.isInitialized) return undefined;
    const { interpolator, languageUtils } = runtime.services;
    // Limit work on cyclic or repeatedly branching templates from custom catalogs.
    let remaining = 128;

    function template(name: string, parents: string[], options: TOptions = {}): string | null | undefined {
        if (!name || --remaining < 0) return null;
        const { lng, lngs, fallbackLng, count, ordinal, context } = options;
        if (lng !== undefined && typeof lng !== 'string') return null;
        if (lngs !== undefined && (!Array.isArray(lngs) || !lngs.every(code => typeof code === 'string'))) return null;
        const candidates: readonly string[] = lngs ?? (lng || fallbackLng !== undefined
            ? languageUtils.toResolveHierarchy(lng || i18n._lang, fallbackLng) : languages);
        let invalid = false;
        for (const lang of candidates) {
            // Let i18next select variants, but read the resource itself to distinguish
            // missing keys and objects from valid strings (including the key itself).
            const actual = count === undefined && context === undefined ? name : runtime.t(name, {
                lngs: [lang], count, ordinal, context, skipInterpolation: true, returnDetails: true,
            }).exactUsedKey;
            const raw: unknown = runtime.getResource(lang, 'translation', actual);
            if (raw === undefined) continue;
            invalid = true;
            if (typeof raw !== 'string') continue;
            const id = lang + ':' + actual;
            if (parents.includes(id)) return null;
            if (!raw.includes('$t(') && !raw.includes('{')) return raw;

            // Only catalog options participate in nesting. Project values are data,
            // even when named "lng" or containing another interpolation token.
            const values = { ...parameters, ...(options.replace ?? options) };
            const format = (text: string) => text.replace(/\{[^{}]+\}/g, token =>
                interpolator.interpolate(token, values, lang, {}));
            if (!raw.includes('$t(')) return format(raw);

            // nest() applies JS replacement rules and scans the result again.
            // Keep child text out of both passes, then format only the parent's parts.
            let slot = '\0';
            while (raw.includes(slot)) slot += ':';
            const children: (string | null | undefined)[] = [];
            try {
                interpolator.resetRegExp();
                const pattern = interpolator.nest(raw, (child: string, scope: TOptions) => {
                    children.push(template(child, [...parents, id], scope));
                    interpolator.resetRegExp();
                    return slot;
                }, options as InterpolationOptions); // nest forwards translation options despite its narrower declaration.
                if (pattern.includes('$t(') || children.some(child => child == null)) continue;
                return pattern.split(slot).map((part, index) => format(part) + (children[index] ?? '')).join('');
            } catch {
                // A malformed nesting option can throw. Try the next language.
                continue;
            }
        }
        if (invalid) return null;
        return typeof options.defaultValue === 'string' ? options.defaultValue : undefined;
    }

    try {
        const text = template(key, []);
        if (text === null) console.warn('[i18n] Invalid translation entry or nested reference', key);
        return text;
    } catch (error) {
        console.warn('[i18n] Cannot resolve display text', key, error);
        return null;
    }
}
