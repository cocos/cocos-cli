import os from 'node:os';
import { getImageStage } from './image-stage-startup';
import fs from 'node:fs';
import path from 'node:path';
import { Asset, AssetActionEnum, VirtualAsset } from '@cocos/asset-db';
import { setDistributedImportExecHandler, getFsDirEntryCacheStats } from '@cocos/asset-db';
import Project from '../../project';
import { GlobalPaths } from '../../../global';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { DistributedImportPool, getSerialPipelineInflightDepth, getPreImportDirectoryScheduleScore } from './pool';
import { estimateDistributedJobMs, estimateCalibratedDistributedJobMs } from './estimate-job-ms';
import { getSmallFbxPreconvertPromise, getEarliestFbxPreconvertPromise, isSmallFbxPreconvertEnabled, isGiantFbxWorkerImportEnabled, MIN_EARLIEST_FBX_BYTES } from '../manager/fbx-earliest-preconvert';
import { buildPrescanSnapshotEntries, writePrescanSnapshotAtomic, PrescanSnapshotData } from './prescan-snapshot';
import { buildLazyUuidSourceIndex, writeLazyUuidSourceIndexAtomic } from './lazy-uuid-index';
import { markStartup, flushStartup } from './startup-trace';
import { preparePoolJobMeta } from './job-meta-transfer';
import {
    DistributedDBInfoPayload,
    DistributedImportJob,
    DistributedImportResult,
    WorkerTimingSnapshot,
    DistributedWorkerInitPayload,
    SerializedAssetNode,
} from './types';

const EXCLUDED_IMPORTERS = new Set(['javascript', 'typescript', 'effect', 'effect-header']);

const FAST_MAIN_FBX_EXCLUDED = new Set(['fbx']);
export function isImporterExcludedFromDistributed(importerName: string, fast: boolean, localDirectory = false): boolean {
    if (EXCLUDED_IMPORTERS.has(importerName)) return true;
    if (fast && FAST_MAIN_FBX_EXCLUDED.has(importerName)) return true;
    if (localDirectory && importerName === 'directory') return true;
    return false;
}

export function getFastDistributedWorkerCount(cpuCount: number): number {
    const n = Math.max(1, Math.floor(cpuCount) || 1);
    return Math.max(1, Math.min(8, Math.floor(n / 2)));
}

export function getScaledFastDistributedWorkerCount(cpuCount: number): number {
    const n = Math.max(1, Math.floor(cpuCount) || 1);
    return Math.max(1, Math.min(24, Math.floor(n / 2)));
}

export function getFastDistributedPoolConcurrency(raw: string | undefined = process.env.COCOS_PERF_FAST_DISTRIBUTED_INFLIGHT): number {
    if (raw === undefined || raw.trim() === '') return 1;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(4, n);
}

type DistributedMode = 'legacy' | 'fast' | null;
let activeMode: DistributedMode = null;
let earlyPoolDeferringDbs = false;

export interface DistributedPoolSizing {
    cpusCount: number;
    workerCount: number;
    poolConcurrency: number;
    maxInFlightPerWorker: number;
    serialPipeline: boolean;
    scaleWorkers: boolean;
}

export function getDistributedPoolSizing(fast: boolean, cpusCount: number): DistributedPoolSizing {
    const scaleWorkers = fast && isPerfSwitchEnabled('distributedWorkerScale');
    const workerOverride = fast ? process.env.COCOS_PERF_FAST_WORKERS : undefined;
    const workerCount = workerOverride && /^[1-8]$/.test(workerOverride)
        ? Math.min(Math.max(1, cpusCount), Number(workerOverride))
        : scaleWorkers ? getScaledFastDistributedWorkerCount(cpusCount) : getDistributedWorkerCount(fast, cpusCount);
    const serialPipeline = fast && isPerfSwitchEnabled('fastDistributedSerialPipeline');
    const poolConcurrency = serialPipeline ? 1 : (fast ? getFastDistributedPoolConcurrency() : 4);
    const maxInFlightPerWorker = serialPipeline ? getSerialPipelineInflightDepth() : (fast ? poolConcurrency : 4);
    return { cpusCount, workerCount, poolConcurrency, maxInFlightPerWorker, serialPipeline, scaleWorkers };
}

export function buildDistributedPoolPayload(
    fast: boolean,
    projectPath: string,
    enginePath: string | undefined,
    dbs: DistributedDBInfoPayload[],
    sizing: DistributedPoolSizing,
    options?: { deferDbSetup?: boolean },
): DistributedWorkerInitPayload {
    const payload: DistributedWorkerInitPayload = {
        projectPath,
        enginePath,
        dbs,
        readOnlyBoot: fast,
        sharpConcurrency: fast ? Math.max(1, Math.min(8, Math.floor(sizing.cpusCount / Math.max(1, sizing.workerCount)))) : undefined,
        poolConcurrency: fast ? sizing.poolConcurrency : undefined,
    };
    if (options?.deferDbSetup) {
        payload.deferDbSetup = true;
    }
    return payload;
}

