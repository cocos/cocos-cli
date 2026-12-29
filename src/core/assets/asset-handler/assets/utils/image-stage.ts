import { performance } from 'node:perf_hooks';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';

/** Opt-in diagnostics. Timestamps include asynchronous waits, so do not sum across jobs. */
export function imageStageTimer(uuid: string) {
    if (!isPerfSwitchEnabled('imageStageTrace')) return undefined;
    let start = performance.now();
    return (stage: string) => {
        const end = performance.now();
        console.log('[image-stage] ' + JSON.stringify({ uuid, stage, pid: process.pid, endEpochMs: Date.now(), durationMs: +(end - start).toFixed(3) }));
        start = performance.now();
    };
}
