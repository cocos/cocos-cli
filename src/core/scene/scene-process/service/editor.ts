import cc from 'cc';
import { BaseService, register, Service, queryRegisteredService } from './core';
import {
    canvasRevision,
    readExpectedCanvas,
    runtimeIdOf,
    STALE_SNAPSHOT,
    STALE_SNAPSHOT_PREFIX,
    staleSnapshotError,
    type ExpectedCanvas,
    type GuardedReloadResult,
} from './core/canvas-revision';
import { InternalServiceEvents } from './core/internal-events';
import {
    IBaseIdentifier,
    ICloseOptions,
    ICreateOptions,
    IEditorEvents,
    IEditorService,
    IEditorSyncState,
    IOpenOptions,
    IReloadFromDiskOptions,
    IReloadFromDiskResult,
    IReloadOptions,
    ISaveOptions,
    ISceneReclaimBlockers,
    IUndoCheckpoint,
    ReloadResult,
    TEditorEntity,
} from '../../common';
import { PrefabEditor, SceneEditor } from './editors';
import { lightFXSceneOperation } from './baking/lightfx/scene-operation';
import { IAssetInfo, SaveAssetOptions } from '../../../assets/@types/public';
import { toolWriteOptions, type TextToolOptions } from '../../../tscene/tool-write';
import { TsceneSaveConflictError } from '../../../tscene/errors';
import { assertTextSourceFresh } from './source-digest';
import { getRootSourceDigest, isTextSceneFile } from './component/explicit-state';
import { Rpc } from '../rpc';
import { enrichMissingDependencyError } from './error-utils';
import type { IEditorSessionService, IEditorSessionSnapshot } from './core/editor-session';
import type { ITerrainService } from '../../common/terrain';
import type { ISaveAsReopenFailure, SceneRenderSnapshot, SceneRecordedChange, TSaveAsReopenErrorCode } from '../../session/protocol';
import { sceneUtils } from './scene/utils';
import { editorPrefabUtils } from './prefab/prefab-editor-utils';
import dumpUtil from './dump';
import { restoreNodeSnapshotDump, restoreComponentSnapshotDump } from './undo/commands/command-utils-shared';
import { ServiceEvents } from './core/global-events';

/** Marks no command as saved, so the canvas stays dirty. */
const UNSAVED_CHECKPOINT: IUndoCheckpoint = { commandId: null, generation: -1 };
const MAX_RECORDED_CHANGES = 1000;

function createSaveCheckpoint(): IUndoCheckpoint | undefined {
    try {
        const undo = Service.Undo;
        if (!undo) return undefined;
        if (undo.hasActiveRecording?.() || undo.isGroupActive?.()) {
            return UNSAVED_CHECKPOINT;
        }
        return undo.createCheckpoint?.();
    } catch {
        return undefined;
    }
}

interface ReloadGuard {
    generation: number;
    editRevision: number;
    stale: boolean;
    discardInitialEdits: boolean;
}

function undoHasActiveRecordingOrGroup(): boolean {
    try {
        const undo = Service.Undo;
        return Boolean(undo?.hasActiveRecording?.() || undo?.isGroupActive?.());
    } catch {
        return false;
    }
}

function matchesCanvas(service: EditorService, expected: ExpectedCanvas, uuid: string | null, generation: number): boolean {
    return expected.runtimeId === runtimeIdOf(service)
        && expected.uuid === uuid
        && expected.generation === generation
        && expected.editRevision === canvasRevision.value;
}

function readServiceFlag(read: () => unknown): boolean {
    try {
        return Boolean(read());
    } catch {
        return true;
    }
}

/** Edits that have started but not finished. A guarded save or close must not interleave with them. */
function isCanvasBusy(lockCount: number): boolean {
    return canvasRevision.busy
        || lockCount > 0
        || canvasRevision.swapGate() !== undefined
        || undoHasActiveRecordingOrGroup();
}

