import { BaseService, queryRegisteredService, register, Service, ServiceEvents } from './core';
import { canvasRevision, readExpectedCanvas, runtimeIdOf, staleSnapshotError } from './core/canvas-revision';
import { Component, instantiate, Node, Scene } from 'cc';
import { componentOperation } from './prefab/component';
import { protectsPrefabWrites } from './source-digest';
import { getRootSourceDigest } from './component/explicit-state';
import { nodeOperation, type IApplyPrefabInfo } from './prefab/node';
import { prefabUtils } from './prefab/utils';
import type {
    IApplyPrefabChangesParams,
    IChangeNodeOptions,
    ICreatePrefabFromNodeParams,
    IExpectedCanvas,
    IGetPrefabInfoParams,
    IIsPrefabInstanceParams,
    INode,
    IPrefab,
    IPrefabEvents,
    IPrefabService,
    IRevertToPrefabParams,
    IUnlinkPrefabParams,
    IUnpackPrefabInstanceParams,
} from '../../common';
import { validateCreatePrefabParams, validateNodePathParams } from './prefab/validate-params';
import { sceneUtils } from './scene/utils';
import { PrefabUndoHelper, type IPrefabReloadPreserveState } from './prefab/prefab-undo';
import { captureUnwrapSideEffects } from './undo/commands/prefab-unwrap-command';
import { PrefabSoftReloadScheduler } from './prefab/soft-reload';
import type { IEditorSessionService, IEditorSessionSnapshot } from './core/editor-session';

function getCurrentEditorSession(): IEditorSessionSnapshot {
    return queryRegisteredService<IEditorSessionService>('Editor')?.getEditorSession() ?? { uuid: null, generation: 0 };
}

/** A prefab write follows the source session, not the edit revision (beginWrite itself bumps it). */
function bindSourceCanvas(params?: { expectedCanvas?: IExpectedCanvas }) {
    const expected = readExpectedCanvas(params);
    if (expected === 'invalid') throw staleSnapshotError('invalid expectedCanvas for prefab write');
    if (!expected && !protectsPrefabWrites()) return;

    const { uuid, generation } = expected ?? getCurrentEditorSession();
    const assertCurrent = () => {
        const editor = queryRegisteredService<IEditorSessionService>('Editor');
        const current = editor?.getEditorSession();
        if (!editor || !current || uuid !== current.uuid || generation !== current.generation
            || (expected && expected.runtimeId !== runtimeIdOf(editor))) {
            throw staleSnapshotError('canvas changed before prefab write');
        }
    };
    if (expected) assertCurrent();
    return assertCurrent;
}

interface DeferredDiskReloadEvent {
    deleted: boolean;
    preserveUndoHistory: boolean;
    editorSession: IEditorSessionSnapshot;
}

@register('Prefab')
export class PrefabService extends BaseService<IPrefabEvents> implements IPrefabService {

    private _softReload = new PrefabSoftReloadScheduler(
        (params, session) => {
            const editor = queryRegisteredService<IEditorSessionService>('Editor');
            if (session && editor) {
                return editor.reloadForSession(params, session);
            }
            return Service.Editor.reload(params);
        },
        (uuid) => ServiceEvents.emit('prefab:asset-reload', uuid),
        getCurrentEditorSession,
        undefined,
        undefined,
        () => this._shouldPreserveUndoHistory(),
    );
    private _undo = new PrefabUndoHelper();
    private _utils = prefabUtils;

    public init() { }

    /**
     * 将节点转换为预制体资源
     */
    async createPrefabFromNode(params: ICreatePrefabFromNodeParams): Promise<INode> {
        return this._withWrite(params, async () => {
            validateCreatePrefabParams(params);

            const nodeUuid = EditorExtends.Node.getNodeUuidByPathOrThrow(params.nodePath);
            const sourceNode = EditorExtends.Node.getNode(nodeUuid) as Node | null;
            const before = this._undo.captureSnapshot(sourceNode);
            const node: Node | null = await this.createPrefabAssetFromNode(nodeUuid, params.dbURL, {
                overwrite: !!params.overwrite,
                expectedTargetUrl: params.expectedTargetUrl,
                expectedDigest: params.expectedDigest,
            });

            if (!node) {
                throw new Error('创建预制体资源失败，返回结果为 null');
            }
            const after = this._undo.captureSnapshot(node);
            this._undo.pushNodeStructureCommand('prefab:create', 'Create Prefab', before, after);
            return await sceneUtils.generateNodeDump(node) as INode;
        }).catch(e => {
            console.error(`创建预制体失败: 节点路径: ${params.nodePath} 资源 URL: ${params.dbURL} 错误信息:`, e);
            throw e;
        });
    }

