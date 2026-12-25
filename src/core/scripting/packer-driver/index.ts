
import ps from 'path';
import fs from 'fs-extra';
import { fileURLToPath, pathToFileURL, URL } from 'url';
import { performance } from 'perf_hooks';
import { makePrerequisiteImportsMod, makeTentativePrerequisiteImports, prerequisiteImportsModURL } from './prerequisite-imports';
import { editorBrowserslistQuery } from '@cocos/lib-programming/dist/utils';
import { StatsQuery } from '../../engine/stats-query';
import { asserts } from '../utils/asserts';
import { querySharedSettings, scriptConfig, SharedSettings } from '../shared/query-shared-settings';
import { Logger } from '@cocos/creator-programming-common/lib/logger';
import { QuickPack } from '@cocos/creator-programming-quick-pack/lib/quick-pack';
import { QuickPackLoaderContext } from '@cocos/creator-programming-quick-pack/lib/loader';
import {
    ModLo,
    MemoryModule,
    ModLoOptions,
    ImportMap,
} from '@cocos/creator-programming-mod-lo/lib/mod-lo';
import { AssetChange, AssetChangeInfo, AssetDatabaseDomain, AssetDbInterop, DBChangeType, ModifiedAssetChange } from './asset-db-interop';
import { AssetActionEnum } from '@cocos/asset-db';
import { PackerDriverLogger } from './logger';
import { attachModuleResolutionDiagnostics, getMissingRelativeImport, type MissingRelativeImport } from './module-resolution-diagnostics';
import { installModLoResolveResultMemo } from './module-resolve-memo';
import type { LanguageServiceAdapter } from '../language-service';
import { AsyncDelegate } from '../utils/delegate';
import JSON5 from 'json5';
import { existsSync } from 'fs';
import { url2path } from '../utils/url2path';
import Utils from '../../base/utils';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { installQuickPackAsyncChunkWrite } from './quick-pack-async-write';
import { installQuickPackCooperativeYield } from './quick-pack-yield';
import { ScriptTransformPool } from '../transform-pool';
import { ModLoWorkerInitConfig, PrecompiledModuleItem } from '../transform-worker';
import { clearEarlyPrecompilePromises, collectScriptCandidateUrls, getEarlyPrecompilePromise, startEarlyPrecompile } from '../early-precompile';
import type { TypeScriptConfigBuilder } from '../intelligence';
let cachedLanguageServiceModule: typeof import('../language-service') | null = null;
let cachedIntelligenceModule: typeof import('../intelligence') | null = null;
const lazyIdeDeps = (require('../../base/perf-switches') as typeof import('../../base/perf-switches')).isPerfSwitchEnabled('packerLazyIdeDeps');
if (!lazyIdeDeps) {
    cachedLanguageServiceModule = require('../language-service') as typeof import('../language-service');
    cachedIntelligenceModule = require('../intelligence') as typeof import('../intelligence');
}
function loadLanguageServiceAdapterModule(): typeof import('../language-service') {
    if (!cachedLanguageServiceModule) {
        cachedLanguageServiceModule = require('../language-service') as typeof import('../language-service');
    }
    return cachedLanguageServiceModule;
}
function loadIntelligenceModule(): typeof import('../intelligence') {
    if (!cachedIntelligenceModule) {
        cachedIntelligenceModule = require('../intelligence') as typeof import('../intelligence');
    }
    return cachedIntelligenceModule;
}
import { eventEmitter, compilationState } from '../event-emitter';
import { DBInfo } from '../@types/config-export';
import path from 'path';

const VERSION = '20';

const featureUnitModulePrefix = 'cce:/internal/x/cc-fu/';

function getEditorPatterns(dbInfos: DBInfo[]) {
    const editorPatterns = [];
    for (const info of dbInfos) {
        const dbEditorPattern = ps.join(info.target, '**', 'editor', '**/*');
        editorPatterns.push(dbEditorPattern);
    }
    return editorPatterns;
}

/**
 * 校验 QuickPack 增量缓存索引与 chunk 文件是否一致。
 *
 * QuickPack 以 target 工作区的 `main-record.json` 作为增量缓存：命中时不会重新生成 chunk。
 * 若 chunk 文件被外部清理或上一次构建中途失败，缓存仍会命中，浏览器端请求
 * `/scripting/x/chunks/**` 会全部失败，项目脚本（含自定义渲染管线扩展）不会执行。
 * 启动时发现索引与文件不一致就清空该 target 工作区，强制完整重建一次。
 * @param workspace target 工作区（`targets/<target>`）。
 * @param logger packer 日志。
 */
async function repairInconsistentPackWorkspace(workspace: string, logger: Logger): Promise<void> {
    const recordFile = ps.join(workspace, 'main-record.json');
    if (!(await fs.pathExists(recordFile))) {
        return;
    }
    let modules: Record<string, { chunkId?: string }>;
    try {
        const record = JSON.parse(await fs.readFile(recordFile, 'utf8')) as {
            modules?: Record<string, { chunkId?: string }>;
        };
        modules = record.modules ?? {};
    } catch {
        logger.warn(`Failed to parse packer record ${recordFile}; rebuilding target workspace.`);
        await fs.remove(workspace);
        return;
    }
    const missing: string[] = [];
    for (const [url, moduleRecord] of Object.entries(modules)) {
        const chunkId = moduleRecord?.chunkId;
        if (!chunkId) {
            continue;
        }
        const chunkFile = ps.join(workspace, 'chunks', chunkId.slice(0, 2), `${chunkId}.js`);
        if (!(await fs.pathExists(chunkFile))) {
            missing.push(url);
        }
    }
    if (missing.length === 0) {
        return;
    }
    logger.warn(`Packer incremental cache is inconsistent: ${missing.length} chunk(s) missing (e.g. ${missing[0]}); rebuilding ${workspace}.`);
    await fs.remove(workspace);
}

function getCCEModuleIDs(cceModuleMap: CCEModuleMap) {
    return Object.keys(cceModuleMap).filter(id => id !== 'mapLocation');
}

