import { isPerfSwitchEnabled } from './perf-switches';

export const HEAP_LIMIT_MB = 3072;
const HEAP_FLAG = `--max-old-space-size=${HEAP_LIMIT_MB}`;
const DONE_ENV = 'COCOS_PERF_HEAP_BOOTSTRAP_DONE';
const HEAP_FLAG_RE = /--max-old-space-size=\d+/;

export function buildHeapNodeOptions(existing: string | undefined, flag: string): string {
    const cur = (existing || '').trim();
    if (!cur) return flag;
    if (cur.includes('--max-old-space-size=')) return cur;
    return `${cur} ${flag}`;
}

export function applyMaxOldSpaceSizeBootstrap(): void {
    if (!isPerfSwitchEnabled('maxOldSpace3072')) return;

    process.env.NODE_OPTIONS = buildHeapNodeOptions(process.env.NODE_OPTIONS, HEAP_FLAG);

    const entry = (process.argv[1] || '').replace(/\\/g, '/');
    if (!/cli\.js$/.test(entry)) return;

    const st = require('node:v8').getHeapStatistics();
    const limitMb = st.heap_size_limit / 1048576;
    // V8 heap_size_limit = max_old_space + ~192MB semi-space reservation; 3072 -> ~3264MB
    if (limitMb >= HEAP_LIMIT_MB && limitMb <= HEAP_LIMIT_MB + 256) return;
    if (process.env[DONE_ENV] === '1') return;

    process.env[DONE_ENV] = '1';
    const execArgv = process.execArgv.filter((a) => !HEAP_FLAG_RE.test(a));
    const args = [HEAP_FLAG, ...execArgv, ...process.argv.slice(1)];
    try {
        const { spawnSync } = require('node:child_process');
        console.log(`[heap-bootstrap] relaunching CLI with ${HEAP_FLAG} (was heap_size_limit=${Math.round(limitMb)}MB)`);
        const r = spawnSync(process.execPath, args, { stdio: 'inherit', env: process.env });
        if (r.error) {
            console.error('[heap-bootstrap] relaunch spawn error, continuing in current process:', r.error);
            return;
        }
        process.exit(r.status === null ? 1 : r.status);
    } catch (err) {
        console.error('[heap-bootstrap] relaunch failed, continuing in current process:', err);
    }
}
