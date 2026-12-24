import type { SceneWorkerLifecycle } from './lifecycle';

/** Authenticated session requests renew this lease, including between editor event polls. */
export const SCENE_SESSION_LEASE_MS = 60_000;

/** Process-wide scene worker lifecycle. Free of runtime imports, so any module can ask for it without loading the worker. */
let current: SceneWorkerLifecycle | null = null;

export function getSceneWorkerLifecycle(): SceneWorkerLifecycle | null {
    return current;
}

export function setSceneWorkerLifecycle(lifecycle: SceneWorkerLifecycle | null): void {
    current = lifecycle;
}

/** Shutdown: stops a worker the lifecycle still runs, before the caller stops the worker object itself. */
export async function disposeSceneWorkerLifecycle(): Promise<void> {
    const lifecycle = current;
    if (!lifecycle) return;
    try {
        await lifecycle.dispose();
    } finally {
        if (current === lifecycle) current = null;
    }
}
