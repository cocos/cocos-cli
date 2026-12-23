import { isPerfSwitchEnabled } from './perf-switches';

export const UV_POOL_THREADS = 16;

export function applyUvPoolEnv(target: Record<string, string | undefined>, enabled: boolean): void {
    if (enabled && !target.UV_THREADPOOL_SIZE) {
        target.UV_THREADPOOL_SIZE = String(UV_POOL_THREADS);
    }
}

export function applyUvPoolBootstrap(): void {
    applyUvPoolEnv(process.env, isPerfSwitchEnabled('uvThreadpool16'));
}
