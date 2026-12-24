import type { IReflectionProbeTaskState, IReflectionProbeCancelOptions, IReflectionProbeSceneIdentity } from '../../core/scene/common/reflection-probe';
import { description, param, result, title, tool } from '../decorator/decorator';
import { COMMON_STATUS, CommonResultType } from '../base/schema-base';
import { TEXT_TOOL_SCOPES } from '../../core/tscene/text-tool-scope';
import assetConfig from '../../core/assets/asset-config';
import { Scene } from '../../core/scene';
import {
    SchemaReflectionProbeBakeAllOptions,
    SchemaReflectionProbeTaskState, SchemaReflectionProbeTaskQuery, SchemaReflectionProbeCancelOptions,
    SchemaReflectionProbeBakeAllResult, SchemaTextReflectionProbeBakeAllResult,
    SchemaReflectionProbeBakeOptions,
    SchemaReflectionProbeBakeResult,
    SchemaReflectionProbeClearOptions,
    SchemaReflectionProbeClearResult,
    TReflectionProbeBakeAllOptions,
    TReflectionProbeBakeAllResult,
    TReflectionProbeBakeOptions,
    TReflectionProbeBakeResult,
    TReflectionProbeClearOptions,
    TReflectionProbeClearResult,
} from './reflection-probe-schema';
import { assertSavesScene, isTextSceneProject, rejectScenePath, requireScenePath, runSceneTool, toFailure } from './text-scene-tool';
import type { ITextSceneTaskHandle } from '../../core/scene/main-process/text-scene-session';

const isFinished = (state: IReflectionProbeTaskState) => !['baking', 'clearing', 'cancelling'].includes(state.status);

function failedTask(state: IReflectionProbeTaskState, error: unknown): IReflectionProbeTaskState {
    return { ...state, status: 'failed', current: undefined, remaining: [], error: error instanceof Error ? error.message : String(error) };
}

function failure(error: unknown): CommonResultType<never> {
    // Uncoded failures keep the status these tools always answered with.
    const coded = typeof (error as { code?: unknown } | null)?.code === 'string';
    return { ...toFailure(error), ...(coded ? {} : { code: COMMON_STATUS.FAIL }) };
}

/** The probe task of a text project. It holds the scene itself, so queries never need one to be open. */
let textTask: { projectPath: string; handle: ITextSceneTaskHandle<IReflectionProbeTaskState> } | undefined;

function batchScope(options: TReflectionProbeBakeAllOptions) {
    return {
        write: { ...TEXT_TOOL_SCOPES.reflectionProbes, targetNodePaths: options.nodePaths?.map(path => path.trim()) },
        componentUuids: options.componentUuids,
    };
}

async function startTextTask(scenePath: string | undefined, options: TReflectionProbeBakeAllOptions): Promise<IReflectionProbeTaskState> {
    const tool = 'scene-start-reflection-probe-bake';
    const path = requireScenePath(scenePath, tool);
    assertSavesScene(options.saveScene);
    const projectPath = assetConfig.data.root;
    const { startTextSceneTask } = await import('../../core/scene/main-process/text-scene-session');
    let taskId: string | null = null;
    const handle = await startTextSceneTask<IReflectionProbeTaskState>({ scenePath: path, tool, ...batchScope(options) }, {
        timeoutMs: (options.timeoutMs ?? 600_000) + 30_000,
        start: async writeOptions => {
            const accepted = await Scene.ReflectionProbe.startBake({ ...options, ...writeOptions });
            taskId = accepted.taskId;
            return accepted;
        },
        query: async () => {
            const state = await Scene.ReflectionProbe.getTaskState();
            // A restarted scene process answers "idle", which must not pass for a finished bake.
            if (state.taskId !== taskId) throw new Error('The scene process restarted, so this bake was lost and nothing was written. Start it again.');
            return state;
        },
        isFinished,
        fail: failedTask,
    });
    textTask = { projectPath, handle };
    return handle.accepted;
}

async function queryTextTask(): Promise<IReflectionProbeTaskState> {
    if (textTask && textTask.projectPath !== assetConfig.data.root) textTask = undefined;
    const { isTextSceneToolRunning } = await import('../../core/scene/main-process/text-scene-session');
    // A bake or clear that answers when it is done is only known to the scene process while it runs.
    if (isTextSceneToolRunning(assetConfig.data.root) && !textTask?.handle.running) {
        const state = await Scene.ReflectionProbe.getTaskState();
        if (!isFinished(state)) return state;
    }
    return await textTask?.handle.query() ?? IDLE_TASK;
}

const IDLE_TASK: IReflectionProbeTaskState = {
    revision: 0, logs: [], taskId: null, status: 'idle', remaining: [], total: 0, completed: 0, results: [], failures: [],
};

export class ReflectionProbeApi {

