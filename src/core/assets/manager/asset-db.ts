'use strict';

import { AssetDBRegisterInfo, IAsset, IAssetDBInfo, IAssetInfo, QueryAssetsOption } from '../@types/private';
import * as assetdb from '@cocos/asset-db';
import type { IAssetFileSystemProvider } from '@cocos/asset-db';
import { AsyncLocalStorage } from 'node:async_hooks';
import EventEmitter from 'events';
import { ensureDirSync, existsSync } from 'fs-extra';
import { extname, join, relative } from 'path';
import { newConsole } from '../../base/console';
import { decidePromiseState, PROMISE_STATE } from '../utils';
import pluginManager from './plugin';
import assetHandlerManager from './asset-handler';
import { setFileSystemProvider as setCLIFileSystemProvider } from './filesystem';
import i18n from '../../base/i18n';
import Utils from '../../base/utils';
import assetConfig from '../asset-config';
import scripting from '../../scripting';
import { AssetChangeInfo, DBChangeType } from '../../scripting/packer-driver/asset-db-interop';
import { AssetActionEnum } from '@cocos/asset-db';
import {
    createTsceneStalenessCache,
    getLiveMetadata,
    invalidateLiveMetadata,
    isTsceneAssetStale,
    isTsceneSource,
} from '../asset-handler/assets/scene/tscene';
import { invalidateMetaAliasCache } from '../asset-handler/utils/resolve-asset-references';

const AssetDBPriority: Record<string, number> = {
    internal: 99,
    assets: 98,
};

interface IStartupDatabaseHandleInfo {
    name: string;
    afterPreImportResolve: Function;
    finish?: Function;
}

interface IStartupDatabaseCleanupInfo {
    name: string;
    target: string;
    stopped: boolean;
}

type RefreshState = 'free' | 'busy' | 'wait';
interface TaskContext { active: boolean }

interface IWaitingTask {
    func: Function;
    args: any[];
    resolve?: Function;
    reject?: Function;
}

interface IWaitingTaskInfo {
    func: Function;
    args: any[];
    resolves?: Function[];
    rejects?: Function[];
}

/**
 * 总管理器，管理整个资源进程的启动流程、以及一些子管理器的启动流程
 */
class AssetDBManager extends EventEmitter {
    public assetDBMap: Record<string, assetdb.AssetDB> = {};
    // 保留回滚未完成的实例与注册信息，下一次 start/stop 必须先完成清理。
    private pendingStartupCleanup = new Map<assetdb.AssetDB, IStartupDatabaseCleanupInfo>();
    public globalInternalLibrary = false;

    public setFileSystemProvider(provider: IAssetFileSystemProvider) {
        setCLIFileSystemProvider(provider);
        assetdb.setFileSystemProvider(provider);
    }

    private hasPause = false;
    private startPause = false;
    public get isPause() {
        // return this.hasPause || this.startPause;
        return false;
    }
    public ready = false;
    private waitPauseHandle?: Function;
    private waitPausePromiseTask?: Promise<boolean>;
    private state: RefreshState = 'free';
    public assetDBInfo: Record<string, IAssetDBInfo> = {};
    private waitingTaskQueue: IWaitingTaskInfo[] = [];
    private waitingRefreshAsset: string[] = [];
    // Preserve the published private member in declarations without allocating the old queue.
    private declare pendingAutoRefreshResolves: never;
    /** @internal */
    private pendingAutoRefreshWaiters: Array<{
        resolve: (value: boolean) => void;
        reject: (error: unknown) => void;
        context?: TaskContext;
    }> = [];
    private autoRefreshTimer?: NodeJS.Timeout;
    private get assetBusy() {
        return this.assetBusyTask.size > 0;
    }
    private activeTaskCount = 0;
    private exclusiveCount = 0;
    private exclusiveTail: Promise<void> = Promise.resolve();
    private idleResolvers: Array<() => void> = [];
    // Already-running operations await nested tasks (notably refreshAsset's directory refresh).
    private readonly taskContext = new AsyncLocalStorage<TaskContext>();
    private reimportCheck = false;
    private assetBusyTask = new Set();
    private pluginManager = pluginManager;
    private assetHandlerManager = assetHandlerManager;

    static useCache = false;
    static libraryRoot: string;
    static tempRoot: string;

    get free() {
        return this.ready && !this.isPause && this.state !== 'free' && !this.assetBusy;
    }

