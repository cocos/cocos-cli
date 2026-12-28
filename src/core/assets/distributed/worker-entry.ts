import { InternalSources, isEarlyInternalDirectory, matchesInternalSources } from './early-internal-db';
import { markStartup, flushStartup } from './startup-trace';
import fs from 'fs-extra';
import { AsyncLocalStorage } from 'node:async_hooks';
import { create as createAssetDB, Asset } from '@cocos/asset-db';
import { TASK_MAP } from '@cocos/asset-db/dist/libs/task';
import { map as assetDbGlobalMap } from '@cocos/asset-db/dist/libs/manager';
import { GlobalPaths } from '../../../global';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { LazyDiskPathMap, LazyDiskStats, LazyDiskUuidMap } from './lazy-disk-prescan';
import { readNotifiedUuidIndex, resolveWorkerUuidMap, LazyUuidSourceIndexFile, LazyUuidIndexTargetInput, buildLazyUuidSourceIndexInWorker, writeLazyUuidSourceIndexAtomic } from './lazy-uuid-index';
import { prepareWorkerInputMeta, prepareNodeIpcMeta, prepareNodeDataEntry } from './job-meta-transfer';
import assetDBManager from '../manager/asset-db';
import assetHandlerManager from '../manager/asset-handler';
import { initAssetDB } from '../index';
import { readPrescanSnapshotFile, PrescanSnapshotData } from './prescan-snapshot';
import { LazyPathMap, LazyUuidMap } from './lazy-prescan';
import {
    DistributedImportJob,
    DistributedImportResult,
    DistributedWorkerInitPayload,
    SerializedAssetNode,
} from './types';

type WorkerDB = ReturnType<typeof createAssetDB>;

const workerDbs = new Map<string, WorkerDB>();
interface JobContext { depCalls: Array<{ method: string; args: unknown[] }>; events: Array<{ event: string; targetUuid: string | null }> }
const jobContext = new AsyncLocalStorage<JobContext>();
const tStart = Date.now();
markStartup('entry');
let bootDoneAt = 0;
const workerTiming: {
    pid?: number;
    bootMs: number;
    engineMs?: number;
    prescanMs?: number;
    jobs: number;
    execMs: number;
    serializeMs: number;
    setupMs: number;
    firstJobEpochMs?: number;
    firstJobAtMs: number;
    lastJobAtMs: number;
    maxRssMb: number;
    byImporter: Record<string, { n: number; ms: number }>;
    slowestExec: Array<{ ms: number; importer: string; file: string }>;
    lazyDisk?: LazyDiskStats;
} = {
    bootMs: 0,
    engineMs: 0,
    prescanMs: 0,
    jobs: 0,
    execMs: 0,
    serializeMs: 0,
    setupMs: 0,
    firstJobAtMs: -1,
    lastJobAtMs: 0,
    maxRssMb: 0,
    byImporter: {} as Record<string, { n: number; ms: number }>,
    slowestExec: [] as Array<{ ms: number; importer: string; file: string }>,
};

