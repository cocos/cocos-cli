import { Scene } from '../../core/scene';
import { getSceneWorkerLifecycle } from '../../core/scene/main-process/lifecycle-registry';
import { resolveProjectFormatMode } from '../../core/tscene/format-registry';
import { resolveLiveProjectPaths } from '../../core/assets/asset-handler/assets/scene/tscene';

export const NO_SCENE_OPEN = 'No scene is currently open.';

/**
 * True when the scene worker is stopped with no document to reopen. A tool that works on the open scene
 * can then answer at once, instead of starting the worker only to learn that nothing is open.
 */
export function hasNoLiveScene(): boolean {
    return getSceneWorkerLifecycle()?.holdsNoDocument() ?? false;
}

/** Fails a tool that works on the open scene when none can be open. */
export function assertLiveSceneOpen(): void {
    if (hasNoLiveScene()) throw new Error(NO_SCENE_OPEN);
}

export interface FlushLiveMutationDeps {
    resolveMode?: () => 'text' | 'json';
    queryCurrent?: () => Promise<any>;
    save?: () => Promise<unknown>;
}

export async function flushLiveSceneMutation(
    saveScene: boolean | undefined,
    deps?: FlushLiveMutationDeps,
): Promise<void> {
    const resolveMode = deps?.resolveMode ?? (() => {
        try {
            return resolveProjectFormatMode(resolveLiveProjectPaths().projectPath);
        } catch {
            return 'json';
        }
    });
    const want = saveScene ?? (resolveMode() === 'text');
    if (!want) return;
    const queryCurrent = deps?.queryCurrent ?? (() => Scene.queryCurrent());
    const current = await queryCurrent();
    if (!current) return;
    if ('assetUrl' in current && !current.assetUrl) return;
    const save = deps?.save ?? (() => Scene.save({}));
    try {
        await save();
    } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'RUNTIME_SCENE') return;
        const msg = error instanceof Error ? error.message : String(error);
        const wrapped = new Error(`In-memory mutation succeeded, but saving the scene/prefab failed: ${msg}`);
        if (error && typeof error === 'object' && typeof (error as any).code === 'string') {
            Object.assign(wrapped, { code: (error as any).code });
        }
        throw wrapped;
    }
}
