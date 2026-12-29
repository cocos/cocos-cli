import { CCEModuleMap } from '../engine/@types/config';
import { IPluginScriptInfo, SharedSettings } from './interface';
import { PackerDriver } from './packer-driver';
import { Executor } from '@cocos/lib-programming/dist/executor';
import { QuickPackLoaderContext } from '@cocos/creator-programming-quick-pack/lib/loader';
import { CustomEvent, EventType, eventEmitter } from './event-emitter';
import { AssetChangeInfo, DBChangeType } from './packer-driver/asset-db-interop';
import { v4 as uuid } from 'node-uuid';
import { DBInfo } from './@types/config-export';

export const title = 'i18n:builder.tasks.load_script';

let executor: Executor | null = null;

import { GlobalEnv } from '../base/global-env';
import { isPerfSwitchEnabled } from '../base/perf-switches';

const globalEnv = new GlobalEnv();

class ScriptManager {

    on(type: EventType, listener: (arg: any) => void): CustomEvent { return eventEmitter.on(type, listener); }
    off(type: EventType, listener: (arg: any) => void): CustomEvent { return eventEmitter.off(type, listener); }
    once(type: EventType, listener: (arg: any) => void): CustomEvent { return eventEmitter.once(type, listener); }

    private _initialized = false;
    private _pendingCompileTimer: NodeJS.Timeout | null = null;
    private _pendingCompileTaskId: string | null = null;
    private _projectPath: string = '';
    private _scriptRevision = 0;
    private _loadedScripts: { revision: number; promise: Promise<void> } | undefined;

    constructor() {
        eventEmitter.on('pack-build-end', (target: string) => {
            if (target === 'editor') {
                ++this._scriptRevision;
            }
        });
    }

    /**
     * 初始化Scripting模块
     * @param projectPath 项目路径
     * @param enginePath 引擎路径
     * @param features 引擎功能特性列表
     */
    async initialize(projectPath: string, enginePath: string, features: string[]): Promise<void> {
        if (this._initialized) {
            return;
        }
        this._projectPath = projectPath;
        const packerDriver = await PackerDriver.create(projectPath, enginePath);
        await packerDriver.init(features);
        this._initialized = true;
    }

    get projectPath() {
        return this._projectPath;
    }

    /**
     * 查询文件的依赖者（谁使用了这个文件）
     * @param path 文件路径
     * @returns 使用该文件的其他文件路径列表
     */
    async queryScriptUsers(path: string): Promise<string[]> {
        return PackerDriver.getInstance().queryScriptUsers(path);
    }

    /**
     * 查询文件的依赖（这个文件使用了哪些文件）
     * @param path 文件路径
     * @returns 该文件依赖的其他文件路径列表
     */
    async queryScriptDependencies(path: string): Promise<string[]> {
        return PackerDriver.getInstance().queryScriptDeps(path);
    }

    /**
     * 查询共享配置
     * @returns 共享配置对象
     */
    async querySharedSettings(): Promise<SharedSettings> {
        return PackerDriver.getInstance().querySharedSettings();
    }

    /**
     * 生成类型声明文件
     */
    async generateDeclarations() {
        return PackerDriver.getInstance().generateDeclarations();
    }

    /**
     * @param type 变更类型
     * @param uuid 资源UUID
     * @param assetInfo 资源信息
     * @param meta 元数据
     */
    dispatchAssetChange(assetChange: AssetChangeInfo): void {
        PackerDriver.getInstance().dispatchAssetChanges(assetChange);
    }

    /**
     * 调用方需要捕获异常，无异常则编译成功
     * 编译脚本文件
     * @param assetChanges 资源变更列表，如果未提供，则编译上一次缓存的资源变更列表
     * @param forceBuild 为 true 时忽略初始导入延迟窗口立即执行本次构建（供 earlyScriptPack 提前预构建）
     */
    async compileScripts(assetChanges?: AssetChangeInfo[], forceBuild = false): Promise<void> {
        await PackerDriver.getInstance().build(assetChanges, undefined, forceBuild);
    }

    /**
     * 初始资源库导入期间只累计脚本变更并同步语言服务缓存，推迟 QuickPack 构建，
     * 由 afterStartDB 的全量脚本同步一次性构建，避免逐脚本反复全图增量打包。
     */
    setInitialScriptBuildDeferral(enabled: boolean): void {
        const active = enabled && isPerfSwitchEnabled('scriptBuildDefer');
        PackerDriver.getInstance().setDeferBuilds(active);
    }

    startEarlyScriptPrecompile(): void {
        PackerDriver.getInstance().startEarlyScriptPrecompile();
    }

    clearEarlyScriptPrecompile(): void {
        PackerDriver.getInstance().clearEarlyScriptPrecompile();
    }

    /**
     * 
     * @param delay 延迟时间，单位为毫秒, 同一时间只能有一个延迟编译任务，如果存在则返回已有的任务ID
     * @returns 延迟编译任务的ID，如果存在则返回已有的任务ID
     */
    postCompileScripts(delay: number): string {
        // 如果已经有待执行的延迟任务，取消它
        if (this._pendingCompileTimer) {
            clearTimeout(this._pendingCompileTimer);
        }
        
        // 如果已有任务ID，继续使用它；否则生成新的
        const taskId = this._pendingCompileTaskId || uuid();
        this._pendingCompileTaskId = taskId;
        
        // 创建新的延迟任务
        this._pendingCompileTimer = setTimeout(async () => {
            if (this.isCompiling()) {
                this.postCompileScripts(delay);
                return taskId;
            }

            this._pendingCompileTimer = null;
            const currentTaskId = this._pendingCompileTaskId;
            this._pendingCompileTaskId = null;
            PackerDriver.getInstance().build(undefined, currentTaskId || undefined);
        }, delay);
        
        return taskId;
    }

