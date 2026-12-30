import { IServiceEvents } from '../scene-process/service/core';

/**
 * 资源事件类型
 */
export interface IAssetEvents {
    'asset:added': [uuid: string],
    'asset:change': [uuid: string],
    'asset:deleted': [uuid: string],
    'asset-refresh': [uuid: string],
}

export interface IPublicAssetService extends Omit<IAssetService, keyof IServiceEvents> {}

/**
 * 场景相关处理接口
 */
export interface IAssetService extends IServiceEvents {
    /** 新增资源，包括以相同 UUID 恢复的资源。 */
    assetAdded(uuid: string): Promise<void>;

    /**
     * 资源发生变化时，进行处理
     * @param uuid
     */
    assetChanged(uuid: string): Promise<void>;

    /**
     * 资源删除时，进行处理
     * @param uuid
     */
    assetDeleted(uuid: string): Promise<void>;
}
