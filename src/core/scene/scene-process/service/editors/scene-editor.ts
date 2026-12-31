import cc, { Scene, SceneAsset } from 'cc';
import { type IBaseIdentifier, ICreateOptions, IEditorTarget, IScene, INodeDumpOptions } from '../../../common';
import { Rpc } from '../../rpc';
import { sceneUtils } from '../scene/utils';
import { BaseEditor } from './base-editor';

import type { IAssetInfo, SaveAssetOptions } from '../../../../assets/@types/public';
import { editorPrefabUtils } from '../prefab/prefab-editor-utils';
import { deletedLightmapAssets } from '../baking/lightfx/deleted-lightmap-assets';
import { getRootSourceDigest, mergeNonDefaultFields, setRootSourceDigest, updateRootSourceDigest, withoutInheritedFields, withoutRootSourceDigest } from '../component/explicit-state';

/**
 * SceneEditor - 场景编辑器
 * 继承 BaseEditor，实现场景相关的具体操作
 */
export class SceneEditor extends BaseEditor {

    async encode(entity?: IEditorTarget | null, options?: INodeDumpOptions): Promise<IScene> {
        entity = entity ?? this.entity;
        if (!entity) {
            throw new Error('encode 失败，没有打开场景');
        }
        const scene = sceneUtils.generateNodeDump(entity.instance, options) as IScene;
        const d = scene as any;
        d.__identifier__ = entity.identifier;
        return scene;
    }

    protected async _doOpen(asset: IAssetInfo, options?: INodeDumpOptions): Promise<IScene> {
        const identifier = this.getIdentifier(asset);

        if (this.entity?.identifier.assetUuid === identifier.assetUuid) {
            return await this.encode(undefined, options);
        }

        const sceneAsset = await sceneUtils.loadAny<SceneAsset>(identifier.assetUuid);
        const instance = await sceneUtils.runScene(sceneAsset);

        this.setCurrentOpen({
            instance,
            identifier,
        });

        return this.encode(undefined, options);
    }

    async close(options?: { save?: boolean }): Promise<boolean> {
        if (!this.entity) {
            throw new Error('[close] 没有打开场景');
        }
        if (options?.save !== false) {
            await this.save();
        }
        await sceneUtils.runScene(new Scene(''));
        this.setCurrentOpen(null);
        return true;
    }

    async save(options?: SaveAssetOptions): Promise<IAssetInfo> {
        if (!this.entity) {
            throw new Error('[save] 没有打开场景');
        }
        return this.saveSerializedDataToAsset(this.entity.identifier.assetUuid, options);
    }

    /**
     * 序列化「当前正在编辑」的实时场景（含未保存改动），返回 JSON 字符串。
     * 复用 save/reload 完全一致的 sceneUtils.serialize 路径，因此其输出可被
     * cc.assetManager.loadWithJson 加载（等价于 querySceneSerializedData）。
     * 默认 stringify:true，返回的是 JSON 字符串（非对象）。
     */
    serializeCurrent(): string {
        if (!this.entity) {
            throw new Error('[serializeCurrent] 没有打开场景');
        }
        const scene = this.entity.instance as Scene;
        mergeNonDefaultFields(scene);
        return sceneUtils.serialize(scene) as string;
    }

    async saveAs(asset: IAssetInfo, options?: SaveAssetOptions): Promise<IAssetInfo> {
        return this.saveSerializedDataToAsset(asset.uuid, options);
    }

    private async saveSerializedDataToAsset(assetUuid: string, options?: SaveAssetOptions): Promise<IAssetInfo> {
        if (!this.entity) {
            throw new Error('[save] 没有打开场景');
        }
        const isSaveAs = assetUuid !== this.entity.identifier.assetUuid;
        const scene = this.entity.instance as Scene;
        mergeNonDefaultFields(scene);
        let serializedData = sceneUtils.serialize(scene);
        if (isSaveAs) {
            serializedData = withoutRootSourceDigest(serializedData);
        }
        const saveArgs: [string, string, SaveAssetOptions?] = options
            ? [assetUuid, serializedData, options]
            : [assetUuid, serializedData];
        const saved = await Rpc.getInstance().request('assetManager', 'saveAsset', saveArgs);
        if (!saved || saved.uuid !== assetUuid) {
            throw new Error(`保存目标资源标识不一致: 期望 ${assetUuid}，实际 ${saved?.uuid ?? 'undefined'}`);
        }
        if (!isSaveAs) {
            if (saved.sourceDigest) {
                setRootSourceDigest(scene, saved.sourceDigest);
            } else if (options?.expectedDigest === undefined) {
                updateRootSourceDigest(scene, saved.file);
            }
        }
        return saved;
    }

