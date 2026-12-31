import cc, { Canvas, find, instantiate, Node, Prefab, Scene, UITransform } from 'cc';
import { type IBaseIdentifier, ICreateOptions, IEditorTarget, INode, INodeDumpOptions } from '../../../common';
import { Rpc } from '../../rpc';
import { editorPrefabUtils } from '../prefab/prefab-editor-utils';
import { BaseEditor } from './base-editor';
import { sceneUtils } from '../scene/utils';
import { createShouldHideInHierarchyCanvasNode } from '../node/node-create';
import { getRootSourceDigest, mergeNonDefaultFields, setRootSourceDigest, updateRootSourceDigest, withoutInheritedFields, withoutRootSourceDigest } from '../component/explicit-state';

import type { IAssetInfo, SaveAssetOptions } from '../../../../assets/@types/public';

/**
 * PrefabEditor - 预制体编辑器
 * 继承 BaseEditor，实现预制体相关的具体操作
 */
export class PrefabEditor extends BaseEditor {

    private virtualScene: Scene | null = null;

    async encode(entity?: IEditorTarget | null, options?: INodeDumpOptions): Promise<INode> {
        entity = entity ?? this.entity;
        if (!entity) {
            throw new Error('encode 失败，没有打开预制体');
        }
        return sceneUtils.generateNodeDump(entity.instance, options) as INode;
    }

    protected async _doOpen(asset: IAssetInfo, options?: INodeDumpOptions): Promise<INode> {
        // 获取预制体标识符
        const identifier = this.getIdentifier(asset);
        // 加载预制体资源
        const virtualScene = new Scene(`virtual-scene-${asset.uuid}`);
        const prefabAsset = await sceneUtils.loadAny<Prefab>(identifier.assetUuid);

        // 实例化预制体
        const instance = instantiate(prefabAsset);
        setRootSourceDigest(instance, getRootSourceDigest(prefabAsset.data));
        editorPrefabUtils.preparePrefabRootForEditing(instance);
        await this.mountPrefabInstanceForPreview(virtualScene, instance);
        this.virtualScene = await sceneUtils.runScene(virtualScene);

        // 设置当前打开的预制体
        this.setCurrentOpen({
            identifier,
            instance
        });

        return this.encode(undefined, options);
    }

    async close(options?: { save?: boolean }): Promise<boolean> {
        if (!this.entity) {
            throw new Error('没有打开预制体');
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
            throw new Error('没有打开预制体');
        }
        return this.saveSerializedDataToAsset(this.entity.identifier.assetUuid, options);
    }

    /** Exactly what `save()` would send now. */
    serializeCurrent(): string {
        if (!this.entity) {
            throw new Error('没有打开预制体');
        }
        mergeNonDefaultFields(this.entity.instance);
        return editorPrefabUtils.serialize(this.entity.instance) as string;
    }

    async saveAs(asset: IAssetInfo, options?: SaveAssetOptions): Promise<IAssetInfo> {
        return this.saveSerializedDataToAsset(asset.uuid, options);
    }

