'use strict';

import { basename, dirname, normalize, resolve, sep } from 'path';
import { promises as fsPromises, statSync as nativeStatSync, readdirSync, Stats } from 'fs';
import { LocalAssetFileSystemProvider } from './local-provider';
import {
    IAssetDeleteOptions,
    IAssetFileStat,
    IAssetFileSystemProvider,
    IAssetOperationContext,
    IAssetOperationKind,
    IAssetOperationOrigin,
    IAssetRenameOptions,
    IAssetWriteFileOptions,
} from './provider';

const localProvider = new LocalAssetFileSystemProvider();
let provider: IAssetFileSystemProvider = localProvider;
const operationContexts = new Map<string, IAssetOperationContext>();
const OPERATION_CONTEXT_TTL = 30 * 1000;

function normalizeOperationPath(path: string) {
    return normalize(path);
}

let lastContextPruneAt = 0;
const CONTEXT_PRUNE_INTERVAL = 1000;

function isContextPruneThrottleEnabled(): boolean {
    const raw = process.env['COCOS_PERF_ASSET_CONTEXT_PRUNE_THROTTLE'];
    if (raw === undefined || raw === '') return true;
    return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

function pruneOperationContexts(now = Date.now()) {
    if (isContextPruneThrottleEnabled()) {
        if (lastContextPruneAt !== 0 && now - lastContextPruneAt >= 0 && now - lastContextPruneAt < CONTEXT_PRUNE_INTERVAL) {
            return;
        }
    }
    lastContextPruneAt = now;
    for (const [path, context] of operationContexts) {
        if (now - context.timestamp > OPERATION_CONTEXT_TTL) {
            operationContexts.delete(path);
        }
    }
}

export function rememberOperationContext(context?: IAssetOperationContext) {
    if (!context) {
        return;
    }
    pruneOperationContexts(context.timestamp);
    for (const path of context.paths) {
        operationContexts.set(normalizeOperationPath(path), context);
    }
}

function createWatcherOperationContext(path: string, kind: IAssetOperationKind, source = path): IAssetOperationContext {
    const timestamp = Date.now();
    return {
        opId: `asset-watcher-${timestamp}-${Math.random().toString(16).slice(2)}`,
        kind,
        origin: 'watcher',
        source,
        paths: [path],
        timestamp,
    };
}

export function getFileSystemProvider() {
    return provider;
}

export function setFileSystemProvider(nextProvider: IAssetFileSystemProvider) {
    provider = nextProvider;
}

export function resetFileSystemProvider() {
    provider = localProvider;
}

export function resetOperationContexts() {
    operationContexts.clear();
    lastContextPruneAt = 0;
}

export function peekOperationContext(path: string) {
    const now = Date.now();
    pruneOperationContexts(now);
    const key = normalizeOperationPath(path);
    const context = operationContexts.get(key);
    if (context && now - context.timestamp > OPERATION_CONTEXT_TTL) {
        operationContexts.delete(key);
        return undefined;
    }
    return context;
}

export function takeOperationContext(path: string) {
    const now = Date.now();
    pruneOperationContexts(now);
    const key = normalizeOperationPath(path);
    const context = operationContexts.get(key);
    if (context && now - context.timestamp > OPERATION_CONTEXT_TTL) {
        operationContexts.delete(key);
        return undefined;
    }
    operationContexts.delete(key);
    return context;
}

export function resolveOperationContext(path: string, kind: IAssetOperationKind, source = path) {
    return takeOperationContext(path) || createWatcherOperationContext(path, kind, source);
}

function resolveProviderMethod<K extends keyof IAssetFileSystemProvider>(name: K): NonNullable<IAssetFileSystemProvider[K]> {
    const method = provider[name] || localProvider[name];
    if (!method) {
        throw new Error(`asset filesystem provider method "${String(name)}" is not implemented`);
    }
    return method as NonNullable<IAssetFileSystemProvider[K]>;
}

function getMethodOwner<K extends keyof IAssetFileSystemProvider>(name: K) {
    return provider[name] ? provider : localProvider;
}

export const FS_ASYNC_EXISTS_DEFAULT = true;
const FS_ASYNC_EXISTS_KEY = 'COCOS_PERF_ASYNC_FS_EXISTS';
const FS_EXISTS_FALSY = ['0', 'false', 'off', 'no'];

export function isFsAsyncExistsEnabled(): boolean {
    const raw = process.env[FS_ASYNC_EXISTS_KEY];
    if (raw === undefined || raw === '') {
        return FS_ASYNC_EXISTS_DEFAULT;
    }
    return !FS_EXISTS_FALSY.includes(raw.trim().toLowerCase());
}

export const FS_EXISTS_ASYNC_STAT_DEFAULT = true;
const FS_EXISTS_ASYNC_STAT_KEY = 'COCOS_PERF_FS_EXISTS_ASYNC_STAT';

export function isFsExistsAsyncStatEnabled(): boolean {
    const raw = process.env[FS_EXISTS_ASYNC_STAT_KEY];
    if (raw === undefined || raw === '') {
        return FS_EXISTS_ASYNC_STAT_DEFAULT;
    }
    return !FS_EXISTS_FALSY.includes(raw.trim().toLowerCase());
}

export const FS_EXISTS_SYNC_STAT_DEFAULT = true;
const FS_EXISTS_SYNC_STAT_KEY = 'COCOS_PERF_FS_EXISTS_SYNC_STAT';

export function isFsExistsSyncStatEnabled(): boolean {
    const raw = process.env[FS_EXISTS_SYNC_STAT_KEY];
    if (raw === undefined || raw === '') {
        return FS_EXISTS_SYNC_STAT_DEFAULT;
    }
    return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

export const FS_DIR_ENTRY_CACHE_DEFAULT = false;
const FS_DIR_ENTRY_CACHE_KEY = 'COCOS_PERF_FS_DIR_ENTRY_CACHE';

interface FsDirEntryCacheStatsShape {
    roots: number;
    buckets: number;
    readdirCalls: number;
    lookups: number;
    cacheServed: number;
    syscallFallback: number;
    maintainedOps: number;
}

const dirBucketCache = new Map<string, Set<string> | null>();
const dirCacheRoots = new Set<string>();
const dirCacheStats: FsDirEntryCacheStatsShape = {
    roots: 0,
    buckets: 0,
    readdirCalls: 0,
    lookups: 0,
    cacheServed: 0,
    syscallFallback: 0,
    maintainedOps: 0,
};

export function isFsDirEntryCacheEnabled(): boolean {
    const raw = process.env[FS_DIR_ENTRY_CACHE_KEY];
    if (raw === undefined || raw === '') {
        return FS_DIR_ENTRY_CACHE_DEFAULT;
    }
    return !FS_EXISTS_FALSY.includes(raw.trim().toLowerCase());
}

function dirCacheNormKey(p: string): string {
    const n = normalize(resolve(p));
    return process.platform === 'win32' ? n.toLowerCase() : n;
}

function dirCacheNameKey(name: string): string {
    return process.platform === 'win32' ? name.toLowerCase() : name;
}

export function registerFsDirEntryCacheRoot(rootPath: string): void {
    if (!rootPath || typeof rootPath !== 'string') {
        return;
    }
    dirCacheRoots.add(dirCacheNormKey(rootPath));
    dirCacheStats.roots = dirCacheRoots.size;
}

function getDirCacheScope(fullPath: string): { bucketDirKey: string; nameKey: string } | null {
    const dir = dirname(fullPath);
    if (!dirCacheRoots.has(dirCacheNormKey(dirname(dir)))) {
        return null;
    }
    const bName = basename(dir);
    if (bName.length !== 2 || !/^[0-9a-fA-F]{2}$/.test(bName)) {
        return null;
    }
    return {
        bucketDirKey: dirCacheNormKey(dir),
        nameKey: dirCacheNameKey(basename(fullPath)),
    };
}

export function fsExistsInDirEntryCache(fullPath: string): boolean | null {
    const scope = getDirCacheScope(fullPath);
    if (!scope) {
        dirCacheStats.syscallFallback++;
        return null;
    }
    dirCacheStats.lookups++;
    if (!dirBucketCache.has(scope.bucketDirKey)) {
        try {
            const entries = readdirSync(dirname(fullPath));
            const set = new Set<string>();
            for (const n of entries) {
                set.add(dirCacheNameKey(n));
            }
            dirBucketCache.set(scope.bucketDirKey, set);
            dirCacheStats.readdirCalls++;
            dirCacheStats.buckets = dirBucketCache.size;
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
                dirBucketCache.set(scope.bucketDirKey, null);
                dirCacheStats.readdirCalls++;
                dirCacheStats.buckets = dirBucketCache.size;
            } else {
                console.warn(`[fs-dir-entry-cache] readdirSync failed on ${dirname(fullPath)} (code=${code || 'unknown'}), fallback to statSync syscall:`, (err as Error)?.message || String(err));
                dirCacheStats.syscallFallback++;
                return null;
            }
        }
    }
    dirCacheStats.cacheServed++;
    const set = dirBucketCache.get(scope.bucketDirKey);
    return set == null ? false : set.has(scope.nameKey);
}

export function noteFsDirEntryCacheCreated(fullPath: string): void {
    if (!isFsDirEntryCacheEnabled()) {
        return;
    }
    dirCacheStats.maintainedOps++;
    let cur = fullPath;
    for (let depth = 0; depth < 32; depth++) {
        const dir = dirname(cur);
        const key = dirCacheNormKey(dir);
        if (!dirBucketCache.has(key)) {
            break;
        }
        let set = dirBucketCache.get(key);
        if (!set) {
            set = new Set<string>();
            dirBucketCache.set(key, set);
        }
        set.add(dirCacheNameKey(basename(cur)));
        cur = dir;
    }
}

export function noteFsDirEntryCacheRemoved(fullPath: string): void {
    if (!isFsDirEntryCacheEnabled()) {
        return;
    }
    dirCacheStats.maintainedOps++;
    const parentKey = dirCacheNormKey(dirname(fullPath));
    if (dirBucketCache.has(parentKey)) {
        const set = dirBucketCache.get(parentKey);
        if (set) {
            set.delete(dirCacheNameKey(basename(fullPath)));
        }
    }
    const selfKey = dirCacheNormKey(fullPath);
    const childPrefix = selfKey + sep;
    const toDelete: string[] = [];
    for (const k of dirBucketCache.keys()) {
        if (k === selfKey || k.startsWith(childPrefix)) {
            toDelete.push(k);
        }
    }
    for (const k of toDelete) {
        dirBucketCache.delete(k);
    }
}

export function getFsDirEntryCacheStats(): FsDirEntryCacheStatsShape {
    return {
        roots: dirCacheRoots.size,
        buckets: dirBucketCache.size,
        readdirCalls: dirCacheStats.readdirCalls,
        lookups: dirCacheStats.lookups,
        cacheServed: dirCacheStats.cacheServed,
        syscallFallback: dirCacheStats.syscallFallback,
        maintainedOps: dirCacheStats.maintainedOps,
    };
}

export function resetFsDirEntryCacheForTest(): void {
    dirBucketCache.clear();
    dirCacheRoots.clear();
    dirCacheStats.roots = 0;
    dirCacheStats.buckets = 0;
    dirCacheStats.readdirCalls = 0;
    dirCacheStats.lookups = 0;
    dirCacheStats.cacheServed = 0;
    dirCacheStats.syscallFallback = 0;
    dirCacheStats.maintainedOps = 0;
}

export function fsExistsSyncStatPath(path: string): boolean {
    if (isFsDirEntryCacheEnabled()) {
        const cached = fsExistsInDirEntryCache(path);
        if (cached !== null) {
            return cached;
        }
    }
    try {
        const st = (nativeStatSync as unknown as (target: string, options: { throwIfNoEntry: boolean }) => Stats | undefined)(path, { throwIfNoEntry: false });
        return st !== undefined;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            console.warn(`[fs-exists-sync-stat] statSync failed on ${path} (code=${code || 'unknown'}), fallback to false:`, (error as Error)?.message || String(error));
        }
        return false;
    }
}