    /**
     * 将节点的修改应用回预制体资源
     */
    async applyPrefabChanges(params: IApplyPrefabChangesParams): Promise<boolean> {
        return this._withWrite(params, async () => {
            validateNodePathParams(params);

            const node = EditorExtends.Node.getNodeByPathOrThrow(params.nodePath);
            const prefabInfo = prefabUtils.getPrefab(node);
            if (!prefabInfo) {
                throw new Error(`该节点 '${params.nodePath}' 不是预制体`);
            }

            return await this.applyWithUndo(node, params.nodePath, prefabInfo.asset?._uuid,
                'prefab:apply', 'Apply Prefab Changes', () => nodeOperation.applyPrefab(node.uuid));
        }).catch(e => {
            console.error(`应用回预制体资源失败: 节点路径: ${params.nodePath} 错误信息:`, e);
            throw e;
        });
    }

    private async applyWithUndo(
        node: Node, nodePath: string, prefabAssetUuid: string | undefined,
        type: string, label: string, apply: () => Promise<IApplyPrefabInfo | null>,
    ): Promise<boolean> {
        const before = this._undo.captureSnapshot(node);
        const shouldWaitForReload = !!prefabAssetUuid
            && nodeOperation.assetToNodesMap.has(prefabAssetUuid)
            && await Service.Editor.hasOpen();
        const reloadWaiter = prefabAssetUuid && shouldWaitForReload
            ? this._softReload.waitForAssetReload(prefabAssetUuid)
            : null;
        if (prefabAssetUuid) {
            this._undo.preserveUndoHistoryForPrefabReload(prefabAssetUuid, getCurrentEditorSession());
        }
        try {
            const applyInfo = await apply();
            if (!applyInfo) {
                reloadWaiter?.cancel();
                if (prefabAssetUuid) {
                    this._undo.cancelPreserveUndoHistoryForPrefabReload(prefabAssetUuid);
                }
                return false;
            }

            await reloadWaiter?.promise;
            const afterNode = this._undo.findNode(nodePath, node.uuid);
            const after = this._undo.captureSnapshot(afterNode);
            this._undo.pushApplyCommand(
                type,
                label,
                before,
                after,
                applyInfo.assetUuid,
                applyInfo.assetSource,
                applyInfo.oldPrefabContent,
                applyInfo.newPrefabContent,
                applyInfo.sourceDigest,
            );
            return true;
        } catch (error) {
            reloadWaiter?.cancel();
            if (prefabAssetUuid) {
                this._undo.cancelPreserveUndoHistoryForPrefabReload(prefabAssetUuid);
            }
            throw error;
        }
    }

    /**
     * 重置节点到预制体原始状态
     */
    async revertToPrefab(params: IRevertToPrefabParams): Promise<boolean> {
        return this._withWrite(params, async () => {
            validateNodePathParams(params);
            const node = EditorExtends.Node.getNodeByPathOrThrow(params.nodePath);
            const before = this._undo.captureSnapshot(node);
            const result = await this.revertPrefab(node);
            const afterNode = this._undo.findNode(params.nodePath, node.uuid);
            const after = this._undo.captureSnapshot(afterNode);
            this._undo.pushNodeStructureCommand('prefab:revert', 'Revert Prefab', before, after);
            return result;
        }).catch(e => {
            console.error(`重置节点到预制体原始状态失败：节点路径 ${params.nodePath} 错误信息:`, e);
            throw e;
        });
    }

