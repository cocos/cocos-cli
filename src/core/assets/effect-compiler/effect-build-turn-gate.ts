'use strict';

import { isPerfSwitchEnabled, PERF_SWITCH_DEFINITIONS } from '../../base/perf-switches';

/** Apply the platform default only during startup. Preserve explicit opt-in for reimports. */
export function shouldYieldEffectBuild(starting: boolean): boolean {
    return isPerfSwitchEnabled('effectBuildTurnYield')
        && (starting || !!process.env[PERF_SWITCH_DEFINITIONS.effectBuildTurnYield.key]);
}

let gateTail: Promise<void> = Promise.resolve();

/**
 * 串行执行同步 CPU 任务（如主线程 buildEffect），并保证任意两个任务之间隔着一个完整的
 * setImmediate 事件循环回合，使 libuv 在两次同步计算之间有机会进入 poll 阶段派发文件 IO 与 IPC 回调。
 * 门闩只包裹传入的同步 task，调用方应把异步等待（如 runTypeChecksInPool）放在门闩之外以保留跨任务并行。
 */
export function runSyncInIsolatedTurn<T>(task: () => T): Promise<T> {
    const next = gateTail.then(async () => {
        await new Promise<void>((resolve) => {
            setImmediate(resolve);
        });
        return task();
    });
    gateTail = next.then(
        () => undefined,
        (err) => {
            console.warn('[effect-build-turn-gate] sync task rejected, releasing turn queue for subsequent tasks:', err);
        },
    );
    return next;
}

export function resetEffectBuildTurnGateForTest(): void {
    gateTail = Promise.resolve();
}