export async function fsExists(path: string) {
    if (isFsExistsSyncStatEnabled()) {
        return fsExistsSyncStatPath(path);
    }
    if (isFsAsyncExistsEnabled()) {
        if (isFsExistsAsyncStatEnabled()) {
            try {
                // stat({ throwIfNoEntry: false }) 在 C++ 绑定层对 ENOENT/ENOTDIR 直接 resolve undefined，
                // 不构造 Error、不经 handleErrorFromBinding/ErrorCaptureStackTrace 抛异常，避免大量失败探测的异常开销。
                const st = await (fsPromises.stat as unknown as (target: string, options: { throwIfNoEntry: boolean }) => Promise<Stats | undefined>)(path, { throwIfNoEntry: false });
                return st !== undefined;
            } catch (error) {
                // 非 ENOENT/ENOTDIR 错误（如权限错误）仍 reject 进此分支：与原 access 一致返回 false 并打 debug 日志
                if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                    console.debug(`[fs-async-exists] stat failed on ${path}, fallback to false:`, (error as Error)?.message || String(error));
                }
                return false;
            }
        }
        try {
            await fsPromises.access(path);
            return true;
        } catch (error) {
            // 与原 existsSync 语义一致：任何访问失败均返回 false；非 ENOENT 记录 debug 日志以便追踪
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                console.debug(`[fs-async-exists] access failed on ${path}, fallback to false:`, (error as Error)?.message || String(error));
            }
            return false;
        }
    }
    return await Promise.resolve(localProvider.exists(path));
}