    private async saveSerializedDataToAsset(assetUuid: string, options?: SaveAssetOptions): Promise<IAssetInfo> {
        if (!this.entity) {
            throw new Error('没有打开预制体');
        }
        const isSaveAs = assetUuid !== this.entity.identifier.assetUuid;
        mergeNonDefaultFields(this.entity.instance);
        let serializedData = editorPrefabUtils.serialize(this.entity.instance);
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
                setRootSourceDigest(this.entity.instance, saved.sourceDigest);
            } else if (options?.expectedDigest === undefined) {
                updateRootSourceDigest(this.entity.instance, saved.file);
            }
        }
        return saved;
    }

    async prepareReloadFromDisk(asset: IAssetInfo): Promise<{
        instance: Node;
        rollbackJson: any;
        prefabUUIDMap: Map<string, any>;
        prefabName: string;
        prefabUuid: string;
    }> {
        if (!this.entity || !this.virtualScene) {
            throw new Error('没有打开预制体');
        }
        mergeNonDefaultFields(this.entity.instance);
        const prefabName = this.entity.instance.name;
        const prefabUuid = this.entity.instance.uuid;
        const prefabUUIDMap = editorPrefabUtils.storePrefabUUID(this.virtualScene);
        const sceneAsset = editorPrefabUtils.generateSceneAsset(this.virtualScene, this.getRootNode());
        const rollbackJson = withoutInheritedFields(EditorExtends.serialize(sceneAsset));
        const stale = cc.assetManager?.assets?.get?.(asset.uuid);
        try {
            const prefabAsset = await sceneUtils.loadAny<Prefab>(asset.uuid);
            if (!prefabAsset) {
                throw new Error(`加载磁盘预制体失败: ${asset.url || asset.uuid}`);
            }
            const instance = instantiate(prefabAsset);
            setRootSourceDigest(instance, getRootSourceDigest(prefabAsset.data));
            editorPrefabUtils.preparePrefabRootForEditing(instance);
            return { instance, rollbackJson, prefabUUIDMap, prefabName, prefabUuid };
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
    ): Promise<{ entity: INode; sourceDigest?: string }> {
        const state = prepared as { instance: Node };
        if (!this.entity) {
            throw new Error('没有打开预制体');
        }
        const virtualScene = new Scene(`virtual-scene-${asset.uuid}`);
        await this.mountPrefabInstanceForPreview(virtualScene, state.instance);
        this.virtualScene = await sceneUtils.runScene(virtualScene);
        this.entity.instance = state.instance;
        let sourceDigest = getRootSourceDigest(state.instance);
        if (!sourceDigest && allowDigestFallback) {
            updateRootSourceDigest(state.instance, asset.file);
            sourceDigest = getRootSourceDigest(state.instance);
        }
        const entity = await this.encode(undefined, this._lastOpenOptions);
        return { entity, sourceDigest };
    }

    async rollbackReloadFromDisk(prepared: unknown): Promise<void> {
        const state = prepared as {
            rollbackJson: any;
            prefabUUIDMap: Map<string, any>;
            prefabName: string;
            prefabUuid: string;
        };
        if (!this.entity) return;
        this.virtualScene = await sceneUtils.runSceneImmediateByJson(state.rollbackJson);
        editorPrefabUtils.removePrefabInstanceRoots(this.virtualScene);
        editorPrefabUtils.restorePrefabUUID(this.virtualScene, state.prefabUUIDMap);
        const instance = EditorExtends.Node.getNode(state.prefabUuid) as Node | null || find(state.prefabName) as Node | null;
        if (instance) {
            editorPrefabUtils.preparePrefabRootForEditing(instance);
            this.entity.instance = instance;
            Prefab._utils.applyTargetOverrides(this.entity.instance);
            await this.ensurePreviewCanvasForUI(this.entity.instance);
        }
    }

    protected async _doReload(): Promise<INode> {
        if (!this.entity || !this.virtualScene) {
            throw new Error('没有打开预制体');
        }

        mergeNonDefaultFields(this.entity.instance);
        const prefabName = this.entity.instance.name;
        const prefabUuid = this.entity.instance.uuid;
        const prefabUUIDMap = editorPrefabUtils.storePrefabUUID(this.virtualScene);
        const sceneAsset = editorPrefabUtils.generateSceneAsset(this.virtualScene, this.getRootNode());
        const json = withoutInheritedFields(EditorExtends.serialize(sceneAsset));
        this.virtualScene = await sceneUtils.runSceneImmediateByJson(json);
        editorPrefabUtils.removePrefabInstanceRoots(this.virtualScene);
        editorPrefabUtils.restorePrefabUUID(this.virtualScene, prefabUUIDMap);
        const instance = EditorExtends.Node.getNode(prefabUuid) as Node | null || find(prefabName) as Node | null;
        if (!instance) {
            throw new Error(`reload 失败，找不到预制体根节点: ${prefabName}`);
        }
        editorPrefabUtils.preparePrefabRootForEditing(instance);
        this.entity.instance = instance;
        Prefab._utils.applyTargetOverrides(this.entity.instance);
        await this.ensurePreviewCanvasForUI(this.entity.instance);
        return this.encode(undefined, this._lastOpenOptions);
    }

    private async mountPrefabInstanceForPreview(scene: Scene, instance: Node): Promise<void> {
        if (!this.shouldUsePreviewCanvas(instance)) {
            scene.addChild(instance);
            return;
        }

        const canvasNode = await createShouldHideInHierarchyCanvasNode(scene);
        instance.parent = canvasNode;
    }

    private async ensurePreviewCanvasForUI(instance: Node): Promise<void> {
        if (!this.virtualScene || !this.shouldUsePreviewCanvas(instance)) {
            return;
        }

        const canvasNode = await createShouldHideInHierarchyCanvasNode(this.virtualScene);
        instance.parent = canvasNode;
    }

    private shouldUsePreviewCanvas(instance: Node): boolean {
        const hasCanvas = Boolean(instance.getComponentInChildren(Canvas));
        if (hasCanvas) {
            return false;
        }

        return instance.getComponentsInChildren(UITransform).length > 0;
    }

    async create(params: ICreateOptions): Promise<IBaseIdentifier> {
        const { targetDirectory, baseName } = params;
        try {
            const assetInfo = await Rpc.getInstance().request('assetManager', 'createAssetByType', [
                'prefab',
                targetDirectory,
                baseName
            ]);
            if (!assetInfo) {
                throw new Error('创建预制体资源失败');
            }

            return this.getIdentifier(assetInfo);
        } catch (error) {
            console.error('创建预制体失败:', error);
            throw error;
        }
    }
}