async function wrapToSetImmediateQueue<Target, Args extends any[], Result>(thiz: Target, fn: (...args: Args) => Result, ...args: Args): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
        // 注意：Editor.Message.broadcast 内部会使用 setImmediate 延时广播事件。
        // 如果在 broadcast 之后调用了比较耗时的操作，那么消息会在耗时操作后才被收到。
        // 因此这里使用 setImmediate 来转换同步函数为异步，保证转换的函数在 broadcast 消息被收到后再执行。
        setImmediate(() => {
            try {
                resolve(fn.apply(thiz, args));
            } catch (e: any) {
                reject(e);
            }
        });
    });
}

interface BuildResult {
    depsGraph?: Record<string, string[]>;
    err?: null | Error;
}

interface CCEModuleConfig {
    description: string;
    main: string;
    types: string;
}

type CCEModuleMap = {
    [moduleName: string]: CCEModuleConfig;
} & {
    mapLocation: string;
};

/**
 * Packer 驱动器。
 * - 底层用 QuickPack 快速打包模块相关的资源。
 * - 产出是可以进行加载的模块资源，包括模块、Source map等；需要使用 QuickPackLoader 对这些模块资源进行加载和访问。
 */
export class PackerDriver {
    public languageService: LanguageServiceAdapter | null = null;
    private static _instance: PackerDriver | null = null;

    public static getInstance(): PackerDriver {
        asserts(PackerDriver._instance, 'PackerDriver is not created yet. Please call PackerDriver.create first.');
        return PackerDriver._instance;
    }

    /**
     * 创建 Packer 驱动器。
     */
    public static async create(projectPath: string, engineTsPath: string) {
        installQuickPackAsyncChunkWrite();
        installQuickPackCooperativeYield();
        await scriptConfig.init();
        const tsBuilder = new (loadIntelligenceModule().TypeScriptConfigBuilder)(projectPath, engineTsPath);
        PackerDriver._cceModuleMap = PackerDriver.queryCCEModuleMap();
        const baseWorkspace = ps.join(tsBuilder.getTempPath(), 'programming', 'packer-driver');
        const versionFile = ps.join(baseWorkspace, 'VERSION');
        const targetWorkspaceBase = ps.join(baseWorkspace, 'targets');
        const debugLogFile = ps.join(baseWorkspace, 'logs', 'debug.log');

        const targets: PackerDriver['_targets'] = {};

        const verbose = true;
        if (await fs.pathExists(debugLogFile)) {
            try {
                await fs.unlink(debugLogFile);
            } catch (err) {
                console.warn(`Failed to reset log file: ${debugLogFile}`);
            }
        }

        const logger = new PackerDriverLogger(debugLogFile);

        logger.debug(new Date().toLocaleString());
        logger.debug(`Project: ${projectPath}`);
        logger.debug(`Targets: ${Object.keys(predefinedTargets)}`);

        const incrementalRecord = await PackerDriver._createIncrementalRecord(logger);

        await PackerDriver._validateIncrementalRecord(
            incrementalRecord,
            versionFile,
            targetWorkspaceBase,
            logger,
        );

        const loadMappings: Record<string, string> = {
            'cce:/internal/code-quality/': pathToFileURL(
                ps.join(__dirname, '../..', '..', '..', 'static', 'scripting', 'builtin-mods', 'code-quality', '/')).href,
        };

        const statsQuery = await StatsQuery.create(engineTsPath);

        const emptyEngineIndexModuleSource = statsQuery.evaluateIndexModuleSource([]);

        const crOptions: ModLoOptions['cr'] = {
            moduleRequestFilter: [/^cc\.?.*$/g],
            reporter: {
                moduleName: 'cce:/internal/code-quality/cr.mjs',
                functionName: 'report',
            },
        };

        for (const [targetId, target] of Object.entries(predefinedTargets)) {
            logger.debug(`Initializing target [${target.name}]`);

            const modLoExternals: string[] = [
                'cc/env',
                'cc/userland/macro',
                ...getCCEModuleIDs(PackerDriver._cceModuleMap), // 设置编辑器导出的模块为外部模块
            ];

            modLoExternals.push(...statsQuery.getFeatureUnits().map(
                (featureUnit) => `${featureUnitModulePrefix}${featureUnit}`));

            let browsersListTargets = target.browsersListTargets;
            if (targetId === 'preview' && incrementalRecord.config.previewTarget) {
                browsersListTargets = incrementalRecord.config.previewTarget;
                logger.debug(`Use specified preview browserslist target: ${browsersListTargets}`);
            }
            const workerModLoOptions = {
                targets: browsersListTargets,
                loose: incrementalRecord.config.loose,
                guessCommonJsExports: incrementalRecord.config.guessCommonJsExports,
                useDefineForClassFields: incrementalRecord.config.useDefineForClassFields,
                allowDeclareFields: incrementalRecord.config.allowDeclareFields,
                cr: crOptions,
                checkObsolete: true,
                importRestrictions: PackerDriver._importRestrictions,
                preserveSymlinks: incrementalRecord.config.preserveSymlinks,
            };
            scriptTransformConfigs[targetId] = {
                modLoOptions: workerModLoOptions,
                exportsConditions: incrementalRecord.config.exportsConditions,
                loadMappings,
                modLoExternals,
            };
            const modLo = new ModLo({
                ...workerModLoOptions,
                _compressUUID(uuid: string) {
                    return Utils.UUID.compressUUID(uuid, false);
                },
                logger,
            });

            if (isPerfSwitchEnabled('packerResolveResultMemo')) {
                installModLoResolveResultMemo(modLo);
            }
            attachModuleResolutionDiagnostics(modLo, targetId, message => logger.error(message));

            modLo.setExtraExportsConditions(incrementalRecord.config.exportsConditions);
            modLo.setExternals(modLoExternals);
            modLo.setLoadMappings(loadMappings);

            const targetWorkspace = ps.join(targetWorkspaceBase, targetId);
            // 缓存索引存在但 chunk 文件缺失时，QuickPack 不会重建；先修复工作区避免浏览器端脚本整体加载失败。
            await repairInconsistentPackWorkspace(targetWorkspace, logger);
            const quickPack = new QuickPack({
                modLo,
                origin: projectPath,
                workspace: targetWorkspace,
                logger,
                verbose,
            });

            logger.debug('Loading cache');
            const t1 = performance.now();
            await quickPack.loadCache();
            const t2 = performance.now();
            logger.debug(`Loading cache costs ${t2 - t1}ms.`);

            let engineIndexModule:
                ConstructorParameters<typeof PackTarget>[0]['engineIndexModule'];
            if (target.isEditor) {
                const features = await PackerDriver._getEngineFeaturesShippedInEditor(statsQuery);
                logger.debug(`Engine features shipped in editor: ${features}`);
                engineIndexModule = {
                    source: PackerDriver._getEngineIndexModuleSource(statsQuery, features),
                    respectToFeatureSetting: false,
                };
            } else {
                engineIndexModule = {
                    source: emptyEngineIndexModuleSource,
                    respectToFeatureSetting: true,
                };
            }

            const quickPackLoaderContext = quickPack.createLoaderContext();
            targets[targetId] = new PackTarget({
                name: targetId,
                modLo,
                sourceMaps: target.sourceMaps,
                quickPack,
                quickPackLoaderContext,
                logger,
                engineIndexModule,
                tentativePrerequisiteImportsMod: target.isEditor ?? false,
                userImportMap: incrementalRecord.config.importMap ? {
                    json: incrementalRecord.config.importMap.json,
                    url: new URL(incrementalRecord.config.importMap.url),
                } : undefined,
            });
        }

        const packer = new PackerDriver(
            tsBuilder,
            targets,
            statsQuery,
            logger
        );
        PackerDriver._instance = packer;
        return packer;
    }