/**
 * 在 launcher.init() 完成（Project.open 与 engine 选择已就绪）之后、engine 包 initEngine 之前提前拉起 worker 核心引导。
 * 此阶段 init payload 不带 dbs 且 deferDbSetup=true，worker 只跑 readOnly 核心初始化，不发 ready；
 * 等 assetDBManager.start() 调 startDistributedImport 时再下发 init-dbs 补齐数据库配置并完成 prescan 后发 ready。
 */
function notifyWorkersLazyUuidIndex(pool: DistributedImportPool, message: { type: 'lazy-uuid-index'; path: string }): void {
    const sender = (pool as unknown as { sendControlToAll?: (msg: unknown) => void }).sendControlToAll;
    if (typeof sender !== 'function') {
        console.warn('[lazy-uuid-index] pool has no sendControlToAll method (non-standard or mocked pool), skip sending uuid index control message');
        return;
    }
    try {
        markStartup(message.path ? 'index-broadcast' : 'index-build-failed');
        sender.call(pool, message);
    } catch (err) {
        console.warn(`[lazy-uuid-index] send control message threw: ${(err as Error)?.message || String(err)}`);
    }
}

export function startEarlyWorkerPoolCore(projectPath: string): void {
    if (!isPerfSwitchEnabled('earlyWorkerPoolBootstrap') || !isPerfSwitchEnabled('fastDistributedImport') || isPerfSwitchEnabled('distributedImport')) {
        return;
    }
    if (activePool || activeMode) {
        return;
    }
    if (isPerfSwitchEnabled('workerPrescanOverlap') || isPerfSwitchEnabled('workerPrescanSnapshot') || isPerfSwitchEnabled('workerLazyPrescanIndex')) {
        console.warn('[early-worker-pool] skip early bootstrap because workerPrescanOverlap/workerPrescanSnapshot/workerLazyPrescanIndex is enabled; will use normal pool start');
        return;
    }
    const enginePath = GlobalPaths.enginePath;
    if (!projectPath || !enginePath) {
        console.warn('[early-worker-pool] skip early bootstrap: projectPath or enginePath missing; will use normal pool start');
        return;
    }
    let pool: DistributedImportPool | null = null;
    try {
        const cpusCount = typeof os.cpus === 'function' ? (os.cpus().length || 8) : 8;
        const sizing = getDistributedPoolSizing(true, cpusCount);
        const payload = buildDistributedPoolPayload(true, projectPath, enginePath, [], sizing, { deferDbSetup: true });
        pool = new DistributedImportPool(sizing.workerCount, sizing.maxInFlightPerWorker, 60_000);
        pool.start(payload);
        activePool = pool;
        earlyPoolDeferringDbs = true;
        console.log(`[early-worker-pool] early pool forked workers=${sizing.workerCount} maxInFlightPerWorker=${sizing.maxInFlightPerWorker}`);
    } catch (err) {
        console.warn(`[early-worker-pool] early bootstrap failed, fallback to normal pool start: ${(err as Error)?.message || String(err)}`);
        if (activePool === pool) {
            activePool = null;
        }
        earlyPoolDeferringDbs = false;
        if (pool) {
            void pool.dispose().catch(disposeErr => console.warn(`[early-worker-pool] cleanup failed pool dispose error: ${(disposeErr as Error)?.message || String(disposeErr)}`));
        }
    }
}

interface DataManagerInternal {
    dataMap: Record<string, Record<string, unknown>>;
}

let activePool: DistributedImportPool | null = null;
let nextJobId = 1;
const distStats = { dispatched: 0, succeeded: 0, failedFallback: 0, skipped: 0 };
const timingStats = {
    firstDispatchAtMs: -1,
    lastFinishAtMs: 0,
    runJobMsSum: 0,
    ipcMsSum: 0,
    applyMsSum: 0,
    replayMsSum: 0,
    workers: {} as Record<number, unknown>,
    slowestJobs: [] as Array<{ ms: number; importer: string; file: string }>,
};
const tPoolStart = Date.now();
let poolLogged = false;
let giantFbxDelegatedCount = 0;
let directoryPriorityBoostedCount = 0;
let prescanSnapshotFileToCleanup: string | null = null;
let prescanSnapshotWritePromise: Promise<void> | null = null;
let lazyUuidIndexFileToCleanup: string | null = null;
let lazyUuidIndexWritePromise: Promise<void> | null = null;
let deferredLazyIndexTrigger: ((reason: string) => void) | null = null;
let deferredLazyIndexTimer: ReturnType<typeof setTimeout> | null = null;

export function triggerDeferredLazyUuidIndex(reason: string): void {
    const fn = deferredLazyIndexTrigger;
    if (!fn) return;
    deferredLazyIndexTrigger = null;
    if (deferredLazyIndexTimer) {
        clearTimeout(deferredLazyIndexTimer);
        deferredLazyIndexTimer = null;
    }
    fn(reason);
}
let lagTimer: ReturnType<typeof setInterval> | null = null;
const loopLag = { maxMs: 0, over100MsSum: 0, samples: 0 };


function getDistributedWorkerCount(fast: boolean, cpus: number): number {
    if (fast) return getFastDistributedWorkerCount(cpus);
    return Math.min(4, Math.max(2, cpus - 4));
}

