import fs from 'fs-extra';
import { AsyncLocalStorage } from 'node:async_hooks';
import { create as createAssetDB, Asset } from '@cocos/asset-db';
import { TASK_MAP } from '@cocos/asset-db/dist/libs/task';
import { map as assetDbGlobalMap } from '@cocos/asset-db/dist/libs/manager';
import { GlobalPaths } from '../../../global';
import assetDBManager from '../manager/asset-db';
import assetHandlerManager from '../manager/asset-handler';
import { initAssetDB } from '../index';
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
let bootDoneAt = 0;
const workerTiming = {
    bootMs: 0,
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

function prescanDbIndex(db: WorkerDB): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fg = require('fast-glob') as { sync: (pattern: string, opts: Record<string, unknown>) => string[] };
    const target = String(db.options.target);
    const metaFiles = fg.sync('**/*.meta', {
        cwd: target,
        absolute: true,
        dot: false,
        ignore: ['**/node_modules/**'],
    });
    for (const metaPath of metaFiles) {
        try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (!meta || !meta.uuid) continue;
            const source = metaPath.slice(0, -'.meta'.length);
            const asset = new Asset(source, meta, db);
            (db.path2asset as Map<string, Asset>).set(source, asset);
            db.uuid2asset.set(asset.uuid, asset);
        } catch (metaErr) {
            console.warn(`[distributed-import] worker pre-scan skipped unreadable meta ${metaPath}: ${(metaErr as Error)?.message || metaErr}`);
        }
    }
}

async function bootWorker(payload: DistributedWorkerInitPayload): Promise<void> {
    (globalThis as unknown as { Build: boolean }).Build = true;
    const { configurationManager } = await import('../../configuration');
    await configurationManager.initialize(payload.projectPath);
    const { selectProjectEngine } = await import('../../engine/selection');
    await selectProjectEngine(payload.projectPath, payload.enginePath);
    const { default: Project } = await import('../../project');
    await Project.open(payload.projectPath);
    const { initEngine } = await import('../../engine');
    await initEngine(payload.enginePath || GlobalPaths.enginePath, payload.projectPath);
    await initAssetDB();

    // Warm up fbx before gltf to satisfy their circular import with material.ts safely.
    await import('../asset-handler/assets/fbx');
    await import('../asset-handler/assets/gltf');

    for (const rec of payload.dbs) {
        setupWorkerDB(rec);
    }
    for (const db of workerDbs.values()) {
        prescanDbIndex(db);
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
        meta: plainClone(asset.meta) as unknown as Record<string, unknown>,
        imported: Boolean((asset.meta as { imported?: boolean }).imported),
        invalid: Boolean(asset.invalid),
        versionCode: asset.versionCode || 0,
        init: Boolean((asset as unknown as { init?: boolean }).init),
        action: Number(asset.action),
        importError: asset.importError ? String(asset.importError.message || asset.importError) : null,
        dataEntry: dm.dataMap[asset.uuid] ? plainClone(dm.dataMap[asset.uuid]) as Record<string, unknown> : undefined,
        children,
    };
}

async function handleJob(job: DistributedImportJob): Promise<DistributedImportResult> {
    const db = workerDbs.get(job.dbName);
    if (!db) return { ok: false, error: `unknown worker db ${job.dbName}` };

    const s0 = Date.now();
    const asset = new Asset(job.source, plainClone(job.meta) as never, db);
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
    workerTiming.setupMs += j0 - s0;
    const ctx: JobContext = { depCalls: [], events: [] };
    if (workerTiming.firstJobAtMs < 0) workerTiming.firstJobAtMs = j0 - tStart;
    let execDur = 0;
    let serDur = 0;
    try {
        const dirtyResult = await jobContext.run(ctx, () => TASK_MAP.import.exec(db as never, asset as never, importer as never, job.dirty));
        const j1 = Date.now();
        asset.init = true;
        const root = serializeNode(asset, db);
        return {
            ok: true,
            dirty: dirtyResult,
            root,
            depCalls: ctx.depCalls,
            events: ctx.events,
            workerTiming: { ...workerTiming },
        };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

let bootPromise: Promise<void> | null = null;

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

process.on('message', (msg: { type: string; payload?: DistributedWorkerInitPayload; job?: DistributedImportJob }) => {
    if (msg.type === 'init' && msg.payload && !bootPromise) {
        bootPromise = bootWorker(msg.payload).then(async () => {
            process.send?.({ type: 'ready' });
        }).catch((error) => {
            process.send?.({ type: 'boot-error', error: error instanceof Error ? error.stack || error.message : String(error) });
        });
    } else if (msg.type === 'job' && msg.job) {
        const job = msg.job;
        void bootPromise?.then(() => runAndReply(job));
    }
});