    public static queryCCEModuleMap(): CCEModuleMap {
        const cceModuleMapLocation = ps.join(__dirname, '../../../../static/scripting/cce-module.jsonc');
        const cceModuleMap = JSON5.parse(fs.readFileSync(cceModuleMapLocation, 'utf8')) as CCEModuleMap;
        cceModuleMap.mapLocation = cceModuleMapLocation;
        return cceModuleMap;
    }

    /**构建任务的委托，在构建之前会把委托里面的所有内容执行 */
    public readonly beforeEditorBuildDelegate: AsyncDelegate<(changes: ModifiedAssetChange[]) => Promise<void>> = new AsyncDelegate();
    public busy() {
        return this._building;
    }

    public async updateDbInfos(dbInfo: DBInfo, dbChangeType: DBChangeType) {
        const oldDbInfoSize = this._dbInfos.length;
        if (dbChangeType === DBChangeType.add) {
            if (!this._dbInfos.some(item => item.dbID === dbInfo.dbID)) {
                this._dbInfos.push(dbInfo);
            }
        } else if (dbChangeType === DBChangeType.remove) {
            this._dbInfos = this._dbInfos.filter(item => item.dbID !== dbInfo.dbID);
            const scriptInfos = this._assetDbInterop.removeTsScriptInfoCache(dbInfo.target);
            scriptInfos.forEach((info) => {
                this._assetChangeQueue.push({
                    type: AssetActionEnum.delete,
                    importer: 'typescript',
                    filePath: info.filePath,
                    uuid: info.uuid,
                    isPluginScript: info.isPluginScript,
                    url: info.url,
                });
            });
        }
        if (oldDbInfoSize === this._dbInfos.length) {
            return;
        }
        const self = this;
        const update = async () => {
            const assetDatabaseDomains = await this._assetDbInterop.queryAssetDomains(this._dbInfos);
            self._logger.debug(
                'Reset databases. ' +
                `Enumerated domains: ${JSON.stringify(assetDatabaseDomains, undefined, 2)}`);


            const tsBuilder = self._tsBuilder;
            tsBuilder.setDbURLInfos(this._dbInfos);
            const realTsConfigPath = tsBuilder.getRealTsConfigPath();
            const projectPath = tsBuilder.getProjectPath();
            const compilerOptions = await tsBuilder.getCompilerOptions();
            const internalDbURLInfos = await tsBuilder.getInternalDbURLInfos();
            self.languageService = new (loadLanguageServiceAdapterModule().LanguageServiceAdapter)(realTsConfigPath, projectPath, self.beforeEditorBuildDelegate, compilerOptions, internalDbURLInfos);
            for (const target of Object.values(this._targets)) {
                target.updateDbInfos(this._dbInfos);
                await target.setAssetDatabaseDomains(assetDatabaseDomains);
            }
        };
        if (this.busy()) {
            this._beforeBuildTasks.push(() => {
                update();
            });
        } else {
            await update();
        }
    }

    dispatchAssetChanges(assetChange: AssetChangeInfo) {
        this._assetDbInterop.onAssetChange(assetChange);
    }

    /**
     * 从 asset-db 获取所有数据并构建，包含 ts 和 js 脚本。
     * AssetChange format:
     *  {
     *      type: AssetChangeType.add,
            uuid: assetInfo.uuid,
            filePath: assetInfo.file,
            url: getURL(assetInfo),
            isPluginScript: isPluginScript(meta || assetInfo.meta!),
     *  }
     * @param assetChanges 资源变更列表
     * @param taskId 任务ID，用于跟踪任务状态
     * @param forceBuild 为 true 时即使仍处于初始导入延迟窗口也执行本次构建（供 earlyScriptPack 提前预构建调用）
     */
    public async build(changeInfos?: AssetChangeInfo[], taskId?: string, forceBuild = false) {
        const logger = this._logger;

        logger.debug('Pulling asset-db.');

        const t1 = performance.now();
        if (changeInfos && changeInfos.length > 0) {
            changeInfos.forEach(changeInfo => {
                this._assetDbInterop.onAssetChange(changeInfo);
            });
        }
        const pendingChanges = this._assetDbInterop.getAssetChangeQueue();
        if (pendingChanges.length > 0) {
            this._assetChangeQueue.push(...pendingChanges);
            this._assetDbInterop.resetAssetChangeQueue();
        }
        const t2 = performance.now();

        logger.debug(`Fetch asset-db cost: ${t2 - t1}ms.`);

        if (this._deferBuilds && !forceBuild) {
            logger.debug(`Build deferred during initial database startup (queued changes: ${this._assetChangeQueue.length}).`);
            return;
        }

        await this._startBuild(taskId);
    }

    public setDeferBuilds(defer: boolean): void {
        this._deferBuilds = defer;
    }

