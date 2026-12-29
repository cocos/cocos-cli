export const IDLE_WINDOW_WATCH_STEP_MS = 200;
export const IDLE_WINDOW_WATCH_THRESHOLD_MS = 800;

/**
 * 连续空闲累计：队列非空立即清零，队列空则累加 stepMs。确保只在持续空闲而非瞬时队列气泡时触发。
 */
export function nextIdleStreakMs(currentMs: number, queuesEmpty: boolean, stepMs: number): number {
    return queuesEmpty ? currentMs + stepMs : 0;
}

export interface IdleWindowWatchOptions {
    isQueuesEmpty: () => boolean;
    onTrigger: (streakMs: number) => void;
    stepMs?: number;
    thresholdMs?: number;
}

/**
 * 周期检查 isQueuesEmpty()，在连续达到 thresholdMs 空闲后先自清 timer（防重入/防泄漏）再回调 onTrigger 一次。
 * 返回幂等 stop() 函数，供启动失败回滚或 afterStartDB 进入前提前停止。
 */
export function startIdleWindowScriptPackWatch(opts: IdleWindowWatchOptions): () => void {
    const stepMs = opts.stepMs ?? IDLE_WINDOW_WATCH_STEP_MS;
    const thresholdMs = opts.thresholdMs ?? IDLE_WINDOW_WATCH_THRESHOLD_MS;
    let streakMs = 0;
    let stopped = false;

    function stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
    }

    const timer = setInterval(() => {
        if (stopped) return;
        streakMs = nextIdleStreakMs(streakMs, opts.isQueuesEmpty(), stepMs);
        if (streakMs >= thresholdMs) {
            stop();
            opts.onTrigger(streakMs);
        }
    }, stepMs);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    return stop;
}