function plainClone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function setupWorkerDB(rec: { name: string; options: Record<string, unknown> }): WorkerDB {
    const db = createAssetDB(rec.options as never) as WorkerDB;
    assetDbGlobalMap[rec.name] = db;
    assetDBManager.assetDBMap[rec.name] = db;
    if (isPerfSwitchEnabled('workerLazyPrescanIndex')) {
        db.path2asset = new LazyPathMap(db);
        db.uuid2asset = new LazyUuidMap(db);
    }

    (db as unknown as { importerManager: { find: (asset: unknown) => Promise<unknown> } }).importerManager.find = async (asset: unknown) => {
        const imp = await assetHandlerManager.findImporter(asset as never, true);
        if (imp) return imp;
        return assetHandlerManager.getDefaultImporter(asset as never);
    };

    const depMgr = db.dependencyManager as unknown as {
        add: (type: string, key: string, depends: string | string[]) => unknown;
        remove: (type: string, key: string) => unknown;
    };
    const origAdd = depMgr.add.bind(depMgr);
    const origRemove = depMgr.remove.bind(depMgr);
    depMgr.add = (type: string, key: string, depends: string | string[]) => {
        const ctx = jobContext.getStore();
        if (ctx) ctx.depCalls.push({ method: 'add', args: [type, key, plainClone(depends)] });
        return origAdd(type, key, depends);
    };
    depMgr.remove = (type: string, key: string) => {
        const ctx = jobContext.getStore();
        if (ctx) ctx.depCalls.push({ method: 'remove', args: [type, key] });
        return origRemove(type, key);
    };

    const origEmit = db.emit.bind(db) as (event: string | symbol, ...args: unknown[]) => boolean;
    db.emit = ((event: string | symbol, ...args: unknown[]) => {
        const ctx = jobContext.getStore();
        if (ctx && typeof event === 'string') {
            const arg0 = args[0] as { uuid?: string } | undefined;
            ctx.events.push({ event, targetUuid: arg0 && typeof arg0 === 'object' && typeof arg0.uuid === 'string' ? arg0.uuid : null });
        }
        return origEmit(event, ...args);
    }) as typeof db.emit;

    (db as unknown as { reimport: (fileOrUUID: string) => Promise<unknown> }).reimport = async () => null;
    workerDbs.set(rec.name, db);
    return db;
}

const lazyDiskWorkerStats: LazyDiskStats = { lazyMetaLoads: 0, lazyMetaReadMs: 0, lazyMetaMisses: 0, fullMaterializeCalls: 0 };

let resolveLazyUuidIndexPath!: (filePath: string) => void;
const lazyUuidIndexNotifyPromise = new Promise<string>((resolve) => {
    resolveLazyUuidIndexPath = resolve;
});
let lazyUuidIndexDataPromise: Promise<LazyUuidSourceIndexFile | null> | null = null;

async function loadLazyUuidSourceIndex(): Promise<LazyUuidSourceIndexFile | null> {
    lazyUuidIndexDataPromise ??= readNotifiedUuidIndex(lazyUuidIndexNotifyPromise);
    return lazyUuidIndexDataPromise;
}
let lazyDiskBootLogged = false;

// No cross-launch cache: a fork owns one init and one DB setup. If the optional
// message never arrives, the regular snapshot (including timeout recovery) wins.
let deliverInternal!: (sources: InternalSources) => void;
const internalNotice = new Promise<InternalSources>(resolve => { deliverInternal = resolve; });
let earlySources: InternalSources | undefined;

function canStartInternalDirectory(db: WorkerDB): boolean {
    const registration = assetHandlerManager.name2registerInfo.directory;
    const handler = assetHandlerManager.name2handler.directory;
    const importer = handler?.importer;
    // Registration metadata alone is insufficient if an extension has already
    // installed a same-name handler or replaced its import routine.
    if (handler) {
        const builtin = (require('../asset-handler/assets/directory') as typeof import('../asset-handler/assets/directory')).default;
        if (handler !== builtin || !importer || 'before' in importer || 'after' in importer) return false;
    } else if (assetHandlerManager.name2importer.directory) return false;
    return Object.keys(assetDbGlobalMap)[0] === 'internal' && assetDbGlobalMap.internal === db
        && registration?.pkgName === 'cocos-cli' && registration.internal
        && !assetHandlerManager.importer2custom.directory?.length
        && !db.eventNames().length;
}