    /**
     * 初始化，需要优先调用
     * @param 资源配置信息 
     */
    async init() {
        const { assetDBList, flagReimportCheck, libraryRoot, tempRoot, restoreAssetDBFromCache } = assetConfig.data;
        if (!assetDBList.length) {
            throw new Error(i18n.t('assets.init.no_asset_db_list'));
        }
        AssetDBManager.libraryRoot = libraryRoot;
        AssetDBManager.tempRoot = tempRoot;
        AssetDBManager.useCache = restoreAssetDBFromCache;
        assetDBList.forEach((info) => {
            this.assetDBInfo[info.name] = patchAssetDBInfo(info);
        });
        // TODO 版本升级资源应该只认自身记录的版本号
        // if (AssetDBManager.useCache && Project.info.version !== Project.info.lastVersion) {
        //     AssetDBManager.useCache = false;
        //     console.log(i18n.t('assets.restoreAssetDBFromCacheInValid.upgrade'));
        // }

        if (AssetDBManager.useCache && !existsSync(AssetDBManager.libraryRoot)) {
            AssetDBManager.useCache = false;
            console.log(i18n.t('assets.restore_asset_d_b_from_cache_in_valid.no_library_path'));
        }
        await this.pluginManager.init();
        await this.assetHandlerManager.init();

        this.reimportCheck = flagReimportCheck;
    }

    /**
     * 启动数据库入口；先完成遗留回滚，失败时保留配置与待清理实例供重试。
     */
    async start() {
        newConsole.trackTimeStart('assets:start-database');
        this.ready = false;
        await this._retryStartupCleanup();
        const assetDBNames = await this._prepareStartupDatabases();
        try {
            if (AssetDBManager.useCache) {
                await this._startFromCache(assetDBNames);
            } else {
                await this._startDirectly(assetDBNames);
            }
            await afterStartDB(this.assetDBInfo);
        } catch (error) {
            await this._rollbackStartupDatabases(assetDBNames);
            throw error;
        }
        this.ready = true;
        newConsole.trackTimeEnd('asset-db:start-database', { output: true });
        // 性能测试: 资源冷导入
        newConsole.trackTimeEnd('asset-db:ready', { output: true });
        this.emit('assets:ready');
        // TODO 不是常驻模式，则无需开启，启动成功后，开始加载尚未注册的资源处理器
        // this.assetHandlerManager.activateRegisterAll();

        this.step();
        // TODO 启动成功后开始再去做一些日志缓存清理
    }

    /**
     * 停止全部数据库并清理实例监听，保留配置供下次启动重新创建。
     * 先重试遗留启动回滚；停止失败的实例保持登记，便于调用方再次停止。
     */
    async stop() {
        this.ready = false;
        await this._retryStartupCleanup();
        for (const name in this.assetDBMap) {
            const db = this.assetDBMap[name];
            if (db) {
                await db.stop();
                this.emit('db-removed', db);
                if (this.assetDBMap[name] === db) {
                    delete this.assetDBMap[name];
                    if (this.assetDBInfo[name]) {
                        this.assetDBInfo[name].state = 'none';
                    }
                }
            }
        }
    }

    /**
     * 首次启动数据库
     */
    private async _start() {
        newConsole.trackMemoryStart('assets:worker-init: preStart');
        const assetDBNames = Object.keys(this.assetDBInfo).sort((a, b) => (AssetDBPriority[b] || 0) - (AssetDBPriority[a] || 0));
        const startupDatabaseQueue: IStartupDatabaseHandleInfo[] = [];
        for (const assetDBName of assetDBNames) {
            const db = await this._createDB(this.assetDBInfo[assetDBName]);
            const waitingStartupDBInfo = await this._preStartDB(db);
            startupDatabaseQueue.push(waitingStartupDBInfo);
        }
        newConsole.trackMemoryEnd('asset-db:worker-init: preStart');

        newConsole.trackMemoryStart('assets:worker-init: startup');
        for (let i = 0; i < startupDatabaseQueue.length; i++) {
            const startupDatabase = startupDatabaseQueue[i];
            await this._startupDB(startupDatabase);
        }
        newConsole.trackMemoryEnd('asset-db:worker-init: startup');
    }

    /**
     * 创建并注册全部初始数据库，确保首个 importer 能解析跨库脚本依赖。
     * 仅准备本次新增的库；准备失败时撤销它们，保留配置供重试。
     */
    private async _prepareStartupDatabases() {
        const assetDBNames = Object.keys(this.assetDBInfo)
            .sort((a, b) => (AssetDBPriority[b] || 0) - (AssetDBPriority[a] || 0))
            .filter((name) => !this.hasDB(name));
        const attempted: string[] = [];
        try {
            for (const name of assetDBNames) {
                attempted.push(name);
                await this._createDB(this.assetDBInfo[name]);
            }
            return assetDBNames;
        } catch (error) {
            await this._rollbackStartupDatabases(attempted);
            throw error;
        }
    }

    /**
     * 逆序撤销本轮新建实例及脚本注册，覆盖准备、导入和启动收尾失败。
     * 清理失败保留实例供重试；不触碰原有数据库，不删除重试所需的配置。
     */
    private async _rollbackStartupDatabases(names: readonly string[]) {
        for (const name of [...names].reverse()) {
            const db = this.assetDBMap[name];
            if (db && !this.pendingStartupCleanup.has(db)) {
                this.pendingStartupCleanup.set(db, {
                    name, target: this.assetDBInfo[name].target, stopped: false,
                });
            }
        }
        try {
            await this._retryStartupCleanup();
        } catch {
            // 已记录清理错误并保留待清理项，由调用方继续抛出原始启动错误。
        }
    }

