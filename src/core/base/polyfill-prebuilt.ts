import crypto from 'node:crypto';
import path from 'node:path';

export interface PolyfillPrebuiltManifestEntry {
    file: string;
    sha256: string;
}

export interface PolyfillPrebuiltManifest {
    version: number;
    entries: Record<string, PolyfillPrebuiltManifestEntry>;
}

export interface PolyfillPrebuiltCoreJsLike {
    modules?: unknown;
    blacklist?: unknown;
    targets?: unknown;
}

/**
 * 计算 polyfills 预生成产物的稳定键：固定字段顺序，targets 的 undefined/null 统一归一化为 null，
 * 保证打包期预生成脚本与运行期 buildPolyfillsCommand 算出完全一致的哈希。
 */
export function computePolyfillPrebuiltKey(
    coreJs: PolyfillPrebuiltCoreJsLike | boolean | null | undefined,
    asyncFunctions?: boolean,
    fetchEnabled?: boolean,
): string {
    const obj = coreJs && typeof coreJs === 'object' ? coreJs : null;
    // 实测 core-js-builder 在 targets 为 undefined / null / ''（含纯空白）时输出字节一致，统一归一为 null
    const rawTargets = obj ? obj.targets : null;
    const normTargets = rawTargets === undefined || rawTargets === null || (typeof rawTargets === 'string' && rawTargets.trim() === '')
        ? null
        : rawTargets;
    const normalized = {
        modules: obj && obj.modules !== undefined ? obj.modules : null,
        blacklist: obj && obj.blacklist !== undefined ? obj.blacklist : [],
        targets: normTargets,
        asyncFunctions: !!asyncFunctions,
        fetch: !!fetchEnabled,
    };
    return crypto.createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}

export function sha256Text(content: string): string {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** bundle 发行包内预生成 polyfills 的存放目录（dist/standalone/vendor/polyfills）。 */
export function getPolyfillPrebuiltDir(): string {
    const injected = (globalThis as { __COCOS_DIST_ROOT__?: string }).__COCOS_DIST_ROOT__;
    const distRoot = injected || path.resolve(__dirname, '..', '..');
    return path.join(distRoot, 'standalone', 'vendor', 'polyfills');
}