export async function fsStat(path: string): Promise<IAssetFileStat> {
    return await Promise.resolve(localProvider.stat(path));
}

export async function fsReadFile(path: string, encoding?: BufferEncoding) {
    const readFile = resolveProviderMethod('readFile');
    return await Promise.resolve(readFile.call(getMethodOwner('readFile'), path, encoding));
}

export async function fsWriteFile(path: string, content: Buffer | string | Uint8Array, options?: IAssetWriteFileOptions) {
    rememberOperationContext(options?.context);
    const writeFile = resolveProviderMethod('writeFile');
    await Promise.resolve(writeFile.call(getMethodOwner('writeFile'), path, content, options));
    noteFsDirEntryCacheCreated(path);
}

export async function fsCreateDirectory(path: string) {
    const createDirectory = resolveProviderMethod('createDirectory');
    await Promise.resolve(createDirectory.call(getMethodOwner('createDirectory'), path));
    noteFsDirEntryCacheCreated(path);
}

export async function fsDelete(path: string, options?: IAssetDeleteOptions) {
    rememberOperationContext(options?.context);
    const deleteFile = resolveProviderMethod('delete');
    await Promise.resolve(deleteFile.call(getMethodOwner('delete'), path, options));
    noteFsDirEntryCacheRemoved(path);
}

