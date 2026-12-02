import type { IModuleConfig } from './@types/modules';

export function filterModulesByEnvironment<T extends object>(
    modules: readonly string[],
    limits: IModuleConfig['envLimitModule'],
    constants: T,
) {
    const includeModules = [...modules];
    const moduleToFallBack: Record<string, string> = {};
    for (const [moduleId, { envList, fallback }] of Object.entries(limits)) {
        if (!includeModules.includes(moduleId) || envList.some((env) => constants[env as keyof T])) {
            continue;
        }
        moduleToFallBack[moduleId] = fallback || '';
        for (let index = includeModules.length - 1; index >= 0; index--) {
            if (includeModules[index] === moduleId) {
                includeModules.splice(index, 1, ...(fallback ? [fallback] : []));
            }
        }
    }
    return { includeModules: Array.from(new Set(includeModules)), moduleToFallBack };
}
