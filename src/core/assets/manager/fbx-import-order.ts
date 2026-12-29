import { extname } from 'path';

export function isFbxAssetPath(file: string): boolean {
    return extname(file).toLowerCase() === '.fbx';
}

/**
 * 将 startIndex 起的后缀列表中的 .fbx 前置并按文件大小降序排列（大模型优先占用并发槽）。
 * startIndex 之前的目录 / .chunk / .effect 前缀保持不动；非 .fbx 项的相对顺序保持不变。
 */
export function prioritizeFbxInSuffix(files: string[], startIndex: number, sizeOf: (file: string) => number): void {
    if (startIndex >= files.length) {
        return;
    }
    const fbxEntries: Array<{ file: string; size: number; origIndex: number }> = [];
    const rest: string[] = [];
    for (let i = startIndex; i < files.length; i++) {
        const file = files[i];
        if (isFbxAssetPath(file)) {
            fbxEntries.push({ file, size: sizeOf(file), origIndex: i });
        } else {
            rest.push(file);
        }
    }
    if (fbxEntries.length === 0) {
        return;
    }
    fbxEntries.sort((a, b) => (b.size - a.size) || (a.origIndex - b.origIndex));
    const ordered = fbxEntries.map(entry => entry.file).concat(rest);
    for (let i = 0; i < ordered.length; i++) {
        files[startIndex + i] = ordered[i];
    }
}
