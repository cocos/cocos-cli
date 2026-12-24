import { z } from 'zod';
import { type ProjectFormatMode, resolveFreshProjectFormatMode } from '../core/tscene/format-registry';

/**
 * Live scene/node/component/prefab authoring MCP tools registered under `src/api/scene/`.
 * Only live scene/node/component/prefab CRUD/authoring tools are hidden in
 * text-format projects so agents edit `.tscene` / `.tprefab` files directly. Utilities whose result cannot be authored
 * as text (baking, LOD, 2D polygon regeneration) stay available and take the scene file as `scenePath`; see
 * `TEXT_SCENE_FILE_TOOLS`.
 */
export const LIVE_SCENE_AUTHORING_TOOLS: ReadonlySet<string> = new Set([
    // Scene lifecycle (5)
    'scene-open',
    'scene-close',
    'scene-save',
    'scene-create',
    'scene-reload',
    // Node authoring (7)
    'scene-serialize-nodes',
    'scene-create-nodes-by-serialized-data',
    'scene-create-node-by-type',
    'scene-create-node-by-asset',
    'scene-delete-node',
    'scene-update-node',
    'scene-query-node',
    // Component authoring (4)
    'scene-add-component',
    'scene-delete-component',
    'scene-query-component',
    'scene-set-component-property',
    // Prefab live authoring operations (5)
    'create-prefab-from-node',
    'apply-prefab-changes',
    'revert-prefab',
    'unpack-prefab',
    'is-prefab-instance',
]);

/** They act on the view of an editor. Without one, a text project has no document they could work on. */
export const EDITOR_PREVIEW_TOOLS: ReadonlySet<string> = new Set([
    'scene-query-current',
    'scene-query-lod-group-relative-height',
    'particle-query-play-info',
    'particle-set-play-speed',
    'particle-play',
    'particle-pause',
    'particle-stop',
    'particle-restart',
    'reference-image-query',
    'reference-image-add',
    'reference-image-delete',
    'reference-image-select',
    'reference-image-clear-binding',
    'reference-image-set-visible',
    'reference-image-refresh',
    'reference-image-set-parameters',
]);

/** Tools that load the scene file named by `scenePath` themselves in text-format projects. */
export const TEXT_SCENE_FILE_TOOLS: Readonly<Record<string, { description: string; writes: boolean }>> = {
    'scene-regenerate-polygon-2d-points': { writes: true, description: 'Regenerate cc.PolygonCollider2D points from the alpha contour of a Sprite on the same node. Falls back to the UITransform rectangle when no usable Sprite source exists. This overwrites the current points.' },
    'scene-recalculate-lod-group-bounds': { writes: true, description: 'Recalculate localBoundaryCenter and objectSize from all Renderers referenced by a cc.LODGroup. Returns zero values when no valid Renderer exists.' },
    'scene-insert-lod': { writes: true, description: 'Insert an LOD level into a cc.LODGroup. Index must be from 0 through lodCount, at most 8 levels are allowed, and screenUsagePercentage must be in (0, 1]. Omit screenUsagePercentage to let the engine calculate it.' },
    'scene-erase-lod': { writes: true, description: 'Erase an LOD level from a cc.LODGroup. Index must identify an existing level, and at least one LOD level must remain.' },
    'scene-query-light-probe-settings': { writes: false, description: 'Read the seven light-probe panel settings of a scene file, including property types and readonly flags.' },
    'scene-bake-light-probes': { writes: true, description: 'Bake all light probes of a scene file and write the settings and spherical-harmonic coefficients to it.' },
    'scene-clear-light-probes': { writes: true, description: 'Clear the baked spherical-harmonic results of all light probes in a scene file.' },
    'scene-bake-lightmap': { writes: true, description: 'Bake the lightmap of a scene file with LightFX, import the generated textures and bind them to its renderers.' },
    'scene-query-lightmap-bake-info': { writes: false, description: 'Query the lightmap textures and bake flags bound to the meshes and terrains of a scene file.' },
    'scene-clear-lightmap': { writes: true, description: 'Unbind the baked lightmaps of a scene file and optionally delete the generated assets nothing else references.' },
    'scene-start-reflection-probe-bake': { writes: true, description: 'Start baking the reflection probes of a scene file and return at once. The task keeps the scene loaded and saves it when it ends; follow it with scene-query-reflection-probe-bake. Other scene tools are refused until then.' },
    'scene-bake-reflection-probe': { writes: true, description: 'Bake one cube reflection probe of a scene file, import its cubemap and bind it.' },
    'scene-bake-reflection-probes': { writes: true, description: 'Bake all active cube reflection probes of a scene file, or the requested node paths, and bind their cubemaps.' },
    'scene-clear-reflection-probes': { writes: true, description: 'Clear all baked cubemap bindings of a scene file and optionally delete the generated assets.' },
};

