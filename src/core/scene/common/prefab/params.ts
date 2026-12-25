import type { IExpectedCanvas } from '../editor/options';

// 创建预制体参数
export interface ICreatePrefabFromNodeParams {
    /** 要转换为预制体的源节点路径 */
    nodePath: string;
    /** 预制体资源保存 URL */
    dbURL: string;
    /** 是否强制覆盖现有资源 */
    overwrite?: boolean;
    /** Final project-format URL confirmed by the caller before creation or overwrite. */
    expectedTargetUrl?: string;
    /** Digest confirmed by the caller when overwriting a text prefab. */
    expectedDigest?: string;
    /** Bind to the source canvas session, allowing edits within the same generation. */
    expectedCanvas?: IExpectedCanvas;
}

// 应用修改参数
export interface IApplyPrefabChangesParams {
    nodePath: string;
    /** Bind to the source canvas session, allowing edits within the same generation. */
    expectedCanvas?: IExpectedCanvas;
}

// 重置参数
export interface IRevertToPrefabParams {
    nodePath: string;
    /** Bind to the source canvas session, allowing edits within the same generation. */
    expectedCanvas?: IExpectedCanvas;
}

// 解耦参数
export interface IUnpackPrefabInstanceParams {
    /** 要解耦的预制体实例节点 */
    nodePath: string;
    /** 递归解耦所有子预制体 */
    recursive?: boolean;
    /** Bind to the source canvas session, allowing edits within the same generation. */
    expectedCanvas?: IExpectedCanvas;
}

// 查询参数接口
export interface IIsPrefabInstanceParams {
    nodePath: string;
}

// 获取节点的预制体信息参数接口
export interface IGetPrefabInfoParams {
    nodePath: string;
}

// 解绑预制体参数
export interface IUnlinkPrefabParams {
    /** 要解绑的节点路径 */
    nodePath: string;
    /** 是否递归解绑嵌套的预制体实例 */
    removeNested?: boolean;
    /** Bind to the source canvas session, allowing edits within the same generation. */
    expectedCanvas?: IExpectedCanvas;
}