function findNodeByUuid(root: VirtualAsset, uuid: string): VirtualAsset | null {
    if (root.uuid === uuid) return root;
    const subs = (root.subAssets || {}) as Record<string, VirtualAsset>;
    for (const k of Object.keys(subs)) {
        const found = findNodeByUuid(subs[k], uuid);
        if (found) return found;
    }
    return null;
}

function createMissingSubAsset(meta: Record<string, unknown>, db: unknown): VirtualAsset {
    return new VirtualAsset(meta as never, String(meta.name || ''), String(meta.id || ''), db as never);
}

export function startDistributedImport(assetDBManager: unknown): void {
    const mode: DistributedMode = isPerfSwitchEnabled('fastDistributedImport') ? 'fast' : (isPerfSwitchEnabled('distributedImport') ? 'legacy' : null);
    if (!mode) {
        return;
    }
    const reusingEarlyPool = Boolean(activePool && earlyPoolDeferringDbs);
    if (activePool && !reusingEarlyPool) {
        return;
    }
    activeMode = mode;
    const fast = mode === 'fast';
    giantFbxDelegatedCount = 0;
    directoryPriorityBoostedCount = 0;
    if (isPerfSwitchEnabled('preImportDirectoryPriority')) console.log('[dir-prio] enabled score=' + getPreImportDirectoryScheduleScore());
    distStats.dispatched = 0; distStats.succeeded = 0; distStats.failedFallback = 0; distStats.skipped = 0;
    timingStats.workers = {}; timingStats.slowestJobs = []; timingStats.runJobMsSum = 0; timingStats.ipcMsSum = 0; timingStats.applyMsSum = 0; timingStats.replayMsSum = 0; timingStats.lastFinishAtMs = 0; timingStats.firstDispatchAtMs = -1;
    poolLogged = false;
    const mgr = assetDBManager as { assetDBMap: Record<string, { options: Record<string, unknown> }> };
    const dbs = Object.entries(mgr.assetDBMap).map(([name, db]) => ({
        name,
        options: JSON.parse(JSON.stringify(db.options)) as Record<string, unknown>,
    }));
    if (dbs.length === 0) {
        activeMode = null;
        if (reusingEarlyPool && activePool) {
            const orphan = activePool;
            activePool = null;
            earlyPoolDeferringDbs = false;
            void orphan.dispose().catch(err => console.warn(`[early-worker-pool] dispose on empty dbs failed: ${(err as Error)?.message || String(err)}`));
        }
        return;
    }

    const sizing = getDistributedPoolSizing(fast, typeof os.cpus === 'function' ? (os.cpus().length || 8) : 8);
    const workerCount = sizing.workerCount;
    const poolConcurrency = sizing.poolConcurrency;
    const maxInFlightPerWorker = sizing.maxInFlightPerWorker;
    const serialPipeline = sizing.serialPipeline;
    const scaleWorkers = sizing.scaleWorkers;
    const payload = buildDistributedPoolPayload(fast, Project.path, GlobalPaths.enginePath, dbs, sizing);
    if (!reusingEarlyPool && fast && isPerfSwitchEnabled('macroPrecomputedForWorkers')) {
        try {
            const { getOrCollectMacroDescriptors } = require('../../engine/dynamic-metadata') as typeof import('../../engine/dynamic-metadata');
            payload.macroDescriptors = getOrCollectMacroDescriptors(GlobalPaths.enginePath);
            if (payload.macroDescriptors) {
                console.log(`[macro-precomputed] main attached macroDescriptors count=${payload.macroDescriptors.length}`);
            }
        } catch (err) {
            console.warn(`[macro-precomputed] main failed to prepare macro descriptors, workers will compute locally: ${(err as Error)?.message || String(err)}`);
        }
    }
    loopLag.maxMs = 0; loopLag.over100MsSum = 0; loopLag.samples = 0;
    prescanSnapshotFileToCleanup = null;
    prescanSnapshotWritePromise = null;
    lazyUuidIndexFileToCleanup = null;
    lazyUuidIndexWritePromise = null;
    deferredLazyIndexTrigger = null;
    if (deferredLazyIndexTimer) {
        clearTimeout(deferredLazyIndexTimer);
        deferredLazyIndexTimer = null;
    }
    let lastTick = Date.now();
    lagTimer = setInterval(() => {
        const now = Date.now();
        const drift = now - lastTick - 100;
        lastTick = now;
        loopLag.samples++;
        if (drift > loopLag.maxMs) loopLag.maxMs = drift;
        if (drift > 100) loopLag.over100MsSum += drift - 100;
    }, 100);
    lagTimer.unref?.();
    const usePrescanSnapshot = !reusingEarlyPool && fast && isPerfSwitchEnabled('workerPrescanSnapshot');
    if (usePrescanSnapshot) {
        payload.usePrescanSnapshot = true;
    }
    const useLazyPrescanIndex = !reusingEarlyPool && fast && isPerfSwitchEnabled('workerLazyPrescanIndex');
    if (useLazyPrescanIndex) {
        payload.useLazyPrescanIndex = true;
    }
    const buildSnapshotOnMain = usePrescanSnapshot || useLazyPrescanIndex;
    const pool = reusingEarlyPool && activePool ? activePool : new DistributedImportPool(workerCount, maxInFlightPerWorker, fast ? 60_000 : undefined);
    if (serialPipeline) {
        console.log(`[serial-pipeline] enabled depth=${maxInFlightPerWorker} workerSerial=${poolConcurrency} workerCount=${workerCount}`);
    }
    if (scaleWorkers) {
        console.log(`[distributed-worker-scale] workerCount=${workerCount} poolConcurrency=${poolConcurrency} sharpConcurrency=${payload.sharpConcurrency}`);
    }
    if (reusingEarlyPool) {
        earlyPoolDeferringDbs = false;
        pool.sendControlToAll({ type: 'init-dbs', dbs });
        console.log(`[early-worker-pool] delivered deferred dbs to early pool dbCount=${dbs.length} workerCount=${workerCount}`);
    } else {
        pool.start(payload);
    }
    activePool = pool;

    if (fast && isPerfSwitchEnabled('workerLazyDiskPrescan')) {
        const indexPath = path.join(Project.path, 'temp', 'distributed-prescan', `lazy-uuid-index-${process.pid}.json`);
        lazyUuidIndexFileToCleanup = indexPath;
        const indexInputs = dbs.map(d => ({ name: d.name, target: String(d.options.target) }));
        if (isPerfSwitchEnabled('lazyUuidIndexBoundedIo')) {
            markStartup('index-start');
            const tReq0 = Date.now();
            lazyUuidIndexWritePromise = new Promise<void>((resolve) => {
                let settled = false;
                let timer: NodeJS.Timeout | null = null;
                const finish = (ok: boolean) => {
                    if (settled) return;
                    settled = true;
                    if (timer) { clearTimeout(timer); timer = null; }
                    try {
                        notifyWorkersLazyUuidIndex(pool, { type: 'lazy-uuid-index', path: ok ? indexPath : '' });
                    } catch (fwdErr) {
                        console.warn(`[lazy-uuid-index] forward index notify failed: ${(fwdErr as Error)?.message || String(fwdErr)}`);
                    }
                    resolve();
                };
                pool.onLazyUuidIndexBuilt = (info) => {
                    if (info && typeof info.path === 'string' && info.path.length > 0) {
                        const totalMs = Date.now() - tReq0;
                        console.log(`[lazy-uuid-index] worker-0 offload index built and forwarded in ${totalMs} ms (workerBuildMs=${info.ms ?? -1})`);
                        finish(true);
                    } else {
                        console.warn(`[lazy-uuid-index] worker-0 reported index build failure: ${(info && info.error) || 'unknown'}`);
                        finish(false);
                    }
                };
                timer = setTimeout(() => {
                    console.warn(`[lazy-uuid-index] timed out waiting worker-0 index build after 12000 ms, notifying workers to fallback without uuid index map`);
                    finish(false);
                }, 12000);
                timer.unref?.();
                try {
                    const dispatched = pool.sendControlToSlot(0, { type: 'build-lazy-uuid-index', path: indexPath, inputs: indexInputs });
                    if (!dispatched) {
                        finish(false);
                    }
                } catch (sendErr) {
                    console.warn(`[lazy-uuid-index] failed to dispatch index build to worker 0: ${(sendErr as Error)?.message || String(sendErr)}`);
                    finish(false);
                }
            });
        } else if (isPerfSwitchEnabled('lazyUuidIndexAfterPreStat')) {
            const tGate0 = Date.now();
            lazyUuidIndexWritePromise = new Promise<void>((resolve) => {
                deferredLazyIndexTrigger = (reason: string) => {
                    void (async () => {
                        markStartup('index-start');
                        const tBuild0 = Date.now();
                        try {
                            const data = await buildLazyUuidSourceIndex(indexInputs);
                            await writeLazyUuidSourceIndexAtomic(indexPath, data);
                            notifyWorkersLazyUuidIndex(pool, { type: 'lazy-uuid-index', path: indexPath });
                            const buildWriteMs = Date.now() - tBuild0;
                            console.log(`[lazy-uuid-index] main shared uuid-source index ready dbCount=${Object.keys(data.dbs).length}`);
                            console.log(`[lazy-uuid-index] after-preStat deferred index ready reason=${reason} triggerDelayMs=${tBuild0 - tGate0} buildWriteMs=${buildWriteMs}`);
                        } catch (err) {
                            console.warn(`[lazy-uuid-index] deferred build/write failed, notifying workers to fallback without uuid index map: ${(err as Error)?.message || String(err)}`);
                            try {
                                notifyWorkersLazyUuidIndex(pool, { type: 'lazy-uuid-index', path: '' });
                            } catch (notifyErr) {
                                console.warn(`[lazy-uuid-index] deferred fallback notify failed: ${(notifyErr as Error)?.message || String(notifyErr)}`);
                            }
                        } finally {
                            resolve();
                        }
                    })();
                };
            });
            deferredLazyIndexTimer = setTimeout(() => {
                deferredLazyIndexTimer = null;
                console.warn('[lazy-uuid-index] after-preStat gate fallback timer fired after 6000 ms without preStat callback, starting index build immediately');
                triggerDeferredLazyUuidIndex('fallback-timeout-6s');
            }, 6000);
            deferredLazyIndexTimer.unref?.();
        } else {
            lazyUuidIndexWritePromise = (async () => {
                try {
                    markStartup('index-start');
                    const threaded = isPerfSwitchEnabled('indexThread');
                    const publish = !threaded && !buildSnapshotOnMain && indexInputs[0]?.name === 'internal'
                        && isPerfSwitchEnabled('uuidEarlyDb') && !isPerfSwitchEnabled('workerPrescanOverlap')
                        && !isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency') ? pool.beginEarlyInternal() : undefined;
                    let fromThread = threaded;
                    const data = threaded ? await import('./index-thread').then(({ runIndexThread }) => runIndexThread(indexInputs))
                        .catch(error => {
                            fromThread = false;
                            markStartup('index-thread-fallback');
                            console.warn('[index-thread] fallback', error);
                            return buildLazyUuidSourceIndex(indexInputs);
                        }) : await buildLazyUuidSourceIndex(indexInputs, !!publish, publish);
                    await writeLazyUuidSourceIndexAtomic(indexPath, data);
                    if (fromThread) console.log('[index-thread] published');
                    notifyWorkersLazyUuidIndex(pool, { type: 'lazy-uuid-index', path: indexPath });
                    console.log(`[lazy-uuid-index] main shared uuid-source index ready dbCount=${Object.keys(data.dbs).length}`);
                } catch (err) {
                    console.warn(`[lazy-uuid-index] build/write failed, notifying workers to fallback without uuid index map: ${(err as Error)?.message || String(err)}`);
                    notifyWorkersLazyUuidIndex(pool, { type: 'lazy-uuid-index', path: '' });
                } finally {
                    if (isPerfSwitchEnabled('uuidEarlyDb')) pool.endEarlyInternal();
                }
            })();
        }
    }

    if (buildSnapshotOnMain) {
        const snapshotPath = path.join(Project.path, 'temp', 'distributed-prescan', `prescan-${process.pid}.json`);
        prescanSnapshotFileToCleanup = snapshotPath;
        prescanSnapshotWritePromise = (async () => {
            try {
                const data: PrescanSnapshotData = { version: 1, dbs: {} };
                await Promise.all(dbs.map(async (d) => {
                    data.dbs[d.name] = await buildPrescanSnapshotEntries(String(d.options.target));
                }));
                await writePrescanSnapshotAtomic(snapshotPath, data);
                pool.sendControlToAll({ type: 'prescan-snapshot', path: snapshotPath });
                const totalEntries = Object.values(data.dbs).reduce((acc, arr) => acc + arr.length, 0);
                console.log(`[prescan-snapshot] snapshot ready dbCount=${Object.keys(data.dbs).length} entries=${totalEntries} path=${snapshotPath}`);
            } catch (err) {
                console.warn(`[prescan-snapshot] build/write failed, notifying workers to fallback to local scan: ${(err as Error)?.message || err}`);
                pool.sendControlToAll({ type: 'prescan-snapshot', path: '' });
            }
        })();
    }

    // Synchronous local Effect builds can starve IPC while the shared UUID index
    // is being published. Yield only those builds, once per pool, before compilation.
    const waitForEffectBoot = fast && isPerfSwitchEnabled('effectWaitWorkerReady')
        && isPerfSwitchEnabled('workerLazyDiskPrescan') && !isPerfSwitchEnabled('effectBuildChild')
        ? pool.createEffectBootGate() : undefined;
    setDistributedImportExecHandler(async (database, asset, importer, dirty) => {
        try {
            if (!(asset instanceof Asset)) {
                return undefined;
            }
            if (asset.action !== AssetActionEnum.add) { distStats.skipped++; return undefined; }
            if (waitForEffectBoot && importer.name === 'effect') await waitForEffectBoot();
            const smallFbxMode = activeMode === 'fast' && isSmallFbxPreconvertEnabled();
            const giantFbxMode = activeMode === 'fast' && isGiantFbxWorkerImportEnabled();
            const localDir = activeMode === 'fast' && isPerfSwitchEnabled('localDirectoryImport');
            if (isImporterExcludedFromDistributed(importer.name, activeMode === 'fast' && !smallFbxMode && !giantFbxMode, localDir)) { distStats.skipped++; return undefined; }
            if (asset.userData && (asset.userData as { isPlugin?: boolean }).isPlugin) { distStats.skipped++; return undefined; }
            const modeStillOn = activeMode === 'fast' ? isPerfSwitchEnabled('fastDistributedImport') : isPerfSwitchEnabled('distributedImport');
            if (!activeMode || !modeStillOn) { distStats.skipped++; return undefined; }
            if ((smallFbxMode || giantFbxMode) && importer.name === 'fbx') {
                let fbxSize = 0;
                try {
                    fbxSize = fs.statSync(asset.source).size;
                } catch (statErr) {
                    console.warn(`[fbx-preconvert] statSync failed for ${asset.source}, keep on main: ${(statErr as Error)?.message || statErr}`);
                    distStats.skipped++;
                    return undefined;
                }
                if (fbxSize >= MIN_EARLIEST_FBX_BYTES) {
                    // 巨模型：只有 giantFbxWorkerImport 开启且最早预转换 Promise 已同步登记时才在等预转换完成后委派给 worker；否则保持主进程本地导入。
                    if (!giantFbxMode) { distStats.skipped++; return undefined; }
                    const giantPre = getEarliestFbxPreconvertPromise(asset.source);
                    if (!giantPre) { distStats.skipped++; return undefined; }
                    try {
                        await giantPre;
                    } catch (preErr) {
                        console.warn(`[giant-fbx-worker] giant preconvert promise rejected for ${asset.source}, delegate anyway after main finished: ${(preErr as Error)?.message || preErr}`);
                    }
                    giantFbxDelegatedCount++;
                    console.log(`[giant-fbx-worker] delegating preconverted giant fbx to worker: ${asset.source} size=${fbxSize}`);
                } else {
                    if (!smallFbxMode) { distStats.skipped++; return undefined; }
                    const prePromise = getSmallFbxPreconvertPromise(asset.source);
                    if (prePromise) {
                        try {
                            await prePromise;
                        } catch (preErr) {
                            console.warn(`[fbx-small-preconvert] preconvert promise rejected for ${asset.source}, delegate anyway: ${(preErr as Error)?.message || preErr}`);
                        }
                    }
                }
            }

            const job: DistributedImportJob = {
                id: nextJobId++,
                dbName: database.options.name,
                source: asset.source,
                importerName: importer.name,
                meta: preparePoolJobMeta(asset.meta as unknown as Record<string, unknown>, isPerfSwitchEnabled('poolMetaIpcCloneSkip')),
                imported: asset.imported,
                invalid: asset.invalid,
                versionCode: asset.versionCode || 0,
                init: Boolean((asset as unknown as { init?: boolean }).init),
                action: Number(asset.action),
                dirty,
                size: (() => { try { return fs.statSync(asset.source).size; } catch (err) { console.warn(`[distributed-import] statSync failed for ${asset.source}: ${(err as Error)?.message || err}`); return 0; } })(),
            };
            const estimateFn = isPerfSwitchEnabled('lptCalibratedEstimate') ? estimateCalibratedDistributedJobMs : estimateDistributedJobMs;
            if (job.importerName === 'directory' && isPerfSwitchEnabled('preImportDirectoryPriority')) {
                job.estimatedMs = getPreImportDirectoryScheduleScore();
                directoryPriorityBoostedCount++;
            } else {
                job.estimatedMs = estimateFn({ importerName: job.importerName, size: job.size, source: job.source });
                // Internal completion gates scene prewarming. Keep the directory
                // barrier, very large models and HDR above the ordinary jobs.
                if (fast && job.dbName === 'internal' && isPerfSwitchEnabled('internalPriority')) {
                    job.estimatedMs += 120;
                }
            }
            if (job.importerName === 'image') {
                const stage = getImageStage(database);
                if (stage) {
                    job.preparedPng = stage.takePng(job.source);
                    const pending = stage.takeHdr(job.source);
                    if (pending) job.hdrBake = await pending;
                }
            }
            if (!job.hdrBake && job.importerName === 'image' && job.source.endsWith('.hdr') && isPerfSwitchEnabled('hdrEarlyBake')) {
                const { prepareHdrBake } = await import('./hdr-early-bake');
                job.hdrBake = await prepareHdrBake(job, GlobalPaths.staticDir);
            }
            distStats.dispatched++;
            const r0 = Date.now();
            if (timingStats.firstDispatchAtMs < 0) timingStats.firstDispatchAtMs = r0 - tPoolStart;
            let result: DistributedImportResult;
            try {
                result = await pool.runJob(job);
            } catch (jobErr) {
                console.warn(`[distributed-import] pool job failed, fallback to local import for ${asset.source}: ${(jobErr as Error)?.message || jobErr}`);
                distStats.failedFallback++;
                return undefined;
            } finally {
                if (job.hdrBake) {
                    const { disposeHdrBake } = await import('./hdr-early-bake');
                    disposeHdrBake(job.hdrBake);
                }
            }
            const r1 = Date.now();
            if (isPerfSwitchEnabled('startupTrace')) markStartup('result', job.id, job.dbName, job.importerName);
            timingStats.runJobMsSum += r1 - r0;
            timingStats.ipcMsSum += result.ipcMs || 0;
            if (!result.ok || !result.root) {
                console.warn(`[distributed-import] worker reported error for ${asset.source}, fallback to local import: ${result.error || 'empty result'}`);
                distStats.failedFallback++;
                return undefined;
            }
            distStats.succeeded++;

            const rootData = result.root;
            await applyTreeToMain(database, asset, rootData);
            const r2 = Date.now();
            timingStats.applyMsSum += r2 - r1;

            for (const call of result.depCalls || []) {
                const dmgr = database.dependencyManager as unknown as {
                    add: (type: string, key: string, dep: string | string[]) => void;
                    remove: (type: string, key: string) => void;
                };
                if (call.method === 'add' && call.args.length >= 3) {
                    dmgr.add(String(call.args[0]), String(call.args[1]), call.args[2] as string | string[]);
                } else if (call.method === 'remove' && call.args.length >= 2) {
                    dmgr.remove(String(call.args[0]), String(call.args[1]));
                }
            }

            for (const ev of result.events || []) {
                const target = (ev.targetUuid && findNodeByUuid(asset, ev.targetUuid)) || asset;
                database.emit(ev.event, target);
            }
            const r3 = Date.now();
            timingStats.replayMsSum += r3 - r2;
            timingStats.lastFinishAtMs = r3 - tPoolStart;
            if (result.workerTiming && typeof result.workerIndex === 'number') {
                timingStats.workers[result.workerIndex] = result.workerTiming;
            }
            const totalMs = r1 - r0;
            if (timingStats.slowestJobs.length < 12 || totalMs > timingStats.slowestJobs[timingStats.slowestJobs.length - 1].ms) {
                timingStats.slowestJobs.push({ ms: totalMs, importer: job.importerName, file: String(asset.source || '').slice(-48) });
                timingStats.slowestJobs.sort((a, b) => b.ms - a.ms);
                if (timingStats.slowestJobs.length > 12) timingStats.slowestJobs.length = 12;
            }

            return typeof result.dirty === 'boolean' ? result.dirty : dirty;
        } catch (error) {
            console.warn(`[distributed-import] handler error, fallback to local import for ${asset.source}: ${(error as Error)?.message || error}`);
            return undefined;
        }
    });
}

