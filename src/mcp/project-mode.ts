import { type ProjectFormatMode, resolveProjectFormatMode } from '../core/tscene/format-registry';

/**
 * Legacy live scene/node/component/prefab authoring MCP tools registered under `src/api/scene/`.
 * Under Route Y isolation, only live scene/node/component/prefab CRUD/authoring tools are hidden in
 * text-format projects so agents edit `.tscene` / `.tprefab` files directly, while non-text-authorable
 * runtime utilities (lightmap/reflection/light-probe baking, LOD bounds/ops, 2D polygon regen,
 * particle preview controls, and reference images) remain available in both modes.
 */
export const LEGACY_LIVE_SCENE_TOOLS: ReadonlySet<string> = new Set([
    // Scene lifecycle
    'scene-query-current',
    'scene-open',
    'scene-close',
    'scene-save',
    'scene-create',
    'scene-reload',
    // Node authoring
    'scene-serialize-nodes',
    'scene-create-nodes-by-serialized-data',
    'scene-create-node-by-type',
    'scene-create-node-by-asset',
    'scene-delete-node',
    'scene-update-node',
    'scene-query-node',
    // Component authoring
    'scene-add-component',
    'scene-delete-component',
    'scene-query-component',
    'scene-set-component-property',
    'scene-query-all-component',
    // Prefab live authoring operations
    'create-prefab-from-node',
    'apply-prefab-changes',
    'revert-prefab',
    'unpack-prefab',
    'is-prefab-instance',
]);

export function resolveMcpFormatMode(projectPath?: string): ProjectFormatMode {
    if (!projectPath) return 'json';
    return resolveProjectFormatMode(projectPath);
}

export function shouldExposeDecoratorTool(toolName: string, mode: ProjectFormatMode): boolean {
    if (mode === 'text' && LEGACY_LIVE_SCENE_TOOLS.has(toolName)) {
        return false;
    }
    return true;
}

export function shouldExposeTsceneCustomTool(_toolName: string, mode: ProjectFormatMode): boolean {
    return mode === 'text';
}
