import { isPerfSwitchEnabled } from './perf-switches';

export const UV_POOL_THREADS = 16;
export const UV_POOL_THREADS_WIDE = 32;

export function applyUvPoolEnv(target: Record<string, string | undefined>, enabled: boolean, threads: number = UV_POOL_THREADS): void {
    if (enabled && !target.UV_THREADPOOL_SIZE) {
        target.UV_THREADPOOL_SIZE = String(threads);
    }
}

export function applyUvPoolBootstrap(): void {
    const threads = isPerfSwitchEnabled('uvThreadpool32') ? UV_POOL_THREADS_WIDE : UV_POOL_THREADS;
    applyUvPoolEnv(process.env, isPerfSwitchEnabled('uvThreadpool16'), threads);
}