    public startEarlyScriptPrecompile(): void {
        if (!isPerfSwitchEnabled('scriptEarlyPrecompile') || !isPerfSwitchEnabled('scriptTransformWorkers')) {
            return;
        }
        if (getEarlyPrecompilePromise('editor') || getEarlyPrecompilePromise('preview')) {
            return;
        }
        const urls = collectScriptCandidateUrls(this._dbInfos.map(info => info.target));
        const tasks = Object.keys(scriptTransformConfigs).map(targetName => ({
            targetName,
            urls,
            assetPrefixes: this._targets[targetName].getAssetPrefixesSnapshot(),
        }));
        this._logger.debug(`Starting early background script precompile for ${urls.length} candidate files across ${tasks.length} targets.`);
        startEarlyPrecompile(getScriptTransformPool(), tasks);
    }

    public clearEarlyScriptPrecompile(): void {
        clearEarlyPrecompilePromises();
    }

    public async clearCache() {
        if (this._clearing) {
            this._logger.debug('Failed to clear cache: previous clearing have not finished yet.');
            return;
        }
        if (this.busy()) {
            this._logger.error('Failed to clear cache: the building is still working in progress.');
            return;
        }
        this._clearing = true;
        for (const [name, target] of Object.entries(this._targets)) {
            this._logger.debug(`Clear cache of target ${name}`);
            await target.clearCache();
        }
        this._logger.debug('Request build after clearing...');
        await this.build([]);
        this._clearing = false;
    }

    public getQuickPackLoaderContext(targetName: TargetName) {
        this._warnMissingTarget(targetName);
        if (targetName in this._targets) {
            return this._targets[targetName].quickPackLoaderContext;
        } else {
            return undefined;
        }
    }

    public isReady(targetName: TargetName) {
        this._warnMissingTarget(targetName);
        if (targetName in this._targets) {
            return this._targets[targetName].ready;
        } else {
            return undefined;
        }
    }

    /**
     * 获取当前正在执行的编译任务ID
     * @returns 任务ID，如果没有正在执行的任务则返回null
     */
    public getCurrentTaskId(): string | null {
        return this._currentTaskId;
    }

    public queryScriptDeps(queryPath: string): string[] {
        const scriptPath: string = path.normalize(queryPath).replace(/\\/g, '/');
        this._transformDepsGraph();
        if (this._depsGraphCache[scriptPath]) {
            return Array.from(this._depsGraphCache[scriptPath]);
        }
        return [];
    }
    public queryScriptUsers(queryPath: string): string[] {
        const scriptPath: string = path.normalize(queryPath).replace(/\\/g, '/');
        this._transformDepsGraph();
        if (this._usedGraphCache[scriptPath]) {
            return Array.from(this._usedGraphCache[scriptPath]);
        }
        return [];
    }

    public async shutDown() {
        await this.destroyed();
    }

    private _dbInfos: DBInfo[] = [];
    private _tsBuilder: TypeScriptConfigBuilder;
    private _clearing = false;
    private _targets: Record<TargetName, PackTarget> = {};
    private _logger: PackerDriverLogger;
    private _statsQuery: StatsQuery;
    private readonly _assetDbInterop: AssetDbInterop;
    private _assetChangeQueue: AssetChange[] = [];
    private _deferBuilds = false;
    private _building = false;
    private _featureChanged = false;
    private _beforeBuildTasks: (() => void)[] = [];
    private _depsGraph: Record<string, string[]> = {};
    private _needUpdateDepsCache = false;
    private _usedGraphCache: Record<string, Set<string>> = {};
    private _depsGraphCache: Record<string, Set<string>> = {};
    private static _cceModuleMap: CCEModuleMap;
    private static _importRestrictions: any[] = [];
    private _init = false;
    private _features: string[] = [];
    private _currentTaskId: string | null = null;

    private constructor(builder: TypeScriptConfigBuilder, targets: PackerDriver['_targets'], statsQuery: StatsQuery, logger: PackerDriverLogger) {
        this._tsBuilder = builder;
        this._targets = targets;
        this._statsQuery = statsQuery;
        this._logger = logger;
        this._assetDbInterop = new AssetDbInterop();
    }

    public set features(features: string[]) {
        this._features = features;
        this._featureChanged = true;
    }

    public async init(features: string[]) {
        if (this._init) {
            return;
        }
        this._init = true;
        this._features = features;
        await this._syncEngineFeatures(features);
    }

    public async generateDeclarations() {
        await this._tsBuilder.generateDeclarations([]);
    }

    public async querySharedSettings(): Promise<SharedSettings> {
        return querySharedSettings(this._logger);
    }

    async destroyed() {
        this._init = false;
        clearEarlyPrecompilePromises();
        await disposeSharedScriptTransformPool();
        await this._assetDbInterop.destroyed();
    }

    private _warnMissingTarget(targetName: TargetName) {
        if (!(targetName in this._targets)) {
            console.warn(`Invalid pack target: ${targetName}. Existing targets are: ${Object.keys(this._targets)}`);
        }
    }

    /**
     * 开始一次构建。
     * @param taskId 任务ID，用于跟踪任务状态
     */
    private async _startBuild(taskId?: string) {
        return compilationState.run(async () => {
            let assetChanges: AssetChange[] = [];
            const featureChanged = this._featureChanged;
            let featuresApplied = !featureChanged;
            let assetChangesApplied = false;
            try {
                this._building = true;
                this._currentTaskId = taskId || null;
                eventEmitter.emit('compile-start', 'project', taskId);

                this._logger.clear();
                this._logger.debug(
                    'Build iteration starts.\n' +
                    `Number of accumulated asset changes: ${this._assetChangeQueue.length}\n` +
                    `Feature changed: ${this._featureChanged}` +
                    (taskId ? `\nTask ID: ${taskId}` : ''),
                );
                if (this._featureChanged) {
                    this._featureChanged = false;
                    await this._syncEngineFeatures(this._features);
                    featuresApplied = true;
                }
                assetChanges = this._assetChangeQueue;
                this._assetChangeQueue = [];
                const beforeTasks = this._beforeBuildTasks.slice();
                this._beforeBuildTasks.length = 0;
                for (const beforeTask of beforeTasks) {
                    beforeTask();
                }
                await this.beforeEditorBuildDelegate.dispatch(assetChanges.filter(item => item.type === AssetActionEnum.change) as ModifiedAssetChange[]);
                const nonDTSChanges = assetChanges.filter(item => !item.filePath.endsWith('.d.ts'));

                // Finish applying the batch to every target before compiling any target.
                for (const target of Object.values(this._targets)) {
                    if (assetChanges.length !== 0) {
                        await target.applyAssetChanges(nonDTSChanges);
                    }
                }
                assetChangesApplied = true;

                let err: Error | null = null;
                for (const target of Object.values(this._targets)) {
                    const buildResult = await target.build();
                    if (buildResult.err) {
                        err = buildResult.err;
                        target.deleteCacheFile((err as any).file, err);
                        continue;
                    }
                    if (buildResult.depsGraph) {
                        this._depsGraph = buildResult.depsGraph;
                    }
                    this._needUpdateDepsCache = true;
                }
                if (err) {
                    throw err;
                }
                eventEmitter.emit('compiled', 'project');
            } catch (error) {
                // Retry interrupted application, not compilation diagnostics. Replaying applied
                // changes would re-register failed entries removed by deleteCacheFile().
                if (!assetChangesApplied) {
                    this._assetChangeQueue.unshift(...assetChanges);
                }
                if (!featuresApplied) this._featureChanged = true;
                throw error;
            } finally {
                this._building = false;
                this._currentTaskId = null;
            }
        });
    }

