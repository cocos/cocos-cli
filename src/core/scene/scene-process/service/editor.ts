import cc from 'cc';
import { BaseService, register, Service, queryRegisteredService } from './core';
import { InternalServiceEvents } from './core/internal-events';
import {
    IBaseIdentifier,
    ICloseOptions,
    ICreateOptions,
    IEditorEvents,
    IEditorService,
    IOpenOptions,
    IReloadFromDiskOptions,
    IReloadFromDiskResult,
    IReloadOptions,
    ISaveOptions,
    ReloadResult,
    TEditorEntity,
} from '../../common';
import { PrefabEditor, SceneEditor } from './editors';
import { IAssetInfo } from '../../../assets/@types/public';
import { Rpc } from '../rpc';
import { enrichMissingDependencyError } from './error-utils';
import type { IEditorSessionService, IEditorSessionSnapshot } from './core/editor-session';
import type { ITerrainService } from '../../common/terrain';
import type { SceneRenderSnapshot, SceneRecordedChange } from '../../session/protocol';
import { sceneUtils } from './scene/utils';
import { editorPrefabUtils } from './prefab/prefab-editor-utils';
import dumpUtil from './dump';
import { restoreNodeSnapshotDump, restoreComponentSnapshotDump } from './undo/commands/command-utils-shared';
import { ServiceEvents } from './core/global-events';

/**
 * EditorAsset - 统一的编辑器管理入口
 * 作为调度器，根据资源类型动态创建和管理编辑器实例
 */
@register('Editor')
export class EditorService extends BaseService<IEditorEvents> implements IEditorService, IEditorSessionService {
    private needReloadAgain: IReloadOptions | null = null;
    private lastSceneOrNode: TEditorEntity | undefined;
    private reloadPromise: Promise<TEditorEntity> | null = null;
    private currentEditorUuid: string | null = null; // 当前打开的编辑器 UUID
    private editorMap: Map<string, SceneEditor | PrefabEditor> = new Map(); // uuid -> editor

    private lockCount = 0;
    private lockPromise: Promise<void> | null = null;
    private lockResolve: (() => void) | null = null;
    private _isReloading = false;
    private isRuntimeSceneAdopted = false;
    private lifecyclePromise: Promise<void> = Promise.resolve();
    private editorSessionGeneration = 0;

    public async lock() {
        if (this.reloadPromise) {
            await this.reloadPromise;
        }
        this.lockCount++;
        if (this.lockCount === 1) {
            this.lockPromise = new Promise((resolve) => {
                this.lockResolve = resolve;
            });
        }
    }

    public unlock() {
        this.lockCount--;
        if (this.lockCount === 0) {
            this.lockResolve?.();
            this.lockPromise = null;
            this.lockResolve = null;
        }
    }

    async waitLocks() {
        if (this.lockPromise) {
            await this.lockPromise;
        }
    }

    /**
     * 当前编辑的类型
     */
    public getCurrentEditorType(): 'scene' | 'prefab' | 'unknown' {
        const editor = this.currentEditorUuid && this.editorMap.get(this.currentEditorUuid);
        if (editor instanceof SceneEditor) {
            return 'scene';
        } else if (editor instanceof PrefabEditor) {
            return 'prefab';
        }
        return 'unknown';
    }

    public getCurrentEditorUuid(): string | null {
        return this.currentEditorUuid;
    }

    public getEditorSession(): IEditorSessionSnapshot {
        return {
            uuid: this.currentEditorUuid,
            generation: this.editorSessionGeneration,
        };
    }

    public isCurrentEditorSession(session: IEditorSessionSnapshot): boolean {
        return session.generation === this.editorSessionGeneration
            && session.uuid === this.currentEditorUuid
            && this.isOpen;
    }

    public runForSession<T>(session: IEditorSessionSnapshot, operation: (save: () => Promise<unknown>) => Promise<T>): Promise<T> {
        return this.runLifecycle(async () => {
            const assertCurrent = () => {
                if (!session.uuid || !this.isCurrentEditorSession(session)) {
                    throw new Error('The source scene session changed before its result could be applied.');
                }
            };
            assertCurrent();
            return operation(async () => {
                assertCurrent();
                // Already inside the lifecycle queue. Re-entering save() would deadlock.
                return this.saveUnlocked({ urlOrUUID: session.uuid! });
            });
        });
    }

    private invalidateEditorSession(): void {
        this.editorSessionGeneration++;
    }

