import { isPerfSwitchEnabled } from '../../../../base/perf-switches';

export function modelStart(): number | undefined {
    return isPerfSwitchEnabled('modelProfile') ? performance.now() : undefined;
}

export function modelEnd(start: number | undefined, stage: string, source: string, bytes?: number, details?: Record<string, unknown>) {
    if (start === undefined) return;
    const end = performance.now();
    console.log('[model-profile] ' + JSON.stringify({
        pid: process.pid, stage, source, endMs: performance.timeOrigin + end, elapsedMs: end - start, bytes, ...details,
    }));
}