    private static async _createIncrementalRecord(logger: Logger): Promise<IncrementalRecord> {
        const sharedModLoOptions = await querySharedSettings(logger);

        const incrementalRecord: IncrementalRecord = {
            version: VERSION,
            config: {
                ...sharedModLoOptions,
            },
        };

        const previewBrowsersListConfigFile = await scriptConfig.getProject('previewBrowserslistConfigFile') as string;
        if (previewBrowsersListConfigFile && previewBrowsersListConfigFile !== 'project://') {
            const previewBrowsersListConfigFilePath = url2path(previewBrowsersListConfigFile as string);
            try {
                if (previewBrowsersListConfigFilePath && existsSync(previewBrowsersListConfigFilePath)) {
                    const previewTarget = await readBrowserslistTarget(previewBrowsersListConfigFilePath);
                    if (previewTarget) {
                        incrementalRecord.config.previewTarget = previewTarget;
                    }
                } else {
                    logger.warn(`Preview target config file not found. ${previewBrowsersListConfigFilePath || previewBrowsersListConfigFile}`);
                }
            } catch (error) {
                logger.error(`Failed to load preview target config file at ${previewBrowsersListConfigFilePath || previewBrowsersListConfigFile}: ${error}`);
            }
        }

        return incrementalRecord;
    }

    private static async _validateIncrementalRecord(
        record: IncrementalRecord,
        recordFile: string,
        targetWorkspaceBase: string,
        logger: Logger,
    ): Promise<boolean> {
        let matched = false;
        try {
            const oldRecord: IncrementalRecord = await fs.readJson(recordFile);
            matched = matchObject(record, oldRecord);
            if (matched) {
                logger.debug('Incremental file seems great.');
            } else {
                logger.debug(
                    '[PackerDriver] Options doesn\'t match.\n' +
                    `Last: ${JSON.stringify(record, undefined, 2)}\n` +
                    `Current: ${JSON.stringify(oldRecord, undefined, 2)}`,
                );
            }
        } catch (err) {
            logger.debug(`Packer deriver version file lost or format incorrect: ${err}`);
        }

        if (!matched) {
            logger.debug('Clearing out the targets...');
            await fs.emptyDir(targetWorkspaceBase);
            await fs.outputJson(recordFile, record, { spaces: 2 });
        }

        return matched;
    }

    private static async _getEngineFeaturesShippedInEditor(statsQuery: StatsQuery) {
        // 从 v3.8.5 开始，支持手动加载 WASM 模块，提供了 loadWasmModuleBox2D, loadWasmModuleBullet 等方法，这些方法是在 feature 入口 ( exports 目录下的文件导出的)
        // 之前剔除这些后端 feature 入口，应该是在 https://github.com/cocos/3d-tasks/issues/5747 中的建议。
        // 但实际上，编辑器环境下的引擎打包的时候，已经把所有模块打进 bundled/index.js 中，见：https://github.com/cocos/cocos-editor/blob/3.8.5/app/builtin/engine/static/engine-compiler/source/index.ts#L114 。
        // 启动引擎也执行了每个后端的代码，详见：https://github.com/cocos/cocos-editor/blob/3.8.5/app/builtin/scene/source/script/3d/manager/startup/engine/index.ts#L97 。
        // 项目 import 的 cc 在这里被加载： https://github.com/cocos/cocos-editor/blob/3.8.5/packages/lib-programming/src/executor/index.ts#L355
        // 其包含的导出 features 是根据 _getEngineFeaturesShippedInEditor 这个当前函数返回的 features 决定的。因此，不会包含 loadWasmModuleBox2D， loadWasmModuleBullet， loadWasmModulePhysX 这几个函数。
        // 这个逻辑跟浏览器预览、构建后的运行时环境都有差异，而且没有必要，排除这些方法只会导致差异，并不能带来包体、性能方面的提升。
        return statsQuery.getFeatures();

        // const editorFeatures: string[] = statsQuery.getFeatures().filter((featureName) => {
        //     return ![
        //         'physics-ammo',
        //         'physics-builtin',
        //         'physics-cannon',
        //         'physics-physx',
        //         'physics-2d-box2d',
        //         'physics-2d-builtin',
        //     ].includes(featureName);
        // });
        // return editorFeatures;
    }

    private async _syncEngineFeatures(features: string[]) {
        this._logger.debug(`Sync engine features: ${features}`);

        const engineIndexModuleSource = PackerDriver._getEngineIndexModuleSource(this._statsQuery, features);
        for (const [, target] of Object.entries(this._targets)) {
            if (target.respectToEngineFeatureSetting) {
                await target.setEngineIndexModuleSource(engineIndexModuleSource);
            }
        }
    }

    private static _getEngineIndexModuleSource(statsQuery: StatsQuery, features: string[]) {
        const featureUnits = statsQuery.getUnitsOfFeatures(features);
        const engineIndexModuleSource = statsQuery.evaluateIndexModuleSource(
            featureUnits,
            (featureUnit) => `${featureUnitModulePrefix}${featureUnit}`,
        );
        return engineIndexModuleSource;
    }