    async prepareReloadFromDisk(asset: IAssetInfo): Promise<{ sceneAsset: SceneAsset; rollbackJson: any; prefabUUIDMap: Map<string, any> }> {
        if (!this.entity) {
            throw new Error('[reloadFromDisk] 没有打开场景');
        }
        const currentScene = this.entity.instance as Scene;
        mergeNonDefaultFields(currentScene);
        const prefabUUIDMap = editorPrefabUtils.storePrefabUUID(currentScene);
        const rollbackJson = withoutInheritedFields(sceneUtils.serialize(currentScene));
        const stale = cc.assetManager?.assets?.get?.(asset.uuid);
        try {
            const sceneAsset = await sceneUtils.loadAny<SceneAsset>(asset.uuid);
            if (!sceneAsset || !sceneAsset.scene) {
                throw new Error(`加载磁盘场景失败: ${asset.url || asset.uuid}`);
            }
            return { sceneAsset, rollbackJson, prefabUUIDMap };
        } catch (error) {
            if (stale && cc.assetManager?.assets && !cc.assetManager.assets.get(asset.uuid)) {
                cc.assetManager.assets.add(asset.uuid, stale);
            }
            throw error;
        }
    }

    async commitReloadFromDisk(
        prepared: unknown,
        asset: IAssetInfo,
        allowDigestFallback = true,
    ): Promise<{ entity: IScene; sourceDigest?: string }> {
        const state = prepared as { sceneAsset: SceneAsset; rollbackJson: any; prefabUUIDMap: Map<string, any> };
        if (!this.entity) {
            throw new Error('[reloadFromDisk] 没有打开场景');
        }
        const previousScene = this.entity.instance as Scene;
        const instance = await sceneUtils.runScene(state.sceneAsset);
        deletedLightmapAssets.transfer(previousScene, instance);
        this.entity.instance = instance;
        let sourceDigest = getRootSourceDigest(instance);
        if (!sourceDigest && allowDigestFallback) {
            updateRootSourceDigest(instance, asset.file);
            sourceDigest = getRootSourceDigest(instance);
        }
        const entity = await this.encode(undefined, this._lastOpenOptions);
        return { entity, sourceDigest };
    }

    async rollbackReloadFromDisk(prepared: unknown): Promise<void> {
        const state = prepared as { rollbackJson: any; prefabUUIDMap: Map<string, any> };
        if (!this.entity) return;
        const restored = await sceneUtils.runSceneImmediateByJson(state.rollbackJson);
        editorPrefabUtils.restorePrefabUUID(restored, state.prefabUUIDMap);
        this.entity.instance = restored;
    }

    protected async _doReload(): Promise<IScene> {
        if (!this.entity) {
            throw new Error('[reload] 没有打开场景');
        }
        const scene = this.entity.instance as Scene;
        mergeNonDefaultFields(scene);
        const prefabUUIDMap = editorPrefabUtils.storePrefabUUID(scene);
        const serializeJSON = withoutInheritedFields(sceneUtils.serialize(scene));
        const sceneAfterLoad = await sceneUtils.runSceneImmediateByJson(serializeJSON);
        deletedLightmapAssets.transfer(scene, sceneAfterLoad);
        editorPrefabUtils.restorePrefabUUID(sceneAfterLoad, prefabUUIDMap);
        this.entity.instance = sceneAfterLoad;
        return this.encode(undefined, this._lastOpenOptions);
    }

    async create(params: ICreateOptions): Promise<IBaseIdentifier> {
        const { baseName, targetDirectory, templateType = '2d' } = params;

        try {
            // 创建场景资源
            const assetInfo = await Rpc.getInstance().request('assetManager', 'createAssetByType', [
                'scene',
                targetDirectory,
                baseName,
                { templateName: templateType }
            ]);

            if (!assetInfo) {
                throw new Error('创建场景资源失败');
            }

            return this.getIdentifier(assetInfo) as IBaseIdentifier;
        } catch (error) {
            console.error('创建场景失败:', error);
            throw error;
        }
    }
}
