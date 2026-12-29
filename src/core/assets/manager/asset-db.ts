'use strict';
import { GlobalPaths } from '../../../global';
import { ImageStartupStage } from '../distributed/image-stage-startup';
import { markStartup } from '../distributed/startup-trace';
import { beginSharedMetaReads } from '../distributed/shared-meta-read';

import { AssetDBRegisterInfo, IAsset, IAssetDBInfo, IAssetInfo, QueryAssetsOption } from '../@types/private';
import * as assetdb from '@cocos/asset-db';
import type { IAssetFileSystemProvider } from '@cocos/asset-db';
import EventEmitter from 'events';
import { ensureDirSync, existsSync } from 'fs-extra';
import { extname, join, relative } from 'path';
import { statSync } from 'fs';
import { newConsole } from '../../base/console';
import { decidePromiseState, PROMISE_STATE } from '../utils';
import pluginManager from './plugin';
import assetHandlerManager from './asset-handler';
import { setFileSystemProvider as setCLIFileSystemProvider } from './filesystem';
import i18n from '../../base/i18n';
import Utils from '../../base/utils';
import assetConfig from '../asset-config';
import scripting from '../../scripting';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { DEFAULT_SCRIPT_PREBUILD_SETTLE_MS, scheduleScriptPrebuildSettle } from '../../base/script-prebuild-settle';
import { prioritizeFbxInSuffix } from './fbx-import-order';
import { attachEarlyFbxPreconvertHooks } from './fbx-early-preconvert';
import { attachLargeFbxPreconvertHooks } from './fbx-large-preconvert';
import { startEarliestFbxPreconvertIfEnabled, startSmallFbxPreconvertIfEnabled, startFbxPreconvertBeforeInternalDbs } from './fbx-earliest-preconvert';
import { startIdleWindowScriptPackWatch } from './idle-window-script-pack';
import { startDistributedImport, stopDistributedImport, triggerDeferredLazyUuidIndex } from '../distributed/manager';
import { AddFilesLptAdmissionBuffer, AddTaskTarget, createHdrFbxAdmissionScore, computeAddFilesLptScore, imageAdmissionScore, LptAdmissionTaskObject } from '../distributed/add-files-lpt';
import { schedulePluginScriptPrefetches } from '../asset-handler/assets/utils/plugin-babel-prefetch';
import { prewarmShaderTypeCheckPool } from '../effect-compiler/shader-type-check-pool';
import { AssetChangeInfo, DBChangeType } from '../../scripting/packer-driver/asset-db-interop';
import { AssetActionEnum } from '@cocos/asset-db';