    /**
     * 尽力清理全部待回滚实例；任何清理失败都阻止下一轮创建和 ready。
     * stop 成功后才移除实例；脚本注销失败只重试注销，避免重复停止与通知。
     */
    private async _retryStartupCleanup() {
        const errors: unknown[] = [];
        for (const [db, cleanup] of [...this.pendingStartupCleanup]) {
            const { name, target } = cleanup;
            try {
                if (!cleanup.stopped) {
                    await db.stop();
                    this.emit('db-removed', db);
                    if (this.assetDBMap[name] === db) {
                        delete this.assetDBMap[name];
                        if (this.assetDBInfo[name]) {
                            this.assetDBInfo[name].state = 'none';
                        }
                    }
                    cleanup.stopped = true;
                }
                // 注册可能在部分更新后失败，因此也撤销失败的当前库。
                await scripting.updateDatabases({ dbID: name, target }, DBChangeType.remove);
                this.pendingStartupCleanup.delete(db);
            } catch (cleanupError) {
                console.error(`Clean AssetDB '${name}' during startup rollback.`, cleanupError);
                errors.push(cleanupError);
            }
        }
        if (errors.length) {
            throw errors[0];
        }
    }

    /**
     * 全部目录注册完成后，按原优先级直接启动已创建的数据库。
     */
    private async _startDirectly(assetDBNames: readonly string[]) {
        for (const assetDBName of assetDBNames) {
            await this._startDB(assetDBName);
            this.emit('assets:db-ready', this.assetDBInfo[assetDBName]);
        }
    }

    /**
     * 从缓存启动数据库，如果恢复失败会回退到原始的启动流程
     */
    private async _startFromCache(assetDBNames: readonly string[]) {
        console.debug('try start all assetDB from cache...');
        for (const assetDBName of assetDBNames) {
            const db = this.assetDBMap[assetDBName];
            if (existsSync(db.cachePath)) {
                try {
                    await db.startWithCache();
                    this.assetDBInfo[assetDBName].state = 'startup';
                    this.emit('db-started', db);
                    console.debug(`start db ${assetDBName} with cache success`);
                    this.emit('assets:db-ready', this.assetDBInfo[assetDBName]);
                    continue;
                } catch (error) {
                    console.error(error);
                    console.warn(`start db ${assetDBName} with cache failed, try to start db ${assetDBName} without cache`);
                }
            }

            // 与冷启动共用完整启动 Promise，让预导入后的失败也能触发回滚。
            await this._startDB(assetDBName);
            this.emit('assets:db-ready', this.assetDBInfo[assetDBName]);
        }
    }

    public isBusy() {
        for (const name in this.assetDBMap) {
            if (!this.assetDBMap[name]) {
                continue;
            }
            const db = this.assetDBMap[name];
            if (db.assetProgressInfo.wait > 0) {
                return true;
            }
        }
        return false;
    }

    public hasDB(name: string) {
        return !!this.assetDBMap[name];
    }

    private async startDB(info: IAssetDBInfo, onScriptingRegistered?: () => void) {
        if (this.hasDB(info.name)) {
            return;
        }
        await this._createDB(info, onScriptingRegistered);
        await this._startDB(info.name);
        this.emit('assets:db-ready', info);
    }

    /**
     * 将一个绝对路径，转成 url 地址
     * @param path
     * @param dbName 可选
     */
    public path2url(path: string, dbName?: string): string {
        // 否则会出现返回 'db://internal/../../../../../db:/internal' 的情况
        if (path === `db://${dbName}`) {
            return path;
        }
        let database;
        if (!dbName) {
            database = Object.values(assetDBManager.assetDBMap).find((db) => Utils.Path.contains(db.options.target, path));
        } else {
            database = assetDBManager.assetDBMap[dbName];
        }
        if (!database) {
            console.error(`Can not find asset db with asset path: ${path}`);
            return path;
        }

        // 将 windows 上的 \ 转成 /，统一成 url 格式
        let _path = relative(database.options.target, path);
        _path = _path.replace(/\\/g, '/');

        return `db://${database.options.name}/${_path}`;
    }

