import { z } from 'zod';
import { COMMON_STATUS, type CommonResultType, getCommonErrorCode, getCommonErrorStatus } from '../base/schema-base';
import { liveProjectFormatMode } from '../../core/assets/asset-handler/assets/scene/tscene';
import type { ITextSceneToolOptions, ITextSceneSession } from '../../core/scene/main-process/text-scene-session';

const importSession = () => import('../../core/scene/main-process/text-scene-session');

/** Only text-format projects take it; the MCP server lists it as required there and leaves it out elsewhere. */
export const SchemaScenePath = z.string().trim().min(1).optional()
    .describe('Scene file to work on, e.g. "db://assets/Main.tscene". Text-format projects only.');

export const SchemaTextSceneOnly = z.object({ scenePath: SchemaScenePath });

export const SchemaSourceChange = z.object({
    scenePath: z.string(),
    changedFields: z.array(z.string()).describe('Fields written to the scene file, at most 50'),
    changedFieldCount: z.number().int().nonnegative(),
}).optional().describe('Text-format projects: what was written to the scene file');

export const isTextSceneProject = (): boolean => liveProjectFormatMode() === 'text';

export function toFailure(error: unknown): CommonResultType<never> {
    const errorCode = getCommonErrorCode(error);
    return {
        code: errorCode === 'INVALID_SCENE_PATH' || errorCode === 'INVALID_OPTIONS' ? COMMON_STATUS.BAD_REQUEST : getCommonErrorStatus(error),
        reason: error instanceof Error ? error.message : String(error),
        ...(errorCode ? { errorCode } : {}),
    };
}

export function requireScenePath(scenePath: string | undefined, tool: string): string {
    if (scenePath) return scenePath;
    throw Object.assign(
        new Error(`"${tool}" needs scenePath in a text-format project, e.g. "db://assets/Main.tscene". No scene has to be opened first.`),
        { code: 'INVALID_SCENE_PATH' },
    );
}

export function rejectScenePath(scenePath: string | undefined): void {
    if (scenePath === undefined) return;
    throw Object.assign(
        new Error('scenePath is only supported in text-format projects. This project works on the open scene.'),
        { code: 'INVALID_SCENE_PATH' },
    );
}

/** Text projects have no open scene to leave unsaved: the result is either written to the file or refused. */
export function assertSavesScene(saveScene: boolean | undefined): void {
    if (saveScene !== false) return;
    throw Object.assign(
        new Error('saveScene: false is not supported in a text-format project: the result is always written to the scene file.'),
        { code: 'INVALID_OPTIONS' },
    );
}

/**
 * Runs a tool the way the project's scene format needs: on the open scene in JSON projects, and on the scene file named
 * by `scenePath` in text projects. `onSceneFile` receives the same options and has to save the scene itself.
 */
export async function runSceneTool<O extends { scenePath?: string; saveScene?: boolean }, T>(
    options: O,
    spec: Omit<ITextSceneToolOptions, 'scenePath'>,
    onOpenScene: (options: Omit<O, 'scenePath'>) => Promise<T>,
    onSceneFile: (options: Omit<O, 'scenePath'>, session: ITextSceneSession) => Promise<T> = onOpenScene,
): Promise<T> {
    const { scenePath, ...rest } = options;
    if (!isTextSceneProject()) {
        rejectScenePath(scenePath);
        return onOpenScene(rest);
    }
    const path = requireScenePath(scenePath, spec.tool);
    if (spec.write) assertSavesScene(options.saveScene);
    const { runTextSceneTool } = await importSession();
    const { data, change } = await runTextSceneTool({ ...spec, scenePath: path }, session => onSceneFile({ ...rest, ...session.writeOptions }, session));
    return spec.write ? { ...data, sourceChange: change } : data;
}