    /**
     * 将 depsGraph 从 file 协议转成 db 路径协议。
     * 并且过滤掉一些外部模块。
     */
    private _transformDepsGraph() {
        if (!this._needUpdateDepsCache) {
            return;
        }
        this._needUpdateDepsCache = false;
        const _depsGraph: Record<string, Set<string>> = {};
        const _usedGraph: Record<string, Set<string>> = {};
        for (const [scriptFilePath, depFilePaths] of Object.entries(this._depsGraph)) {
            if (!scriptFilePath.startsWith('file://')) {
                continue;
            }
            const scriptPath = fileURLToPath(scriptFilePath).replace(/\\/g, '/');
            if (!_depsGraph[scriptPath]) {
                _depsGraph[scriptPath] = new Set();
            }
            for (const path of depFilePaths) {
                if (!path.startsWith('file://')) {
                    continue;
                }
                const depPath = fileURLToPath(path).replace(/\\/g, '/');
                _depsGraph[scriptPath].add(depPath);
                if (!_usedGraph[depPath]) {
                    _usedGraph[depPath] = new Set();
                }
                _usedGraph[depPath].add(scriptPath);
            }
        }
        this._usedGraphCache = _usedGraph;
        this._depsGraphCache = _depsGraph;
    }
}

const engineIndexModURL = 'cce:/internal/x/cc';

type TargetName = string;

type PredefinedTargetName = 'editor' | 'preview';

const DEFAULT_PREVIEW_BROWSERS_LIST_TARGET = 'supports es6-module';

const scriptTransformConfigs: Record<string, ModLoWorkerInitConfig> = {};
let sharedScriptTransformPool: ScriptTransformPool | null = null;

function getScriptTransformPool(): ScriptTransformPool {
    if (!sharedScriptTransformPool) {
        sharedScriptTransformPool = new ScriptTransformPool(scriptTransformConfigs);
    }
    return sharedScriptTransformPool;
}

async function disposeSharedScriptTransformPool(): Promise<void> {
    const pool = sharedScriptTransformPool;
    sharedScriptTransformPool = null;
    if (pool) {
        await pool.dispose();
    }
}

const predefinedTargets: Record<PredefinedTargetName, PredefinedTarget> = {
    editor: {
        name: 'Editor',
        browsersListTargets: editorBrowserslistQuery,
        sourceMaps: 'inline',
        isEditor: true,
    },
    preview: {
        name: 'Preview',
        sourceMaps: true,
        browsersListTargets: DEFAULT_PREVIEW_BROWSERS_LIST_TARGET,
    },
} as const;

async function readBrowserslistTarget(browserslistrcPath: string) {
    let browserslistrcSource: string;
    try {
        browserslistrcSource = await fs.readFile(browserslistrcPath, 'utf8');
    } catch (err) {
        return;
    }

    const queries = parseBrowserslistQueries(browserslistrcSource);
    if (queries.length === 0) {
        return;
    }

    return queries.join(' or ');

    function parseBrowserslistQueries(source: string) {
        const queries: string[] = [];
        for (const line of source.split('\n')) {
            const iSharp = line.indexOf('#');
            const lineTrimmed = (iSharp < 0 ? line : line.substr(0, iSharp)).trim();
            if (lineTrimmed.length !== 0) {
                queries.push(lineTrimmed);
            }
        }
        return queries;
    }
}

interface PredefinedTarget {
    name: string;
    browsersListTargets?: ModLoOptions['targets'];
    sourceMaps?: boolean | 'inline';
    isEditor?: boolean;
}

interface ImportMapWithURL {
    json: ImportMap;
    url: URL;
}

// 考虑到这是潜在的收费点，默认关闭入口脚本的优化功能
const OPTIMIZE_ENTRY_SOURCE_COMPILATION = false;

class PackTarget {
    constructor(options: {
        name: string;
        modLo: ModLo;
        sourceMaps?: boolean | 'inline';
        quickPack: QuickPack;
        quickPackLoaderContext: QuickPackLoaderContext;
        logger: Logger;
        tentativePrerequisiteImportsMod: boolean;
        engineIndexModule: {
            /**
             * `'cc'` 模块的初始内容。
             */
            source: string;

            /**
             * 这个目标的是否理会用户的引擎功能设置。
             * 如果是，`setEngineIndexModuleSource` 不会被调用。
             * 否则，当编辑器的引擎功能改变时，`setEngineIndexModuleSource` 会被调用以重新设置 `'cc'` 模块的内容。
             */
            respectToFeatureSetting: boolean;
        };
        userImportMap?: ImportMapWithURL;
    }) {
        this._name = options.name;
        this._modLo = options.modLo;
        this._quickPack = options.quickPack;
        this._quickPackLoaderContext = options.quickPackLoaderContext;
        this._sourceMaps = options.sourceMaps;
        this._logger = options.logger;
        this._respectToFeatureSetting = options.engineIndexModule.respectToFeatureSetting;
        this._tentativePrerequisiteImportsMod = options.tentativePrerequisiteImportsMod;
        this._userImportMap = options.userImportMap;

        const modLo = this._modLo;
        this._entryMod = modLo.addMemoryModule(prerequisiteImportsModURL,
            (this._tentativePrerequisiteImportsMod ? makeTentativePrerequisiteImports : makePrerequisiteImportsMod)([]));
        this._entryModSource = this._entryMod.source;

        this._engineIndexMod = modLo.addMemoryModule(engineIndexModURL, options.engineIndexModule.source);

        // In constructor, there's no build in progress, so we can safely call setAssetDatabaseDomains
        // without waiting. We use a synchronous initialization method.
        this._setAssetDatabaseDomainsSync([]);
    }

    get quickPackLoaderContext() {
        return this._quickPackLoaderContext;
    }

    get ready() {
        return this._ready;
    }

    public getAssetPrefixesSnapshot(): string[] {
        const internal = this._modLo as unknown as { _assetPrefixes: string[] };
        return internal._assetPrefixes.slice();
    }

    get respectToEngineFeatureSetting() {
        return this._respectToFeatureSetting;
    }

    public updateDbInfos(dbInfos: DBInfo[]) {
        this._dbInfos = dbInfos;
    }