    /**
     * 解耦预制体实例，使其成为普通节点
     */
    async unpackPrefabInstance(params: IUnpackPrefabInstanceParams): Promise<INode> {
        return this._withWrite(params, async () => {
            validateNodePathParams(params);
            const node = EditorExtends.Node.getNodeByPathOrThrow(params.nodePath);

            if (!prefabUtils.getPrefab(node)?.instance) {
                throw new Error(`${params.nodePath} 是普通节点`);
            }

            const before = this._undo.captureSnapshot(node);
            const sideEffects = captureUnwrapSideEffects(Service.Editor?.getRootNode?.() as Node | null, node);
            this.unWrapPrefabInstance(node.uuid, !!params.recursive);
            const afterNode = this._undo.findNode(params.nodePath, node.uuid);
            const after = this._undo.captureSnapshot(afterNode);
            this._undo.pushUnwrapCommand('prefab:unpack', 'Unpack Prefab Instance', before, after, !!params.recursive, sideEffects);
            return await sceneUtils.generateNodeDump(node) as INode;
        }).catch(e => {
            console.error(`解耦为普通节点失败：节点路径 ${params.nodePath} 是否递归: ${params.recursive} 错误信息:`, e);
            throw e;
        });
    }

    /**
     * 检查节点是否为预制体实例
     */
    async isPrefabInstance(params: IIsPrefabInstanceParams): Promise<boolean> {
        try {
            const node = EditorExtends.Node.getNodeByPathOrThrow(params.nodePath);
            return !!prefabUtils.getPrefab(node)?.instance;
        } catch (e) {
            console.error(`检查节点是否预制体实例失败：节点路径 ${params.nodePath} 错误信息:`, e);
            throw e;
        }
    }

    /**
     * 解绑预制体实例，使其成为普通节点
     */
    async unlinkPrefab(params: IUnlinkPrefabParams): Promise<boolean> {
        return this._withWrite(params, async () => {
            validateNodePathParams(params);
            const node = EditorExtends.Node.getNodeByPathOrThrow(params.nodePath);
            const before = this._undo.captureSnapshot(node);
            const sideEffects = captureUnwrapSideEffects(Service.Editor?.getRootNode?.() as Node | null, node);
            this.unWrapPrefabInstance(node.uuid, !!params.removeNested);
            const afterNode = this._undo.findNode(params.nodePath, node.uuid);
            const after = this._undo.captureSnapshot(afterNode);
            this._undo.pushUnwrapCommand('prefab:unlink', 'Unlink Prefab', before, after, !!params.removeNested, sideEffects);
            return true;
        }).catch(e => {
            console.error(`解绑预制体失败：节点路径 ${params.nodePath} 是否递归: ${params.removeNested} 错误信息:`, e);
            throw e;
        });
    }

    /**
     * 获取节点的预制体信息
     */
    async getPrefabInfo(params: IGetPrefabInfoParams): Promise<IPrefab | null> {
        try {
            const node = EditorExtends.Node.getNodeByPathOrThrow(params.nodePath);
            const prefabInfo = prefabUtils.getPrefab(node);
            if (!prefabInfo) {
                return null;
            }
            return sceneUtils.generatePrefabDump(node);
        } catch (e) {
            console.error(`获取节点的预制体信息失败：节点路径 ${params.nodePath} 错误信息:`, e);
            throw e;
        }
    }

    /////////////////////////
    // node operation
    ////////////////////////
    public onEditorOpened() {
        nodeOperation.onEditorOpened();
    }

    /** Overrides are recorded up to 200 ms after an edit. A save must not run ahead of them. */
    public flushPendingOverrides() {
        nodeOperation._timerUtil.flush();
    }

    public onEditorDisposed() {
        nodeOperation._timerUtil.clear();
        this._deferredDiskReloadEvents.clear();
        this._softReload.invalidate();
    }

    private diskReloadActive = false;
    private _diskReloadWaiters = new Set<() => void>();
    private _deferredDiskReloadEvents = new Map<string, DeferredDiskReloadEvent>();

    private _writeBlocked(): boolean {
        return !!canvasRevision.swapGate() || (this.diskReloadActive && protectsPrefabWrites());
    }

