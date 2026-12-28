import { join, sep } from 'path';
import { pathToFileURL } from 'url';
import type { DBInfo } from '../@types/config-export';

/**
 * 脚本入口执行顺序会影响循环引用中的类注册。按项目、扩展、引擎分组，
 * 组内按数据库名与相对路径排序，避免安装目录改变入口顺序。
 * 这里只调整入口，模块内部的 import 依赖仍由加载器处理。
 */
export function orderPrerequisiteImports(urls: Iterable<string>, databases: readonly DBInfo[]): string[] {
    const roots = databases.map(({ dbID, target }) => ({
        prefix: pathToFileURL(join(target, sep)).href,
        group: dbID === 'assets' ? 0 : dbID === 'internal' ? 2 : 1,
        dbID,
    })).sort((a, b) => b.prefix.length - a.prefix.length);

    const entries = Array.from(urls, url => {
        // 嵌套的扩展数据库优先匹配最长的目录前缀。未挂载的 URL 保留原有字典序。
        const root = roots.find(({ prefix }) => url.startsWith(prefix));
        const key = root ? `${root.group}/${root.dbID}/${url.slice(root.prefix.length)}` : `3/${url}`;
        return { key, url };
    });
    entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return entries.map(entry => entry.url);
}

/**
 * 模块 `'cce:/internal/x/prerequisite-imports'` 的 URL。
 */
export const prerequisiteImportsModURL = 'cce:/internal/x/prerequisite-imports';

/**
 * 生成模块 `'cce:/internal/x/prerequisite-imports'`。
 * 这个模块用于导入所有需要加载的项目模块。
 * @param prerequisiteImports 需要导入的项目模块。必须是 URL。
 */
export function makePrerequisiteImportsMod(prerequisiteImports: string[]) {
    return `
// Auto generated represents the prerequisite imports of project modules.

${prerequisiteImports.map((specifier) => `import ${createStringLiteralCode(specifier)};`).join('\n')}

export { }; // To make sure this module can by recognized as ES2015 module even no imports.
    `;
}

/**
 * 生成模块 `'cce:/internal/x/prerequisite-imports'`。
 * 这个模块用于导入所有需要加载的项目模块。
 * 与 `makePrerequisiteImportsMod` 不同，这样生成的模块会尝试导入每个项目模块，即使它们其中的一个或多个发生了异常。
 * @param prerequisiteImports 需要导入的项目模块。必须是 URL。
 */
export function makeTentativePrerequisiteImports(prerequisiteImports: string[]) {
    return `
// Auto generated represents the prerequisite imports of project modules.

await (async () => {
    const requests = [${prerequisiteImports.map(specifier => `() => import(${createStringLiteralCode(specifier)})`).join(', ')}];
    for (const request of requests) {
        try {
            await request();
        } catch (_err) {
            // The error should have been caught by executor.
        }
    }
})();
    `;
}

/**
 * 创建一个合法的 JavaScript 字符串。它能正确地处理引号，比如：
 * - double"quote -> "double\"quote"
 */
function createStringLiteralCode(value: string) {
    // 巧妙地利用 `JSON.stringify`，因为它会自动处理引号！
    return JSON.stringify(value);
}