    public async build(): Promise<BuildResult> {
        // 如果正在构建，返回同一个 Promise，避免并发执行
        if (this._buildPromise) {
            this._logger.debug(`Target(${this._name}) build already in progress, waiting for existing build...`);
            return this._buildPromise;
        }

        // 开始新的构建
        this._buildStarted = true;
        const targetName = this._name;

        // 创建构建 Promise
        this._buildPromise = this._executeBuild(targetName);

        try {
            const result = await this._buildPromise;
            return result;
        } finally {
            // 构建完成后清除 Promise，允许下次构建
            this._buildPromise = null;
        }
    }

    private async _executeBuild(targetName: string): Promise<BuildResult> {
        // 发送开始编译消息
        eventEmitter.emit('pack-build-start', targetName);

        this._logger.debug(`Target(${targetName}) build started.`);

        let buildResult: BuildResult = {};
        const t1 = performance.now();
        try {
            buildResult = await this._build();
        } catch (err: any) {
            this._logger.error(`${err}, stack: ${err.stack}`);
            buildResult.err = err;
        } finally {
            this._firstBuild = false;
            const t2 = performance.now();
            this._logger.debug(`Target(${targetName}) ends with cost ${t2 - t1}ms.`);

            this._ready = true;

            // 发送编译完成消息
            eventEmitter.emit('pack-build-end', targetName);

            this._buildStarted = false;
        }

        return buildResult;
    }

    deleteCacheFile(filePath: string, error: Error) {
        if (!this._prerequisiteAssetMods.delete(filePath)) return;
        const missing = getMissingRelativeImport(error);
        if (missing?.[1]?.href === filePath) {
            this._waitingForDependency.set(filePath, missing);
        }
    }

    private restoreEntriesWithResolvedDependencies() {
        for (const [url, request] of this._waitingForDependency) {
            try {
                if (this._modLo.resolve(...request).isExternal) continue;
            } catch {
                // Leave the entry excluded until the dependency can be resolved.
                continue;
            }
            this._waitingForDependency.delete(url);
            this._prerequisiteAssetMods.add(url);
        }
    }

    private async _build(): Promise<BuildResult> {
        const clearableModLo = this._modLo as unknown as { clearResolveCache?: () => void };
        if (typeof clearableModLo.clearResolveCache === 'function') {
            clearableModLo.clearResolveCache();
        }
        const prerequisiteAssetMods = await this._getPrerequisiteAssetModsWithFilter();
        const buildEntries = [
            engineIndexModURL,
            prerequisiteImportsModURL,
            ...prerequisiteAssetMods,
        ];
        const cleanResolution = this._cleanResolutionNextTime;
        if (cleanResolution) {
            this._cleanResolutionNextTime = false;
        }
        if (cleanResolution) {
            console.debug('This build will perform a clean module resolution.');
        }
        let buildResult: BuildResult = {};
        const quickPackWithCache = this._quickPack as unknown as {
            _precompiledModuleCache?: Map<string, PrecompiledModuleItem>;
        };
        let precompiledCache: Map<string, PrecompiledModuleItem> | undefined;
        if (isPerfSwitchEnabled('scriptTransformWorkers')) {
            try {
                const earlyPromise = isPerfSwitchEnabled('scriptEarlyPrecompile') ? getEarlyPrecompilePromise(this._name) : undefined;
                if (earlyPromise) {
                    precompiledCache = await earlyPromise;
                    this._logger.debug(`Using early precompiled script cache (${precompiledCache.size} modules) for target ${this._name}.`);
                } else {
                    const urls = Array.from(new Set<string>([...prerequisiteAssetMods, engineIndexModURL, prerequisiteImportsModURL]));
                    const modLoInternal = this._modLo as unknown as {
                        _uuidMap: Map<string, string>;
                        _assetPrefixes: string[];
                        _memoryModules: Record<string, { source: string }>;
                    };
                    precompiledCache = await getScriptTransformPool().precompile(
                        this._name,
                        urls,
                        Array.from(modLoInternal._uuidMap.entries()),
                        modLoInternal._assetPrefixes.slice(),
                        Object.entries(modLoInternal._memoryModules).map(([href, m]) => [href, m.source] as [string, string]),
                    );
                }
            } catch (err) {
                this._logger.debug(`Script worker precompile skipped due to error: ${String(err)}`);
                precompiledCache = undefined;
            }
        }
        quickPackWithCache._precompiledModuleCache = precompiledCache;
        try {
            await wrapToSetImmediateQueue(this, async () => {
                buildResult = await this._quickPack.build(buildEntries, {
                    retryResolutionOnUnchangedModule: this._firstBuild,
                    cleanResolution: cleanResolution,
                });
            });
        } finally {
            quickPackWithCache._precompiledModuleCache = undefined;
        }

        return buildResult;

    }

    public async clearCache() {
        this._quickPack.clear();
        this._firstBuild = true;
    }

