import i18n from '../base/i18n';
import { sceneConfigInstance } from './scene-configs';
// 接口类型
export * from './common';
// 主进程
export * from './main-process';
export { sceneConfigInstance };

import { middlewareService } from '../../server/middleware';
import SceneMiddleware from './scene.middleware';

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
let sceneInitPromise: Promise<void> | null = null;

export function init(): Promise<void> {
    if (!sceneInitPromise) {
        sceneInitPromise = (async () => {
            await loadSceneI18n();
            middlewareService.register('Scene', SceneMiddleware);
            await sceneConfigInstance.init();
        })().catch((err) => {
            sceneInitPromise = null;
            throw err;
        });
    }
    return sceneInitPromise;
}

/**
 * 启动场景
 * @param enginePath 引擎目录
 * @param projectPath 项目目录
 */
let scenePrewarmPromise: Promise<boolean> | null = null;

export function startScenePrewarm(enginePath: string, projectPath: string): void {
    if (scenePrewarmPromise) return;
    scenePrewarmPromise = import('./main-process/scene-worker')
        .then(({ sceneWorker }) => sceneWorker.start(enginePath, projectPath, { prewarmGate: true }));
}

export async function releaseScenePrewarm(): Promise<void> {
    const { sceneWorker } = await import('./main-process/scene-worker');
    sceneWorker.releasePrewarmGate();
}

export async function startupScene(enginePath: string, projectPath: string) {
    await init();
    if (scenePrewarmPromise) {
        const ok = await scenePrewarmPromise;
        if (!ok) {
            scenePrewarmPromise = null;
            throw new Error('Scene worker startup failed');
        }
        return;
    }
    // 启动场景进程
    const { sceneWorker } = await import('./main-process/scene-worker');
    if (!await sceneWorker.start(enginePath, projectPath)) throw new Error('Scene worker startup failed');
}
