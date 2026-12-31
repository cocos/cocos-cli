import { COMMON_STATUS, CommonResultType } from '../base/schema-base';
import { description, param, result, title, tool } from '../decorator/decorator';
import { TEXT_TOOL_SCOPES } from '../../core/tscene/text-tool-scope';
import { Scene } from '../../core/scene';
import {
    SchemaClearCountResult, SchemaLightFXCancelResult, SchemaLightmapBakeInfo,
    SchemaLightmapBakeOptions, SchemaLightmapBakeResult,
    SchemaLightmapClearOptions, SchemaLightProbeBakeOptions, SchemaLightProbeBakeResult, SchemaLightProbeClearOptions, SchemaLightProbeSettings,
    TLightmapBakeInfo, TLightmapBakeOptions, TLightmapBakeResult, TLightProbeBakeOptions, TLightProbeBakeResult, TLightProbeSettings,
} from './lightfx-bake-schema';
import { isTextSceneProject, runSceneTool, SchemaTextSceneOnly, toFailure } from './text-scene-tool';

/** Uncoded failures keep the status these tools always answered with. */
const isCoded = (error: unknown): boolean => typeof (error as { code?: unknown } | null)?.code === 'string';

async function execute<T>(operation: () => Promise<T>): Promise<CommonResultType<T>> {
    try { return { code: COMMON_STATUS.SUCCESS, data: await operation() }; }
    catch (error) { return { ...toFailure(error), ...(isCoded(error) ? {} : { code: COMMON_STATUS.FAIL }) }; }
}

export class LightFXBakeApi {

    @tool('scene-query-light-probe-settings')
    @title('Query light probe settings')
    @description('Read only the seven light-probe panel settings from the active scene, including property types and readonly flags. Does not read baked probe data, modify the scene, or start a bake.')
    @result(SchemaLightProbeSettings)
    queryLightProbeSettings(@param(SchemaTextSceneOnly.optional()) options: { scenePath?: string } = {}): Promise<CommonResultType<TLightProbeSettings>> {
        return execute(() => runSceneTool(options, { tool: 'scene-query-light-probe-settings' }, () => Scene.LightProbeBake.querySettings()));
    }

    @tool('scene-bake-light-probes')
    @title('Bake light probes')
    @description('Bake all light probes with the effective panel settings and write both settings and spherical-harmonic coefficients back to the current scene.')
    @result(SchemaLightProbeBakeResult)
    bakeLightProbes(@param(SchemaLightProbeBakeOptions) options: TLightProbeBakeOptions): Promise<CommonResultType<TLightProbeBakeResult>> {
        return execute(() => runSceneTool(options, { tool: 'scene-bake-light-probes', write: TEXT_TOOL_SCOPES.lightProbes, long: true }, rest => Scene.LightProbeBake.bake(rest)));
    }

    @tool('scene-clear-light-probes')
    @title('Clear baked light probes')
    @description('Clear spherical-harmonic bake results from all light probes in the current scene.')
    @result(SchemaClearCountResult)
    clearLightProbes(@param(SchemaLightProbeClearOptions) options: { scenePath?: string; saveScene?: boolean }): Promise<CommonResultType<{ probeCount: number }>> {
        return execute(() => runSceneTool(options, { tool: 'scene-clear-light-probes', write: TEXT_TOOL_SCOPES.lightProbes, long: true }, rest => Scene.LightProbeBake.clearBake(rest)));
    }

    @tool('scene-bake-lightmap')
    @title('Bake lightmap')
    @description('Bake the current scene lightmap with LightFX, import generated textures, bind them to renderers and save the scene.')
    @result(SchemaLightmapBakeResult)
    bakeLightmap(@param(SchemaLightmapBakeOptions) options: TLightmapBakeOptions): Promise<CommonResultType<TLightmapBakeResult>> {
        return execute(() => runSceneTool(options, { tool: 'scene-bake-lightmap', write: TEXT_TOOL_SCOPES.lightmap, long: true }, rest => Scene.LightmapBake.bake(rest)));
    }

    @tool('scene-query-lightmap-bake-info')
    @title('Query lightmap bake information')
    @description('Query lightmap textures and bake flags currently bound to meshes and terrains in the active scene.')
    @result(SchemaLightmapBakeInfo)
    queryLightmapBakeInfo(@param(SchemaTextSceneOnly.optional()) options: { scenePath?: string } = {}): Promise<CommonResultType<TLightmapBakeInfo>> {
        return execute(() => runSceneTool(options, { tool: 'scene-query-lightmap-bake-info' }, () => Scene.LightmapBake.queryBakeInfo()));
    }

    @tool('scene-clear-lightmap')
    @title('Clear baked lightmap')
    @description('Unbind baked lightmaps and optionally delete unreferenced generated assets. Asset deletion saves the scene and prevents Undo/Redo from restoring pre-Clear baked results; unrelated edit history is preserved.')
    @result(SchemaClearCountResult)
    clearLightmap(@param(SchemaLightmapClearOptions) options: { scenePath?: string; saveScene?: boolean; deleteAssets?: boolean }): Promise<CommonResultType<{
        clearedCount: number;
        deletedAssetCount: number;
        retainedAssetCount: number;
        failedAssetCount: number;
    }>> {
        return execute(() => runSceneTool(options, { tool: 'scene-clear-lightmap', write: TEXT_TOOL_SCOPES.lightmap, long: true }, rest => Scene.LightmapBake.clearBake(rest)));
    }

    @tool('scene-cancel-lightfx-bake')
    @title('Cancel LightFX bake')
    @description('Cancel the currently running light-probe or lightmap bake.')
    @result(SchemaLightFXCancelResult)
    cancel(): Promise<CommonResultType<{ cancelled: boolean; target: 'light-probe' | 'lightmap' | null }>> {
        return execute(async () => {
            if (isTextSceneProject()) {
                const { cancelLoadingTextSceneTool, isTextSceneToolRunning } = await import('../../core/scene/main-process/text-scene-session');
                // Nothing to cancel: do not start a scene worker only to learn that.
                if (!isTextSceneToolRunning()) return { cancelled: false, target: null };
                const loading = cancelLoadingTextSceneTool(['scene-bake-light-probes', 'scene-bake-lightmap']);
                if (loading) return { cancelled: true, target: loading === 'scene-bake-lightmap' ? 'lightmap' : 'light-probe' };
            }
            const probe = await Scene.LightProbeBake.cancel();
            return probe.cancelled ? probe : Scene.LightmapBake.cancel();
        });
    }
}
