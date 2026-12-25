export const PREVIEW_SPLASH_TOTAL_TIME_ENV = 'COCOS_PERF_PREVIEW_SPLASH_TOTAL_TIME';
export const DEFAULT_PREVIEW_SPLASH_MIN_TOTAL_TIME = 2000;

/** 解析目标最小启动屏显示时长（毫秒）：默认取引擎默认 2000ms，环境变量给正整数时按指定值。 */
export function resolvePreviewSplashMinTotalTimeMs(envValue: string | undefined = process.env[PREVIEW_SPLASH_TOTAL_TIME_ENV]): number {
    if (envValue !== undefined && envValue.trim() !== '') {
        const n = Number(envValue);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return DEFAULT_PREVIEW_SPLASH_MIN_TOTAL_TIME;
}

/**
 * 给预览 settings 的 splashScreen.totalTime 安装数值透明的 getter/setter。
 *
 * 背景：预览扩展中间件在拿到 settings 后硬编码执行 `splashScreen.totalTime = 50`（50ms）。
 * 引擎 SplashScreen 按毫秒累加 `_curTime += dt * 1000`，首帧稍有卡顿就会在一两帧内销毁 splash，
 * 导致 Cocos 启动 logo 一闪而过形同消失。带 setter 的属性在 ESM 严格模式下赋值不会抛 TypeError，
 * 且 enumerable 保证 JSON.stringify 输出普通数值字段；setter 仅把过短的覆写抬升到 minTotalTimeMs，
 * 更长时长（如用户配置的 2500ms）原样接受。
 */
export function applyPreviewSplashTotalTimeGuard(settings: unknown, minTotalTimeMs?: number): boolean {
    if (!settings || typeof settings !== 'object') return false;
    const splash = (settings as { splashScreen?: unknown }).splashScreen;
    if (!splash || typeof splash !== 'object') return false;
    const current = (splash as { totalTime?: unknown }).totalTime;
    if (typeof current !== 'number' || !Number.isFinite(current)) return false;

    const minMs = minTotalTimeMs !== undefined && Number.isFinite(minTotalTimeMs)
        ? Math.max(0, Math.floor(minTotalTimeMs))
        : resolvePreviewSplashMinTotalTimeMs();
    let value = Math.max(current, minMs);

    Object.defineProperty(splash, 'totalTime', {
        enumerable: true,
        configurable: true,
        get() {
            return value;
        },
        set(next: unknown) {
            const n = Number(next);
            if (Number.isFinite(n)) {
                value = Math.max(n, minMs);
            }
        },
    });
    return true;
}
