import i18n from '../base/i18n';
import { sceneConfigInstance } from './scene-configs';
// 接口类型
export * from './common';
// 主进程
export * from './main-process';
export { sceneConfigInstance };

import { middlewareService } from '../../server/middleware';
import SceneMiddleware from './scene.middleware';
import type { ISceneWorkerPolicyInput } from './main-process/lifecycle';

const i18nModules: Record<string, () => Promise<any>> = {
    zh: () => import('./i18n/zh'),
    en: () => import('./i18n/en'),
};

export async function loadSceneI18n() {
    for (const [lang, loader] of Object.entries(i18nModules)) {
        try {
            const data = await loader();
            i18n.registerLanguagePatch(lang, 'scene', data.default || data);
        } catch (error) {
            console.warn(`[Scene] Failed to load scene i18n for ${lang}:`, error);
        }
    }
}

// 场景配置初始化
export async function init() {
    await loadSceneI18n();

    middlewareService.register('Scene', SceneMiddleware);
    await sceneConfigInstance.init();
}

/**
 * 启动场景
 * @param enginePath 引擎目录
 * @param projectPath 项目目录
 */
export function startupScene(enginePath: string, projectPath: string): Promise<void>;
/**
 * @param options Scene worker policy. By default (`auto`) the worker starts with the server, except for a
 * text-format project without a shared session or host runtime, where the first call that needs it starts it.
 */
export function startupScene(enginePath: string, projectPath: string, options?: ISceneWorkerPolicyInput): Promise<void>;
export async function startupScene(enginePath: string, projectPath: string, options: ISceneWorkerPolicyInput = {}): Promise<void> {
    await init();
    const { Rpc } = await import('./main-process/rpc');
    // Host modules (POST /rpc) answer whether or not a worker runs.
    Rpc.startHost();
    const { ensureSceneWorkerLifecycle, resolveSceneWorkerPolicy } = await import('./main-process/lifecycle');
    const { resolveFreshProjectFormatMode } = await import('../tscene/format-registry');
    const policy = resolveSceneWorkerPolicy(options, {
        projectFormat: resolveFreshProjectFormatMode(projectPath),
        customProvider: Rpc.hasCustomProvider(),
    });
    const lifecycle = ensureSceneWorkerLifecycle({ enginePath, projectPath, ...policy });
    if (lifecycle.passThrough || policy.mode === 'eager') {
        // 启动场景进程
        try {
            await lifecycle.launch();
        } catch (error) {
            throw new Error('Scene worker startup failed', { cause: error });
        }
        return;
    }
    console.log(`[Scene] The scene worker starts on demand${policy.idleMs ? ` and stops after ${policy.idleMs} ms idle` : ''}.`);
}