async function prescanDbIndex(db: WorkerDB): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
    const target = String(db.options.target);
    const metaFiles = await fg('**/*.meta', {
        cwd: target,
        absolute: true,
        dot: false,
        ignore: ['**/node_modules/**'],
    });
    if (isPerfSwitchEnabled('workerLazyDiskPrescan')) {
        const sources = metaFiles.map((metaPath) => metaPath.slice(0, -'.meta'.length));
        const dbName = String(db.options.name);
        const full = loadLazyUuidSourceIndex();
        const candidate = dbName === 'internal' && isPerfSwitchEnabled('uuidEarlyDb')
            && !isPerfSwitchEnabled('workerPrescanOverlap') && canStartInternalDirectory(db)
            ? await Promise.race([internalNotice, full.then(() => undefined)]) : undefined;
        const early = candidate && matchesInternalSources(sources, candidate) ? candidate : undefined;
        const dbUuidMap = early ?? await resolveWorkerUuidMap(await full, dbName, target);
        const uuidMap = new LazyDiskUuidMap(new Map(Object.entries(dbUuidMap)));
        const pathMap = new LazyDiskPathMap(db, uuidMap, lazyDiskWorkerStats);
        uuidMap.bindPathMap(pathMap);
        pathMap.loadSources(sources);
        (db as unknown as { path2asset: unknown }).path2asset = pathMap;
        (db as unknown as { uuid2asset: unknown }).uuid2asset = uuidMap;
        if (early) {
            earlySources = early;
            markStartup('early-db-ready', dbName);
            process.send?.({ type: 'internal-ready' });
            // Even when only internal exists, full ready must still follow the full gate.
            await full;
        }
        lazyDiskWorkerStats.sourceCount = (lazyDiskWorkerStats.sourceCount || 0) + sources.length;
        if (!lazyDiskBootLogged) {
            lazyDiskBootLogged = true;
            console.log(`[lazy-disk-prescan] enabled pid=${process.pid} mode=lazy-on-demand-meta`);
        }
        return;
    }
    const BATCH = 64;
    for (let i = 0; i < metaFiles.length; i += BATCH) {
        const batch = metaFiles.slice(i, i + BATCH);
        const items = await Promise.all(batch.map(async (metaPath) => {
            try {
                const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
                if (!meta || !meta.uuid) return null;
                const source = metaPath.slice(0, -'.meta'.length);
                return { source, asset: new Asset(source, meta, db) };
            } catch (metaErr) {
                console.warn(`[distributed-import] worker pre-scan skipped unreadable meta ${metaPath}: ${(metaErr as Error)?.message || metaErr}`);
                return null;
            }
        }));
        // Apply Map insertions in deterministic batch order matching sequential iteration order.
        for (const it of items) {
            if (!it) continue;
            (db.path2asset as Map<string, Asset>).set(it.source, it.asset);
            db.uuid2asset.set(it.asset.uuid, it.asset);
        }
    }
}