    private async _awaitWriteReady(): Promise<void> {
        const gate = canvasRevision.swapGate();
        if (gate) {
            await gate;
        } else {
            // Give deferred asset events a chance to schedule their soft reload before waitForIdle.
            await new Promise<void>(resolve => this._diskReloadWaiters.add(resolve));
        }
    }

    // Enter beginWrite synchronously when uncontended. Check the session after each
    // individual gate, before waiting on a second reload or resolving any node.
    private async _withWrite<T>(
        params: { expectedCanvas?: IExpectedCanvas } | undefined,
        write: () => Promise<T>,
        waitForIdle = true,
    ): Promise<T> {
        const assertCurrent = bindSourceCanvas(params);
        while (this._writeBlocked()) {
            await this._awaitWriteReady();
            assertCurrent?.();
        }

        const endWrite = canvasRevision.beginWrite();
        try {
            if (waitForIdle) {
                await this._softReload.waitForIdle();
                assertCurrent?.();
            }
            return await write();
        } finally {
            endWrite();
        }
    }

    /** A soft reload is scheduled or running, or the editor is reloading from disk. */
    public get reloadPending(): boolean {
        return this.diskReloadActive || this._softReload.pending;
    }

    public setDiskReloadActive(active: boolean): void {
        if (active && !protectsPrefabWrites()) return;
        this.diskReloadActive = active;
        if (active) {
            this._softReload.suspend();
            return;
        }
        this._softReload.resume();
        const waiters = [...this._diskReloadWaiters];
        this._diskReloadWaiters.clear();
        for (const resolve of waiters) resolve();
        if (this._deferredDiskReloadEvents.size) {
            const pending = [...this._deferredDiskReloadEvents];
            this._deferredDiskReloadEvents.clear();
            void this._flushDeferredDiskReloadEvents(pending);
        }
    }

    private async _flushDeferredDiskReloadEvents(pending: [string, DeferredDiskReloadEvent][]) {
        if (!await Service.Editor.hasOpen()) return;
        const current = getCurrentEditorSession();
        for (const [uuid, entry] of pending) {
            const { uuid: owner, generation } = entry.editorSession;
            if (owner !== current.uuid || generation !== current.generation || !nodeOperation.assetToNodesMap.has(uuid)) continue;
            if (this.diskReloadActive) {
                // A second import started while checking the editor. Keep its newer events.
                if (!this._deferredDiskReloadEvents.has(uuid)) this._deferredDiskReloadEvents.set(uuid, entry);
            } else {
                this._scheduleAssetEvent(uuid, entry);
            }
        }
    }

    public invalidateSoftReload() {
        this._deferredDiskReloadEvents.clear();
        this._softReload.invalidate('Editor reloaded from disk');
    }

    public onNodeRemoved(node: Node) {
        nodeOperation.onNodeRemoved(node);
    }

    public onNodeChangedInGeneralMode(node: Node, opts: IChangeNodeOptions, root: Node | Scene | null) {
        nodeOperation.onNodeChangedInGeneralMode(node, opts, root);
    }

    public onAddNode(node: Node) {
        nodeOperation.onAddNode(node);
    }

    public onNodeAdded(node: Node) {
        nodeOperation.onNodeAdded(node);
    }

    public onNodeChanged(node: Node, opts: IChangeNodeOptions = {}) {
        this.onNodeChangedInGeneralMode(node, opts, Service.Editor.getRootNode());
    }

    public onSetPropertyComponent(comp: Component, opts: IChangeNodeOptions = {}) {
        this.onNodeChangedInGeneralMode(comp.node, opts, Service.Editor.getRootNode());
    }

    public removePrefabInfoFromNode(node: Node, removeNested?: boolean) {
        nodeOperation.removePrefabInfoFromNode(node, removeNested);
    }

    public checkToRemoveTargetOverride(source: Node | Component, root: Node | Scene | null) {
        prefabUtils.checkToRemoveTargetOverride(source, root);
    }

