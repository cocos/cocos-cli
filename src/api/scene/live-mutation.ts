import { Scene } from '../../core/scene';
import { resolveProjectFormatMode } from '../../core/tscene/format-registry';
import { resolveLiveProjectPaths } from '../../core/assets/asset-handler/assets/scene/tscene';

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
