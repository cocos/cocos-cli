/**
 * 旧版 settings/v2/packages/engine.json 中 modules.includeModules / cache 的纯函数归一化工具。
 * 旧格式里 group feature（如 'spine'、'physics'）会作为条目出现在 includeModules 中，
 * 具体子选项存放在 modules.cache[groupKey]._option，缺省为该 feature options 中 default:true 的选项；
 * 新格式（4.0 模块配置）只使用叶子模块/选项 ID（如 'spine-3.8'、'physics-physx'）。
 */

export interface LegacyEngineModuleSettings {
    includeModules?: string[];
    flags?: Record<string, boolean | number>;
}

interface FeatureGroupLike {
    options: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asFeatureGroup(value: unknown): FeatureGroupLike | undefined {
    if (!isPlainRecord(value) || !isPlainRecord(value.options)) {
        return undefined;
    }
    return { options: value.options };
}

function resolveGroupOptionKey(group: FeatureGroupLike, cacheEntry: unknown): string | undefined {
    const cachedOption = isPlainRecord(cacheEntry) ? cacheEntry._option : undefined;
    if (typeof cachedOption === 'string' && cachedOption.length > 0
        && Object.prototype.hasOwnProperty.call(group.options, cachedOption)) {
        return cachedOption;
    }
    const optionKeys = Object.keys(group.options);
    const defaultKey = optionKeys.find(key => {
        const option = group.options[key];
        return isPlainRecord(option) && option.default === true;
    });
    return defaultKey || optionKeys[0];
}

/**
 * 把旧 includeModules 中的 group feature 条目展开为叶子模块 ID；叶子模块与未知字符串原样保留并去重保序。
 * cache 传入且 cache[group]._value === false 时跳过该 group；未传 features 时无法识别的 group 名原样保留。
 */
export function normalizeLegacyModuleList(
    rawList: unknown,
    cache?: unknown,
    features?: Record<string, unknown> | null,
): string[] {
    if (!Array.isArray(rawList)) {
        return [];
    }
    const cacheMap = isPlainRecord(cache) ? cache : undefined;
    const featureMap = features && isPlainRecord(features) ? features : undefined;
    const result: string[] = [];
    const seen = new Set<string>();

    for (const item of rawList) {
        if (typeof item !== 'string' || !item.length) {
            continue;
        }
        let resolved = item;
        const group = featureMap ? asFeatureGroup(featureMap[item]) : undefined;
        if (group) {
            const cacheEntry = cacheMap ? cacheMap[item] : undefined;
            if (isPlainRecord(cacheEntry) && cacheEntry._value === false) {
                continue;
            }
            resolved = resolveGroupOptionKey(group, cacheEntry) || item;
        }
        if (!seen.has(resolved)) {
            seen.add(resolved);
            result.push(resolved);
        }
    }
    return result;
}

/**
 * 从旧 settings/v2/packages/engine.json 提取并归一化 includeModules 与 flags。
 * 空列表/空 flags 不写入返回字段（视为未配置，由调用方回退默认配置）。
 */
export function resolveLegacyEngineModuleSettings(
    engineJson: unknown,
    features?: Record<string, unknown> | null,
): LegacyEngineModuleSettings {
    if (!isPlainRecord(engineJson) || !isPlainRecord(engineJson.modules)) {
        return {};
    }
    const modules = engineJson.modules;
    const result: LegacyEngineModuleSettings = {};
    if (Array.isArray(modules.includeModules)) {
        const normalized = normalizeLegacyModuleList(modules.includeModules, modules.cache, features);
        if (normalized.length) {
            result.includeModules = normalized;
        }
    }
    if (isPlainRecord(modules.flags)) {
        const flags: Record<string, boolean | number> = {};
        for (const [key, value] of Object.entries(modules.flags)) {
            if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
                flags[key] = value;
            }
        }
        if (Object.keys(flags).length) {
            result.flags = flags;
        }
    }
    return result;
}