    /**
     * 是否打开场景
     */
    public async hasOpen(): Promise<boolean> {
        return this.isOpen;
    }

    /**
     * 根据资源类型创建对应的编辑器
     */
    private createEditor(type: string): SceneEditor | PrefabEditor {
        switch (type) {
            case 'scene':
            case 'cc.SceneAsset':
                return new SceneEditor();
            case 'prefab':
            case 'cc.Prefab':
                return new PrefabEditor();
            default:
                throw new Error(`不支持的资源类型: ${type}`);
        }
    }

    async queryCurrent(): Promise<TEditorEntity | null> {
        const editor = this.currentEditorUuid && this.editorMap.get(this.currentEditorUuid);
        console.log(`current editor: ${this.currentEditorUuid} `);
        return editor ? await editor.encode() : null;
    }

    /**
     * 序列化当前正在编辑的场景（含未保存改动），返回可被 loadWithJson 加载的 JSON 字符串。
     * 用于「Preview in Editor」：把编辑器里的实时场景交给游戏运行时预览。
     * 该方法经 Service proxy 自动暴露到浏览器侧 window.cli.Scene.Editor.querySceneSerializedData。
     */
    async querySceneSerializedData(): Promise<string> {
        const editor = this.currentEditorUuid && this.editorMap.get(this.currentEditorUuid);
        if (editor instanceof SceneEditor) {
            return editor.serializeCurrent();
        }
        throw new Error('[querySceneSerializedData] 当前没有打开场景');
    }

    /** Internal transport snapshot; deliberately not exposed as an MCP tool. */
    queryRenderSnapshot(): SceneRenderSnapshot | null {
        const root = this.getRootNode();
        const scene = cc.director.getScene();
        if (!root || !scene || !this.currentEditorUuid) return null;
        const kind = this.getCurrentEditorType();
        if (kind === 'unknown') return null;
        const encodeMap = (map: Map<string, any>): any[] => [...map].map(([key, value]) => [key, value instanceof Map ? encodeMap(value) : value]);
        const prefabUUIDs = encodeMap(editorPrefabUtils.storePrefabUUID(scene));
        const serializedScene = kind === 'prefab'
            ? EditorExtends.serialize(editorPrefabUtils.generateSceneAsset(scene, root))
            : sceneUtils.serialize(scene);
        return { serializedScene, rootUuid: root.uuid, assetUuid: this.currentEditorUuid, kind, prefabUUIDs };
    }

    /** Apply one remote gesture under the owner's undo recorder. Transport checks the base revision. */
    async applyRecordedChanges(changes: SceneRecordedChange[], label = 'Editor gesture'): Promise<void> {
        if (!Array.isArray(changes) || !changes.length || changes.length > 1000) throw new Error('Invalid recorded change set');
        const scene = cc.director.getScene();
        const targets = changes.map(change => {
            if (!change || typeof change.uuid !== 'string' || !['node', 'component'].includes(change.kind) || !change.dump) {
                throw new Error('Invalid recorded change');
            }
            const target = change.kind === 'node' ? EditorExtends.Node.getNode(change.uuid) : EditorExtends.Component.getComponent(change.uuid);
            const node = change.kind === 'node' ? target as cc.Node : (target as cc.Component)?.node;
            if (!target || !node || (node !== scene && !node.isChildOf(scene!))) throw new Error(`Recorded target no longer exists: ${change.uuid}`);
            const before = change.kind === 'node' ? dumpUtil.dumpNode(target as cc.Node) : dumpUtil.dumpComponent(target as cc.Component);
            return { change, target, node, before: JSON.parse(JSON.stringify(before)) };
        });
        const restore = async (item: typeof targets[number], dump: any) => {
            if (item.change.kind === 'node') {
                await restoreNodeSnapshotDump(item.target as cc.Node, dump, {
                    updateNodeName: (uuid, name) => EditorExtends.Node.updateNodeName(uuid, name),
                });
            } else await restoreComponentSnapshotDump(item.target as cc.Component, dump);
        };
        const recording = Service.Undo.beginRecording(changes.map(change => change.uuid), { label });
        try {
            for (const item of targets) await restore(item, item.change.dump);
            await Service.Undo.endRecording(recording);
        } catch (error) {
            try { for (const item of targets) await restore(item, item.before); }
            finally { Service.Undo.cancelRecording(recording); }
            throw error;
        }
        for (const item of targets) ServiceEvents.emit('node:change', item.node, { source: 'editor-session', type: 'set-property' });
        Service.Engine.repaintInEditMode();
    }

