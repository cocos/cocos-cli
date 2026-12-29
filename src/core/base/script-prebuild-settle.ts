import { isPerfSwitchEnabled } from './perf-switches';

export const DEFAULT_SCRIPT_PREBUILD_SETTLE_MS = 1500;
export const FAST_SCRIPT_PREBUILD_SETTLE_MS = 250;

export function getScriptPrebuildSettleMs(): number {
    return isPerfSwitchEnabled('scriptPrebuildFastSettle') ? FAST_SCRIPT_PREBUILD_SETTLE_MS : DEFAULT_SCRIPT_PREBUILD_SETTLE_MS;
}

export function scheduleScriptPrebuildSettle(onFire: () => void): { timer: NodeJS.Timeout; settleMs: number } {
    const settleMs = getScriptPrebuildSettleMs();
    const timer = setTimeout(onFire, settleMs);
    timer.unref();
    return { timer, settleMs };
}
