import * as ps from 'path';
import * as fsExtra from 'fs-extra';
import { pathToFileURL } from 'url';

/** 一个目录在 source map 里可能的写法（含源码字符串里转义过的反斜杠），长的在前，免得只换掉一半 */
function spellingsOf(directory: string): string[] {
    const forms = new Set([pathToFileURL(directory).href, directory, directory.replace(/\\/g, '/'), directory.replace(/\\/g, '\\\\')]);
    return [...forms].sort((a, b) => b.length - a.length);
}

function isAbsoluteLocation(value: string): boolean {
    return value.startsWith('file:') || ps.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * 编译出的引擎会打进引擎分包分发出去。QuickCompiler 写的 source map 里，file 是输出文件的绝对路径，
 * 虚拟入口模块的源码里 import 的是引擎文件的绝对路径；都换成相对 source map 所在目录的写法。
 * 返回改写过的文件数。
 */
export async function makeSourceMapsPortable(outDir: string, enginePath: string): Promise<number> {
    let changed = 0;
    const visit = async (directory: string): Promise<void> => {
        for (const entry of await fsExtra.readdir(directory, { withFileTypes: true })) {
            const file = ps.join(directory, entry.name);
            if (entry.isDirectory()) {
                // 编译缓存不分发，模块数量多，不必逐个读
                if (entry.name !== 'transform-cache') {
                    await visit(file);
                }
            } else if (entry.isFile() && entry.name.endsWith('.map')) {
                if (await rewrite(file)) changed++;
            }
        }
    };
    const rewrite = async (file: string): Promise<boolean> => {
        const original = await fsExtra.readFile(file, 'utf8');
        const map = JSON.parse(original);
        const relative = ps.relative(ps.dirname(file), enginePath).split(ps.sep).join('/') || '.';
        const spellings = spellingsOf(enginePath);
        const relocate = (text: string) => spellings.reduce((result, spelling) => result.split(spelling).join(relative), text);
        if (typeof map.file === 'string' && isAbsoluteLocation(map.file)) {
            map.file = ps.basename(map.file);
        }
        if (Array.isArray(map.sources)) {
            map.sources = map.sources.map((source: unknown) => typeof source === 'string' ? relocate(source) : source);
        }
        if (Array.isArray(map.sourcesContent)) {
            map.sourcesContent = map.sourcesContent.map((content: unknown) => typeof content === 'string' ? relocate(content) : content);
        }
        const text = JSON.stringify(map);
        if (text === original) {
            return false;
        }
        await fsExtra.writeFile(file, text, 'utf8');
        return true;
    };
    if (await fsExtra.pathExists(outDir)) {
        await visit(outDir);
    }
    return changed;
}