    /**
     * 从一个节点生成一个PrefabAsset
     * @param nodeUUID
     * @param url
     * @param options
     */
    public async createPrefabAssetFromNode(nodeUUID: string, url: string, options: { overwrite: boolean; expectedDigest?: string; expectedTargetUrl?: string } = { overwrite: true }): Promise<Node | null> {
        return await nodeOperation.createPrefabAssetFromNode(nodeUUID, url, options);
    }

    /**
     * 将一个 node 与一个 prefab 关联到一起
     * @param nodeUUID
     * @param {*} assetUuid 关联的资源
     */
    public async linkNodeWithPrefabAsset(nodeUUID: string | Node, assetUuid: string | any) {
        await nodeOperation.linkNodeWithPrefabAsset(nodeUUID, assetUuid);
    }

    /**
     * 从一个节点生成 prefab数据
     * 返回序列化数据
     * @param {*} nodeUUID
     */
    public generatePrefabDataFromNode(nodeUUID: string | Node) {
        return prefabUtils.generatePrefabDataFromNode(nodeUUID);
    }

    /**
     * 还原一个PrefabInstance的数据为它所关联的PrefabAsset
     * @param nodeUUID node
     */
    public async revertPrefab(nodeUUID: Node | string) {
        return nodeOperation.revertPrefab(nodeUUID);
    }

    // 获取unlinkPrefab会影响到的uuid
    public getUnlinkNodeUuids(uuid: string, removeNested?: boolean): string[] {
        const uuids: string[] = [];
        const node = EditorExtends.Node.getNode(uuid);
        function collectUuids(node: Node) {
            const prefabInfo = prefabUtils.getPrefab(node);
            if (removeNested) {
                uuids.push(node.uuid);
                node.children.forEach((child) => {
                    collectUuids(child);
                });
            } else if (prefabInfo) {
                if (!prefabInfo.instance) {
                    uuids.push(node.uuid);
                    node.children.forEach((child) => {
                        collectUuids(child);
                    });
                }
            }
        }
        if (node) {
            uuids.push(uuid);
            node.children.forEach((child) => {
                collectUuids(child);
            });
        }
        return uuids;
    }

    /**
     * 解除PrefabInstance对PrefabAsset的关联
     * @param nodeUUID 节点或节点的UUID
     * @param removeNested 是否递归的解除子节点PrefabInstance
     */
    public unWrapPrefabInstance(nodeUUID: string, removeNested?: boolean) {
        return nodeOperation.unWrapPrefabInstance(nodeUUID, removeNested);
    }

    // 在Prefab编辑模式下不能移除prefabInfo，只需要移除instance
    public unWrapPrefabInstanceInPrefabMode(nodeUUID: string | Node, removeNested?: boolean) {
        return nodeOperation.unWrapPrefabInstanceInPrefabMode(nodeUUID, removeNested);
    }

    /**
     * 将一个PrefabInstance的数据应用到对应的Asset资源上
     * @param nodeUUID uuid
     */
    public async applyPrefab(nodeUUID: string) {
        return !!(await nodeOperation.applyPrefab(nodeUUID));
    }

    public preserveUndoHistoryForPrefabReload(assetUuid: string, editorUuid: string | null = null): void {
        const session = getCurrentEditorSession();
        this._undo.preserveUndoHistoryForPrefabReload(assetUuid, {
            uuid: editorUuid ?? session.uuid,
            generation: session.generation,
        });
    }

    public cancelPreserveUndoHistoryForPrefabReload(assetUuid: string): void {
        this._undo.cancelPreserveUndoHistoryForPrefabReload(assetUuid);
    }

    /// /////////////////////
    // components operation
    ////////////////////////
    public onAddComponent(comp: Component) {
        componentOperation.onAddComponent(comp);
    }

    public onComponentAdded(comp: Component) {
        componentOperation.onComponentAdded(comp);
    }

    // 编辑器主动删除Component时调用
    public onRemoveComponentInGeneralMode(comp: Component, rootNode: Node | Scene | null) {
        componentOperation.onRemoveComponentInGeneralMode(comp, rootNode);
    }

    // Component被删除时调用，当根节点删除时，所有子节点的Component删除事件也会触发到这里
    public onComponentRemovedInGeneralMode(comp: Component, rootNode: Node | Scene | null) {
        componentOperation.onComponentRemovedInGeneralMode(comp, rootNode);
    }

