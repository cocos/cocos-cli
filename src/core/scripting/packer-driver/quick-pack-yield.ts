import fs from 'fs-extra';
import { asserts } from '@cocos/creator-programming-common/lib/asserts';
import { outputJson } from '@cocos/creator-programming-quick-pack/lib/utils/fs-utils';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { runWithAsyncChunkWriteScope } from './quick-pack-async-write';

const DEFAULT_YIELD_BUDGET_MS = 12;
let yieldBudgetMs = DEFAULT_YIELD_BUDGET_MS;

class YieldBudget {
    private lastSliceStart = performance.now();
    public yieldCount = 0;

    async yieldIfNeeded(): Promise<void> {
        const now = performance.now();
        if (now - this.lastSliceStart < yieldBudgetMs) {
            return;
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        this.lastSliceStart = performance.now();
        this.yieldCount++;
    }
}

interface InspectRecordLike {
    linkCb: (() => Array<InspectRecordLike | undefined> | undefined) | null;
    dependencies?: Array<InspectRecordLike | undefined>;
}

async function instantiateAllYielding(inspectRecord: InspectRecordLike, visited: Set<InspectRecordLike>, budget: YieldBudget): Promise<void> {
    if (visited.has(inspectRecord)) {
        return;
    }
    visited.add(inspectRecord);
    if (inspectRecord.linkCb) {
        if (!inspectRecord.dependencies) {
            await budget.yieldIfNeeded();
            const deps = inspectRecord.dependencies = inspectRecord.linkCb();
            await budget.yieldIfNeeded();
            if (deps) {
                for (const dependency of deps) {
                    if (dependency) {
                        if (!visited.has(dependency) && dependency.linkCb && !dependency.dependencies) {
                            await instantiateAllYielding(dependency, visited, budget);
                        }
                    }
                    await budget.yieldIfNeeded();
                }
            }
        }
    }
}

type BuildFn = (this: any, specifiers: Iterable<string | URL>, options?: {
    retryResolutionOnUnchangedModule?: boolean;
    cleanResolution?: boolean;
}) => Promise<unknown>;

let installed = false;
let fallbackBuild: BuildFn | null = null;

async function runCooperativeBuildBody(thisArg: any, specifiers: Iterable<string | URL>, options?: {
    retryResolutionOnUnchangedModule?: boolean;
    cleanResolution?: boolean;
}): Promise<unknown> {
    const qp = thisArg;
    let unlockPromise: (() => Promise<void>) | undefined;
    try {
        unlockPromise = await qp._middleware.lock();
    } catch (err) {
        qp._logger.debug(`QuickPack.build, lock file failed!, workspace: ${qp._middleware.workspace}, err: ${err}`);
    }
    const unlock = async () => {
        try {
            if (unlockPromise) {
                await unlockPromise();
            }
        } catch (err) {
            await qp._middleware.unlock();
            qp._logger.debug(`QuickPack.build, unlock file failed!, workspace: ${qp._middleware.workspace}, err: ${err}`);
        } finally {
            unlockPromise = undefined;
        }
    };
    const save = async () => {
        try {
            const serializedMainRecord = qp._serializeMainRecord();
            const serializedAssemblyRecord = qp._chunkWriter.serializeRecord();
            const mainRecordPathTemp = qp._middleware.mainRecordPath + '.tmp';
            const assemblyRecordPathTemp = qp._middleware.assemblyRecordPath + '.tmp';
            await Promise.all([
                qp._chunkWriter.persistToTempFiles(),
                outputJson(mainRecordPathTemp, serializedMainRecord, { encoding: 'utf8' }),
                outputJson(assemblyRecordPathTemp, serializedAssemblyRecord, { encoding: 'utf8' }),
            ]);
            qp._chunkWriter.renameTempFiles();
            if (fs.pathExistsSync(mainRecordPathTemp)) {
                fs.renameSync(mainRecordPathTemp, qp._middleware.mainRecordPath);
            } else {
                console.error(`[QuickPack.build] rename, temp file (${mainRecordPathTemp}) doesn't exist`);
            }
            if (fs.pathExistsSync(assemblyRecordPathTemp)) {
                fs.renameSync(assemblyRecordPathTemp, qp._middleware.assemblyRecordPath);
            } else {
                console.error(`[QuickPack.build] rename, temp file (${assemblyRecordPathTemp}) doesn't exist`);
            }
        } catch (e) {
            console.error('[QuickPack.build] save error=', e);
        }
    };

    const budget = new YieldBudget();
    try {
        const context = {
            modules: new Map(),
            cleanResolution: options?.cleanResolution ?? false,
            retryResolutionOnUnchangedModule: options?.retryResolutionOnUnchangedModule ?? false,
        };
        const chunkAlias: Record<string, string> = {};
        for (const specifier of specifiers) {
            await budget.yieldIfNeeded();
            const url: URL | undefined = qp._resolveEntry(typeof specifier === 'string' ? specifier : specifier.href);
            if (!url) {
                continue;
            }
            const inspectRecord = qp._getOrCreateInspectRecord(url, context);
            await instantiateAllYielding(inspectRecord, new Set(), budget);
            const moduleRecord = qp._moduleRecords[url.href];
            if (!moduleRecord) {
                qp._logger.debug(`Entry ${url} did not library a chunk.`);
                continue;
            }
            const chunk = qp._chunkWriter.getChunk(moduleRecord.chunkId);
            chunkAlias[typeof specifier === 'string' ? specifier : specifier.href] = moduleRecord.chunkId;
            asserts(chunk);
        }
        qp._chunkWriter.setEntryChunks(chunkAlias);
        await save();
        return {
            depsGraph: qp._getDepsGraphFromModuleRecords(),
        };
    } catch (e) {
        try {
            const errFile = (e as { file?: string })?.file;
            qp._chunkWriter.removeEntry(errFile);
            qp._removeFromDeps(errFile);
            await save();
        } catch (saveError) {
            qp._logger.error(`[QuickPack.build] save failed in catch: ${saveError}`);
        }
        throw e;
    } finally {
        await unlock();
    }
}

function cooperativeBuild(this: any, specifiers: Iterable<string | URL>, options?: {
    retryResolutionOnUnchangedModule?: boolean;
    cleanResolution?: boolean;
}): Promise<unknown> {
    if (!isPerfSwitchEnabled('quickPackCooperativeYield')) {
        if (!fallbackBuild) {
            throw new Error('[quick-pack-yield] fallback build is not captured');
        }
        return fallbackBuild.call(this, specifiers, options);
    }
    if (isPerfSwitchEnabled('quickPackAsyncChunkWrite')) {
        return runWithAsyncChunkWriteScope(this._chunkWriter, () => runCooperativeBuildBody(this, specifiers, options));
    }
    return runCooperativeBuildBody(this, specifiers, options);
}

export function installQuickPackCooperativeYield(): void {
    if (installed) {
        return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { QuickPack } = require('@cocos/creator-programming-quick-pack/lib/quick-pack');
    if (typeof QuickPack?.prototype?.build !== 'function') {
        throw new Error('[quick-pack-yield] unexpected QuickPack shape: prototype.build missing');
    }
    fallbackBuild = QuickPack.prototype.build;
    QuickPack.prototype.build = cooperativeBuild;
    installed = true;
}

export function uninstallQuickPackCooperativeYield(): void {
    if (!installed) {
        return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { QuickPack } = require('@cocos/creator-programming-quick-pack/lib/quick-pack');
    if (fallbackBuild) {
        QuickPack.prototype.build = fallbackBuild;
    }
    fallbackBuild = null;
    yieldBudgetMs = DEFAULT_YIELD_BUDGET_MS;
    installed = false;
}

export function setQuickPackYieldBudgetMsForTest(ms: number): void {
    yieldBudgetMs = ms;
}
