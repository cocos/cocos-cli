import type { INodeDumpOptions } from '../node';

import { ICreateType, TSceneTemplateType } from './type';

/**
 * 创建场景/预制体选项
 */
export interface ICreateOptions {
    type: ICreateType; // 创建类型：场景或预制体
    baseName: string;
    targetDirectory: string;
    templateType?: TSceneTemplateType;
}

/**
 * 保持场景/预制体选项
 */
export interface ISaveOptions {
    /** Require an exact source digest for text scene/prefab writes. */
    expectedDigest?: string;
    urlOrUUID?: string;
    /** Whether to check for external disk modifications before saving `.tscene`/`.tprefab` assets. Defaults to false (last-write-wins). */
    checkConflict?: boolean;
}

/**
 * 打开场景/预制体选项
 */
export interface IOpenOptions extends INodeDumpOptions {
    urlOrUUID: string;
    /** Whether to save the currently open editor before switching. Defaults to true. */
    saveCurrent?: boolean;
}

/**
 * 软刷新场景/预制体选项
 */
export interface IReloadOptions {
    urlOrUUID?: string;
    /** Internal scene-process reloads can preserve undo state when the caller pushes its own command. */
    preserveUndoHistory?: boolean;
}

/**
 * 从磁盘重新加载当前场景/预制体选项
 */
export interface IReloadFromDiskOptions {
    /** Optional guard: reject with UUID_MISMATCH if current open editor UUID differs. */
    expectedUuid?: string;
    /** Whether to discard unsaved edits on the current canvas. Defaults to false. */
    discardDirty?: boolean;
}

/**
 * 关闭场景/预制体选项
 */
export interface ICloseOptions {
    urlOrUUID?: string;
    /** Whether to save before closing. Defaults to true for backward compatibility. */
    save?: boolean;
    /** Allows closing the current editor when the requested source asset was deleted. */
    allowDeletedSourceFallback?: boolean;
    /** The source editor UUID expected before applying a deleted-source fallback. */
    expectedCurrentUuid?: string;
}
