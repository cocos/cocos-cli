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