    public async revertRemovedComponent(nodeUUID: string, fileID: string, options?: { expectedCanvas?: IExpectedCanvas }) {
        return this._withWrite(options, async () => {
            const node = EditorExtends.Node.getNode(nodeUUID) as Node | null;
            const before = this._undo.captureSnapshot(node);
            await componentOperation.revertRemovedComponent(nodeUUID, fileID);
            const after = this._undo.captureSnapshot(EditorExtends.Node.getNode(nodeUUID) as Node | null);
            this._undo.pushNodeStructureCommand('prefab:revert-removed-component', 'Revert Removed Component', before, after);
        }, false);
    }

    public async applyRemovedComponent(nodeUUID: string, fileID: string, options?: { expectedCanvas?: IExpectedCanvas }) {
        const protectedWrite = protectsPrefabWrites();
        return this._withWrite(options, async () => {
            const node = EditorExtends.Node.getNode(nodeUUID) as Node | null;
            if (protectedWrite && node) {
                // Removed components belong to the outermost instance, including nested overrides.
                const root = prefabUtils.getOutMostPrefabInstanceInfo(node).outMostPrefabInstanceNode;
                const asset = root?.['_prefab']?.asset;
                if (root && asset && getRootSourceDigest(asset.data)) {
                    await this.applyWithUndo(root, EditorExtends.Node.getNodePath(root), asset._uuid,
                        'prefab:apply-removed-component', 'Apply Removed Component',
                        async () => (await componentOperation.doApplyRemovedComponent(nodeUUID, fileID))?.applyInfo ?? null);
                    return;
                }
            }
            const before = this._undo.captureSnapshot(node);
            await componentOperation.applyRemovedComponent(nodeUUID, fileID);
            const after = this._undo.captureSnapshot(EditorExtends.Node.getNode(nodeUUID) as Node | null);
            this._undo.pushNodeStructureCommand('prefab:apply-removed-component', 'Apply Removed Component', before, after);
        }, protectedWrite);
    }

    /** @internal */
    private _shouldPreserveUndoHistory(): boolean {
        return protectsPrefabWrites() || Boolean(
            Service.Undo?.isDirty?.() || Service.Undo?.hasActiveRecording?.() || Service.Undo?.isGroupActive?.(),
        );
    }

    private _shouldSkipExternalSoftReload(
        uuid: string, reloadState: IPrefabReloadPreserveState, session: IEditorSessionSnapshot,
    ): boolean {
        if (!protectsPrefabWrites()) return false;
        const owner = reloadState.editorSession;
        if (reloadState.preserveUndoHistory && (!owner
            || (owner.uuid === session.uuid && owner.generation === session.generation))) return false;
        if (uuid.includes('@')) return false;

        // SceneSync owns external text edits. Keep the loaded digest until it can compare it with disk.
        let hasData = false;
        for (const node of nodeOperation.assetToNodesMap.get(uuid) ?? []) {
            if (node.isValid === false) continue;
            const data = node['_prefab']?.asset?.data;
            if (!data) continue;
            if (getRootSourceDigest(data)) return true;
            hasData = true;
        }
        // Loaded JSON prefabs have no digest. Unknown/deleted assets stay protected.
        return !hasData;
    }

    private _scheduleAssetEvent(uuid: string, entry: DeferredDiskReloadEvent) {
        this._softReload.schedule({
            ...(entry.deleted ? { deletedUuid: uuid } : { changedUuid: uuid }),
            preserveUndoHistory: entry.preserveUndoHistory,
            editorSession: entry.editorSession,
        });
    }

