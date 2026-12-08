/**
 * 场景模板类型
 */
export const SCENE_TEMPLATE_TYPE = ['2d', '3d', 'quality'] as const;
export type TSceneTemplateType = typeof SCENE_TEMPLATE_TYPE[number];

/**
 * 创建类型
 */
export const CREATE_TYPES = ['scene', 'prefab'] as const;
export type ICreateType = typeof CREATE_TYPES[number];

/**
 * 重载结果
 */
export enum ReloadResult {
    SUCCESS = 0,
    FAILED = 1,
    QUEUED = 2,
    NO_EDITOR = 3,
    ASSET_NOT_FOUND = 4,
    EDITOR_NOT_FOUND = 5,
}

export type TReloadFromDiskCode =
    | 'OK'
    | 'NO_EDITOR'
    | 'RUNTIME_SCENE'
    | 'UUID_MISMATCH'
    | 'DIRTY'
    | 'ASSET_NOT_FOUND'
    | 'IMPORT_FAILED'
    | 'LOAD_FAILED';

export interface IReloadFromDiskDiagnostic {
    severity: 'error' | 'warning';
    code?: string;
    message: string;
    line?: number;
    column?: number;
}

export interface IReloadFromDiskResult {
    ok: boolean;
    code: TReloadFromDiskCode;
    uuid?: string;
    url?: string;
    message?: string;
    diagnostics?: IReloadFromDiskDiagnostic[];
    sourceDigest?: string;
    restoredSelection?: string[];
    rolledBack?: boolean;
}