function applyTreeToMainSync(database: unknown, node: VirtualAsset, data: SerializedAssetNode): void {
    Object.assign(node.meta, data.meta);
    node.imported = data.imported;
    node.invalid = data.invalid;
    node.versionCode = data.versionCode;
    (node as unknown as { _init: boolean })._init = data.init;
    node.action = data.action as never;
    node.importError = data.importError ? new Error(data.importError) : null;

    if (data.dataEntry) {
        const dm = (database as { dataManager: DataManagerInternal }).dataManager;
        dm.dataMap[node.uuid] = data.dataEntry;
    }

    const subs = (node.subAssets || {}) as Record<string, VirtualAsset>;
    node.meta.subMetas = node.meta.subMetas || {};
    const seen = new Set<string>();
    for (const [key, childData] of data.children) {
        seen.add(key);
        let child = subs[key];
        if (!child) {
            child = createMissingSubAsset(childData.meta, database);
            (child as unknown as { _parent: VirtualAsset })._parent = node;
            subs[key] = child;
        }
        applyTreeToMainSync(database, child, childData);
        node.meta.subMetas[key] = child.meta;
    }
    for (const key of Object.keys(subs)) {
        if (!seen.has(key)) {
            delete subs[key];
            delete node.meta.subMetas[key];
        }
    }
}