    getRootNode(): cc.Scene | cc.Node | null {
        const editor = this.currentEditorUuid && this.editorMap.get(this.currentEditorUuid);
        return editor ? editor.getRootNode() : null;
    }

    /**
     * 「Preview in Editor」游戏视图：把运行时场景登记为当前 SceneEditor 实体。
     * PreviewPlay 在 runSceneImmediateByJson 之后、'editor:open' 扇出之前调用，使
     * queryNodeTree/选择/组件等服务层守卫（getRootNode()/isOpen）对运行场景生效。
     * 有意不走 open()：无资产 RPC 查询、不清 undo 历史、不发事件（事件由 PreviewPlay
     * 统一发射，保证 adopt 先于服务扇出）；save 语义由宿主侧 PreviewSession no-op 承担。
     */
    public adoptRuntimeScene(scene: cc.Scene, identity?: { url?: string }): void {
        if (!scene) {
            return;
        }
        const uuid = scene.uuid;
        let editor = this.editorMap.get(uuid);
        if (!(editor instanceof SceneEditor)) {
            editor = this.createEditor('cc.SceneAsset');
            this.editorMap.set(uuid, editor);
        }
        editor.setCurrentOpen({
            instance: scene,
            identifier: {
                assetType: 'cc.SceneAsset',
                assetName: scene.name || 'RuntimeScene',
                assetUuid: uuid,
                assetUrl: identity?.url ?? '',
            },
        });
        this.currentEditorUuid = uuid;
        this.isRuntimeSceneAdopted = true;
        this.invalidateEditorSession();
        this.isOpen = true;
    }

    /** 释放 adoptRuntimeScene 登记的运行时实体（幂等；不动磁盘、不发事件）。 */
    public releaseRuntimeScene(): void {
        const uuid = this.currentEditorUuid;
        if (uuid) {
            const editor = this.editorMap.get(uuid);
            editor?.setCurrentOpen(null);
            this.editorMap.delete(uuid);
            this.currentEditorUuid = null;
        }
        this.isRuntimeSceneAdopted = false;
        this.isOpen = false;
        this.invalidateEditorSession();
    }

    async open(params: IOpenOptions): Promise<TEditorEntity> {
        return this.runLifecycle(() => this.openUnlocked(params));
    }

    private async openUnlocked(params: IOpenOptions): Promise<TEditorEntity> {
        const { urlOrUUID } = params;

        const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [urlOrUUID]);
        if (!assetInfo) {
            throw new Error(`通过 ${urlOrUUID} 无法打开，查询不到该资源信息`);
        }