    private async _createDB(info: IAssetDBInfo, onScriptingRegistered?: () => void) {
        ensureDirSync(info.library);
        ensureDirSync(info.temp);
        // TODO 目标数据库地址为空的时候，其实无需走后续完整的启动流程，可以考虑优化
        ensureDirSync(info.target);
        info.flags = {
            reimportCheck: this.reimportCheck,
        };
        const db = assetdb.create(info);
        this.assetDBMap[info.name] = db;
        db.importerManager.find = async (asset: IAsset) => {
            const importer = await this.assetHandlerManager.findImporter(asset, true);
            if (importer) {
                return importer;
            }
            const newImporter = await this.assetHandlerManager.getDefaultImporter(asset);
            return newImporter || importer;
        };
        this.emit('db-created', db);
        console.debug(`create db ${info.name} success in ${info.library}`);

         // 初始化一些脚本需要的数据库信息
         await scripting.updateDatabases({dbID: info.name, target: info.target}, DBChangeType.add);
        onScriptingRegistered?.();
        return db;
    }

    /**
     * 预启动 db, 需要与 _startupDB 搭配使用，请勿单独调用
     * @param db 
     * @returns 
     */
    private async _preStartDB(db: assetdb.AssetDB) {
        const hooks: Record<string, Function> = {
            afterScan,
        };
        // HACK 目前因为一些特殊的导入需求，将 db 启动流程强制分成了两次
        return await new Promise<IStartupDatabaseHandleInfo>(async (resolve, reject) => {
            const handleInfo: IStartupDatabaseHandleInfo = {
                name: db.options.name,
                afterPreImportResolve: () => {
                    console.error(`Start database ${db.options.name} failed!`);
                    // 防止意外情况下，资源进程卡死无任何信息
                    handleInfo.finish && handleInfo.finish();
                },
            };
            // HACK 1/3 启动数据库时，不导入全部资源，先把预导入资源导入完成后进入等待状态
            hooks.afterPreImport = async () => {
                await afterPreImport(db);
                console.debug(`PreImport db ${db.options.name} success`);
                resolve(handleInfo);
                return new Promise((resolve) => {
                    handleInfo.afterPreImportResolve = resolve;
                });
            };
            hooks.afterStart = () => {
                handleInfo.finish && handleInfo.finish();
            };
            db.start({
                hooks,
            }).catch((error) => {
                reject(error);
            });
            this.assetDBInfo[db.options.name].state = 'start';
        });
    }

    /**
     * 完全启动之前预启动的 db ，请勿单独调用
     * @param startupDatabase 
     */
    private async _startupDB(startupDatabase: IStartupDatabaseHandleInfo) {
        console.debug(`Start up the '${startupDatabase.name}' database...`);
        newConsole.trackTimeStart(`asset-db: startup '${startupDatabase.name}' database...`);
        // 2/3 结束 afterPreImport 预留的等待状态，正常进入资源的导入流程,标记 finish 作为结束判断
        await new Promise(async (resolve) => {
            startupDatabase.finish = resolve;
            startupDatabase.afterPreImportResolve();
        });
        newConsole.trackTimeEnd(`asset-db:worker-startup-database[${startupDatabase.name}]`, { output: true });
        newConsole.trackMemoryEnd(`asset-db:worker-startup-database[${startupDatabase.name}]`);

        this.assetDBInfo[startupDatabase.name].state = 'startup';
        const db = this.assetDBMap[startupDatabase.name];
        this.emit('db-started', db);
        newConsole.trackTimeEnd(`asset-db: startup '${startupDatabase.name}' database...`);
    }

    /**
     * 启动某个指定数据库
     * @param name 
     */
    public async _startDB(name: string) {
        const db = this.assetDBMap[name];
        newConsole.trackTimeStart(`asset-db:worker-startup-database[${db.options.name}]`);
        newConsole.trackMemoryStart(`asset-db:worker-startup-database[${db.options.name}]`);
        this.assetDBInfo[name].state = 'start';

        const preImporterHandler = getPreImporterHandler(this.assetDBInfo[name].preImportExtList);
        if (preImporterHandler) {
            db.preImporterHandler = preImporterHandler;
        }
        const hooks: Record<string, Function> = {
            afterScan,
        };

        hooks.afterPreImport = async () => {
            await afterPreImport(db);
        };
        console.debug(`start asset-db(${name})...`);
        await db.start({
            hooks,
        });
        this.assetDBInfo[name].state = 'startup';
        this.emit('db-started', db);
        newConsole.trackTimeEnd(`asset-db:worker-startup-database[${db.options.name}]`, { output: true });
        newConsole.trackMemoryEnd(`asset-db:worker-startup-database[${db.options.name}]`);
        return;
    }

