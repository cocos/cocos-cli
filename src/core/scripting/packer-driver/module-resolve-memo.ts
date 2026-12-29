import type { ModLo } from '@cocos/creator-programming-mod-lo/lib/mod-lo';

type ResolveFn = ModLo['resolve'];
type ResolveResult = ReturnType<ResolveFn>;

const MEMO_MAX_ENTRIES = 65536;
const INVALIDATING_METHODS = [
    'clearResolveCache',
    'setImportMap',
    'setLoadMappings',
    'setExtraExportsConditions',
    'setExternals',
    'setAssetPrefixes',
] as const;

export interface ModLoResolveMemoHandle {
    clear(): void;
    size(): number;
}

/**
 * 在单个 ModLo 实例自身的 resolve 方法上安装成功结果记忆（位于 module-resolution-diagnostics 包装器之下，
 * 不改变 diagnostics 的透传/异常/report 契约）。
 *
 * 失效规则：
 * 1) 从不缓存抛出的异常；任意一次 resolve 抛错立即清空整个 memo，保证失败后文件落盘重试读到最新磁盘状态；
 * 2) 每次 PackerDriver._build() 开始调用的 clearResolveCache() 以及全部配置 setter 调用前先清空 memo；
 * 3) 有界 65,536 条上限防内存膨胀。
 * 命中返回外层浅拷贝（内部 url 对象与 ModLo 原生 _followSymlinksCache 缓存复用 URL 实例行为一致，调用方均只读）。
 */
export function installModLoResolveResultMemo<T extends Pick<ModLo, 'resolve'>>(modLo: T): ModLoResolveMemoHandle {
    const memo = new Map<string, ResolveResult>();
    const handle: ModLoResolveMemoHandle = {
        clear() {
            memo.clear();
        },
        size() {
            return memo.size;
        },
    };

    const origResolve = modLo.resolve;
    modLo.resolve = function (this: unknown, specifier: string, from?: URL, fromType?: Parameters<ResolveFn>[2]): ResolveResult {
        const key = `${from ? from.href : ''}\u0000${specifier}\u0000${fromType === undefined ? '' : String(fromType)}`;
        const hit = memo.get(key);
        if (hit !== undefined) {
            return { ...hit } as ResolveResult;
        }
        try {
            const result = origResolve.call(this, specifier, from, fromType);
            if (memo.size >= MEMO_MAX_ENTRIES) {
                memo.clear();
            }
            memo.set(key, result);
            return result;
        } catch (error) {
            memo.clear();
            throw error;
        }
    } as T['resolve'];

    const bag = modLo as unknown as Record<string, unknown>;
    for (const methodName of INVALIDATING_METHODS) {
        const original = bag[methodName];
        if (typeof original === 'function') {
            const fn = original as (...mArgs: unknown[]) => unknown;
            bag[methodName] = function (this: unknown, ...methodArgs: unknown[]) {
                memo.clear();
                return fn.apply(this, methodArgs);
            };
        }
    }

    return handle;
}