import { compareDatabaseNames, withDatabaseOrder } from './database-priority';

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
    private pendingAutoRefreshResolves: Function[] = [];
    private autoRefreshTimer?: NodeJS.Timeout;
    private get assetBusy() {
        return this.assetBusyTask.size > 0;
    }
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
        const finishSharedReads = isPerfSwitchEnabled('uuidSharedRead')
            ? beginSharedMetaReads(Object.values(this.assetDBMap).map(db => db.metaManager)) : undefined;
        try {
            resetEarlyScriptPackTracking(assetDBNames);
            scripting.setInitialScriptBuildDeferral(true);
            scripting.startEarlyScriptPrecompile();
            startDistributedImport(this);
            if (!AssetDBManager.useCache) {
                startFbxPreconvertBeforeInternalDbs(this.assetDBMap);
            }
            try {
                try {
                    if (AssetDBManager.useCache) {
                        await this._startFromCache(assetDBNames);
                    } else {
                        await this._startDirectly(assetDBNames);
                    }
                } finally {
                    scripting.setInitialScriptBuildDeferral(false);
                }
                try {
                    await afterStartDB(this.assetDBInfo);
                } finally {
                    scripting.clearEarlyScriptPrecompile();
                }
            } finally {
                await stopDistributedImport();
            }
        } catch (error) {
            if (earlyScriptPackPromise) {
                try {
                    await earlyScriptPackPromise;
                } catch (drainError) {
                    console.warn(`[early-script-pack] drain before rollback failed: ${(drainError as Error)?.message || String(drainError)}`);
                }
            }
            resetEarlyScriptPackTracking([]);
            await this._rollbackStartupDatabases(assetDBNames);
            throw error;
        } finally {
            finishSharedReads?.();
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
        const assetDBNames = Object.keys(this.assetDBInfo).sort(compareDatabaseNames);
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
            .sort(compareDatabaseNames)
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
        if (isPerfSwitchEnabled('parallelDbStartup')) {
            await Promise.all(assetDBNames.map(async (assetDBName, index) => {
                await withDatabaseOrder(this.assetDBMap[assetDBName], assetDBNames, index, () => this._startDB(assetDBName));
                this.emit('assets:db-ready', this.assetDBInfo[assetDBName]);
            }));
            return;
        }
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
                triggerDeferredLazyUuidIndex(`preStat:${db.options.name}`);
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
            attachEarlyFbxPreconvertHooks(hooks, db);
            attachLargeFbxPreconvertHooks(hooks, db);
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

        const preImporterHandler = getStartupPreImporterHandler(this.assetDBInfo[name].preImportExtList);
        if (preImporterHandler) {
            db.preImporterHandler = preImporterHandler;
        } else {
            (db as unknown as { preImporterHandler?: unknown }).preImporterHandler = undefined;
        }
        const stageHdr = isPerfSwitchEnabled('stageHdr');
        const stagePng = isPerfSwitchEnabled('stagePng');
        const stage = name === 'assets' && (stageHdr || stagePng) && isPerfSwitchEnabled('fastDistributedImport')
            ? new ImageStartupStage(db) : undefined;
        const stageOrder = name === 'assets' && !!preImporterHandler && isPerfSwitchEnabled('stageOrder');
        const hdrFbxScore = isPerfSwitchEnabled('hdrAlongsideFbx') && isPerfSwitchEnabled('fbxImportFirst')
            ? createHdrFbxAdmissionScore() : undefined;
        const lptAdmissionBuffer = stageOrder || hdrFbxScore || isPerfSwitchEnabled('addFilesLptAdmission')
            ? new AddFilesLptAdmissionBuffer(
                db.taskManager as unknown as AddTaskTarget,
                (taskObj: unknown) => {
                    if (hdrFbxScore) return hdrFbxScore(taskObj);
                    const taskLike = taskObj as LptAdmissionTaskObject;
                    const source = taskLike && typeof taskLike.source === 'string' ? taskLike.source : '';
                    let size = 0;
                    if (source) {
                        try {
                            size = statSync(source).size;
                        } catch (err) {
                            console.warn(`[add-files-lpt] statSync failed for ${source}, fallback size 0: ${(err as Error)?.message || String(err)}`);
                        }
                    }
                    if (stageOrder) return imageAdmissionScore(taskLike, size, !!stage?.hasPng(source));
                    return computeAddFilesLptScore(taskLike, size, isPerfSwitchEnabled('lptCalibratedEstimate'));
                },
            )
            : null;
        const hooks: Record<string, Function> = {
            afterScan: stage ? async (files: string[]) => {
                await afterScan(files);
                stage.start(files, GlobalPaths.staticDir, stageHdr, stagePng);
            } : afterScan,
        };

        hooks.afterPreImport = async () => {
            triggerDeferredLazyUuidIndex(`preStat:${name}`);
            await afterPreImport(db);
            // With a unified batch this hook runs before *any* scripts were
            // registered. Only the final sync can safely release the scene.
            if (preImporterHandler) notifyDbPreImportDoneForEarlyScriptPack(name);
            if (lptAdmissionBuffer) {
                lptAdmissionBuffer.install();
            }
        };
        if (lptAdmissionBuffer) {
            hooks.afterGenerateMeta = () => {
                const stats = lptAdmissionBuffer.flushAndRestore();
                console.log(`[${hdrFbxScore ? 'hdr-fbx' : 'add-files-lpt'}] db=${name} sortedTasks=${stats.count} scoreMs=${stats.scoreMs} totalMs=${stats.totalMs} cal=${isPerfSwitchEnabled('lptCalibratedEstimate')}`);
            };
        }
        console.debug(`start asset-db(${name})...`);
        attachEarlyFbxPreconvertHooks(hooks, db);
        attachLargeFbxPreconvertHooks(hooks, db);
        startEarliestFbxPreconvertIfEnabled(db);
        startSmallFbxPreconvertIfEnabled(db);
        try {
            await db.start({
                hooks,
            });
        } finally {
            if (stage) await stage.dispose();
            if (lptAdmissionBuffer) {
                lptAdmissionBuffer.restoreMethodOnly();
            }
        }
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
            this.assetBusyTask.delete(taskId);
            return res;
        } catch (error) {
            console.error(`${name} failed with args: ${args.toString()}`);
            console.error(error);
            this.assetBusyTask.delete(taskId);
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
        if (this.state !== 'free' || this.isPause || this.assetBusy) {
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
        newConsole.trackTimeEnd('asset-db:refresh-all-database', { output: true });
        this.emit('assets:refresh-finish');
        this.state = 'free';
        this.step();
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
        return new Promise((resolve) => {
            this.pendingAutoRefreshResolves.push(resolve);
            this.autoRefreshTimer = setTimeout(async () => {
                const taskId = 'autoRefreshAssetLazy' + Date.now();
                this.assetBusyTask.add(taskId);
                const files = JSON.parse(JSON.stringify(this.waitingRefreshAsset));
                this.waitingRefreshAsset.length = 0;
                await Promise.all(files.map((file: string) => assetdb.refresh(file)));
                this.assetBusyTask.delete(taskId);
                this.step();
                this.pendingAutoRefreshResolves.forEach((resolve) => resolve(true));
                this.pendingAutoRefreshResolves.length = 0;
            }, 100);
        });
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

    async addTask(func: Function, args: any[]): Promise<any> {
        if (this.isPause || this.state === 'busy') {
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
        return await func(...args);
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

        // 不一样的任务添加进队列
        if (last.func.name !== curTask.func.name || curTask.args.toString() !== last.args.toString()) {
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
        // db 暂停时，不处理等待任务
        if (this.isPause || !this.waitingTaskQueue.length || this.state === 'busy') {
            return;
        }
        // 深拷贝以避免在处理的过程中持续收到任务
        let waitingTaskQueue = Array.from(this.waitingTaskQueue);
        const lastWaitingQueue: IWaitingTaskInfo[] = [];
        // 当同时有资源操作与整体的检查刷新任务时，优先执行资源操作任务
        waitingTaskQueue = waitingTaskQueue.filter((task) => {
            if (!this.assetBusy || (this.assetBusy && task.func.name !== '_refresh')) {
                return true;
            }
            lastWaitingQueue.push(task);
            return false;
        });
        this.waitingTaskQueue = lastWaitingQueue;
        for (let index = 0; index < waitingTaskQueue.length; index++) {
            const task = waitingTaskQueue[index];
            try {
                if (task.func.name === '_refresh' && this.assetBusy) {
                    // 没有执行的任务塞回队列
                    this.waitingTaskQueue.push(task);
                    continue;
                }
                const res = await task.func(...task.args);
                if (!task.resolves) {
                    return;
                }
                task.resolves.forEach((resolve) => resolve(res));
            } catch (error) {
                console.warn(error);
                if (task.rejects) {
                    task.rejects.forEach((reject) => reject(error));
                }
            }
        }

        // 当前 step 的处理任务完成即可结束，剩余任务会在下一次 step 中处理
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

export const DEFAULT_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY = 1024;
let wideAdmissionLogged = false;

export function getWideDistributedImportConcurrency(raw: string | undefined = process.env.COCOS_PERF_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY): number {
    if (raw === undefined || raw.trim() === '') {
        return DEFAULT_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY;
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 32) {
        console.warn(`[wide-distributed-admission] invalid COCOS_PERF_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY='${raw}', fallback to ${DEFAULT_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY}`);
        return DEFAULT_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY;
    }
    return Math.min(4096, n);
}

export function patchAssetDBInfo(config: AssetDBRegisterInfo): IAssetDBInfo {
    const fastMode = isPerfSwitchEnabled('fastDistributedImport');
    const wideMode = fastMode && isPerfSwitchEnabled('wideDistributedAdmission');
    const importConcurrency = fastMode
        ? (wideMode ? getWideDistributedImportConcurrency() : 256)
        : (isPerfSwitchEnabled('distributedImport') ? 128 : (isPerfSwitchEnabled('highImportConcurrency') ? (isPerfSwitchEnabled('importConcurrency16') ? 16 : 12) : 5));
    if (wideMode && !wideAdmissionLogged) {
        wideAdmissionLogged = true;
        console.log(`[wide-distributed-admission] ${JSON.stringify({ importConcurrency })}`);
    }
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
        importConcurrency,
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

export function getStartupPreImporterHandler(preImportExtList?: string[]): ((file: string) => boolean) | undefined {
    if (isPerfSwitchEnabled('unifyPreImportBatch')) {
        return undefined;
    }
    return getPreImporterHandler(preImportExtList);
}

const afterScan = async function (files: string[]) {
    schedulePluginScriptPrefetches([...files]);
    if (isPerfSwitchEnabled('effectLinkChildPool') && isPerfSwitchEnabled('shaderPoolPrewarm')) {
        try {
            prewarmShaderTypeCheckPool();
        } catch (err) {
            console.warn(`[asset-db] prewarmShaderTypeCheckPool failed, continuing without prewarm: ${(err as Error)?.message || err}`);
        }
    }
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
    if (isPerfSwitchEnabled('fbxImportFirst')) {
        prioritizeFbxInSuffix(files, dirIndex + chunkIndex + effectIndex, (file) => {
            try {
                return statSync(file).size;
            } catch (err) {
                console.warn(`[asset-db] fbxImportFirst stat failed on ${file}, fallback size to 0: ${(err as Error)?.message || String(err)}`);
                return 0;
            }
        });
    }
};

async function afterPreImport(db: assetdb.AssetDB) {
    // 先把已收集的任务队列（preImporterHandler 过滤出来的那部分资源类型）内容优先导入执行完毕
    db.taskManager.start();
    await db.taskManager.waitQueue();
    db.taskManager.stop();
}

let earlyScriptPackPromise: Promise<void> | null = null;
let earlyScriptPackStarted = false;
let earlyScriptPackSettled = false;
const earlyScriptPackSettledListeners: Array<() => void> = [];

/**
 * 订阅早期脚本预构建流程落定（成功或已 warn 的异常均已结束）；afterStartDB 仍会执行权威增量确认 syncScriptsToPacker(false)。
 */
export function onEarlyScriptPackSettled(cb: () => void): void {
    if (earlyScriptPackSettled) {
        queueMicrotask(cb);
        return;
    }
    earlyScriptPackSettledListeners.push(cb);
}
const earlyPreImportDoneDbNames = new Set<string>();
let earlyExpectedPreImportDbNames: readonly string[] = [];

let stopIdleWindowScriptPackWatch: (() => void) | null = null;

function stopIdleWatch() {
    if (stopIdleWindowScriptPackWatch) {
        stopIdleWindowScriptPackWatch();
        stopIdleWindowScriptPackWatch = null;
    }
}

function resetEarlyScriptPackTracking(assetDBNames: readonly string[]) {
    stopIdleWatch();
    earlyScriptPackPromise = null;
    earlyScriptPackStarted = false;
    // 只重置本轮运行状态，不清空外部订阅者列表：launcher 提前放行等订阅可能早于 assetDBManager.start() 注册；
    // 已触发的订阅会在 settle 时通过 splice(0) 移除，不会跨轮重复回调。
    earlyScriptPackSettled = false;
    earlyPreImportDoneDbNames.clear();
    earlyExpectedPreImportDbNames = assetDBNames.slice();
}

// Sync all script assets to packer-driver and run a script build.
// Extracted so the early prebuild (forceBuild=true during initial deferral) and the final
// afterStartDB confirmation (forceBuild=false) use the exact same query and change mapping.
async function syncScriptsToPacker(forceBuild: boolean): Promise<void> {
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
    if (isPerfSwitchEnabled('startupTrace')) {
        markStartup('script-inputs', forceBuild ? 'early' : 'confirm', JSON.stringify(changes.map(change => change.uuid).sort()));
    }
    if (changes.length > 0) {
        try {
            await scripting.compileScripts(changes, forceBuild);
        } catch (error) {
            console.error(error);
        }
    } else {
        // Flush any changes deferred during initial database startup even if no script assets matched the query.
        await scripting.compileScripts(undefined, forceBuild);
    }
}

function startEarlyScriptPackOnce(logTag: string) {
    if (earlyScriptPackStarted) {
        return;
    }
    earlyScriptPackStarted = true;
    stopIdleWatch();
    const startedAt = Date.now();
    markStartup('script-early-start');
    earlyScriptPackPromise = syncScriptsToPacker(true).then(() => {
        markStartup('script-early-end');
        console.log(`[${logTag}] prebuilt scripts during initial deferral window in ${Date.now() - startedAt}ms`);
    }).catch((error) => {
        // Log and continue: afterStartDB below still performs the authoritative syncScriptsToPacker(false).
        console.warn(`[${logTag}] early prebuild failed, afterStartDB will run normal build: ${(error as Error)?.message || String(error)}`);
    }).then(() => {
        earlyScriptPackSettled = true;
        for (const cb of earlyScriptPackSettledListeners.splice(0)) {
            try {
                cb();
            } catch (err) {
                console.warn(`[early-script-pack] settled listener failed: ${(err as Error)?.message || String(err)}`);
            }
        }
    });
}

function maybeStartIdleWindowScriptPackWatch() {
    if (!isPerfSwitchEnabled('idleWindowScriptPack') || earlyScriptPackStarted || stopIdleWindowScriptPackWatch) {
        return;
    }
    if (isPerfSwitchEnabled('fastDistributedImport')) {
        const { timer, settleMs } = scheduleScriptPrebuildSettle(() => {
            stopIdleWindowScriptPackWatch = null;
            if (earlyScriptPackStarted) {
                return;
            }
            if (settleMs !== DEFAULT_SCRIPT_PREBUILD_SETTLE_MS) {
                console.log(`[script-prebuild-fast-settle] fast settle active settleMs=${settleMs}`);
            }
            console.log(`[fast-distributed-script-prebuild] starting prebuild after ${settleMs}ms preImport settling inside worker execution window`);
            startEarlyScriptPackOnce('fast-distributed-script-prebuild');
        });
        stopIdleWindowScriptPackWatch = () => clearTimeout(timer);
        return;
    }
    stopIdleWindowScriptPackWatch = startIdleWindowScriptPackWatch({
        isQueuesEmpty: () => {
            if (earlyExpectedPreImportDbNames.length === 0) {
                return false;
            }
            return earlyExpectedPreImportDbNames.every(dbName => {
                const db = assetDBManager.assetDBMap[dbName];
                return !!(db && db.assetProgressInfo && db.assetProgressInfo.wait === 0);
            });
        },
        onTrigger: (streakMs) => {
            stopIdleWindowScriptPackWatch = null;
            console.log(`[idle-window-script-pack] import wait queues stayed empty for ${streakMs}ms after preImport, starting prebuild inside idle window`);
            startEarlyScriptPackOnce('idle-window-script-pack');
        },
    });
}

function notifyDbPreImportDoneForEarlyScriptPack(name: string) {
    earlyPreImportDoneDbNames.add(name);
    if (earlyScriptPackStarted || earlyExpectedPreImportDbNames.length === 0 || !isPerfSwitchEnabled('scriptBuildDefer') || AssetDBManager.useCache) {
        return;
    }
    const allDone = earlyExpectedPreImportDbNames.every(dbName => earlyPreImportDoneDbNames.has(dbName));
    if (!allDone) {
        return;
    }
    if (isPerfSwitchEnabled('earlyScriptPack')) {
        startEarlyScriptPackOnce('early-script-pack');
        return;
    }
    maybeStartIdleWindowScriptPackWatch();
}

async function afterStartDB(dbInfoMap: Record<string, IAssetDBInfo>) {
    if (isPerfSwitchEnabled('fbxWasmConverter')) {
        const { getFbxWasmStats } = await import('../asset-handler/assets/utils/fbx-converter');
        console.log('[fbx-wasm-conv] ' + JSON.stringify(getFbxWasmStats()));
    }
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
    // When earlyScriptPack prebuild ran during preImport, await it first and then still run this
    // sync once to cover any later incremental / non-.ts script changes via incremental cache.
    stopIdleWatch();
    if (earlyScriptPackPromise) {
        await earlyScriptPackPromise;
        earlyScriptPackPromise = null;
    }
    markStartup('script-confirm-start');
    await syncScriptsToPacker(false);
    markStartup('script-confirm-end');
}