    /**
     * 添加某个 asset db
     */
    async addDB(info: AssetDBRegisterInfo) {
        const previousDB = this.assetDBMap[info.name];
        const previousInfo = this.assetDBInfo[info.name];
        const registerInfo = patchAssetDBInfo(info);
        this.assetDBInfo[info.name] = registerInfo;
        let scriptingRegistered = false;
        try {
            await this.startDB(registerInfo, () => {
                scriptingRegistered = true;
            });
        } catch (error) {
            if (!previousDB && this.assetDBMap[info.name]) {
                const failedDB = this.assetDBMap[info.name];
                try {
                    await failedDB.stop();
                } catch (cleanupError) {
                    console.error(`Stop failed AssetDB '${info.name}' during add rollback.`, cleanupError);
                }
                if (this.assetDBMap[info.name] === failedDB) {
                    delete this.assetDBMap[info.name];
                }
                if (scriptingRegistered) {
                    try {
                        await scripting.updateDatabases(
                            { dbID: info.name, target: registerInfo.target },
                            DBChangeType.remove,
                        );
                    } catch (cleanupError) {
                        console.error(`Remove failed scripting registration '${info.name}' during add rollback.`, cleanupError);
                    }
                }
            }
            if (previousInfo) {
                this.assetDBInfo[info.name] = previousInfo;
            } else {
                delete this.assetDBInfo[info.name];
            }
            throw error;
        }
    }

    /**
     * 移除某个 asset-db
     * @param name 
     * @returns 
     */
    async removeDB(name: string) {
        if (this.isPause) {
            console.log(i18n.t('assets.asset_d_b_pause_tips',
                { operate: 'removeDB' }
            ));
            return new Promise((resolve, reject) => {
                this._addTaskToQueue({
                    func: this._removeDB.bind(this),
                    args: [name],
                    resolve,
                    reject
                });
            });
        }
        return await this._removeDB(name);
    }

    private async _operate(name: string, ...args: any[]) {
        const taskId = name + Date.now();
        if (name.endsWith('Asset')) {
            this.assetBusyTask.add(taskId);
        }
        try {
            // @ts-ignore
            const res = await this[name](...args);
            return res;
        } catch (error) {
            console.error(`${name} failed with args: ${args.toString()}`);
            console.error(error);
        } finally {
            this.assetBusyTask.delete(taskId);
            this._notifyIdleIfDrained();
            void this.step();
        }
    }

    private async _removeDB(name: string) {
        const db = this.assetDBMap[name];
        if (!db) {
            return;
        }
        await db.stop();
        this.emit('db-removed', db);
        delete this.assetDBMap[name];
        delete this.assetDBInfo[name];
        this.emit('assets:db-close', name);
    }

    /**
     * 刷新所有数据库
     * @returns 
     */
    async refresh() {
        if (!this.ready) {
            return;
        }
        if (this.state !== 'free' || this.isPause || this.assetBusy || this.exclusiveCount > 0 || this.activeTaskCount > 0) {
            if (this.isPause) {
                console.log(i18n.t('assets.asset_d_b_pause_tips',
                    { operate: 'refresh' }
                ));
            }
            return new Promise((resolve, reject) => {
                this._addTaskToQueue({
                    func: this._refresh.bind(this),
                    args: [],
                    resolve,
                    reject
                });
            });
        }
        return await this._refresh();
    }

    private async _refresh() {
        this.state = 'busy';
        try {
            newConsole.trackTimeStart('assets:refresh-all-database');
            for (const name in this.assetDBMap) {
                if (!this.assetDBMap[name]) {
                    console.debug(`Get assetDB ${name} form manager failed!`);
                    continue;
                }
                const db = this.assetDBMap[name];
                await db.refresh(db.options.target, {
                    ignoreSelf: true,
                    // 只有 assets 资源库做 effect 编译处理
                    hooks: name === 'assets' ? {
                        afterPreImport: async () => {
                            await afterPreImport(db);
                        },
                    } : {},
                });
                console.debug(`refresh db ${name} success`);
            }
            await reconcileStaleTsceneAssets();
            newConsole.trackTimeEnd('asset-db:refresh-all-database', { output: true });
            this.emit('assets:refresh-finish');
        } finally {
            this.state = 'free';
            this._notifyIdleIfDrained();
            void this.step();
        }
    }

    /**
     * 懒刷新资源，请勿使用，目前的逻辑是针对重刷文件夹定制的
     * @param file 
     */
    public async autoRefreshAssetLazy(pathOrUrlOrUUID: string) {
        if (!this.waitingRefreshAsset.includes(pathOrUrlOrUUID)) {
            this.waitingRefreshAsset.push(pathOrUrlOrUUID);
        }

        this.autoRefreshTimer && clearTimeout(this.autoRefreshTimer);
        return new Promise((resolve, reject) => {
            this.pendingAutoRefreshWaiters.push({ resolve, reject, context: this.taskContext.getStore() });
            this.autoRefreshTimer = setTimeout(async () => {
                const files = this.waitingRefreshAsset.splice(0);
                const waiters = this.pendingAutoRefreshWaiters.splice(0);
                // A later caller may have reset the debounce timer outside the original task.
                // The whole batch must still finish if an active task is waiting for it to drain.
                const parent = waiters.find(waiter => waiter.context?.active)?.context;
                const run = () => this.addTask(this._refreshLazyBatch.bind(this), [files]);
                try {
                    await (parent ? this.taskContext.run(parent, run) : run());
                    for (const waiter of waiters) waiter.resolve(true);
                } catch (error) {
                    for (const waiter of waiters) waiter.reject(error);
                }
            }, 100);
        });
    }