    private async _deferOrSchedule(uuid: string, deleted: boolean) {
        const reloadState = this._undo.consumePreserveUndoHistoryForPrefabReload(uuid);
        const session = getCurrentEditorSession();
        if (this._shouldSkipExternalSoftReload(uuid, reloadState, session)) return;
        const open = !this.diskReloadActive && nodeOperation.assetToNodesMap.has(uuid) && await Service.Editor.hasOpen();
        if (!this.diskReloadActive && !open) return;
        const previous = this._deferredDiskReloadEvents.get(uuid);
        const entry = {
            deleted,
            preserveUndoHistory: !!previous?.preserveUndoHistory || reloadState.preserveUndoHistory || this._shouldPreserveUndoHistory(),
            editorSession: reloadState.editorSession ?? previous?.editorSession ?? { uuid: session.uuid, generation: session.generation },
        };
        // The import may have started during hasOpen().
        if (this.diskReloadActive) this._deferredDiskReloadEvents.set(uuid, entry);
        else if (nodeOperation.assetToNodesMap.has(uuid)) this._scheduleAssetEvent(uuid, entry);
    }

    public onAssetChanged(uuid: string) {
        return this._deferOrSchedule(uuid, false);
    }

    public onAssetDeleted(uuid: string) {
        return this._deferOrSchedule(uuid, true);
    }

    /**
     * 将一个节点恢复到关联的 prefab 的状态
     * @param {*} nodeUuid
     */
    public revert(nodeUuid: string) { }

    /**
     * 将一个节点的修改，应用到关联的 prefab 上
     * @param {*} nodeUuid
     */
    public sync(nodeUuid: string) { }

    public createNodeFromPrefabAsset(asset: any) {
        const node: Node = instantiate(asset);
        // @ts-ignore
        const prefabInfo = node['_prefab'];

        if (!prefabInfo) {
            console.error('Not a Prefab Asset:', asset.uuid);
            return null;
        }

        if (!prefabInfo.instance) {
            prefabInfo.instance = prefabUtils.createPrefabInstance();
        }

        return node;
    }

    // TODO: apply单个属性的override到prefabAsset

    public filterChildOfAssetOfPrefabInstance(uuids: string | string[], operationTips: string) {
        if (!Array.isArray(uuids)) {
            uuids = [uuids];
        }

        const filterUUIDs = [];
        for (const uuid of uuids) {
            const node = EditorExtends.Node.getNode(uuid);

            // 增加容错
            if (!node) {
                continue;
            }

            // 是当前环境下的mountedChildren，就不算是资源里的
            if (prefabUtils.isOutmostPrefabInstanceMountedChildren(node)) {
                filterUUIDs.push(uuid);
                continue;
            }

            if (!prefabUtils.isPrefabInstanceRoot(node) && prefabUtils.isPartOfAssetInPrefabInstance(node)) {
                console.warn(`Node [${node.name}] is a prefab child of prefabInstance [${node['_prefab']?.root?.name}], ${operationTips}`);
                // 消除其它面板的等待操作，例如hierarchy操作节点时会先进入等待状态，如果没有node的change消息，就会一直处于等待状态。
                ServiceEvents.emit('node:change', node);
                continue;
            }

            filterUUIDs.push(uuid);
        }

        return filterUUIDs;
    }

    public filterPartOfPrefabAsset(uuids: string | string[], operationTips: string) {
        if (!Array.isArray(uuids)) {
            uuids = [uuids];
        }

        const filterUUIDs = [];
        for (const uuid of uuids) {
            const node = EditorExtends.Node.getNode(uuid);

            // 增加容错
            if (!node) {
                continue;
            }

            if (prefabUtils.isPartOfAssetInPrefabInstance(node)) {
                console.warn(`Node [${node.name}] is part of prefabInstance [${node['_prefab']?.root?.name}], ${operationTips}`);
                // 消除其它面板的等待操作，例如hierarchy操作节点时会先进入等待状态，如果没有node的change消息，就会一直处于等待状态。
                ServiceEvents.emit('node:change', node);
                continue;
            }

            filterUUIDs.push(uuid);
        }

        return filterUUIDs;
    }

    // PrefabInstance的Prefab子节点不能删除
    public filterChildOfPrefabAssetWhenRemoveNode(uuids: string | string[]) {
        return this.filterChildOfAssetOfPrefabInstance(uuids, 'it\'s not allowed to delete in current context, you can delete it in it\'s prefabAsset or \
        do it after unlink prefab from root node');
    }