    /**
     * 检查编译是否忙碌
     * @returns 是否正在编译
     */
    isCompiling(): boolean {
        return PackerDriver.getInstance().busy();
    }

    /**
     * 获取当前正在执行的编译任务ID
     * @returns 任务ID，如果没有正在执行的任务则返回null
     */
    getCurrentTaskId(): string | null {
        return PackerDriver.getInstance().getCurrentTaskId();
    }

    /**
     * 检查目标是否就绪
     * @param targetName 目标名称，如 'editor' 或 'preview'
     * @returns 是否就绪
     */
    isTargetReady(targetName: string): boolean {
        return PackerDriver.getInstance().isReady(targetName) ?? false;
    }

    /**
     * 确保当前编辑器编译产物已在本进程执行；并发调用共享加载，编译变化后重新加载。
     * @param scriptUuids 项目全部脚本的 UUID。
     * @param pluginScripts 项目插件脚本。
     * @returns 脚本执行完成；加载失败时保留原始异常并允许重试。
     */
    async ensureScriptsLoaded(scriptUuids: string[], pluginScripts: IPluginScriptInfo[] = []): Promise<void> {
        /*
        ```mermaid
        flowchart LR
            Graph[Graph query or open] --> Cache{Editor build cached?}
            Cache -->|yes| Wait[Await shared execution]
            Cache -->|no| Queue[Await previous execution]
            Queue --> Reload[Executor reloads project scripts]
            Wait --> Latest{Build changed?}
            Reload --> Latest
            Latest -->|yes| Cache
            Latest -->|no| Ready[Use registered classes]
        ```
        */
        const load = () => this.loadScript(scriptUuids, pluginScripts);
        const pending = this._loadedScripts?.revision === this._scriptRevision ? this._loadedScripts : {
            revision: this._scriptRevision,
            promise: this._loadedScripts
                ? this._loadedScripts.promise.then(load, load)
                : load(),
        };
        this._loadedScripts = pending;
        try {
            await pending.promise;
            if (pending.revision !== this._scriptRevision) {
                await this.ensureScriptsLoaded(scriptUuids, pluginScripts);
            }
        } catch (error) {
            if (this._loadedScripts === pending) {
                this._loadedScripts = undefined;
            }
            throw error;
        }
    }

    /**
     * 加载脚本并执行
     * @param scriptUuids 脚本UUID列表
     * @param pluginScripts 插件脚本信息列表
     */
    async loadScript(scriptUuids: string[], pluginScripts: IPluginScriptInfo[] = []) {
        if (!scriptUuids.length && !executor) {
            console.debug('No script need reload.');
            return;
        }
        console.debug('reload all scripts.');
        // TODO 需要支持按入参按需加载脚本
        await globalEnv.record(async () => {
            if (!executor) {
                console.log(`creating executor ...`);
                const packerDriver = PackerDriver.getInstance();
                const serializedPackLoaderContext = packerDriver.getQuickPackLoaderContext('editor')!.serialize();
                const quickPackLoaderContext = QuickPackLoaderContext.deserialize(serializedPackLoaderContext);
                const { loadDynamic } = await import('cc/preload');

                const cceModuleMap = PackerDriver.queryCCEModuleMap();
                executor = await Executor.create({
                    // @ts-ignore
                    importEngineMod: async (id) => {
                        return await loadDynamic(id) as Record<string, unknown>;
                    },
                    quickPackLoaderContext,
                    cceModuleMap,
                });
                 
                globalThis.self = window;
                executor.addPolyfillFile(require.resolve('@cocos/build-polyfills/prebuilt/editor/bundle'));
            }

            if (!executor) {
                console.error('Failed to init executor');
                return;
            }
            executor.setPluginScripts(pluginScripts || []);
            await executor.reload();
        });
    }

    /**
     * 查询CCE模块映射
     * @returns CCE模块映射对象
     */
    queryCCEModuleMap(): CCEModuleMap {
        return PackerDriver.queryCCEModuleMap();
    }

    /**
     * 获取指定目标的Loader上下文
     * @param targetName 目标名称
     * @returns 序列化后的Loader上下文
     */
    getPackerDriverLoaderContext(targetName: string) {
        return PackerDriver.getInstance().getQuickPackLoaderContext(targetName)?.serialize();
    }

    /**
     * 清除缓存并重新编译
     */
    async clearCacheAndRebuild(): Promise<void> {
        await PackerDriver.getInstance().clearCache();
    }

    /**
     * 更新数据库信息
     * @param dbInfos 数据库信息列表
     */
    async updateDatabases(dbInfo: DBInfo, dbChangeType: DBChangeType): Promise<void> {
        await PackerDriver.getInstance().updateDbInfos(dbInfo, dbChangeType);
    }

    /**
     * 关闭脚本管理器，释放资源
     */
    async close(): Promise<void> {
        if (!this._initialized) {
            return;
        }
        await PackerDriver.getInstance().shutDown();
        if (executor) {
            await (executor as any).destroy?.();
            executor = null;
        }
        this._initialized = false;
        this._loadedScripts = undefined;
        ++this._scriptRevision;
    }

}

export default new ScriptManager();

// 导出类型供外部使用
export { AssetChangeInfo, AssetChangeType } from './packer-driver/asset-db-interop';
export type { SharedSettings, IPluginScriptInfo } from './interface';
export type { CCEModuleMap } from '../engine/@types/config';
export type { EventType } from './event-emitter';
export type { TypeScriptAssetInfoCache } from './shared/cache';

export { compilationState } from './event-emitter';