    private async _refreshLazyBatch(files: string[]) {
        const taskId = Symbol('autoRefreshAssetLazy');
        this.assetBusyTask.add(taskId);
        try {
            const results = await Promise.allSettled(files.map(async file => assetdb.refresh(file)));
            const rejected = results.find(result => result.status === 'rejected');
            if (rejected) throw rejected.reason;
        } finally {
            this.assetBusyTask.delete(taskId);
            this._notifyIdleIfDrained();
        }
    }

    /**
     * 恢复被暂停的数据库
     * @returns 
     */
    async resume(): Promise<boolean> {
        if (!this.hasPause && !this.startPause) {
            return true;
        }
        this.hasPause = false;
        this.startPause = false;
        this.emit('assets:resume');
        await this.step();
        return true;
    }

    private _notifyIdleIfDrained() {
        if (this.state === 'free' && !this.assetBusy && this.activeTaskCount === 0) {
            for (const resolve of this.idleResolvers.splice(0)) resolve();
        }
    }

    private _waitForActiveWork(): Promise<void> {
        if (this.state === 'free' && !this.assetBusy && this.activeTaskCount === 0) return Promise.resolve();
        return new Promise(resolve => this.idleResolvers.push(resolve));
    }

    /** Drain existing work and keep refreshes out until the entire import commits or rolls back. */
    async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
        const prev = this.exclusiveTail;
        let releaseTail!: () => void;
        this.exclusiveTail = new Promise(resolve => { releaseTail = resolve; });
        this.exclusiveCount++;
        try {
            await prev;
            await this._waitForActiveWork();
            return await fn();
        } finally {
            this.exclusiveCount--;
            releaseTail();
            this._notifyIdleIfDrained();
            void this.step();
        }
    }

    private async _runTask(func: Function, args: any[], inStep: boolean) {
        const context = { active: true };
        this.activeTaskCount++;
        try {
            return await this.taskContext.run(context, () => func(...args));
        } finally {
            context.active = false;
            this.activeTaskCount--;
            this._notifyIdleIfDrained();
            if (!inStep) void this.step();
        }
    }

    async addTask(func: Function, args: any[]): Promise<any> {
        if (this.isPause || this.state === 'busy' || (this.exclusiveCount > 0 && !this.taskContext.getStore()?.active)) {
            console.log(i18n.t('assets.asset_d_b_pause_tips',
                { operate: func.name }
            ));
            return new Promise((resolve, reject) => {
                this._addTaskToQueue({
                    func,
                    args: args,
                    resolve,
                    reject,
                });
            });
        }
        return this._runTask(func, args, false);
    }

    private _addTaskToQueue(task: IWaitingTask) {
        const last = this.waitingTaskQueue[this.waitingTaskQueue.length - 1];
        const curTask: IWaitingTaskInfo = {
            func: task.func,
            args: task.args,
        };
        if (task.resolve && task.reject) {
            curTask.resolves = [task.resolve];
            curTask.rejects = [task.reject];
        }
        if (!last) {
            this.waitingTaskQueue.push(curTask);
            this.step();
            return;
        }

        // Only identical, adjacent refresh requests are idempotent. In particular,
        // stringifying write options would collapse different payloads to [object Object].
        const coalescible = /^bound (_refresh|_refreshAsset|autoRefreshAssetLazy)$/.test(task.func.name)
            && last.func.name === task.func.name && last.args.length === task.args.length
            && task.args.every((arg, i) => (arg === null || !['object', 'function', 'symbol'].includes(typeof arg))
                && Object.is(arg, last.args[i]))
            && task.args.join('\0') === last.args.join('\0');
        if (!coalescible) {
            this.waitingTaskQueue.push(curTask);
            this.step();
            return;
        }
        // 将一样的任务合并
        if (!task.resolve || !task.reject) {
            return;
        }

        if (last.resolves && last.rejects) {
            last.resolves.push(task.resolve);
            last.rejects.push(task.reject);
        } else {
            last.resolves = curTask.resolves;
            last.rejects = curTask.rejects;
        }
        this.step();
    }

    async step() {
        // 存在等待的 handle 先处理回调
        if (this.startPause && this.waitPauseHandle) {
            this.waitPauseHandle(true);
            this.waitPauseHandle = undefined;
        }
        // Recheck after every await. An exclusive install can start between queued operations.
        while (!this.isPause && this.waitingTaskQueue.length && this.state !== 'busy' && !this.exclusiveCount) {
            const index = this.assetBusy || this.activeTaskCount
                ? this.waitingTaskQueue.findIndex(task => !/^(bound )?_refresh$/.test(task.func.name))
                : 0;
            if (index < 0) return;
            const [task] = this.waitingTaskQueue.splice(index, 1);
            try {
                const res = await this._runTask(task.func, task.args, true);
                if (!task.resolves) {
                    continue;
                }
                task.resolves.forEach((resolve) => resolve(res));
            } catch (error) {
                console.warn(error);
                if (task.rejects) {
                    task.rejects.forEach((reject) => reject(error));
                }
            }
        }
    }

    /**
     * 暂停数据库
     * @param source 来源标识
     * @returns 
     */
    async pause(source = 'unkown') {
        this.startPause = true;
        // 只要当前底层没有正在处理的资源都视为资源进入可暂停状态
        if (!this.isBusy()) {
            this.hasPause = true;
            this.emit('assets:pause', source);
            console.log(`Asset DB is paused with ${source}!`);
            return true;
        }
        if (!this.hasPause) {
            return this.waitPausePromiseTask;
        }
        this.waitPausePromiseTask = new Promise((resolve) => {
            this.waitPauseHandle = () => {
                this.waitPausePromiseTask = undefined;
                this.emit('assets:pause', source);
                console.log(`Asset DB is paused with ${source}!`);
                this.hasPause = true;
                resolve(true);
            };
        });
        // 2 分钟的超时时间，超过自动返回回调
        setTimeout(() => {
            this.waitPausePromiseTask && decidePromiseState(this.waitPausePromiseTask).then(state => {
                if (state === PROMISE_STATE.PENDING) {
                    this.hasPause = true;
                    this.emit('assets:pause', source);
                    this.waitPauseHandle!();
                    console.debug('Pause asset db time out');
                }
            });
        }, 2000 * 60);
        return this.waitPausePromiseTask;
    }
}

