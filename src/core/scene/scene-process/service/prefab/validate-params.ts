import type { IApplyPrefabChangesParams, ICreatePrefabFromNodeParams } from '../../../common';

const PREFAB_EXTENSIONS = ['.prefab', '.tprefab'] as const;
const ASSET_URL_PREFIX = 'db://';

export function validateCreatePrefabParams(params: ICreatePrefabFromNodeParams): void {
    if (!params?.nodePath?.trim()) {
        throw new Error('节点路径不能为空或纯空格');
    }

    if (!params?.dbURL?.trim()) {
        throw new Error('资源URL不能为空或纯空格');
    }

    // URL 格式验证
    if (!params.dbURL.startsWith(ASSET_URL_PREFIX)) {
        throw new Error(`资源 URL 必须以 '${ASSET_URL_PREFIX}' 开头`);
    }

    if (!PREFAB_EXTENSIONS.some((ext) => params.dbURL.endsWith(ext))) {
        throw new Error(`资源 URL 必须以 '${PREFAB_EXTENSIONS.join("' 或 '")}' 后缀`);
    }
}

export function alignPrefabDbUrl(dbURL: string, formatMode: 'text' | 'json'): string {
    const targetExt = formatMode === 'text' ? '.tprefab' : '.prefab';
    const lower = dbURL.toLowerCase();
    for (const ext of PREFAB_EXTENSIONS) {
        if (lower.endsWith(ext)) {
            return `${dbURL.slice(0, -ext.length)}${targetExt}`;
        }
    }
    return dbURL;
}

export function validateNodePathParams(params: IApplyPrefabChangesParams): void {
    if (!params?.nodePath?.trim()) {
        throw new Error('节点路径不能为空或纯空格');
    }
}