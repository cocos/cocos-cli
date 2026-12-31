import { init as sceneInit } from '../../core/scene';
import { GlobalPaths } from '../../global';
import { Rpc } from '../../core/scene/main-process/rpc';
import type {
    ISceneCommandProvider,
    SceneCommandProviderRegistration,
} from '../../core/scene/main-process/rpc';

export { BUILTIN_NODE_CREATE_TARGETS, type BuiltinNodeCreateEntryId } from '../../core/scene/common/node-create-targets';
// Shared animation-graph data contracts; the preview implementation remains private.
export type { MotionPreviewDesc, MotionPreviewDescNode } from '../../core/scene/common/preview';

export type {
    ISceneCommandProvider,
    SceneCommandProviderRegistration,
    SceneCommandRequestOptions,
} from '../../core/scene/main-process/rpc';
export { WorkerSceneCommandProvider } from '../../core/scene/main-process/rpc';
export { SceneSessionClient } from '../../core/scene/session/client';
export * from '../../core/scene/session/protocol';
export type { SceneSessionServerOptions, SceneSessionServer } from '../../core/scene/session/server';

/** Call after startupWorker/CocosAPI.startup. The descriptor can be passed to another process over IDE IPC. */
export async function startSessionServer(options: import('../../core/scene/session/server').SceneSessionServerOptions) {
    if (!Rpc.isConnect() && !Rpc.canStartWorker()) throw new Error('Start the authoritative scene worker before starting a shared scene session');
    const { ensureOwnedSceneSession } = await import('../../core/scene/session/owned-session');
    const server = await ensureOwnedSceneSession(options);
    const { currentProjectOwnership } = await import('../../core/project-backend/ownership');
    await (await currentProjectOwnership())?.publish({ state: 'ready' });
    return server;
}

/**
 * Initialize the scene module.
 * Registers the scene middleware and initializes scene config.
 */
export async function init(): Promise<void> {
    await sceneInit();
}

/**
 * Start the scene worker process.
 *
 * @param projectPath Path to the project directory
 */
export async function startupWorker(projectPath: string): Promise<void> {
    const { ensureProjectOwnership } = await import('../../core/project-backend/ownership');
    await ensureProjectOwnership(projectPath);
    Rpc.startHost();
    const { ensureSceneWorkerLifecycle } = await import('../../core/scene/main-process/lifecycle');
    // An explicit start asks for an always-on worker. A worker already started on demand is kept and promoted.
    const lifecycle = ensureSceneWorkerLifecycle({ enginePath: GlobalPaths.enginePath, projectPath, requested: 'eager', mode: 'eager', idleMs: 0 });
    try {
        await lifecycle.launch();
    } catch (error) {
        throw new Error('Scene worker startup failed', { cause: error });
    }
}

/** Installs a Scene command provider and returns an ownership-bound registration. */
export function setCommandProvider(
    provider: ISceneCommandProvider,
): SceneCommandProviderRegistration {
    return Rpc.setCommandProvider(provider);
}

/** Clears and disposes the active Scene command provider. */
export function resetCommandProvider(): void {
    Rpc.resetCommandProvider();
}