const assetDBManager = new AssetDBManager();
export default assetDBManager;
(globalThis as any).assetDBManager = assetDBManager;

function patchAssetDBInfo(config: AssetDBRegisterInfo): IAssetDBInfo {
    return {
        name: config.name,
        target: Utils.Path.normalize(config.target),
        readonly: !!config.readonly,

        temp: config.temp || Utils.Path.normalize(join(AssetDBManager.tempRoot, config.name)),
        library: config.library || AssetDBManager.libraryRoot,

        level: 4,
        globList: assetConfig.data.globList,
        ignoreFiles: [],
        visible: config.visible,
        state: 'none',
        preImportExtList: config.preImportExtList || [],
    };
}

// TODO 排队队列做合并
// class AutoMergeQueue extends Array {
//     add(item: IWaitingTask) {
//         const lastTask = this[this.length - 1];
//         // 自动合并和上一个任务一样的
//         if (!lastTask || !lodash.isEqual({name: item.name, args: item.args}, {name: lastTask.name, args: lastTask.args})) {
//             return this.push(item);
//         }
//         if (!item.resolve) {
//             return this.length - 1;
//         }
//         lastTask.resolves = lastTask.resolves ? [] : lastTask.resolves;
//         lastTask.resolve && lastTask.resolves.push(lastTask.resolve);
//         lastTask.resolves.push(item.resolve);
//     }
// }

const layerMask: number[] = [];
for (let i = 0; i <= 19; i++) {
    layerMask[i] = 1 << i;
}

const defaultPreImportExtList = ['.ts', '.chunk', '.effect'];

function getPreImporterHandler(preImportExtList?: string[]) {
    if (!preImportExtList || !preImportExtList.length) {
        preImportExtList = defaultPreImportExtList;
    } else {
        preImportExtList = Array.from(new Set(preImportExtList.concat(defaultPreImportExtList)));
    }

    return function (file: string) {
        // HACK 用于指定部分资源优先导入
        const ext = extname(file);
        if (!ext) {
            return true;
        } else {
            return preImportExtList.includes(ext);
        }
    };
}

const afterScan = async function (files: string[]) {
    let dirIndex = 0;
    let chunkIndex = 0;
    let effectIndex = 0;
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const ext = extname(file);
        if (!ext) {
            files.splice(i, 1);
            files.splice(dirIndex, 0, file);
            dirIndex += 1;
        } else if (ext === '.chunk') {
            files.splice(i, 1);
            files.splice(dirIndex + chunkIndex, 0, file);
            chunkIndex += 1;
        } else if (ext === '.effect') {
            files.splice(i, 1);
            files.splice(dirIndex + chunkIndex + effectIndex, 0, file);
            effectIndex += 1;
        }
    }
};

async function afterPreImport(db: assetdb.AssetDB) {
    // 先把已收集的任务队列（preImporterHandler 过滤出来的那部分资源类型）内容优先导入执行完毕
    db.taskManager.start();
    await db.taskManager.waitQueue();
    db.taskManager.stop();
}