/** Throws unless `expected` still names the open canvas at its current revision with no edit in progress. */
function assertExpectedCanvas(
    service: EditorService,
    expected: ExpectedCanvas | 'invalid',
    targetsCurrent: boolean,
    busy: boolean,
    action: string,
): void {
    const session = service.getEditorSession();
    if (expected === 'invalid' || !targetsCurrent || busy || !matchesCanvas(service, expected, session.uuid, session.generation)) {
        throw staleSnapshotError(`canvas changed before ${action}`);
    }
}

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
    private lifecycleOperations = 0;
    private editorSessionGeneration = 0;
    private implicitSaveCheckConflict = false;
    /** @internal */
    private readonly knownTextDependencyPaths = new Map<string, string>();

    setImplicitSaveCheckConflict(on: boolean): void {
        if (this.implicitSaveCheckConflict !== on) {
            this.implicitSaveCheckConflict = on;
            canvasRevision.bump();
        }
    }

    get checksImplicitSaves(): boolean {
        return this.implicitSaveCheckConflict;
    }

    get editsTextDocument(): boolean {
        const editor = this.currentEditorUuid && this.editorMap.get(this.currentEditorUuid);
        return !!editor && editor.isTextDocument;
    }

    private _isCanvasPristine(): boolean {
        try {
            const undo = Service.Undo;
            const terrain = queryRegisteredService<ITerrainService>('Terrain');
            return !undo.isDirty() && !undo.hasActiveRecording() && !undo.isGroupActive()
                && (!terrain || terrain.isTerrainChange === false);
        } catch {
            return false;
        }
    }

    private async saveBeforeClose(expected?: ExpectedCanvas | 'invalid'): Promise<void> {
        if (!this._isCanvasPristine()) {
            await this.saveUnlocked(expected === undefined ? {} : { expectedCanvas: expected } as ISaveOptions);
            if (!this._isCanvasPristine()) {
                throw Object.assign(new Error('保存期间画布发生变化，无法关闭'), { code: 'DIRTY' });
            }
        }
    }

    private closeProtected(editor: SceneEditor | PrefabEditor, requireClean: boolean): Promise<boolean> {
        // Importing the next document can yield to more edits, even after a successful save.
        if (requireClean && !this._isCanvasPristine()) {
            throw Object.assign(new Error('切换期间画布发生变化，无法关闭'), { code: 'DIRTY' });
        }
        this.invalidateEditorSession();
        return editor.close({ save: false });
    }

    public async lock() {
        const gate = canvasRevision.swapGate();
        if (gate) await gate;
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

    private isModeOrBakeBusy(): boolean {
        return readServiceFlag(() => lightFXSceneOperation.isActive)
            || readServiceFlag(() => queryRegisteredService<{ hasSession: boolean }>('Animation')?.hasSession)
            || readServiceFlag(() => queryRegisteredService<{ isBaking: boolean }>('ReflectionProbe')?.isBaking);
    }

    private isCommitBusy(): boolean {
        return isCanvasBusy(this.lockCount) || this.isModeOrBakeBusy();
    }

    // Lifecycle and reload flags block outside observers, never the operation that owns them.
    private isSyncBusy(): boolean {
        return this.isCommitBusy() || this.lifecycleOperations > 0 || this._isReloading
            || !!this.reloadPromise || !!this.needReloadAgain
            || readServiceFlag(() => queryRegisteredService<{ reloadPending: boolean }>('Prefab')?.reloadPending);
    }

    /** Capture digests from loaded objects. Only paths are resolved through AssetDB's in-memory map. */
    async querySyncState(): Promise<IEditorSyncState> {
        const session = this.getEditorSession();
        const root = this.getRootNode();
        const snapshot = {
            ...session,
            runtimeId: runtimeIdOf(this),
            editRevision: canvasRevision.value,
            busy: this.isSyncBusy(),
            dirty: !!root && !this._isCanvasPristine(),
            implicitSaveCheckConflict: this.implicitSaveCheckConflict,
            inPreview: this.isRuntimeSceneAdopted,
            sourceDigest: getRootSourceDigest(root),
        };
        if (!session.uuid || !root) return { ...snapshot, path: null, dependencies: [] };
        const loaded = this.loadedPrefabs(root);
        const rpc = Rpc.getInstance();
        const paths = await Promise.all([session.uuid, ...loaded.keys()].map(uuid => rpc.request('assetManager', 'queryPath', [uuid])));
        // The fields above were read before the await; an edit, save, or swap since then makes them inconsistent.
        const dirtyNow = !!root && !this._isCanvasPristine();
        const digestNow = getRootSourceDigest(root);
        snapshot.busy = snapshot.busy || this.isSyncBusy()
            || dirtyNow !== snapshot.dirty
            || digestNow !== snapshot.sourceDigest;
        if (canvasRevision.value !== snapshot.editRevision
            || this.editorSessionGeneration !== session.generation
            || this.currentEditorUuid !== session.uuid) {
            snapshot.busy = true;
        }
        const dependencies: IEditorSyncState['dependencies'] = [];
        let idx = 1;
        for (const [uuid, sourceDigest] of loaded) {
            const resolvedPath = paths[idx++] || '';
            if (resolvedPath) {
                if (/\.tprefab$/i.test(resolvedPath)) {
                    if (!snapshot.busy) this.knownTextDependencyPaths.set(uuid, resolvedPath);
                    dependencies.push({ uuid, sourceDigest, path: resolvedPath });
                } else if (!snapshot.busy) {
                    this.knownTextDependencyPaths.delete(uuid);
                }
            } else {
                const knownPath = this.knownTextDependencyPaths.get(uuid);
                if (knownPath !== undefined || sourceDigest !== undefined) {
                    dependencies.push({ uuid, sourceDigest, path: knownPath ?? '', missing: true });
                }
            }
        }
        return { ...snapshot, path: paths[0] || null, dependencies };
    }

    private loadedPrefabs(root: cc.Node | null): Map<string, string | undefined> {
        const result = new Map<string, string | undefined>();
        const visit = (node: cc.Node) => {
            const info = node['_prefab'];
            const asset = info?.instance && info.asset;
            const uuid = asset?._uuid;
            if (uuid && uuid !== this.currentEditorUuid && !uuid.includes('@')) {
                result.set(uuid, getRootSourceDigest(asset.data));
            }
            for (const child of node.children ?? []) visit(child);
        };
        if (root) visit(root);
        return result;
    }

    public isCurrentEditorSession(session: IEditorSessionSnapshot): boolean {
        return session.generation === this.editorSessionGeneration
            && session.uuid === this.currentEditorUuid
            && this.isOpen;
    }

    public runForSession<T>(session: IEditorSessionSnapshot, operation: (save: (options?: TextToolOptions) => Promise<unknown>) => Promise<T>): Promise<T> {
        return this.runLifecycle(async () => {
            const assertCurrent = () => {
                if (!session.uuid || !this.isCurrentEditorSession(session)) {
                    throw new Error('The source scene session changed before its result could be applied.');
                }
            };
            assertCurrent();
            return operation(async options => {
                assertCurrent();
                // Already inside the lifecycle queue. Re-entering save() would deadlock.
                return this.saveUnlocked({ urlOrUUID: session.uuid!, ...options });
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

    /** What saving the open scene or prefab would send now. Only the host's text scene sessions read it. */
    private flushPendingOverrides(): void {
        queryRegisteredService<{ flushPendingOverrides?(): void }>('Prefab')?.flushPendingOverrides?.();
    }

    async querySaveData(): Promise<string> {
        const editor = this.currentEditorUuid && this.editorMap.get(this.currentEditorUuid);
        this.flushPendingOverrides();
        if (editor instanceof SceneEditor || editor instanceof PrefabEditor) return editor.serializeCurrent();
        throw new Error('No scene or prefab is currently open.');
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
        const gate = canvasRevision.swapGate();
        if (gate) await gate;
        const endWrite = canvasRevision.beginWrite();
        try {
            if (!Array.isArray(changes) || !changes.length || changes.length > MAX_RECORDED_CHANGES) throw new Error('Invalid recorded change set');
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
        } finally {
            endWrite();
        }
    }

    /**
     * Host-only (IEditorHostService): what stopping this worker now would lose. A state that cannot be
     * read counts as a blocker.
     */
    async queryReclaimBlockers(): Promise<ISceneReclaimBlockers> {
        const inPreview = this.isRuntimeSceneAdopted;
        return {
            dirty: this.isOpen ? !this._isCanvasPristine() : false,
            history: readServiceFlag(() => Service.Undo.canUndo() || Service.Undo.canRedo()),
            busy: this.lifecycleOperations > 0 || this._isReloading || this.lockCount > 0
                || canvasRevision.busy || canvasRevision.swapGate() !== undefined
                || !!this.reloadPromise || !!this.needReloadAgain
                || readServiceFlag(() => queryRegisteredService<{ reloadPending: boolean }>('Prefab')?.reloadPending),
            inPreview,
            particlesPlaying: readServiceFlag(() => queryRegisteredService<{ isPlaying: boolean }>('Particle')?.isPlaying),
            animationSession: readServiceFlag(() => queryRegisteredService<{ hasSession: boolean }>('Animation')?.hasSession),
            bakeRunning: lightFXSceneOperation.isActive
                || readServiceFlag(() => queryRegisteredService<{ isBaking: boolean }>('ReflectionProbe')?.isBaking),
            // A preview runtime scene is not an asset the next worker could open.
            current: this.isOpen && !inPreview ? this.currentEditorUuid : null,
            generation: this.editorSessionGeneration,
        };
    }

    /** Host-only (IEditorHostService): a replacement worker continues the previous worker's generations. */
    seedSessionGeneration(generation: number): void {
        if (Number.isSafeInteger(generation) && generation > this.editorSessionGeneration) {
            this.editorSessionGeneration = generation;
        }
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
        this.knownTextDependencyPaths.clear();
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

    private async openUnlocked(params: IOpenOptions, guardReopen?: (target: IAssetInfo) => Promise<void>): Promise<TEditorEntity> {
        const { urlOrUUID } = params;

        let assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [urlOrUUID]);
        if (!assetInfo) {
            throw new Error(`通过 ${urlOrUUID} 无法打开，查询不到该资源信息`);
        }

        // Both format and existence checks run on the host before disposing the old canvas.
        await Rpc.getInstance().request('textAssetHost', 'assertSceneOpenTarget', [assetInfo.uuid, this.implicitSaveCheckConflict]);
        const currentEditorUuid = this.currentEditorUuid;
        if (currentEditorUuid && (params as IOpenOptions & { requireEmpty?: boolean }).requireEmpty) {
            throw staleSnapshotError('a document was opened before the tool could start');
        }
        const currentEditor = currentEditorUuid ? this.editorMap.get(currentEditorUuid) : undefined;
        const protectCurrent = !this.isRuntimeSceneAdopted && this.implicitSaveCheckConflict && params.saveCurrent !== false;
        if (currentEditor && protectCurrent) {
            if (assetInfo.uuid === currentEditorUuid) {
                const result = await this.reloadFromDiskUnlocked({ expectedUuid: currentEditorUuid });
                if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
                const entity = await this.queryCurrent();
                if (!entity) throw new Error('重载后没有打开的画布');
                return entity;
            }
            await this.saveBeforeClose();
        }
        // Prepare paths separately: a failed open must leave the current canvas's cache intact.
        const openingPaths = new Map<string, string>();
        if (this.implicitSaveCheckConflict && !assetInfo.uuid.includes('@') && isTextSceneFile(assetInfo.file || assetInfo.url)) {
            const target = assetInfo;
            // Asset change events may have arrived with no active canvas. Import before detaching the old one.
            assetInfo = await this.withDiskReload(async () => {
                const root = await this.refreshImported(target.uuid, target.file);
                return this.refreshTextClosure(root, openingPaths);
            });
        }
        // Run after all asynchronous target preparation, immediately before detaching the source.
        if (guardReopen) await guardReopen(assetInfo);
        if (currentEditorUuid) {
            if (currentEditor) {
                if (this.isRuntimeSceneAdopted) {
                    this.invalidateEditorSession();
                    await currentEditor.close({ save: false });
                    this.isRuntimeSceneAdopted = false;
                } else if (protectCurrent || guardReopen) {
                    await this.closeProtected(currentEditor, protectCurrent);
                } else {
                    this.invalidateEditorSession();
                    const currentAssetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [currentEditorUuid]);
                    const shouldSave = params.saveCurrent !== false && Boolean(currentAssetInfo);
                    await currentEditor.close({ save: shouldSave });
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

        this.knownTextDependencyPaths.clear();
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
            for (const [id, file] of openingPaths) this.knownTextDependencyPaths.set(id, file);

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
            const expected = readExpectedCanvas(params);
            if (!urlOrUUID || !currentEditorUuid) {
                if (expected !== undefined) {
                    throw staleSnapshotError('canvas changed before close');
                }
                return true;
            }

            const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [urlOrUUID]);
            const editor = assetInfo
                ? this.editorMap.get(assetInfo.uuid)
                : ((this.isRuntimeSceneAdopted || this.implicitSaveCheckConflict) && urlOrUUID === currentEditorUuid)
                    || (params.allowDeletedSourceFallback && params.expectedCurrentUuid === currentEditorUuid)
                    ? this.editorMap.get(currentEditorUuid)
                    : undefined;
            if (expected !== undefined) {
                // A guarded close must close the canvas the caller observed, not report success for another asset.
                const targetsCurrent = !!editor && editor === this.editorMap.get(currentEditorUuid);
                assertExpectedCanvas(this, expected, targetsCurrent, this.isCommitBusy(), 'close');
            }
            if (!editor) {
                if (!assetInfo) {
                    throw new Error(`通过 ${urlOrUUID} 请求资源失败`);
                }
                return true;
            }

            let result: boolean;
            const shouldSave = !this.isRuntimeSceneAdopted && params.save !== false;
            if (this.implicitSaveCheckConflict) {
                if (shouldSave) await this.saveBeforeClose(expected);
                result = await this.closeProtected(editor, shouldSave);
            } else {
                if (shouldSave) {
                    await this.saveTerrainAssets();
                    if (expected !== undefined) {
                        assertExpectedCanvas(this, expected, true, this.isCommitBusy(), 'close (terrain assets may have been saved)');
                    }
                }
                this.invalidateEditorSession();
                result = await editor.close({ save: shouldSave });
            }

            if (editor === this.editorMap.get(currentEditorUuid)) {
                this.knownTextDependencyPaths.clear();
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
            if (this.isRuntimeSceneAdopted) {
                throw Object.assign(new Error('预览运行期间不支持保存场景，请退出预览后再保存'), { code: 'RUNTIME_SCENE' });
            }
            this.flushPendingOverrides();
            const expected = readExpectedCanvas(params);
            const auth = toolWriteOptions(params).textToolWrite;
            const checkConflict = params.checkConflict ?? this.implicitSaveCheckConflict;
            const strict = (this.implicitSaveCheckConflict && checkConflict) || params.expectedDigest !== undefined;
            const { assetInfo, currentEditorUuid, editor } = await this.resolveSaveTarget(urlOrUUID, strict);
            const assertExpected = (action: string) => {
                // A bake can own the editor's busy flag. It still has to own the very same canvas.
                if (auth && (auth.uuid !== currentEditorUuid || auth.uuid !== assetInfo.uuid
                    || auth.runtimeId !== runtimeIdOf(this) || auth.generation !== this.editorSessionGeneration
                    || this.currentEditorUuid !== currentEditorUuid || !isTextSceneFile(assetInfo.file || assetInfo.url))) {
                    throw staleSnapshotError('the text tool lost its canvas before save');
                }
                if (expected !== undefined) {
                    assertExpectedCanvas(this, expected, assetInfo.uuid === currentEditorUuid, this.isCommitBusy(), action);
                }
            };
            assertExpected('save');
            let options: SaveAssetOptions | undefined = params.checkConflict ? { checkConflict: true } : undefined;
            if (params.expectedDigest !== undefined && !isTextSceneFile(assetInfo.file || assetInfo.url)) {
                if (params.checkConflict === false) throw new Error('expectedDigest cannot be combined with checkConflict: false');
                throw new Error('expectedDigest is only supported for text scene/prefab targets');
            }
            if (strict && isTextSceneFile(assetInfo.file || assetInfo.url)) {
                if (params.checkConflict === false) throw new Error('expectedDigest cannot be combined with checkConflict: false');
                if (assetInfo.uuid !== currentEditorUuid) {
                    const current = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [currentEditorUuid]);
                    if (!current) throw new TsceneSaveConflictError(currentEditorUuid, 'missing');
                    throw new Error('不能保存到非当前资源，请使用另存为');
                }
                const expectedDigest = await assertTextSourceFresh(assetInfo, params.expectedDigest ?? getRootSourceDigest(editor.getRootNode()));
                options = { checkConflict: true, expectedDigest };
                assertExpected('save');
            }
            if (auth) options = { ...options, ...toolWriteOptions(params) };
            // Taken before the terrain write, so edits made while it is pending stay unsaved.
            const checkpoint = createSaveCheckpoint();
            await this.saveTerrainAssets();
            assertExpected('save (terrain assets may have been saved)');
            const result = assetInfo.uuid === currentEditorUuid
                ? await editor.save(options)
                : await this.recoverDeletedSourceTo(assetInfo, currentEditorUuid, editor);
            this.assertSavedTarget(result, assetInfo);

            if (assetInfo.uuid === currentEditorUuid) this._markUndoSaved(checkpoint);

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

        const expected: ExpectedCanvas = {
            uuid: currentEditorUuid, generation: this.editorSessionGeneration,
            runtimeId: runtimeIdOf(this), editRevision: canvasRevision.value,
        };
        const assertSource = () => {
            const current = this.currentEditorUuid === currentEditorUuid && this.editorMap.get(currentEditorUuid) === editor;
            assertExpectedCanvas(this, expected, current, this.isCommitBusy(), 'save');
        };
        const result = await editor.saveAs(assetInfo);
        this.assertSavedTarget(result, assetInfo);
        await this.reopenWrittenTarget(result, isTextSceneFile(result.file || result.url), currentEditorUuid, editor, assertSource);
        return result;
    }

    /** @internal */
    private saveAsReopenError(
        error: unknown, result: IAssetInfo, source: string, original: SceneEditor | PrefabEditor | undefined,
    ): Error {
        const sourceBound = Boolean(source && original && this.currentEditorUuid === source
            && this.editorMap.get(source) === original && original.getRootNode() !== null);
        const code: TSaveAsReopenErrorCode = sourceBound ? 'SAVE_AS_REOPEN_REFUSED' : 'SAVE_AS_REOPEN_FAILED';
        const status = sourceBound ? 'reopen refused' : 'reopen failed';
        const raw = error as { code?: unknown; errorCode?: unknown } | null;
        const causeCode = typeof raw?.code === 'string' && raw.code ? raw.code
            : typeof raw?.errorCode === 'string' && raw.errorCode ? raw.errorCode : undefined;
        const details: ISaveAsReopenFailure = {
            code, targetUuid: result.uuid, targetUrl: result.url, sourceUuid: source, sourceBound,
            ...(causeCode ? { causeCode } : {}),
        };
        const message = `${result.url} was written but ${status}: ${error instanceof Error ? error.message : String(error)}`;
        return Object.assign(new Error(message, { cause: error }), { code, errorDetails: details });
    }

    /** @internal */
    private async reopenWrittenTarget(
        result: IAssetInfo, text: boolean, source: string, original: SceneEditor | PrefabEditor | undefined, assertSource: () => void,
    ): Promise<void> {
        let releaseSwap: (() => void) | undefined;
        try {
            assertSource();
            await this.openUnlocked({ urlOrUUID: result.uuid, saveCurrent: false }, async target => {
                this.assertSavedTarget(target, result);
                if (text && result.sourceDigest) {
                    await assertTextSourceFresh(result, result.sourceDigest);
                }
                // Import and digest checks can both yield to new edits.
                assertSource();
                releaseSwap = canvasRevision.holdSwap();
            });
        } catch (error) {
            throw this.saveAsReopenError(error, result, source, original);
        } finally {
            releaseSwap?.();
        }
    }

    private async saveAsUnlocked(params: ISaveOptions): Promise<IAssetInfo> {
        const urlOrUUID = params.urlOrUUID;
        if (!urlOrUUID) {
            throw new Error('另存为需要指定目标资源');
        }
        try {
            if (this.isRuntimeSceneAdopted) {
                throw Object.assign(new Error('预览运行期间不支持保存场景，请退出预览后再保存'), { code: 'RUNTIME_SCENE' });
            }
            const source = this.currentEditorUuid;
            const reopen = params.reopen === true;
            const expected = readExpectedCanvas(params) ?? (reopen && source ? {
                uuid: source, generation: this.editorSessionGeneration,
                runtimeId: runtimeIdOf(this), editRevision: canvasRevision.value,
            } : undefined);
            const original = source ? this.editorMap.get(source) : undefined;
            const assertSource = () => {
                if (expected === undefined) return;
                const current = !!source && !!original && this.currentEditorUuid === source && this.editorMap.get(source) === original;
                assertExpectedCanvas(this, expected, current, this.isCommitBusy(), 'saveAs');
            };
            assertSource();
            const strict = (this.implicitSaveCheckConflict && params.checkConflict !== false) || params.expectedDigest !== undefined;
            const { assetInfo, editor, currentEditorUuid } = await this.resolveSaveTarget(urlOrUUID, strict);
            assertSource();
            const text = isTextSceneFile(assetInfo.file || assetInfo.url);
            if (assetInfo.uuid === currentEditorUuid && (expected || (strict && text))) {
                return this.saveUnlocked(params);
            }
            let options: SaveAssetOptions | undefined;
            if (assetInfo.uuid !== currentEditorUuid && params.expectedDigest !== undefined) {
                if (params.checkConflict === false) throw new Error('expectedDigest cannot be combined with checkConflict: false');
                if (!text) throw new Error('expectedDigest is only supported for text scene/prefab targets');
                const expectedDigest = await assertTextSourceFresh(assetInfo, params.expectedDigest);
                assertSource();
                options = { checkConflict: true, expectedDigest };
            }
            if (reopen) {
                await this.saveTerrainAssets();
                assertSource();
            }
            const result = options ? await editor.saveAs(assetInfo, options) : await editor.saveAs(assetInfo);
            this.assertSavedTarget(result, assetInfo);
            if (reopen) {
                await this.reopenWrittenTarget(result, text, source!, original, assertSource);
            }
            console.log(`另存为 ${assetInfo.url}`);
            return result;
        } catch (error) {
            console.error(`另存为失败: [${urlOrUUID}]`, error);
            throw error;
        }
    }

    private async resolveSaveTarget(urlOrUUID: string | null | undefined, strict = false): Promise<{ assetInfo: IAssetInfo; currentEditorUuid: string; editor: SceneEditor | PrefabEditor }> {
        const currentEditorUuid = this.currentEditorUuid;
        if (!urlOrUUID || !currentEditorUuid) {
            throw new Error('当前没有打开任何编辑器');
        }

        const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [urlOrUUID]);
        if (!assetInfo) {
            if (strict) throw new TsceneSaveConflictError(urlOrUUID, 'missing');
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
        const expected = readExpectedCanvas(params);
        if (expected !== undefined && (expected === 'invalid' || !matchesCanvas(this, expected, currentEditorUuid, this.editorSessionGeneration))) {
            const stale: GuardedReloadResult = {
                ok: false,
                code: 'DIRTY',
                reason: STALE_SNAPSHOT,
                uuid: currentEditorUuid,
                message: `${STALE_SNAPSHOT_PREFIX}canvas changed before reload`,
            };
            return stale;
        }
        const protectedReload = this.implicitSaveCheckConflict;
        const guarded = protectedReload || expected !== undefined;
        const dirtyAtEntry = guarded ? !this._isCanvasPristine() : this._isUndoDirty();
        if (!params?.discardDirty && dirtyAtEntry) {
            return {
                ok: false,
                code: 'DIRTY',
                uuid: currentEditorUuid,
                message: '当前画布存在未保存修改，请先保存或显式传入 discardDirty: true',
            };
        }

        // An explicit snapshot pins the undo cursor even when the caller discards entry-time edits.
        const checkpoint = guarded && (!params?.discardDirty || expected !== undefined) ? Service.Undo.createCheckpoint() : undefined;
        const guard: ReloadGuard | undefined = guarded
            ? {
                generation: this.editorSessionGeneration,
                editRevision: expected !== undefined ? expected.editRevision : canvasRevision.value,
                stale: expected !== undefined,
                discardInitialEdits: !!params?.discardDirty && dirtyAtEntry,
            }
            : undefined;
        const load = () => this.reloadCandidate(editor, currentEditorUuid, protectedReload, checkpoint, guard);
        return protectedReload ? this.withDiskReload(load) : load();
    }

    private async withDiskReload<T>(load: () => Promise<T>): Promise<T> {
        const prefab = queryRegisteredService<{ setDiskReloadActive(active: boolean): void }>('Prefab');
        prefab?.setDiskReloadActive?.(true);
        try {
            return await load();
        } finally {
            prefab?.setDiskReloadActive?.(false);
        }
    }

    private async refreshImported(uuid: string, file: string, only = true): Promise<IAssetInfo> {
        const rpc = Rpc.getInstance();
        // refreshAsset also sweeps the parent directory and can race an unrelated prefab import.
        await rpc.request('assetManager', only ? 'refreshAssetOnly' : 'refreshAsset', [file || uuid]);
        if (only) await rpc.request('textAssetHost', 'waitForTextAssetImport', [uuid]);
        const info = await rpc.request('assetManager', 'queryAssetInfo', [uuid]);
        if (!only && !info) throw Object.assign(new Error('查询不到该资源信息 ' + uuid), { code: 'ASSET_NOT_FOUND' });
        if (!info?.imported || info.invalid) throw new Error('磁盘资源导入失败: ' + (info?.url || file || uuid));
        return info;
    }

    private async refreshTextClosure(root: IAssetInfo, openingPaths?: Map<string, string>): Promise<IAssetInfo> {
        const rpc = Rpc.getInstance();
        const loaded = this.loadedPrefabs(openingPaths ? null : this.getRootNode());
        const knownPaths = openingPaths ?? this.knownTextDependencyPaths;
        const evict = new Set<string>();
        const allDepUuids = new Set<string>();
        const refreshedDigests = new Map<string, string>();
        const MAX_CLOSURE_PASSES = 4;
        for (let pass = 0; pass < MAX_CLOSURE_PASSES; pass++) {
            // Always use the refreshed root's facts. Old dependencies may have been removed or replaced.
            const dependencies = await rpc.request('textAssetHost', 'queryTextPrefabDependencies', [root.uuid]);
            let refreshed = false;
            for (const dep of dependencies) {
                if (dep.file && /\.tprefab$/i.test(dep.file)) knownPaths.set(dep.uuid, dep.file);
                allDepUuids.add(dep.uuid);
                const cached = cc.assetManager.assets.get(dep.uuid) as cc.Prefab | undefined;
                const staleCache = cached && getRootSourceDigest(cached.data) !== dep.digest;
                const alreadyRefreshedAtDigest = refreshedDigests.get(dep.uuid) === dep.digest;
                if (!alreadyRefreshedAtDigest && (dep.importedDigest !== dep.digest || (loaded.has(dep.uuid) && loaded.get(dep.uuid) !== dep.digest))) {
                    await this.refreshImported(dep.uuid, dep.file);
                    refreshedDigests.set(dep.uuid, dep.digest);
                    refreshed = true;
                    evict.add(dep.uuid);
                } else if (staleCache || (openingPaths && cached)) {
                    // On open even a current parent may retain a stale nested prefab instance.
                    evict.add(dep.uuid);
                }
            }
            if (!refreshed) break;
            root = await this.refreshImported(root.uuid, root.file);
        }
        // Detach from the lookup cache without destroying assets still referenced by the old canvas.
        if (!evict.size) return root;
        for (const uuid of allDepUuids) {
            const dependsOnEvicted = cc.assetManager.dependUtil?.getDepsRecursively(uuid).some(id => evict.has(id));
            if (evict.has(uuid) || dependsOnEvicted) {
                if (refreshedDigests.size > 0 && !refreshedDigests.has(uuid)) {
                    await rpc.request('textAssetHost', 'waitForTextAssetImport', [uuid]);
                    const info = await rpc.request('assetManager', 'queryAssetInfo', [uuid]);
                    if (!info?.imported || info.invalid) {
                        throw new Error('磁盘资源导入失败: ' + (info?.url || uuid));
                    }
                }
                cc.assetManager.assets.remove(uuid);
            }
        }
        return root;
    }

    private async reloadCandidate(
        editor: SceneEditor | PrefabEditor,
        currentEditorUuid: string,
        protectedReload: boolean,
        checkpoint?: IUndoCheckpoint,
        guard?: ReloadGuard,
    ): Promise<IReloadFromDiskResult> {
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

        let refreshedInfo: IAssetInfo;
        try {
            refreshedInfo = await this.refreshImported(currentEditorUuid, assetInfo.file, protectedReload && isTextSceneFile(assetInfo.file || assetInfo.url));
            if (protectedReload && isTextSceneFile(refreshedInfo.file || refreshedInfo.url)) {
                refreshedInfo = await this.refreshTextClosure(refreshedInfo);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if ((error as { code?: string })?.code === 'ASSET_NOT_FOUND') {
                return { ok: false, code: 'ASSET_NOT_FOUND', uuid: currentEditorUuid, url: assetInfo.url, message };
            }
            return {
                ok: false,
                code: 'IMPORT_FAILED',
                uuid: currentEditorUuid,
                url: assetInfo.url,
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

        let committed: { entity: TEditorEntity; sourceDigest?: string };
        let editedDuringSwap = false;
        let releaseSwap: (() => void) | undefined;
        if (guard) {
            if (this.lockPromise) {
                await this.waitLocks();
            }
            const rejectDirty = (detail: string): GuardedReloadResult => ({
                ok: false,
                code: 'DIRTY',
                ...(guard.stale ? { reason: STALE_SNAPSHOT } : {}),
                uuid: currentEditorUuid,
                message: guard.stale ? `${STALE_SNAPSHOT_PREFIX}${detail}` : detail,
            });
            if (this.lockCount !== 0) {
                return rejectDirty('提交重载前画布仍被锁定');
            }
            if (canvasRevision.value !== guard.editRevision) {
                return rejectDirty('重载期间画布发生变化');
            }
            // An undo recording is not checked here: the pristine check covers it, and `discardDirty` overrides it.
            if (canvasRevision.busy) {
                return rejectDirty('提交重载前画布仍有进行中的编辑');
            }
            if (this.currentEditorUuid !== currentEditorUuid || this.editorSessionGeneration !== guard.generation) {
                return rejectDirty('提交重载前编辑会话已变化');
            }
            if (checkpoint) {
                const current = Service.Undo.createCheckpoint();
                if ((!guard.discardInitialEdits && !this._isCanvasPristine())
                    || current.generation !== checkpoint.generation || current.commandId !== checkpoint.commandId) {
                    return rejectDirty('重载期间画布发生变化');
                }
            }
            if (this.isModeOrBakeBusy()) {
                return rejectDirty('An animation or bake session is active');
            }
            releaseSwap = canvasRevision.holdSwap();
        }

        try {
            this.emitInternal(InternalServiceEvents.EditorReloadClose);
            // Previews end on close; only edits after this point count as made during the swap.
            const baseline = canvasRevision.value;
            try {
                committed = await editor.commitReloadFromDisk(prepared, refreshedInfo, !protectedReload);
                editedDuringSwap = guard !== undefined && canvasRevision.value !== baseline;
            } catch (error) {
                let rolledBack = false;
                try {
                    await editor.rollbackReloadFromDisk(prepared);
                    rolledBack = true;
                } catch (rollbackError) {
                    console.error('[reloadFromDisk] rollback failed:', rollbackError);
                }
                const message = error instanceof Error ? error.message : String(error);
                const failed: GuardedReloadResult = {
                    ok: false,
                    code: 'LOAD_FAILED',
                    uuid: currentEditorUuid,
                    url: refreshedInfo.url,
                    message,
                    diagnostics: [{ severity: 'error', code: 'LOAD_FAILED', message }],
                    rolledBack,
                    ...(guard && canvasRevision.value !== baseline ? { editedDuringSwap: true } : {}),
                };
                return failed;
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
            this._markUndoSaved(editedDuringSwap ? UNSAVED_CHECKPOINT : undefined);
        } finally {
            releaseSwap?.();
        }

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
        const reloaded: GuardedReloadResult = {
            ok: true,
            code: 'OK',
            uuid: currentEditorUuid,
            url: refreshedInfo.url,
            sourceDigest: committed.sourceDigest,
            restoredSelection,
            ...(editedDuringSwap ? { editedDuringSwap: true } : {}),
        };
        return reloaded;
    }

    public async reloadForSession(params: IReloadOptions, session: IEditorSessionSnapshot): Promise<ReloadResult> {
        const revAtCall = canvasRevision.value;
        return this.runLifecycle(async () => {
            if (!this.isCurrentEditorSession(session)) {
                return ReloadResult.EDITOR_NOT_FOUND;
            }
            const preserve = params.preserveUndoHistory
                || this.implicitSaveCheckConflict
                || !this._isCanvasPristine()
                || canvasRevision.value !== revAtCall;
            return this.reloadUnlocked(preserve ? { ...params, preserveUndoHistory: true } : params);
        });
    }

    private async reloadUnlocked(params: IReloadOptions): Promise<ReloadResult> {
        if (this._isReloading) {
            const preserve = this.needReloadAgain?.preserveUndoHistory || params.preserveUndoHistory;
            this.needReloadAgain = preserve ? { ...params, preserveUndoHistory: true } : params;
            return ReloadResult.QUEUED;
        }
        this._isReloading = true;
        const revBeforeQuery = canvasRevision.value;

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
                // beginWrite and both reload events advance our own revision. Only count intervening edits.
                let editedAsync = canvasRevision.value !== revBeforeQuery;
                const endWrite = canvasRevision.beginWrite();
                let expectedRev = canvasRevision.value;
                try {
                    let currentParams: IReloadOptions | null = params;
                    while (currentParams) {
                        await this.waitLocks();
                        if (canvasRevision.value !== expectedRev) editedAsync = true;
                        // 重载不是对外的编辑器关闭/打开；这里只复用内部内容卸载/挂载边界。
                        this.emitInternal(InternalServiceEvents.EditorReloadClose);
                        canvasRevision.bump();
                        const revAfterCloseBump = canvasRevision.value;
                        try {
                            await editor.reload();
                            if (canvasRevision.value !== revAfterCloseBump) editedAsync = true;
                        } finally {
                            canvasRevision.bump();
                            expectedRev = canvasRevision.value;
                            this.emitInternal(InternalServiceEvents.EditorReloadOpen);
                        }

                        const shouldPreserve = currentParams.preserveUndoHistory
                            || this.needReloadAgain?.preserveUndoHistory
                            || (this.implicitSaveCheckConflict && !this._isCanvasPristine())
                            || editedAsync
                            || undoHasActiveRecordingOrGroup();
                        if (!shouldPreserve) {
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
                    endWrite();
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
        this.lifecycleOperations++;
        try {
            await previous;
            return await operation();
        } finally {
            this.lifecycleOperations--;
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
        Service.Script.suspend(Promise.resolve(this.reload(this.implicitSaveCheckConflict ? { preserveUndoHistory: true } : {})));
    }

    private _clearUndoHistory(): void {
        try {
            Service.Undo?.clearHistory();
        } catch (_e) {
            // UndoService may not be registered during early editor setup.
        }
    }

    private _markUndoSaved(checkpoint?: IUndoCheckpoint): void {
        try {
            Service.Undo?.markSaved(checkpoint);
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