async function bootWorker(payload: DistributedWorkerInitPayload): Promise<void> {
    (globalThis as unknown as { Build: boolean }).Build = true;
    if (isPerfSwitchEnabled('macroPrecomputedForWorkers') && payload.macroDescriptors) {
        try {
            const { setPrecomputedMacroDescriptors } = await import('../../engine/dynamic-metadata');
            setPrecomputedMacroDescriptors(payload.enginePath || GlobalPaths.enginePath, payload.macroDescriptors);
            console.log(`[macro-precomputed] worker pid=${process.pid} injected macro descriptors count=${payload.macroDescriptors.length}`);
        } catch (err) {
            console.warn(`[macro-precomputed] worker pid=${process.pid} failed to inject precomputed macro descriptors, fallback to local parse: ${(err as Error)?.message || String(err)}`);
        }
    }
    const readOnlyBoot = Boolean(payload.readOnlyBoot);
    const { configurationManager } = await import('../../configuration');
    await configurationManager.initialize(payload.projectPath, { readOnly: readOnlyBoot });
    const { selectProjectEngine, selectEnginePath } = await import('../../engine/selection');
    if (readOnlyBoot) {
        selectEnginePath(payload.enginePath || GlobalPaths.enginePath);
    } else {
        await selectProjectEngine(payload.projectPath, payload.enginePath);
    }
    const { default: Project } = await import('../../project');
    await Project.open(payload.projectPath, { readOnly: readOnlyBoot });
    if (isPerfSwitchEnabled('workerPrescanOverlap')) {
        const runPrescan = async () => {
            for (const rec of payload.dbs) {
                setupWorkerDB(rec);
            }
            const tPre0 = Date.now();
            if (isPerfSwitchEnabled('workerLazyPrescanIndex')) {
                await prescanAllDbsWithLazyIndex();
            } else if (payload.usePrescanSnapshot) {
                await prescanAllDbsWithSnapshot();
            } else {
                await Promise.all([...workerDbs.values()].map(db => prescanDbIndex(db)));
            }
            workerTiming.prescanMs = Date.now() - tPre0;
            if (isPerfSwitchEnabled('workerLazyPrescanIndex')) {
                console.log(`[lazy-prescan] pid=${process.pid} lazyPrescanMs=${workerTiming.prescanMs} eagerPrescanSkipped=1`);
            }
        };
        const runEngine = async () => {
            const { initEngine } = await import('../../engine');
            const tEng0 = Date.now();
            await initEngine(payload.enginePath || GlobalPaths.enginePath, payload.projectPath, undefined, { readOnly: readOnlyBoot });
            workerTiming.engineMs = Date.now() - tEng0;
            markStartup('engine-ready');
        };
        await Promise.all([runEngine(), runPrescan()]);
        if (payload.sharpConcurrency && payload.sharpConcurrency > 0) {
            try {
                const sharpMod = await import('sharp');
                const sharpFn = (sharpMod.default || sharpMod) as unknown as { concurrency: (n?: number) => number };
                sharpFn.concurrency(payload.sharpConcurrency);
                console.log(`[distributed-import] worker pid=${process.pid} sharp.concurrency set to ${sharpFn.concurrency()}`);
            } catch (err) {
                console.warn(`[distributed-import] worker pid=${process.pid} set sharp.concurrency failed, keep default: ${(err as Error)?.message || String(err)}`);
            }
        }
        await initAssetDB();
        await import('../asset-handler/assets/fbx');
        await import('../asset-handler/assets/gltf');
        bootDoneAt = Date.now();
        workerTiming.bootMs = bootDoneAt - tStart;
        console.log(`[worker-prescan-overlap] pid=${process.pid} engineMs=${workerTiming.engineMs} prescanMs=${workerTiming.prescanMs} bootMs=${workerTiming.bootMs}`);
        return;
    }
    const { initEngine } = await import('../../engine');
    const tEng0 = Date.now();
    await initEngine(payload.enginePath || GlobalPaths.enginePath, payload.projectPath, undefined, { readOnly: readOnlyBoot });
    workerTiming.engineMs = Date.now() - tEng0;
    markStartup('engine-ready');
    if (payload.sharpConcurrency && payload.sharpConcurrency > 0) {
        try {
            const sharpMod = await import('sharp');
            const sharpFn = (sharpMod.default || sharpMod) as unknown as { concurrency: (n?: number) => number };
            sharpFn.concurrency(payload.sharpConcurrency);
            console.log(`[distributed-import] worker pid=${process.pid} sharp.concurrency set to ${sharpFn.concurrency()}`);
        } catch (err) {
            console.warn(`[distributed-import] worker pid=${process.pid} set sharp.concurrency failed, keep default: ${(err as Error)?.message || String(err)}`);
        }
    }
    await initAssetDB();

    // Warm up fbx before gltf to satisfy their circular import with material.ts safely.
    await import('../asset-handler/assets/fbx');
    await import('../asset-handler/assets/gltf');

    if (payload.deferDbSetup) {
        return;
    }

    for (const rec of payload.dbs) {
        setupWorkerDB(rec);
    }
    const tPre0 = Date.now();
    if (isPerfSwitchEnabled('workerLazyPrescanIndex')) {
        await prescanAllDbsWithLazyIndex();
    } else if (payload.usePrescanSnapshot) {
        await prescanAllDbsWithSnapshot();
    } else {
        await Promise.all([...workerDbs.values()].map(db => prescanDbIndex(db)));
    }
    workerTiming.prescanMs = Date.now() - tPre0;
    if (isPerfSwitchEnabled('workerLazyPrescanIndex')) {
        console.log(`[lazy-prescan] pid=${process.pid} lazyPrescanMs=${workerTiming.prescanMs} eagerPrescanSkipped=1`);
    }
    bootDoneAt = Date.now();
    workerTiming.bootMs = bootDoneAt - tStart;
}