const TEXT_SCENE_NOTE = 'Loads the latest scenePath by itself; no scene has to be opened.';
const TEXT_SCENE_WRITE_NOTE = `${TEXT_SCENE_NOTE} Only the changed fields are written, and the file is left untouched with errorCode SAVE_CONFLICT if it was edited meanwhile.`;

/** They describe an open editor document: its undo history, unsaved state and runtime identities. */
const OPEN_DOCUMENT_FIELDS = ['record', 'saveScene', 'source', 'componentUuids'];

export function describeTool(toolName: string, description: string, mode: ProjectFormatMode): string {
    const tool = mode === 'text' && Object.hasOwn(TEXT_SCENE_FILE_TOOLS, toolName) ? TEXT_SCENE_FILE_TOOLS[toolName] : undefined;
    return tool ? `${tool.description} ${tool.writes ? TEXT_SCENE_WRITE_NOTE : TEXT_SCENE_NOTE}` : description;
}

/** Project a parameter for tools/list and for validating file tool calls in text mode. */
export function listedParamSchema(toolName: string, schema: z.ZodTypeAny, mode: ProjectFormatMode): z.ZodTypeAny | undefined {
    if (!Object.hasOwn(TEXT_SCENE_FILE_TOOLS, toolName)) return schema;
    let object = schema;
    while (object instanceof z.ZodOptional || object instanceof z.ZodEffects) {
        object = object instanceof z.ZodOptional ? object.unwrap() : object.innerType();
    }
    if (!(object instanceof z.ZodObject) || !('scenePath' in object.shape)) return schema;
    const shape: Record<string, z.ZodTypeAny> = { ...object.shape };
    if (mode === 'text') {
        shape.scenePath = (shape.scenePath as z.ZodOptional<z.ZodTypeAny>).unwrap()
            .describe(`Scene file to work on, e.g. "db://assets/Main.tscene"${/lod|polygon/.test(toolName) ? ' (or a .tprefab)' : ''}`);
        for (const field of OPEN_DOCUMENT_FIELDS) delete shape[field];
    } else {
        delete shape.scenePath;
        if (!Object.keys(shape).length) return undefined;
    }
    // Reject a live selection rather than silently turning it into a bake of every probe.
    const listed = mode === 'text' ? z.object(shape).strict() : z.object(shape);
    return schema.description ? listed.describe(schema.description) : listed;
}

export function resolveMcpFormatMode(projectPath?: string): ProjectFormatMode {
    if (!projectPath) return 'json';
    return resolveFreshProjectFormatMode(projectPath);
}

export function shouldExposeDecoratorTool(toolName: string, mode: ProjectFormatMode, hasHostEditor = false): boolean {
    if (mode !== 'text') return true;
    return !LIVE_SCENE_AUTHORING_TOOLS.has(toolName) && (hasHostEditor || !EDITOR_PREVIEW_TOOLS.has(toolName));
}

export function shouldExposeTsceneCustomTool(toolName: string, mode: ProjectFormatMode): boolean {
    return mode === 'text' && toolName === 'tscene-validate';
}
