import { isPathAllowedByProjectFormat, type ProjectFormatMode } from '../../tscene/format-registry';

interface BuildAssetLocation {
    source?: string;
    url?: string;
    _parent?: unknown;
}

// Model-generated subassets (e.g. model.fbx/Node.prefab) have no scene source of their own.
export function isCompatibleBuildAsset(mode: ProjectFormatMode, projectPath: string, asset: BuildAssetLocation): boolean {
    return !!asset._parent || isPathAllowedByProjectFormat(mode, projectPath, asset.source || asset.url, asset.url);
}

export function assertCompatibleBuildAsset(
    mode: ProjectFormatMode, projectPath: string, asset: BuildAssetLocation, root?: string,
): void {
    if (isCompatibleBuildAsset(mode, projectPath, asset)) return;
    const url = asset.url || asset.source;
    const reference = root && root !== url ? ` (referenced by ${root})` : '';
    throw new Error(`[ASSET_FORMAT_MISMATCH] ${url} is incompatible with sceneFormat=${mode}${reference}`);
}