    public filterChildOfPrefabAssetWhenSetParent(uuids: string | string[]) {
        return this.filterChildOfAssetOfPrefabInstance(uuids, 'it\'s not allowed to change parent in current context, you can modify it in it\'s prefabAsset or \
        do it after unlink prefab from root node');
    }

    public canModifySibling(uuid: string, target: number, offset: number) {
        // 不需要移动
        if (offset === 0) {
            return false;
        }

        // 传入的是一个父节点ID
        const node = EditorExtends.Node.getNode(uuid);

        // 增加容错
        if (!node) {
            return false;
        }

        // 保处理在PrefabInstance下的属于PrefabAsset中的节点
        if (node['_prefab'] && prefabUtils.isPartOfPrefabAsset(node) && node['_prefab']?.root?.['_prefab']?.instance && node.children) {
            // 过滤在hierarchy隐藏的节点
            const filterHiddenChildren = node.children.filter((child: Node) => !(child.objFlags & cc.Object.Flags.HideInHierarchy));
            const child = node.children[target];
            if (!child) {
                return false;
            }

            let isAddedChild = true;
            if (child['_prefab']) {
                const prefabState = prefabUtils.getPrefabStateInfo(child);
                isAddedChild = prefabState.isAddedChild;
                // 如果要移动的节点是一个Prefab的子节点
                if (!isAddedChild) {
                    console.warn(`Node [${child.name}] is a prefab child of prefabInstance [${child['_prefab'].root?.name}], \
                    it's not allowed to modify hierarchy in current context, you can modify it in it's prefabAsset or do it after unlink prefab from root node`);
                    // 消除其它面板的等待操作，例如hierarchy操作节点时会先进入等待状态，如果没有node的change消息，就会一直处于等待状态。
                    ServiceEvents.emit('node:change', child);
                    return false;
                }
            }

            // 找出要移动的节点在没有过滤掉隐藏节点的场景中的位置
            const targetChild = filterHiddenChildren[target + offset];
            if (isAddedChild && targetChild['_prefab']) {
                console.warn(`Node [${targetChild.name}] is a prefab child of prefabInstance [${targetChild['_prefab'].root?.name}], \
                it's not allowed to modify hierarchy in current context, you can modify it in it's prefabAsset or do it after unlink prefab from root node`);
                // 消除其它面板的等待操作，例如hierarchy操作节点时会先进入等待状态，如果没有node的change消息，就会一直处于等待状态。
                ServiceEvents.broadcast('scene:change-node', EditorExtends.Node.getNodePath(child));
                return false;
            }
        }

        return true;
    }

    public filterPartOfPrefabAssetWhenCreateComponent(uuids: string | string[]) {
        return this.filterPartOfPrefabAsset(uuids, 'it\'s not allow to add component in current context currently, you can add component in it\'s prefabAsset or \
        do it after unlink prefab from root node');
    }

    public filterPartOfPrefabAssetWhenRemoveComponent(uuids: string | string[]) {
        return this.filterPartOfPrefabAsset(uuids, 'it\'s not allow to remove component in current context currently, you can remove component in it\'s prefabAsset or \
        do it after unlink prefab from root node');
    }

    /**
     * 暴力遍历root所有属性，找到rule返回true的路径
     * 比如找Scene节点的路径，rule = (obj)=> return obj.globals
     * @param root 根节点
     * @param rule 判断函数
     * @returns
     */
    public findPathWithRule(root: Node, rule: Function) {
        const path: string[] = [];
        const cache = new Map();
        const walk = function (obj: any, prekey: string) {
            const keys = Object.keys(obj);
            keys.forEach(key => {
                if (typeof (obj[key]) === 'object' && obj[key]) {
                    // @ts-ignore
                    if (!cache.get(obj[key])) {
                        cache.set(obj[key], true);
                        if (rule(obj[key])) {
                            console.log('找到了', prekey + '|' + key);
                            path.push(prekey + '|' + key);
                        } else {
                            walk(obj[key], prekey + '|' + key);
                        }
                    }
                }

            });
        };
        walk(root, '');
        return path;
    }
}

export default new PrefabService();
