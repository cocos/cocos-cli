import { textAssetHost } from './text-asset-host';
import { assetManager } from '../../assets';
import scriptManager from '../../scripting';
import i18n from '../../base/i18n';
import { ProcessRPC } from '../process-rpc';
import { sceneConfigInstance } from '../scene-configs';
import { referenceImageFiles } from './reference-image-files';
import { referenceImageStore } from './reference-image-store';
import { lightFXBakeHost } from './lightfx-bake-host';
import { reflectionProbeBakeHost } from './reflection-probe-bake-host';

export interface SceneHostModules {
    textAssetHost?: typeof textAssetHost;
    assetManager: typeof assetManager;
    programming: typeof scriptManager;
    sceneConfigInstance: typeof sceneConfigInstance;
    i18n: typeof i18n;
    referenceImageFiles: typeof referenceImageFiles;
    referenceImageStore: typeof referenceImageStore;
    lightFXBakeHost: typeof lightFXBakeHost;
    reflectionProbeBakeHost: typeof reflectionProbeBakeHost;
}

const defaultSceneHostModules: SceneHostModules = {
    textAssetHost,
    assetManager,
    programming: scriptManager,
    sceneConfigInstance,
    i18n,
    // Feature-owned Node modules: external file reads and serialized local configuration writes.
    referenceImageFiles,
    referenceImageStore,
    // Native LightFX execution, filesystem staging and Asset DB transactions stay in Node.
    lightFXBakeHost,
    // Filesystem writes, native cmft execution and output transactions must never run in a Webview.
    reflectionProbeBakeHost,
};

/** Registers the default host modules with the specified Scene RPC transport. */
export function registerDefaultSceneHostModules(rpc: ProcessRPC<any>): void {
    rpc.register(defaultSceneHostModules);
}

/**
 * `SceneHostLocalExecutor` handles reverse RPC calls from the Scene runtime in the Scene host
 * process. In hosted mode, the integrating application provides this process.
 *
 * `SceneHostLocalExecutor` is transport-agnostic. The Scene Webview runtime invokes it through
 * the HTTP `/rpc/:module/:method` route. The worker provider uses the helper above to register
 * the same host modules with the Scene Worker transport.
 */
export class SceneHostLocalExecutor {
    private readonly rpc = new ProcessRPC<SceneHostModules>();
    private readonly modules: SceneHostModules;

    constructor(modules: SceneHostModules = defaultSceneHostModules) {
        this.modules = modules.textAssetHost ? modules : { ...modules, textAssetHost };
        this.rpc.register(this.modules);
    }

    public executeLocal(module: string, method: string, args: any[] = []): Promise<any> {
        return this.rpc.executeLocal(module as any, method as any, args);
    }

    public dispose(): void {
        this.rpc.dispose();
        this.releaseAbandonedOperations();
    }

    /** Ends host-side bake transactions whose scene runtime is gone, without tearing down the executor. */
    public releaseAbandonedOperations(): void {
        void this.modules.lightFXBakeHost.dispose().catch((error) => {
            console.error('[Node] Failed to dispose the LightFX bake host:', error);
        });
        void this.modules.reflectionProbeBakeHost.dispose().catch((error) => {
            console.error('[Node] Failed to dispose the reflection-probe bake host:', error);
        });
    }
}
