import { enableCompileCache, flushCompileCache } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled } from './perf-switches';

export function getPerfCompileCacheDirectory(): string {
    return path.join(os.tmpdir(), 'cocos-cli-node-compile-cache');
}

export function enablePerfCompileCache(enableFn: typeof enableCompileCache = enableCompileCache): boolean {
    if (!isPerfSwitchEnabled('nodeCompileCache')) {
        return false;
    }
    const dir = getPerfCompileCacheDirectory();
    try {
        const result = enableFn(dir);
        if (result && (result.status === 1 || result.status === 2)) {
            process.env.NODE_COMPILE_CACHE = dir;
            return true;
        }
    } catch {
        // Ignore cache setup failures; never block CLI startup.
    }
    return false;
}

let cacheExitHookRegistered = false;

export function flushPerfCompileCache(flushFn: typeof flushCompileCache = flushCompileCache): void {
    if (!isPerfSwitchEnabled('nodeCompileCache')) return;
    try {
        flushFn();
    } catch {
        // Non-fatal cache flush failure.
    }
}

export function registerPerfCompileCacheFlushOnExit(): void {
    if (cacheExitHookRegistered || !isPerfSwitchEnabled('nodeCompileCache')) return;
    cacheExitHookRegistered = true;
    process.once('exit', () => flushPerfCompileCache());
}
