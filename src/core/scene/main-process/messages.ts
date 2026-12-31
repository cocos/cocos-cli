import type { IAsset } from '../../assets/@types/protected/asset';

let assetNotificationGeneration = 0;
let disposeModuleMessageListeners: (() => void) | null = null;
let listeningPromise: Promise<void> | null = null;
const assetNotificationQueues = new Map<string, Promise<void>>();

function isScriptAsset(asset: IAsset): boolean {
    return asset.meta.importer === 'typescript' || asset.meta.importer === 'javascript';
}

function enqueueAssetNotification(uuid: string, generation: number, notification: () => Promise<void>): void {
    const previous = assetNotificationQueues.get(uuid) ?? Promise.resolve();
    const current = previous
        .catch((error) => {
            console.error(`[Scene] Asset notification failed (${uuid}):`, error);
        })
        .then(async () => {
            // Scene worker restart/disposal invalidates queued work from the old RPC session.
            if (generation !== assetNotificationGeneration) {
                return;
            }
            await notification();
        });
    const settled = current.catch((error) => {
        console.error(`[Scene] Asset notification failed (${uuid}):`, error);
    });
    assetNotificationQueues.set(uuid, settled);
    void settled.finally(() => {
        if (assetNotificationQueues.get(uuid) === settled) {
            assetNotificationQueues.delete(uuid);
        }
    });
}

export function disposeModuleMessages(): void {
    assetNotificationGeneration++;
    listeningPromise = null;
    disposeModuleMessageListeners?.();
    disposeModuleMessageListeners = null;
    assetNotificationQueues.clear();
}

/** A host provider can be installed before the first worker, or after the last one was reclaimed. */
export async function ensureModuleMessages(): Promise<void> {
    if (disposeModuleMessageListeners) return;
    if (listeningPromise) return listeningPromise;
    const current = listenModuleMessages().finally(() => {
        if (listeningPromise === current) listeningPromise = null;
    });
    listeningPromise = current;
    await current;
}

export async function listenModuleMessages() {
    disposeModuleMessages();
    const generation = assetNotificationGeneration;
    const { default: scriptManager } = await import('../../scripting');
    const { assetManager } = await import('../../assets');
    const { ScriptProxy } = await import('./proxy/script-proxy');
    const { AssetProxy } = await import('./proxy/asset-proxy');
    const { getSceneWorkerLifecycle } = await import('./lifecycle-registry');
    // Checked when a notification runs, not when it is queued: it must neither start a stopped worker
    // nor follow one that is being stopped.
    const deliverable = () => getSceneWorkerLifecycle()?.acceptsNotifications() ?? true;
    const notify = (uuid: string, notification: () => Promise<void>) => {
        enqueueAssetNotification(uuid, generation, async () => {
            if (deliverable()) await notification();
        });
    };

    // A stop/restart can happen while the dynamic imports above are pending.
    // Do not attach listeners for that invalidated session.
    if (generation !== assetNotificationGeneration) {
        return;
    }

    const onPackBuildEnd = (targetName: string) => {
        if (targetName === 'editor') {
            notify('script', () => ScriptProxy.investigatePackerDriver());
        }
    };
    const onAssetAdded = (asset: IAsset) => {
        if (isScriptAsset(asset)) {
            notify('script', () => ScriptProxy.loadScript());
        }
        notify(asset.uuid, () => AssetProxy.assetAdded(asset.uuid));
    };
    const onAssetChanged = (asset: IAsset) => {
        if (assetManager.changeOriginOf?.(asset.uuid) === 'build-gate') {
            return;
        }
        if (isScriptAsset(asset)) {
            notify('script', () => ScriptProxy.scriptChange());
        }
        notify(asset.uuid, () => AssetProxy.assetChanged(asset.uuid));
    };
    const onAssetDeleted = (asset: IAsset) => {
        if (isScriptAsset(asset)) {
            notify('script', () => ScriptProxy.removeScript());
        }
        notify(asset.uuid, () => AssetProxy.assetDeleted(asset.uuid));
    };

    scriptManager?.on?.('pack-build-end', onPackBuildEnd);
    assetManager?.on?.('asset-add', onAssetAdded);
    assetManager?.on?.('asset-change', onAssetChanged);
    assetManager?.on?.('asset-delete', onAssetDeleted);

    disposeModuleMessageListeners = () => {
        scriptManager?.off?.('pack-build-end', onPackBuildEnd);
        assetManager?.off?.('asset-add', onAssetAdded);
        assetManager?.off?.('asset-change', onAssetChanged);
        assetManager?.off?.('asset-delete', onAssetDeleted);
    };
}