        const currentEditorUuid = this.currentEditorUuid;
        if (currentEditorUuid) {
            const currentEditor = this.editorMap.get(currentEditorUuid);
            if (currentEditor) {
                this.invalidateEditorSession();
                try {
                    const currentAssetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [currentEditorUuid]);
                    const shouldSave = params.saveCurrent !== false && Boolean(currentAssetInfo);
                    await currentEditor.close({ save: shouldSave });
                } catch (error) {
                    console.error(error);
                    throw error;
                }
                this.editorMap.delete(currentEditorUuid);
                if (this.currentEditorUuid === currentEditorUuid) {
                    this.currentEditorUuid = null;
                    this.isOpen = false;
                }
                this.emitInternal(InternalServiceEvents.EditorDisposed);
            } else {
                this.invalidateEditorSession();
                this.currentEditorUuid = null;
                this.isOpen = false;
            }
        }

        const outputDependentInfo = async (err: any) => {
            try {
                const rpc = Rpc.getInstance();
                err.message = await enrichMissingDependencyError(err.message || '', urlOrUUID,
                    (uuid) => rpc.request('assetManager', 'queryAssetInfo', [uuid]),
                    (mainUuid, subId) => rpc.request('assetManager', 'querySubAssetName', [mainUuid, subId]),
                );
            } catch (error) {
                //
            }
        };

        const uuid = assetInfo.uuid;
        try {
            // 检查是否已经有对应的编辑器实例
            let editor = this.editorMap.get(uuid);
            if (!editor) {
                editor = this.createEditor(assetInfo.type);
                this.editorMap.set(uuid, editor);
            }
            const encode = await editor.open(assetInfo, params);

            this._clearUndoHistory();

            // 设置当前打开的编辑器
            this.currentEditorUuid = assetInfo.uuid;
            this.isRuntimeSceneAdopted = false;
            this.invalidateEditorSession();
            this.emit('editor:open', cc.director.getScene());
            this.isOpen = true;
            console.log(`打开 ${assetInfo.url}`);
            return encode;
        } catch (err) {
            await outputDependentInfo(err);
            this.editorMap.delete(uuid);
            if (this.currentEditorUuid === uuid) {
                this.currentEditorUuid = null;
                this.isOpen = false;
            }
            console.error(err);
            throw err;
        }
    }

    async close(params: ICloseOptions): Promise<boolean> {
        return this.runLifecycle(() => this.closeUnlocked(params));
    }

    private async closeUnlocked(params: ICloseOptions): Promise<boolean> {
        const urlOrUUID = params.urlOrUUID ?? this.currentEditorUuid;
        try {
            const currentEditorUuid = this.currentEditorUuid;
            if (!urlOrUUID || !currentEditorUuid) return true;

            const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [urlOrUUID]);
            const editor = assetInfo
                ? this.editorMap.get(assetInfo.uuid)
                : params.allowDeletedSourceFallback && params.expectedCurrentUuid === currentEditorUuid
                    ? this.editorMap.get(currentEditorUuid)
                    : undefined;
            if (!editor) {
                if (!assetInfo) {
                    throw new Error(`通过 ${urlOrUUID} 请求资源失败`);
                }
                return true;
            }

            this.invalidateEditorSession();
            if (params.save !== false) {
                await this.saveTerrainAssets();
            }
            const result = await editor.close({ save: params.save ?? true });

            if (editor === this.editorMap.get(currentEditorUuid)) {
                this._clearUndoHistory();
                this.currentEditorUuid = null;
            }
            for (const [uuid, candidate] of this.editorMap) {
                if (candidate === editor) {
                    this.editorMap.delete(uuid);
                }
            }

            this.emit('editor:close');
            // 真正关闭编辑器时的会话清理边界；重载只复用内容卸载/挂载边界。
            this.emitInternal(InternalServiceEvents.EditorDisposed);
            this.isRuntimeSceneAdopted = false;
            this.isOpen = false;
            console.log(`关闭 ${assetInfo?.url ?? urlOrUUID}`);
            return result;
        } catch (error) {
            console.error(`关闭失败: [${urlOrUUID}]`, error);
            throw error;
        }
    }

    async save(params: ISaveOptions): Promise<IAssetInfo> {
        return this.runLifecycle(() => this.saveUnlocked(params));
    }

    async saveAs(params: ISaveOptions): Promise<IAssetInfo> {
        return this.runLifecycle(() => this.saveAsUnlocked(params));
    }

    private async saveUnlocked(params: ISaveOptions): Promise<IAssetInfo> {
        const urlOrUUID = params.urlOrUUID ?? this.currentEditorUuid;
        try {
            const { assetInfo, currentEditorUuid, editor } = await this.resolveSaveTarget(urlOrUUID);
            await this.saveTerrainAssets();
            const result = assetInfo.uuid === currentEditorUuid
                ? await editor.save(params.checkConflict ? { checkConflict: true } : undefined)
                : await this.recoverDeletedSourceTo(assetInfo, currentEditorUuid, editor);
            this.assertSavedTarget(result, assetInfo);

            this._markUndoSaved();

            this.emit('editor:save');
            console.log(`保存 ${assetInfo.url}`);
            return result;
        } catch (error) {
            console.error(`保存失败: [${urlOrUUID}]`, error);
            throw error;
        }
    }

    /** Terrain data lives in .terrain assets, not in the scene JSON. */
    private async saveTerrainAssets(): Promise<void> {
        // Missing registration during bootstrap is distinct from a registered service failing.
        const terrain = queryRegisteredService<ITerrainService>('Terrain');
        if (!terrain) return;
        const result = await terrain.saveAsset(false);
        if (result === 2) {
            throw new Error('Terrain asset save failed or requires a Save As target.');
        }
    }

    private async recoverDeletedSourceTo(assetInfo: IAssetInfo, currentEditorUuid: string, editor: SceneEditor | PrefabEditor): Promise<IAssetInfo> {
        const currentAssetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [currentEditorUuid]);
        if (currentAssetInfo) {
            throw new Error(`不能保存到非当前资源 ${assetInfo.url}，请使用另存为`);
        }

        const result = await editor.saveAs(assetInfo);
        this.assertSavedTarget(result, assetInfo);
        await this.openUnlocked({ urlOrUUID: result.uuid });
        return result;
    }

    private async saveAsUnlocked(params: ISaveOptions): Promise<IAssetInfo> {
        const urlOrUUID = params.urlOrUUID;
        if (!urlOrUUID) {
            throw new Error('另存为需要指定目标资源');
        }
        try {
            const { assetInfo, editor } = await this.resolveSaveTarget(urlOrUUID);
            const result = await editor.saveAs(assetInfo);
            this.assertSavedTarget(result, assetInfo);
            console.log(`另存为 ${assetInfo.url}`);
            return result;
        } catch (error) {
            console.error(`另存为失败: [${urlOrUUID}]`, error);
            throw error;
        }
    }

    private async resolveSaveTarget(urlOrUUID: string | null | undefined): Promise<{ assetInfo: IAssetInfo; currentEditorUuid: string; editor: SceneEditor | PrefabEditor }> {
        const currentEditorUuid = this.currentEditorUuid;
        if (!urlOrUUID || !currentEditorUuid) {
            throw new Error('当前没有打开任何编辑器');
        }

        const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [urlOrUUID]);
        if (!assetInfo) {
            throw new Error(`通过 ${urlOrUUID} 请求资源失败`);
        }

        const editor = this.editorMap.get(currentEditorUuid);
        if (!editor) {
            throw new Error('当前没有打开任何编辑器');
        }
        if (!this.isSaveTargetCompatible(editor, assetInfo.type)) {
            throw new Error(`不能将 ${editor instanceof SceneEditor ? 'scene' : 'prefab'} 保存到 ${assetInfo.type} 资源`);
        }

        return { assetInfo, currentEditorUuid, editor };
    }

    private assertSavedTarget(result: IAssetInfo, target: IAssetInfo): void {
        if (result.uuid !== target.uuid) {
            throw new Error(`保存目标资源标识不一致: 期望 ${target.uuid}，实际 ${result.uuid}`);
        }
    }

    private isSaveTargetCompatible(editor: SceneEditor | PrefabEditor, targetType: string): boolean {
        if (editor instanceof SceneEditor) {
            return targetType === 'scene' || targetType === 'cc.SceneAsset';
        }
        return targetType === 'prefab' || targetType === 'cc.Prefab';
    }

    async reload(params: IReloadOptions): Promise<ReloadResult> {
        return this.runLifecycle(() => this.reloadUnlocked(params));
    }

    async reloadFromDisk(params?: IReloadFromDiskOptions): Promise<IReloadFromDiskResult> {
        return this.runLifecycle(() => this.reloadFromDiskUnlocked(params));
    }

    private async reloadFromDiskUnlocked(params?: IReloadFromDiskOptions): Promise<IReloadFromDiskResult> {
        const currentEditorUuid = this.currentEditorUuid;
        const editor = currentEditorUuid ? this.editorMap.get(currentEditorUuid) : undefined;
        if (!currentEditorUuid || !editor) {
            return { ok: false, code: 'NO_EDITOR', message: '当前没有打开任何编辑器' };
        }
        if (this.isRuntimeSceneAdopted) {
            return {
                ok: false,
                code: 'RUNTIME_SCENE',
                uuid: currentEditorUuid,
                message: '预览运行期间不支持从磁盘重载，请退出预览后再重载',
            };
        }
        if (params?.expectedUuid && params.expectedUuid !== currentEditorUuid) {
            return {
                ok: false,
                code: 'UUID_MISMATCH',
                uuid: currentEditorUuid,
                message: `当前打开的资源 (${currentEditorUuid}) 与期望资源 (${params.expectedUuid}) 不一致`,
            };
        }
        if (!params?.discardDirty && this._isUndoDirty()) {
            return {
                ok: false,
                code: 'DIRTY',
                uuid: currentEditorUuid,
                message: '当前画布存在未保存修改，请先保存或显式传入 discardDirty: true',
            };
        }

        await this.waitLocks();
        if (this.reloadPromise) {
            await this.reloadPromise;
        }
        this.needReloadAgain = null;

        const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [currentEditorUuid]);
        if (!assetInfo) {
            return {
                ok: false,
                code: 'ASSET_NOT_FOUND',
                uuid: currentEditorUuid,
                message: `通过 ${currentEditorUuid} 查询不到该资源信息`,
            };
        }

        try {
            await Rpc.getInstance().request('assetManager', 'refreshAsset', [assetInfo.file || assetInfo.uuid]);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                ok: false,
                code: 'IMPORT_FAILED',
                uuid: currentEditorUuid,
                url: assetInfo.url,
                message,
                diagnostics: [{ severity: 'error', code: 'IMPORT_FAILED', message }],
            };
        }

        const refreshedInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [currentEditorUuid]);
        if (!refreshedInfo) {
            return {
                ok: false,
                code: 'ASSET_NOT_FOUND',
                uuid: currentEditorUuid,
                url: assetInfo.url,
                message: `通过 ${currentEditorUuid} 查询不到该资源信息`,
            };
        }
        if (refreshedInfo.invalid || !refreshedInfo.imported) {
            const message = `磁盘资源导入失败: ${refreshedInfo.url || currentEditorUuid}`;
            return {
                ok: false,
                code: 'IMPORT_FAILED',
                uuid: currentEditorUuid,
                url: refreshedInfo.url,
                message,
                diagnostics: [{ severity: 'error', code: 'IMPORT_FAILED', message }],
            };
        }

        const savedSelection: Array<{ uuid: string; path: string }> = [];
        try {
            const paths = Service.Selection?.query?.() ?? [];
            for (const nodePath of paths) {
                if (typeof nodePath !== 'string' || !nodePath) continue;
                const nodeUuid = typeof EditorExtends !== 'undefined'
                    ? (EditorExtends.Node?.getNodeUuidByPath?.(nodePath) ?? '')
                    : '';
                savedSelection.push({ uuid: nodeUuid, path: nodePath });
            }
        } catch {
            // Selection service may not be registered in isolated tests.
        }

        let prepared: unknown;
        try {
            prepared = await editor.prepareReloadFromDisk(refreshedInfo);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                ok: false,
                code: 'LOAD_FAILED',
                uuid: currentEditorUuid,
                url: refreshedInfo.url,
                message,
                diagnostics: [{ severity: 'error', code: 'LOAD_FAILED', message }],
            };
        }

        this.emitInternal(InternalServiceEvents.EditorReloadClose);
        let committed: { entity: TEditorEntity; sourceDigest?: string };
        try {
            committed = await editor.commitReloadFromDisk(prepared, refreshedInfo);
        } catch (error) {
            let rolledBack = false;
            try {
                await editor.rollbackReloadFromDisk(prepared);
                rolledBack = true;
            } catch (rollbackError) {
                console.error('[reloadFromDisk] rollback failed:', rollbackError);
            }
            const message = error instanceof Error ? error.message : String(error);
            return {
                ok: false,
                code: 'LOAD_FAILED',
                uuid: currentEditorUuid,
                url: refreshedInfo.url,
                message,
                diagnostics: [{ severity: 'error', code: 'LOAD_FAILED', message }],
                rolledBack,
            };
        } finally {
            this.emitInternal(InternalServiceEvents.EditorReloadOpen);
        }

        this.invalidateEditorSession();
        try {
            const prefabService = queryRegisteredService<{ invalidateSoftReload?: () => void }>('Prefab');
            prefabService?.invalidateSoftReload?.();
        } catch {
            // Prefab service may not be registered.
        }
        this._clearUndoHistory();
        this._markUndoSaved();

        const restoredSelection: string[] = [];
        try {
            if (savedSelection.length > 0 && Service.Selection) {
                Service.Selection.clear();
                for (const item of savedSelection) {
                    let targetPath: string | undefined;
                    if (item.uuid && typeof EditorExtends !== 'undefined') {
                        const node = EditorExtends.Node?.getNode?.(item.uuid);
                        if (node) {
                            targetPath = EditorExtends.Node.getNodePath(node);
                        }
                    }
                    if (!targetPath && item.path && typeof EditorExtends !== 'undefined') {
                        const node = EditorExtends.Node?.getNodeByPath?.(item.path);
                        if (node) {
                            targetPath = EditorExtends.Node.getNodePath(node);
                        }
                    }
                    if (targetPath) {
                        Service.Selection.select(targetPath);
                        restoredSelection.push(targetPath);
                    }
                }
            }
        } catch {
            // Best-effort selection restoration.
        }

        this.broadcast('editor:reload');
        console.log(`从磁盘重载 ${refreshedInfo.url}`);
        return {
            ok: true,
            code: 'OK',
            uuid: currentEditorUuid,
            url: refreshedInfo.url,
            sourceDigest: committed.sourceDigest,
            restoredSelection,
        };
    }

    public async reloadForSession(params: IReloadOptions, session: IEditorSessionSnapshot): Promise<ReloadResult> {
        return this.runLifecycle(async () => {
            if (!this.isCurrentEditorSession(session)) {
                return ReloadResult.EDITOR_NOT_FOUND;
            }
            return this.reloadUnlocked(params);
        });
    }

    private async reloadUnlocked(params: IReloadOptions): Promise<ReloadResult> {
        if (this._isReloading) {
            this.needReloadAgain = params;
            return ReloadResult.QUEUED;
        }
        this._isReloading = true;

        try {
            const urlOrUUID = params.urlOrUUID ?? this.currentEditorUuid;
            if (!urlOrUUID) {
                console.warn('当前没有打开任何编辑器');
                this._isReloading = false;
                return ReloadResult.NO_EDITOR;
            }

            const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [urlOrUUID]);
            if (!assetInfo) {
                console.warn(`通过 ${urlOrUUID} 请求资源失败`);
                this._isReloading = false;
                return ReloadResult.ASSET_NOT_FOUND;
            }

            const editor = this.editorMap.get(assetInfo.uuid);
            if (!editor || assetInfo.uuid !== this.currentEditorUuid) {
                console.warn('当前没有打开任何编辑器');
                this._isReloading = false;
                return ReloadResult.EDITOR_NOT_FOUND;
            }

            this.reloadPromise = (async () => {
                try {
                    let currentParams: IReloadOptions | null = params;
                    while (currentParams) {
                        await this.waitLocks();
                        // 重载不是对外的编辑器关闭/打开；这里只复用内部内容卸载/挂载边界。
                        this.emitInternal(InternalServiceEvents.EditorReloadClose);
                        try {
                            await editor.reload();
                        } finally {
                            this.emitInternal(InternalServiceEvents.EditorReloadOpen);
                        }

                        if (!currentParams.preserveUndoHistory) {
                            this._clearUndoHistory();
                        }

                        if (this.needReloadAgain) {
                            currentParams = this.needReloadAgain;
                            this.needReloadAgain = null;
                        } else {
                            currentParams = null;
                        }

                        this.broadcast('editor:reload');
                        console.log(`重载 ${assetInfo.url}`);
                    }
                    return ReloadResult.SUCCESS;
                } catch (error) {
                    console.error(error);
                    return ReloadResult.FAILED;
                } finally {
                    this.reloadPromise = null;
                    this._isReloading = false;
                }
            })() as any;

            return this.reloadPromise as unknown as Promise<ReloadResult>;
        } catch (error) {
            console.error(error);
            this._isReloading = false;
            return ReloadResult.FAILED;
        }
    }

    private async runLifecycle<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.lifecyclePromise;
        let release!: () => void;
        this.lifecyclePromise = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }

    async create(params: ICreateOptions): Promise<IBaseIdentifier> {
        const editor = this.createEditor(params.type);
        if (!editor) {
            throw new Error('不支持该类型资源创建');
        }
        return await editor.create(params);
    }

    onScriptExecutionFinished(): void {
        console.log('[Scene] Script execution-finished');
        const editor = this.currentEditorUuid && this.editorMap.get(this.currentEditorUuid);
        if (!editor) return;

        // releaseAsset 资源，为了让 Prefab 资源能够加载到新的脚本，在脚本更新后需要遍历释放所有的 prefab 资源
        cc.assetManager.assets.forEach((asset: any) => {
            if (asset instanceof cc.Prefab) {
                cc.assetManager.releaseAsset(asset);
            }
        });
        console.log('[Scene] Script suspend soft reload');
        Service.Script.suspend(Promise.resolve(this.reload({})));
    }

    private _clearUndoHistory(): void {
        try {
            Service.Undo?.clearHistory();
        } catch (_e) {
            // UndoService may not be registered during early editor setup.
        }
    }

    private _markUndoSaved(): void {
        try {
            Service.Undo?.markSaved();
        } catch (_e) {
            // UndoService may not be registered during early editor setup.
        }
    }

    private _isUndoDirty(): boolean {
        try {
            return Boolean(Service.Undo?.isDirty?.());
        } catch (_e) {
            return false;
        }
    }
}