export async function applyTreeToMain(database: unknown, node: VirtualAsset, data: SerializedAssetNode): Promise<void> {
    if (isPerfSwitchEnabled('distributedIpcLean')) {
        applyTreeToMainSync(database, node, data);
        return;
    }
    Object.assign(node.meta, data.meta);
    node.imported = data.imported;
    node.invalid = data.invalid;
    node.versionCode = data.versionCode;
    (node as unknown as { _init: boolean })._init = data.init;
    node.action = data.action as never;
    node.importError = data.importError ? new Error(data.importError) : null;

    if (data.dataEntry) {
        const dm = (database as { dataManager: DataManagerInternal }).dataManager;
        dm.dataMap[node.uuid] = data.dataEntry;
    }

    const subs = (node.subAssets || {}) as Record<string, VirtualAsset>;
    node.meta.subMetas = node.meta.subMetas || {};
    const seen = new Set<string>();
    for (const [key, childData] of data.children) {
        seen.add(key);
        let child = subs[key];
        if (!child) {
            child = createMissingSubAsset(childData.meta, database);
            (child as unknown as { _parent: VirtualAsset })._parent = node;
            subs[key] = child;
        }
        await applyTreeToMain(database, child, childData);
        node.meta.subMetas[key] = child.meta;
    }
    for (const key of Object.keys(subs)) {
        if (!seen.has(key)) {
            delete subs[key];
            delete node.meta.subMetas[key];
        }
    }
}