    public async applyAssetChanges(changes: readonly AssetChange[]) {
        // 如果正在构建，等待构建完成
        if (this._buildPromise) {
            this._logger.debug(`Target(${this._name}) build in progress, waiting before applying asset changes...`);
            await this._buildPromise;
        }
        this._ensureIdle();
        let hasScriptAdditionOrChange = false;
        for (const change of changes) {
            const uuid = change.uuid;
            // Note: "modified" directive is decomposed as "remove" and "add".
            if (change.type === AssetActionEnum.change ||
                change.type === AssetActionEnum.delete) {
                const oldURL = this._uuidURLMap.get(uuid);
                if (!oldURL) {
                    // As of now, we receive an asset modifying or changing directive
                    // but the asset was not processed by us before.
                    // This however can only happen when:
                    // - the asset is removed, and it's an plugin script;
                    // - the asset is modified from plugin script to non-plugin-script.
                    // Otherwise, something went wrong.
                    // But we could not distinguish the second reason from
                    // "received an error asset change directive"
                    // since we don't know the asset's previous status. So we choose to skip this check.
                    // this._logger.warn(`Unexpected: ${uuid} is not in registry.`);
                } else {
                    this._uuidURLMap.delete(uuid);
                    this._modLo.unsetUUID(oldURL);
                    const removedWaitingEntry = this._waitingForDependency.delete(oldURL);
                    const deleted = this._prerequisiteAssetMods.delete(oldURL) || removedWaitingEntry;
                    if (!deleted) {
                        this._logger.warn(`Unexpected: ${oldURL} is not in registry.`);
                    }
                }
            }
            if (change.type === AssetActionEnum.change ||
                change.type === AssetActionEnum.add) {
                if (change.isPluginScript) {
                    continue;
                }
                const { href: url } = change.url;
                this._uuidURLMap.set(uuid, url);
                this._modLo.setUUID(url, uuid);
                this._waitingForDependency.delete(url);
                this._prerequisiteAssetMods.add(url);
                hasScriptAdditionOrChange = true;
            }
        }

        if (hasScriptAdditionOrChange) this.restoreEntriesWithResolvedDependencies();

        // Update the import main module
        const prerequisiteImports = await this._getPrerequisiteAssetModsWithFilter();
        const source = (this._tentativePrerequisiteImportsMod ? makeTentativePrerequisiteImports : makePrerequisiteImportsMod)(prerequisiteImports);

        const entryUpdateStart = performance.now();
        if (OPTIMIZE_ENTRY_SOURCE_COMPILATION) {
            // 注意：.source 是一个 setter，其内部会更新 timestamp，导致每次都重新编译入口文件，如果项目比较大，入口文件的编译会非常耗时。
            // 这里优化，只有在有差异的情况下才去更新 source
            if (this._entryModSource.length !== source.length || this._entryModSource !== source) {
                this._entryModSource = this._entryMod.source = source;
            }
        } else {
            // 旧的逻辑是每次任意脚本变化，都重新设置入口 source，对大项目影响比较大
            this._entryModSource = this._entryMod.source = source;
        }
        this._logger.debug(`Update entry module: ${performance.now() - entryUpdateStart}ms.`);
    }

    public async setEngineIndexModuleSource(source: string): Promise<void> {
        // 如果正在构建，等待构建完成
        if (this._buildPromise) {
            this._logger.debug(`Target(${this._name}) build in progress, waiting before setting engine index module source...`);
            await this._buildPromise;
        }
        this._ensureIdle();
        this._engineIndexMod.source = source;
    }

    public async setAssetDatabaseDomains(assetDatabaseDomains: AssetDatabaseDomain[]): Promise<void> {
        // 如果正在构建，等待构建完成
        if (this._buildPromise) {
            this._logger.debug(`Target(${this._name}) build in progress, waiting before setting asset database domains...`);
            await this._buildPromise;
        }
        this._ensureIdle();
        this._setAssetDatabaseDomainsSync(assetDatabaseDomains);
    }

    private _setAssetDatabaseDomainsSync(assetDatabaseDomains: AssetDatabaseDomain[]): void {
        const { _userImportMap: userImportMap } = this;

        const importMap: ImportMap = {};
        const importMapURL = userImportMap ? userImportMap.url : new URL('foo:/bar');

        // Integrates builtin mappings, since all of builtin mappings are absolute, we do not need parse.
        importMap.imports = {};
        importMap.imports['cc'] = engineIndexModURL;
        const assetPrefixes: string[] = [];
        for (const assetDatabaseDomain of assetDatabaseDomains) {
            const assetDirURL = pathToFileURL(ps.join(assetDatabaseDomain.physical, ps.join(ps.sep))).href;
            importMap.imports[assetDatabaseDomain.root.href] = assetDirURL;
            assetPrefixes.push(assetDirURL);
        }

        if (userImportMap) {
            if (userImportMap.json.imports) {
                importMap.imports = {
                    ...importMap.imports,
                    ...userImportMap.json.imports,
                };
            }
            if (userImportMap.json.scopes) {
                for (const [scopeRep, specifierMap] of Object.entries(userImportMap.json.scopes)) {
                    const scopes = importMap.scopes ??= {};
                    scopes[scopeRep] = {
                        ...(scopes[scopeRep] ?? {}),
                        ...specifierMap,
                    };
                }
            }
        }

        this._logger.debug(
            `Our import map(${importMapURL}): ${JSON.stringify(importMap, undefined, 2)}`,
        );

        this._modLo.setImportMap(importMap, importMapURL);
        this._modLo.setAssetPrefixes(assetPrefixes);

        this._cleanResolutionNextTime = true;
    }

    private _dbInfos: DBInfo[] = [];
    private _buildStarted = false;
    private _buildPromise: Promise<BuildResult> | null = null;
    private _ready = false;
    private _name: string;
    private _engineIndexMod: MemoryModule;
    private _entryMod: MemoryModule;
    private _entryModSource = '';
    private _modLo: ModLo;
    private _sourceMaps?: boolean | 'inline';
    private _quickPack: QuickPack;
    private _quickPackLoaderContext: QuickPackLoaderContext;
    private readonly _waitingForDependency = new Map<string, MissingRelativeImport>();
    private _prerequisiteAssetMods: Set<string> = new Set();
    private _uuidURLMap: Map<string, string> = new Map();
    private _logger: Logger;
    private _firstBuild = true;
    private _cleanResolutionNextTime = true;
    private _respectToFeatureSetting: boolean;
    private _tentativePrerequisiteImportsMod: boolean;
    private _userImportMap: ImportMapWithURL | undefined;

    private async _getPrerequisiteAssetModsWithFilter() {
        const prerequisiteAssetMods = Array.from(this._prerequisiteAssetMods).sort();
        return prerequisiteAssetMods;
    }

    private _ensureIdle() {
        asserts(!this._buildStarted, 'Build is in progress, but a status change request is filed');
    }
}

interface IncrementalRecord {
    version: string;
    config: {
        previewTarget?: string;
    } & SharedSettings;
}

function matchObject(lhs: unknown, rhs: unknown) {
    return matchLhs(lhs, rhs);

    function matchLhs(lhs: unknown, rhs: unknown): boolean {
        if (Array.isArray(lhs)) {
            return Array.isArray(rhs) && lhs.length === rhs.length &&
                lhs.every((v, i) => matchLhs(v, rhs[i]));
        } else if (typeof lhs === 'object' && lhs !== null) {
            return typeof rhs === 'object'
                && rhs !== null
                && Object.keys(lhs).every((key) => matchLhs((lhs as any)[key], (rhs as any)[key]));
        } else if (lhs === null) {
            return rhs === null;
        } else {
            return lhs === rhs;
        }
    }
}
