import { invalidatePreviewSettings } from '../scene/runtime/resources/settings';

let running: Promise<void> | undefined;

/**
 * 把工程目录里的改动导入进来：重新扫描资源、等脚本编译完、丢掉旧的预览 settings。
 * CLI 不监听文件，所以预览服务在每次打开预览页面时做这一步。同时来的请求共用一次。
 */
export function syncProject(): Promise<void> {
    return running ??= (async () => {
        try {
            const { assetManager } = await import('../assets');
            await assetManager.refreshAsset('db://assets');
            const { default: scripting } = await import('../scripting');
            // 脚本的编译是导入时触发的，不一定在刷新返回之前结束
            while (scripting.isCompiling()) await new Promise<void>(resolve => setTimeout(resolve, 50));
            invalidatePreviewSettings();
        } finally {
            running = undefined;
        }
    })();
}
