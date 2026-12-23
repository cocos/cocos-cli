export interface GateProcessLike {
    on(event: string, listener: (msg: unknown) => void): unknown;
    off(event: string, listener: (msg: unknown) => void): unknown;
    send?(message: unknown): unknown;
}

export function waitForPrewarmGate(proc: GateProcessLike, timeoutMs = 10000, resumeMsg = 'scene-process:resume-prewarm'): Promise<void> {
    return new Promise<void>((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            proc.off('message', onMsg);
            resolve();
        };
        const onMsg = (msg: unknown) => {
            if (msg === resumeMsg) finish();
        };
        const timer = setTimeout(() => {
            // Never release into unready project state on timeout: warn only and keep waiting.
            // Parent guarantees release via releaseOnce() in both success and error paths.
            console.warn(`[Scene] prewarm gate still waiting for parent after ${timeoutMs}ms; continuing to wait for explicit parent release`);
        }, timeoutMs);
        timer.unref?.();
        proc.on('message', onMsg);
        if (proc.send) proc.send('scene-process:prewarm-waiting');
    });
}

/**
 * 资产预热闸门与纯本地模块预加载并行执行：两者都完成后才 resolve。
 * 闸门未放行绝不提前继续；enabled 为 false 时不触发 preload，严格保持原惰性语义。
 */
export function runPrewarmGateWithPreload(
    gate: Promise<unknown>,
    preload: () => Promise<unknown>,
    enabled: boolean,
): Promise<void> {
    if (!enabled) {
        return gate.then(() => undefined);
    }
    return Promise.all([gate, Promise.resolve().then(preload)]).then(() => undefined);
}