export async function stopDistributedImport(): Promise<void> {
    if (deferredLazyIndexTrigger) {
        triggerDeferredLazyUuidIndex('stop-flush');
    }
    if (deferredLazyIndexTimer) {
        clearTimeout(deferredLazyIndexTimer);
        deferredLazyIndexTimer = null;
    }
    if (lagTimer) { clearInterval(lagTimer); lagTimer = null; }
    setDistributedImportExecHandler(null);
    if (isPerfSwitchEnabled('fsDirEntryCache')) {
        console.log('[fs-dir-entry-cache] stats ' + JSON.stringify(getFsDirEntryCacheStats()));
    }
    const pool = activePool;
    const finishedMode = activeMode;
    activePool = null;
    activeMode = null;
    earlyPoolDeferringDbs = false;
    if (pool) {
        const timingOnceOnly = isPerfSwitchEnabled('workerTimingReportOnce');
        if (isPerfSwitchEnabled('distributedIpcLean') || timingOnceOnly || isPerfSwitchEnabled('startupTrace')) {
            const logTag = isPerfSwitchEnabled('distributedIpcLean') ? '[distributed-ipc-lean]' : '[worker-timing-once]';
            try {
                const timings = await pool.requestTimings(2000);
                for (const [idx, wt] of timings.entries()) {
                    timingStats.workers[idx] = wt;
                }
                console.log(`${logTag} collected worker timings count=${timings.size}`);
                if (isPerfSwitchEnabled('distributedIpcLean')) {
                    console.log(`[distributed-ipc-lean-stats] ${JSON.stringify(pool.getLeanStats())}`);
                }
            } catch (timingErr) {
                console.warn(`${logTag} collect worker timings failed: ${(timingErr as Error)?.message || timingErr}`);
            }
        }
        await pool.dispose();
        if (prescanSnapshotWritePromise) {
            try {
                await prescanSnapshotWritePromise;
            } catch (waitErr) {
                console.warn(`[prescan-snapshot] unexpected error awaiting snapshot task: ${(waitErr as Error)?.message || waitErr}`);
            }
            prescanSnapshotWritePromise = null;
        }
        if (lazyUuidIndexWritePromise) {
            try {
                await lazyUuidIndexWritePromise;
            } catch (waitErr) {
                console.warn(`[lazy-uuid-index] unexpected error awaiting index write task: ${(waitErr as Error)?.message || waitErr}`);
            }
            lazyUuidIndexWritePromise = null;
        }
        for (const cleanupItem of [
            { path: prescanSnapshotFileToCleanup, tag: '[prescan-snapshot]' },
            { path: lazyUuidIndexFileToCleanup, tag: '[lazy-uuid-index]' },
        ]) {
            if (!cleanupItem.path) continue;
            const sp = cleanupItem.path;
            for (const targetFile of [sp, `${sp}.tmp`]) {
                try {
                    fs.unlinkSync(targetFile);
                } catch (err) {
                    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                        console.warn(`${cleanupItem.tag} cleanup failed for ${targetFile}: ${(err as Error)?.message || err}`);
                    }
                }
            }
        }
        prescanSnapshotFileToCleanup = null;
        lazyUuidIndexFileToCleanup = null;
        if (!poolLogged) {
            poolLogged = true;
            const wts = Object.values(timingStats.workers) as WorkerTimingSnapshot[];
            const importerAgg: Record<string, { n: number; ms: number }> = {};
            for (const w of wts) {
                for (const [k, v] of Object.entries(w.byImporter || {})) {
                    const a = importerAgg[k] || (importerAgg[k] = { n: 0, ms: 0 });
                    a.n += v.n; a.ms += v.ms;
                }
            }
            const topImporters = Object.entries(importerAgg).sort((a, b) => b[1].ms - a[1].ms).slice(0, 20).map(([k, v]) => ({ importer: k, n: v.n, ms: v.ms }));
            flushStartup();
            console.log('[distributed-import] ' + JSON.stringify({ mode: finishedMode, ...distStats }));
            if (directoryPriorityBoostedCount > 0 || isPerfSwitchEnabled('preImportDirectoryPriority')) console.log('[dir-prio] ' + JSON.stringify({ boostedDirectoryJobs: directoryPriorityBoostedCount }));
            if (isPerfSwitchEnabled('giantFbxWorkerImport')) console.log('[giant-fbx-worker] ' + JSON.stringify({ delegated: giantFbxDelegatedCount }));
            console.log('[distributed-timing] ' + JSON.stringify({
                mode: finishedMode,
                spanMs: timingStats.lastFinishAtMs - timingStats.firstDispatchAtMs,
                firstDispatchAtMs: timingStats.firstDispatchAtMs,
                // Worker-local firstJobAtMs uses a different origin. Rebase the wall clock for cross-process comparison.
                firstExecutionAtMs: wts.reduce<number | undefined>((first, w) => {
                    if (w.firstJobEpochMs === undefined) return first;
                    const elapsed = w.firstJobEpochMs - tPoolStart;
                    return first === undefined ? elapsed : Math.min(first, elapsed);
                }, undefined),
                runJobMsSum: timingStats.runJobMsSum,
                ipcMsSum: timingStats.ipcMsSum,
                applyMsSum: timingStats.applyMsSum,
                replayMsSum: timingStats.replayMsSum,
                workers: wts.map(w => ({ pid: w.pid || 0, bootMs: w.bootMs, engineMs: w.engineMs || 0, prescanMs: w.prescanMs || 0, jobs: w.jobs, execMs: w.execMs, serializeMs: w.serializeMs, setupMs: w.setupMs, firstJobAtMs: w.firstJobAtMs, lastJobAtMs: w.lastJobAtMs, maxRssMb: w.maxRssMb, ...(w.lazyDisk ? { lazyDisk: w.lazyDisk } : {}) })),
                topImporters,
                loopLag,
                slowestJobs: timingStats.slowestJobs,
                slowestExec: wts.flatMap(w => w.slowestExec || []).sort((a, b) => b.ms - a.ms).slice(0, 15),
            }));
        }
    }
}