function serializeNode(asset: Asset | import('@cocos/asset-db').VirtualAsset, db: WorkerDB): SerializedAssetNode {
    const dm = db.dataManager as unknown as { dataMap: Record<string, unknown> };
    const children: Array<[string, SerializedAssetNode]> = [];
    const subs = (asset.subAssets || {}) as Record<string, import('@cocos/asset-db').VirtualAsset>;
    for (const key of Object.keys(subs).sort()) {
        children.push([key, serializeNode(subs[key], db)]);
    }
    return {
        uuid: asset.uuid,
        meta: prepareNodeIpcMeta(asset.meta as unknown as Record<string, unknown>, isPerfSwitchEnabled('poolMetaIpcCloneSkip')),
        imported: Boolean((asset.meta as { imported?: boolean }).imported),
        invalid: Boolean(asset.invalid),
        versionCode: asset.versionCode || 0,
        init: Boolean((asset as unknown as { init?: boolean }).init),
        action: Number(asset.action),
        importError: asset.importError ? String(asset.importError.message || asset.importError) : null,
        dataEntry: prepareNodeDataEntry(dm.dataMap[asset.uuid] as Record<string, unknown> | undefined, isPerfSwitchEnabled('poolMetaIpcCloneSkip')),
        children,
    };
}

async function handleJob(job: DistributedImportJob): Promise<DistributedImportResult> {
    const db = workerDbs.get(job.dbName);
    if (!db) return { ok: false, error: `unknown worker db ${job.dbName}` };

    const s0 = Date.now();
    const leanIpc = isPerfSwitchEnabled('distributedIpcLean');
    const asset = new Asset(job.source, prepareWorkerInputMeta(job.meta, leanIpc, isPerfSwitchEnabled('poolMetaIpcCloneSkip')) as never, db);
    if (job.preparedPng) {
        const { setPreparedPng } = await import('./png-stage');
        setPreparedPng(asset, job.preparedPng);
    }
    if (job.hdrBake) {
        const { setHdrBake } = await import('./hdr-early-bake');
        setHdrBake(asset, job.hdrBake);
    }
    asset.imported = job.imported;
    asset.invalid = job.invalid;
    asset.versionCode = job.versionCode;
    asset.init = job.init;
    asset.action = job.action as never;
    (db.path2asset as Map<string, Asset>).set(asset.source, asset);
    db.uuid2asset.set(asset.uuid, asset);

    const importer = await (db as unknown as { importerManager: { find: (a: Asset) => Promise<{ name: string } | null> } }).importerManager.find(asset);
    if (!importer || importer.name !== job.importerName) {
        return { ok: false, error: `importer mismatch in worker: expected ${job.importerName}, got ${importer ? importer.name : 'null'}` };
    }

    const j0 = Date.now();
    if (isPerfSwitchEnabled('startupTrace')) markStartup('execute', job.id, job.dbName, job.importerName);
    workerTiming.setupMs += j0 - s0;
    const ctx: JobContext = { depCalls: [], events: [] };
    if (workerTiming.firstJobAtMs < 0) {
        workerTiming.firstJobAtMs = j0 - tStart;
        workerTiming.firstJobEpochMs = j0;
    }
    try {
        const dirtyResult = await jobContext.run(ctx, () => TASK_MAP.import.exec(db as never, asset as never, importer as never, job.dirty));
        const j1 = Date.now();
        if (isPerfSwitchEnabled('startupTrace')) markStartup('done', job.id);
        const execDur = j1 - j0;
        asset.init = true;
        const root = serializeNode(asset, db);
        const serDur = Date.now() - j1;
        workerTiming.jobs++;
        workerTiming.execMs += execDur;
        workerTiming.serializeMs += serDur;
        workerTiming.lastJobAtMs = Date.now() - tStart;
        workerTiming.maxRssMb = Math.max(workerTiming.maxRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));
        if (isPerfSwitchEnabled('workerLazyDiskPrescan')) {
            lazyDiskWorkerStats.sourceListMs = workerTiming.prescanMs;
            workerTiming.lazyDisk = { ...lazyDiskWorkerStats };
        }
        const impStat = workerTiming.byImporter[job.importerName] || (workerTiming.byImporter[job.importerName] = { n: 0, ms: 0 });
        impStat.n++;
        impStat.ms += execDur;
        workerTiming.slowestExec.push({ ms: execDur, importer: job.importerName, file: String(job.source || '').slice(-48) });
        workerTiming.slowestExec.sort((a, b) => b.ms - a.ms);
        if (workerTiming.slowestExec.length > 15) workerTiming.slowestExec.length = 15;
        const result: DistributedImportResult = {
            ok: true,
            dirty: dirtyResult,
            root,
            depCalls: ctx.depCalls,
            events: ctx.events,
        };
        if (!leanIpc && !isPerfSwitchEnabled('workerTimingReportOnce')) {
            result.workerTiming = { ...workerTiming, pid: process.pid };
        }
        return result;
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

let resolvePrescanSnapshot!: (snapshotPath: string) => void;
const prescanSnapshotNotifyPromise = new Promise<string>((resolve) => {
    resolvePrescanSnapshot = resolve;
});
let snapshotDataCachePromise: Promise<PrescanSnapshotData> | null = null;

async function prescanAllDbsWithSnapshot(): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    const timeoutP = new Promise<string>((resolve) => {
        timer = setTimeout(() => {
            console.warn('[prescan-snapshot] timed out waiting for snapshot notification after 15s, fallback to local scan');
            resolve('');
        }, 15000);
        timer.unref();
    });
    const snapshotPath = await Promise.race([prescanSnapshotNotifyPromise, timeoutP]);
    if (timer) clearTimeout(timer);
    if (!snapshotPath) {
        await Promise.all([...workerDbs.values()].map(db => prescanDbIndex(db)));
        return;
    }
    try {
        if (!snapshotDataCachePromise) {
            snapshotDataCachePromise = readPrescanSnapshotFile(snapshotPath);
        }
        const data = await snapshotDataCachePromise;
        for (const [dbName, db] of workerDbs.entries()) {
            const entries = data.dbs[dbName];
            if (!entries) {
                console.warn(`[prescan-snapshot] snapshot missing db ${dbName}, scanning disk for this db`);
                await prescanDbIndex(db);
                continue;
            }
            for (const e of entries) {
                const asset = new Asset(e.source, plainClone(e.meta) as never, db);
                (db.path2asset as Map<string, Asset>).set(e.source, asset);
                db.uuid2asset.set(asset.uuid, asset);
            }
        }
    } catch (err) {
        console.warn(`[prescan-snapshot] failed to read/apply snapshot, fallback to per-meta scan: ${(err as Error)?.message || err}`);
        for (const db of workerDbs.values()) {
            (db.path2asset as Map<string, Asset>).clear();
            db.uuid2asset.clear();
        }
        await Promise.all([...workerDbs.values()].map(db => prescanDbIndex(db)));
    }
}

