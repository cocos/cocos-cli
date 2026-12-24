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
    reason?: string;
    editedDuringSwap?: boolean;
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

export interface IEditorSyncDependency {
    missing?: boolean;
    uuid: string;
    path: string;
    sourceDigest?: string;
}

export interface IEditorSyncState {
    runtimeId?: string;
    editRevision?: number;
    busy?: boolean;
    uuid: string | null;
    path: string | null;
    generation: number;
    dirty: boolean;
    /** The current worker's setting. A replacement worker starts with protection disabled. */
    implicitSaveCheckConflict: boolean;
    inPreview: boolean;
    sourceDigest?: string;
    dependencies: IEditorSyncDependency[];
}

/**
 * What stopping the scene worker now would lose. The worker is only stopped when every flag is `false`;
 * a flag that cannot be determined is reported as `true`.
 */
export interface ISceneReclaimBlockers {
    /** The canvas differs from the saved document. Includes a save point that undo can no longer reach, an open recording or group, and terrain edits. */
    dirty: boolean;
    /** Undo or redo steps exist. */
    history: boolean;
    /** An open, close, save or reload is running or queued. */
    busy: boolean;
    /** A preview runtime scene is adopted as the current editor. */
    inPreview: boolean;
    /** Particle systems are playing in the editor. */
    particlesPlaying: boolean;
    /** An animation editing session is open. */
    animationSession: boolean;
    /** A reflection-probe bake is running. */
    bakeRunning: boolean;
    /** The open asset, reopened on demand after the stop. Null in preview and when nothing is open. */
    current: string | null;
    /** The editor session generation; a later worker continues from it. */
    generation: number;
}