    private start({ scenePath, ...options }: TReflectionProbeBakeAllOptions): Promise<IReflectionProbeTaskState> {
        if (isTextSceneProject()) return startTextTask(scenePath, options);
        rejectScenePath(scenePath);
        return Scene.ReflectionProbe.startBake(options);
    }

    @tool('scene-start-reflection-probe-bake')
    @title('Start or queue reflection-probe baking')
    @description('Accept a reflection-probe bake task immediately, or append selected component UUIDs to the running task. Query the task to observe completion.')
    @result(SchemaReflectionProbeTaskState)
    async startBake(@param(SchemaReflectionProbeBakeAllOptions) options: TReflectionProbeBakeAllOptions): Promise<CommonResultType<IReflectionProbeTaskState>> {
        try { return { code: COMMON_STATUS.SUCCESS, data: await this.start(options) }; }
        catch (error) { return failure(error); }
    }

    @tool('scene-query-reflection-probe-bake')
    @title('Query reflection-probe task')
    @description('Read the current reflection-probe bake or clear snapshot, including task identity, source scene, queue, progress, logs and terminal state. Does not replay operations.')
    @result(SchemaReflectionProbeTaskState)
    async getTaskState(@param(SchemaReflectionProbeTaskQuery) options: { source?: IReflectionProbeSceneIdentity }): Promise<CommonResultType<IReflectionProbeTaskState>> {
        try { return { code: COMMON_STATUS.SUCCESS, data: isTextSceneProject() ? await queryTextTask() : await Scene.ReflectionProbe.getTaskState(options.source) }; }
        catch (error) { return failure(error); }
    }

    @tool('scene-cancel-reflection-probe-bake')
    @title('Cancel reflection-probe task')
    @description('Request cancellation of the specified reflection-probe task. A cancelling response is not completion; query until cancelled or another terminal state.')
    @result(SchemaReflectionProbeTaskState)
    async cancelBake(@param(SchemaReflectionProbeCancelOptions) options: IReflectionProbeCancelOptions): Promise<CommonResultType<IReflectionProbeTaskState>> {
        try { return { code: COMMON_STATUS.SUCCESS, data: await Scene.ReflectionProbe.cancelBake(options) }; }
        catch (error) { return failure(error); }
    }

    @tool('scene-bake-reflection-probe')
    @title('Bake reflection probe')
    @description('Bake a cube reflection probe in the active Pink/browser scene, hot-apply its TextureCube to that same scene, and optionally save it. No scene-open call is required.')
    @result(SchemaReflectionProbeBakeResult)
    async bake(
        @param(SchemaReflectionProbeBakeOptions) options: TReflectionProbeBakeOptions,
    ): Promise<CommonResultType<TReflectionProbeBakeResult>> {
        try {
            const data = await runSceneTool(options, { tool: 'scene-bake-reflection-probe', write: { ...TEXT_TOOL_SCOPES.reflectionProbes, targetNodePath: options.nodePath.trim() }, long: true }, rest => Scene.ReflectionProbe.bake(rest));
            return { code: COMMON_STATUS.SUCCESS, data };
        } catch (error) {
            console.error(error);
            return failure(error);
        }
    }

    @tool('scene-bake-reflection-probes')
    @title('Bake all reflection probes')
    @description('Bake all active cube reflection probes, or the requested node paths, in the active Pink/browser scene. The scene is saved once after all successful probes are applied; no scene-open call is required.')
    @result(SchemaReflectionProbeBakeAllResult, SchemaTextReflectionProbeBakeAllResult)
    async bakeAll(
        @param(SchemaReflectionProbeBakeAllOptions) options: TReflectionProbeBakeAllOptions,
    ): Promise<CommonResultType<TReflectionProbeBakeAllResult>> {
        try {
            const data = await runSceneTool(options, { tool: 'scene-bake-reflection-probes', ...batchScope(options), long: true }, rest => Scene.ReflectionProbe.bakeAll(rest));
            return { code: COMMON_STATUS.SUCCESS, data };
        } catch (error) {
            console.error(error);
            return failure(error);
        }
    }

    @tool('scene-clear-reflection-probes')
    @title('Clear all baked reflection probes')
    @description('Clear all baked cubemap bindings in the active Pink/browser scene, optionally delete CLI-generated assets, and save the scene. No scene-open call is required.')
    @result(SchemaReflectionProbeClearResult)
    async clearAll(
        @param(SchemaReflectionProbeClearOptions) options: TReflectionProbeClearOptions,
    ): Promise<CommonResultType<TReflectionProbeClearResult>> {
        try {
            const data = await runSceneTool(options, { tool: 'scene-clear-reflection-probes', write: TEXT_TOOL_SCOPES.reflectionProbes, long: true }, rest => Scene.ReflectionProbe.clearAll(rest));
            return { code: COMMON_STATUS.SUCCESS, data };
        } catch (error) {
            console.error(error);
            return failure(error);
        }
    }
}