let lazySnapshotDataCachePromise: Promise<PrescanSnapshotData> | null = null;

async function fallbackEagerPrescanForAll(reason: string): Promise<void> {
    console.warn(`[lazy-prescan] fallback to per-meta prescanDbIndex: ${reason}`);
    for (const db of workerDbs.values()) {
        db.path2asset.clear();
        db.uuid2asset.clear();
    }
    await Promise.all([...workerDbs.values()].map(db => prescanDbIndex(db)));
}

async function prescanAllDbsWithLazyIndex(): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    const timeoutP = new Promise<string>((resolve) => {
        timer = setTimeout(() => {
            resolve('');
        }, 15000);
        timer.unref();
    });
    const snapshotPath = await Promise.race([prescanSnapshotNotifyPromise, timeoutP]);
    if (timer) clearTimeout(timer);
    if (!snapshotPath) {
        await fallbackEagerPrescanForAll('snapshot notification timed out after 15s');
        return;
    }
    try {
        if (!lazySnapshotDataCachePromise) {
            lazySnapshotDataCachePromise = readPrescanSnapshotFile(snapshotPath);
        }
        const data = await lazySnapshotDataCachePromise;
        for (const [dbName, db] of workerDbs.entries()) {
            const entries = data.dbs[dbName];
            if (!Array.isArray(entries)) {
                await fallbackEagerPrescanForAll(`snapshot missing entries for db ${dbName}`);
                return;
            }
            const lp = db.path2asset instanceof LazyPathMap ? db.path2asset : new LazyPathMap(db);
            const lu = db.uuid2asset instanceof LazyUuidMap ? db.uuid2asset : new LazyUuidMap(db);
            lp.load(entries);
            lu.load(entries);
            db.path2asset = lp;
            db.uuid2asset = lu;
        }
    } catch (err) {
        await fallbackEagerPrescanForAll(`snapshot read/parse error: ${(err as Error)?.message || String(err)}`);
    }
}

