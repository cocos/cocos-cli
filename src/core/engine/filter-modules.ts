import type { IModuleConfig } from './@types/modules';

/** 环境条件按“任一满足”判断；不支持时替换为 fallback，无 fallback 则移除。 */
export function filterModulesByEnvironment<T extends object>(
    modules: readonly string[],
    limits: IModuleConfig['envLimitModule'],
    constants: T,
) {
    // 在副本上处理，避免污染项目配置或调用方复用的模块列表。
    const includeModules = [...modules];
    const moduleToFallBack: Record<string, string> = {};
    for (const [moduleId, { envList, fallback }] of Object.entries(limits)) {
        if (!includeModules.includes(moduleId) || envList.some((env) => constants[env as keyof T])) {
            continue;
        }
        // 空字符串表示直接移除，供调用方区分回退提示。
        moduleToFallBack[moduleId] = fallback || '';
        // 倒序处理全部同名项，避免 splice 跳过重复模块。
        for (let index = includeModules.length - 1; index >= 0; index--) {
            if (includeModules[index] === moduleId) {
                includeModules.splice(index, 1, ...(fallback ? [fallback] : []));
            }
        }
    }
    // 多个模块可能回退到同一模块，最终去重并保留顺序。
    return { includeModules: Array.from(new Set(includeModules)), moduleToFallBack };
}
