import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';

// Collect per process, not per event on stdout. The harness supplies a shared epoch.
const records: unknown[][] = [];
export function markStartup(event: string, ...data: (string | number | undefined)[]): void {
    if (!isPerfSwitchEnabled('startupTrace')) return;
    records.push([Date.now(), event, ...data]);
}
export function flushStartup(): void {
    if (!records.length) return;
    const line = JSON.stringify({ pid: process.pid, threadId, events: records.splice(0) });
    const dir = process.env.COLDSTART_TRACE_DIR;
    if (dir) {
        try {
            appendFileSync(join(dir, 'trace-' + process.pid + '-' + threadId + '.jsonl'), line + '\n');
            return;
        } catch (error) {
            console.warn('[startup-trace] write failed', error);
        }
    }
    console.log('[startup-trace] ' + line);
}