export async function fsRename(oldPath: string, newPath: string, options?: IAssetRenameOptions) {
    rememberOperationContext(options?.context);
    const rename = resolveProviderMethod('rename');
    await Promise.resolve(rename.call(getMethodOwner('rename'), oldPath, newPath, options));
    if (isFsDirEntryCacheEnabled()) {
        noteFsDirEntryCacheRemoved(oldPath);
        noteFsDirEntryCacheRemoved(newPath);
        noteFsDirEntryCacheCreated(newPath);
    }
}

export async function fsCopy(sourcePath: string, destinationPath: string, options?: IAssetRenameOptions) {
    rememberOperationContext(options?.context);
    const copy = resolveProviderMethod('copy');
    await Promise.resolve(copy.call(getMethodOwner('copy'), sourcePath, destinationPath, options));
    if (isFsDirEntryCacheEnabled()) {
        noteFsDirEntryCacheRemoved(destinationPath);
        noteFsDirEntryCacheCreated(destinationPath);
    }
}

export type {
    IAssetDeleteOptions,
    IAssetFileStat,
    IAssetFileSystemProvider,
    IAssetOperationContext,
    IAssetOperationKind,
    IAssetOperationOrigin,
    IAssetRenameOptions,
    IAssetWriteFileOptions,
};