async function afterStartDB(dbInfoMap: Record<string, IAssetDBInfo>) {
    await assetHandlerManager.compileEffect(true);
    // 启动数据库后，打开 effect 导入后的自动重新生成 effect.bin 开关
    await assetHandlerManager.startAutoGenEffectBin();

    // Sync all script assets to packer-driver after databases are started.
    //
    // In the Editor, packer-driver receives script notifications via Editor.Message broadcasts
    // (asset-db:asset-add/change/delete) which fire regardless of cache state.
    // In CLI preview, there is no broadcast mechanism — packer-driver relies on compileScripts()
    // calls from importers. When useCache is true (or import order varies), some scripts may not
    // trigger compileScripts(), leaving packer-driver unaware of them.
    //
    // This batch sync mirrors the Editor's fetchAll() behavior: query all cc.Script assets
    // and notify packer-driver. _prerequisiteAssetMods is a Set, so duplicates are harmless.
    {
        const options: QueryAssetsOption = {
            ccType: 'cc.Script',
        };
        const assetInfos = globalThis.assetQuery.queryAssetInfos(options, ['meta', 'url', 'file', 'importer', 'type']) as IAssetInfo[];
        const changes: AssetChangeInfo[] = assetInfos.map(assetInfo => ({
            type: AssetActionEnum.add,
            uuid: assetInfo.uuid,
            filePath: assetInfo.file,
            importer: assetInfo.importer,
            userData: assetInfo.meta?.userData || {},
        }));
        if (changes.length > 0) {
            try {
                await scripting.compileScripts(changes);
            } catch (error) {
                console.error(error);
            }
        }
    }

    await reconcileStaleTsceneAssets();
}

let inflightReconcile: Promise<void> | undefined;
let reconcileDirty = false;

export function reconcileStaleTsceneAssets(): Promise<void> {
    if (inflightReconcile) {
        reconcileDirty = true;
        return inflightReconcile;
    }
    let pending: Promise<void> | undefined;
    pending = (async () => {
        try {
            await Promise.resolve();
            do {
                reconcileDirty = false;
                const assetsDb = assetDBManager.assetDBMap.assets;
                if (!assetsDb || !assetsDb.path2asset) {
                    return;
                }
                invalidateLiveMetadata();
                invalidateMetaAliasCache();
                const tsceneAssets: any[] = [];
                for (const asset of assetsDb.path2asset.values()) {
                    if (asset && asset.source && isTsceneSource(asset.source)) {
                        tsceneAssets.push(asset);
                    }
                }
                if (tsceneAssets.length === 0) {
                    continue;
                }
                let metadata;
                try {
                    metadata = getLiveMetadata();
                } catch (error) {
                    console.warn('[tscene] Skipping stale asset reconciliation:', error);
                    continue;
                }
                const stalenessCache = createTsceneStalenessCache();
                const staleAssets = new Map<string, { uuid: string; url: string; isPrefab: boolean; depends: string[] }>();
                for (const asset of tsceneAssets) {
                    if (isTsceneAssetStale(asset, metadata, stalenessCache)) {
                        const rawDepends = typeof asset.getData === 'function' ? asset.getData('depends') : undefined;
                        staleAssets.set(asset.uuid, {
                            uuid: asset.uuid,
                            url: asset.url || asset.uuid,
                            isPrefab: asset.source.toLowerCase().endsWith('.tprefab'),
                            depends: Array.isArray(rawDepends) ? rawDepends.filter((d: unknown): d is string => typeof d === 'string') : [],
                        });
                    }
                }
                // Reimport `.tprefab` assets in dependency-first topological order before `.tscene` assets.
                const orderedUuids: string[] = [];
                const visited = new Set<string>();
                const visiting = new Set<string>();
                const visitPrefab = (uuid: string) => {
                    if (visited.has(uuid) || visiting.has(uuid)) return;
                    const entry = staleAssets.get(uuid);
                    if (!entry || !entry.isPrefab) return;
                    visiting.add(uuid);
                    for (const depUuid of entry.depends) {
                        if (staleAssets.has(depUuid) && staleAssets.get(depUuid)!.isPrefab) {
                            visitPrefab(depUuid);
                        }
                    }
                    visiting.delete(uuid);
                    visited.add(uuid);
                    orderedUuids.push(uuid);
                };
                const sortedEntries = [...staleAssets.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
                for (const entry of sortedEntries) {
                    if (entry.isPrefab) visitPrefab(entry.uuid);
                }
                for (const entry of sortedEntries) {
                    if (!entry.isPrefab) orderedUuids.push(entry.uuid);
                }
                for (const uuid of orderedUuids) {
                    try {
                        await assetsDb.reimport(uuid);
                    } catch (error) {
                        console.warn(`[tscene] Failed to reconcile stale asset ${uuid}:`, error);
                    }
                }
            } while (reconcileDirty);
        } finally {
            if (inflightReconcile === pending) {
                inflightReconcile = undefined;
            }
        }
    })();
    inflightReconcile = pending;
    return pending;
}