let bootPromise: Promise<void> | null = null;
let bootPayload: DistributedWorkerInitPayload | null = null;
let deferredDbBootDone = false;

process.on('disconnect', () => {
    process.exit(0);
});

async function runAndReply(job: DistributedImportJob): Promise<void> {
    try {
        const result = await handleJob(job);
        process.send?.({ type: 'result', id: job.id, result });
    } catch (error) {
        process.send?.({ type: 'result', id: job.id, result: { ok: false, error: String(error) } });
    }
}

let serialJobChain: Promise<void> = Promise.resolve();
let workerPoolConcurrency = 1;

process.on('message', (msg: { type: string; sources?: InternalSources; payload?: DistributedWorkerInitPayload; job?: DistributedImportJob; path?: string; dbs?: DistributedWorkerInitPayload['dbs']; inputs?: LazyUuidIndexTargetInput[] }) => {
    if (msg.type === 'get-timing') {
        try {
            flushStartup();
            process.send?.({ type: 'timing-report', timing: { ...workerTiming, pid: process.pid } });
        } catch (err) {
            console.warn(`[distributed-import] failed to send timing-report: ${(err as Error)?.message || String(err)}`);
        }
        return;
    }
    if (msg.type === 'early-internal' && msg.sources && isPerfSwitchEnabled('uuidEarlyDb')) {
        deliverInternal(msg.sources);
    } else if (msg.type === 'prescan-snapshot') {
        resolvePrescanSnapshot(msg.path || '');
    } else if (msg.type === 'lazy-uuid-index') {
        markStartup('index-received');
        resolveLazyUuidIndexPath(msg.path || '');
    } else if (msg.type === 'build-lazy-uuid-index') {
        const outPath = msg.path || '';
        const replyBuilt = (payload: { type: string; path: string; ms: number; error?: string }) => {
            if (typeof process.send !== 'function') {
                console.warn('[lazy-uuid-index] process.send unavailable when replying index build result');
                return;
            }
            try {
                process.send(payload, (err: Error | null) => {
                    if (err) console.warn(`[lazy-uuid-index] failed to send index build reply: ${err.message || err}`);
                });
            } catch (sendErr) {
                console.warn(`[lazy-uuid-index] process.send threw for index build reply: ${(sendErr as Error)?.message || String(sendErr)}`);
            }
        };
        void (async () => {
            try {
                const t0 = Date.now();
                const inputs = Array.isArray(msg.inputs) ? msg.inputs : [];
                const data = await buildLazyUuidSourceIndexInWorker(inputs);
                if (!outPath) throw new Error('empty lazy-uuid-index output path');
                await writeLazyUuidSourceIndexAtomic(outPath, data);
                const ms = Date.now() - t0;
                replyBuilt({ type: 'lazy-uuid-index-built', path: outPath, ms });
            } catch (err) {
                console.warn(`[lazy-uuid-index] worker offload build/write failed, notifying main fallback: ${(err as Error)?.message || String(err)}`);
                replyBuilt({ type: 'lazy-uuid-index-built', path: '', ms: -1, error: (err as Error)?.message || String(err) });
            }
        })();
    } else if (msg.type === 'init-dbs' && msg.dbs) {
        const dbsList = msg.dbs;
        void (async () => {
            try {
                if (deferredDbBootDone) {
                    console.warn('[early-worker-pool] duplicate init-dbs received, ignoring');
                    return;
                }
                deferredDbBootDone = true;
                if (!bootPayload) {
                    throw new Error('init-dbs received before init payload');
                }
                if (bootPromise) {
                    await bootPromise;
                }
                bootPayload.dbs = dbsList;
                for (const rec of dbsList) {
                    setupWorkerDB(rec);
                }
                const tPre0 = Date.now();
                if (isPerfSwitchEnabled('workerLazyPrescanIndex')) {
                    await prescanAllDbsWithLazyIndex();
                } else if (bootPayload.usePrescanSnapshot) {
                    await prescanAllDbsWithSnapshot();
                } else {
                    await Promise.all([...workerDbs.values()].map(db => prescanDbIndex(db)));
                }
                workerTiming.prescanMs = Date.now() - tPre0;
                workerTiming.bootMs = Date.now() - tStart;
                markStartup('ready');
                process.send?.({ type: 'ready' });
            } catch (err) {
                const error = err instanceof Error ? err : new Error(String(err));
                console.error(`[early-worker-pool] deferred db setup failed: ${error.stack || error.message}`);
                process.send?.({ type: 'boot-error', error: error.message || String(error) });
            }
        })();
    } else if (msg.type === 'init' && msg.payload && !bootPromise) {
        workerPoolConcurrency = msg.payload.poolConcurrency ?? (msg.payload.readOnlyBoot ? 2 : 1);
        bootPayload = { ...msg.payload };
        bootPromise = bootWorker(msg.payload).then(async () => {
            if (!msg.payload?.deferDbSetup) {
                markStartup('ready');
                process.send?.({ type: 'ready' });
            }
        }).catch((error) => {
            process.send?.({ type: 'boot-error', error: error instanceof Error ? error.stack || error.message : String(error) });
        });
    } else if ((msg.type === 'job' || msg.type === 'early-directory') && msg.job) {
        const job = msg.job;
        const early = msg.type === 'early-directory' && earlySources && isEarlyInternalDirectory(job, earlySources)
            && canStartInternalDirectory(workerDbs.get('internal')!);
        if (isPerfSwitchEnabled('startupTrace')) markStartup('received', job.id);
        if (early) markStartup('early-db-dispatch', job.id);
        else if (msg.type === 'early-directory') {
            // The registration changed after acknowledgement. Fall back to
            // the existing parent execution path without touching this asset.
            process.send?.({ type: 'result', id: job.id, result: { ok: false, error: 'Early importer eligibility changed' } });
            return;
        }
        if (workerPoolConcurrency > 1) {
            void (async () => {
                if (!early && bootPromise) await bootPromise;
                await runAndReply(job);
            })().catch((error) => {
                console.error(`[distributed-import] worker job ${job.id} unexpected failure: ${(error as Error)?.message || String(error)}`);
            });
        } else {
            serialJobChain = serialJobChain.then(async () => {
                if (!early && bootPromise) await bootPromise;
                await runAndReply(job);
            }).catch((error) => {
                console.error(`[distributed-import] worker serial job chain error for job ${job.id}: ${(error as Error)?.message || String(error)}`);
            });
        }
    }
});
