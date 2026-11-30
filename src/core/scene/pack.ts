import type { PackEntry } from '../packs';
import { GlobalPaths } from '../../global';

/** 启动参数 */
export interface ScenePackOptions {
    /** 允许连接共享场景会话的编辑器 WebView 来源 */
    allowedOrigins?: string[];
}

const pack: PackEntry = {
    // 启动场景进程，再开共享场景会话
    async start({ projectPath, options }) {
        const { startupScene } = await import('./index');
        await startupScene(GlobalPaths.enginePath, projectPath);
        const { ensureOwnedSceneSession } = await import('./session/owned-session');
        await ensureOwnedSceneSession({ project: projectPath, allowedOrigins: (options as ScenePackOptions).allowedOrigins });
    },

    // 会话关不掉也要接着停场景进程
    async stop() {
        const errors: unknown[] = [];
        try {
            const { closeOwnedSceneSession } = await import('./session/owned-session');
            await closeOwnedSceneSession();
        } catch (error) {
            errors.push(error);
        }
        try {
            const { sceneWorker } = await import('./main-process/scene-worker');
            if (!await sceneWorker.stop()) throw new Error('Scene worker did not stop');
        } catch (error) {
            errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join('; '));
    },
};

export default pack;
