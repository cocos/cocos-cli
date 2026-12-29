import { readdirSync, statSync } from 'fs';
import { extname, join, normalize, resolve } from 'path';
import { readJson } from 'fs-extra';
import type * as assetdb from '@cocos/asset-db';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { getSharedDirTreeSnapshot } from '../../base/shared-dir-tree-snapshot';

interface SharedFbxSizeEntry {
    file: string;
    size: number;
    statError: string | null;
}

const sharedFbxSizeCache = new Map<string, SharedFbxSizeEntry[]>();
let sharedFbxSizeClearScheduled = false;

function collectFbxEntriesWithSharedTree(targetDir: string): SharedFbxSizeEntry[] | null {
    const snap = getSharedDirTreeSnapshot(targetDir);
    if (!snap) {
        return null;
    }
    const cacheKey = resolve(targetDir);
    const cached = sharedFbxSizeCache.get(cacheKey);
    if (cached) {
        return cached;
    }
    const list: SharedFbxSizeEntry[] = [];
    for (const e of snap.entries) {
        if (!e.isFile || extname(e.name).toLowerCase() !== '.fbx') {
            continue;
        }
        let size = 0;
        let statError: string | null = null;
        try {
            size = statSync(e.full).size;
        } catch (err) {
            statError = (err as Error)?.message || String(err);
        }
        list.push({ file: e.full, size, statError });
    }
    sharedFbxSizeCache.set(cacheKey, list);
    if (!sharedFbxSizeClearScheduled) {
        sharedFbxSizeClearScheduled = true;
        queueMicrotask(() => {
            sharedFbxSizeCache.clear();
            sharedFbxSizeClearScheduled = false;
        });
    }
    return list;
}

export const MIN_EARLIEST_FBX_BYTES = 4 * 1024 * 1024;

export function isEarliestFbxPreconvertActive(): boolean {
    return isPerfSwitchEnabled('fbxEarliestPreconvert') && !isPerfSwitchEnabled('distributedImport');
}

/**
 * 递归收集目录下 >= minBytes 的 .fbx 文件并按大小降序稳定排序（纯文件系统读取，不依赖 asset-db meta 内存态）。
 */
export function collectLargeFbxFiles(targetDir: string, minBytes: number): Array<{ file: string; size: number }> {
    const out: Array<{ file: string; size: number; index: number }> = [];
    let seq = 0;
    if (isPerfSwitchEnabled('sharedDirTreeSnapshot')) {
        const snap = getSharedDirTreeSnapshot(targetDir);
        const sharedList = collectFbxEntriesWithSharedTree(targetDir);
        if (snap && sharedList) {
            for (const re of snap.readdirErrors) {
                console.warn(`[fbx-earliest-preconvert] readdir failed on ${re.dir}, skip directory: ${re.message}`);
            }
            for (const item of sharedList) {
                if (item.statError !== null) {
                    console.warn(`[fbx-earliest-preconvert] stat failed on ${item.file}, fallback size 0: ${item.statError}`);
                }
                if (item.size >= minBytes) {
                    out.push({ file: item.file, size: item.size, index: seq++ });
                }
            }
            out.sort((a, b) => (b.size - a.size) || (a.index - b.index));
            return out.map(({ file, size }) => ({ file, size }));
        }
    }
    const walk = (dir: string) => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch (err) {
            console.warn(`[fbx-earliest-preconvert] readdir failed on ${dir}, skip directory: ${(err as Error)?.message || String(err)}`);
            return;
        }
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.fbx') {
                let size = 0;
                try {
                    size = statSync(full).size;
                } catch (err) {
                    console.warn(`[fbx-earliest-preconvert] stat failed on ${full}, fallback size 0: ${(err as Error)?.message || String(err)}`);
                }
                if (size >= minBytes) {
                    out.push({ file: full, size, index: seq++ });
                }
            }
        }
    };
    walk(targetDir);
    out.sort((a, b) => (b.size - a.size) || (a.index - b.index));
    return out.map(({ file, size }) => ({ file, size }));
}

const startedKeys = new Set<string>();
const earliestPreconvertPromises = new Map<string, Promise<void>>();

function earliestPreconvertKey(filePath: string): string {
    return normalize(filePath).toLowerCase();
}

export function getEarliestFbxPreconvertPromise(filePath: string): Promise<void> | undefined {
    return earliestPreconvertPromises.get(earliestPreconvertKey(filePath));
}

export function isGiantFbxWorkerImportEnabled(): boolean {
    return isPerfSwitchEnabled('giantFbxWorkerImport')
        && isPerfSwitchEnabled('fastDistributedImport')
        && !isPerfSwitchEnabled('distributedImport')
        && isEarliestFbxPreconvertActive();
}

/**
 * 在 _startDB 调用 db.start() 之前的最早时刻，对超大 .fbx（>=4MB，串行 1）后台预跑与正常导入完全相同的 preConvertFbxAsset。
 * 与正常导入共享 modelConvertRoutine 的 in-flight Promise 去重和 status.json 缓存命中，不重复 spawn、不清空正常在途目录；
 * 正常导入在模型转换完成前不会结束，故不会把工作推迟到 ready 之后。失败仅 warn，正常导入回退原路径。
 */
export function startEarliestFbxPreconvertIfEnabled(db: assetdb.AssetDB): void {
    if (!isEarliestFbxPreconvertActive()) {
        return;
    }
    const target = db.options && db.options.target;
    const temp = db.options && db.options.temp;
    if (!target || !temp) {
        console.warn('[fbx-earliest-preconvert] skip: asset-db target/temp not initialized on options');
        return;
    }
    const key = `${temp}::${target}`;
    if (startedKeys.has(key)) {
        return;
    }
    startedKeys.add(key);

    const t0 = Date.now();
    let picked: Array<{ file: string; size: number }> = [];
    try {
        picked = collectLargeFbxFiles(target, MIN_EARLIEST_FBX_BYTES);
    } catch (err) {
        console.warn(`[fbx-earliest-preconvert] collect candidates failed on ${target}: ${(err as Error)?.message || String(err)}`);
        return;
    }
    if (picked.length === 0) {
        return;
    }

    const resolvers: Array<() => void> = [];
    for (const item of picked) {
        let resolveFn!: () => void;
        const p = new Promise<void>((resolve) => { resolveFn = resolve; });
        earliestPreconvertPromises.set(earliestPreconvertKey(item.file), p);
        resolvers.push(resolveFn);
    }

    console.log(`[fbx-earliest-preconvert] start pre-import kick for db=${db.options.name} count=${picked.length} serial=1 at t0=${t0}`);
    runEarliestPreconvertSerial(db, picked.map(p => p.file), t0, resolvers).catch(err => {
        console.warn(`[fbx-earliest-preconvert] background task failed unexpectedly on db ${db.options.name}: ${(err as Error)?.message || String(err)}`);
        for (const r of resolvers) r();
    });
}

async function runEarliestPreconvertSerial(db: assetdb.AssetDB, files: string[], t0: number, resolvers?: Array<() => void>): Promise<void> {
    const { preConvertFbxAsset } = await import('../asset-handler/assets/gltf/reader-manager');
    let succeeded = 0;
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        try {
            const meta: any = await readJson(file + '.meta');
            if (!meta || !meta.uuid) {
                console.warn(`[fbx-earliest-preconvert] skip ${file}: .meta missing uuid`);
                continue;
            }
            if (meta.userData && meta.userData.legacyFbxImporter) {
                continue;
            }
            const assetLike = {
                source: file,
                uuid: meta.uuid,
                userData: meta.userData || {},
                _assetDB: db,
            };
            await preConvertFbxAsset(assetLike, db, undefined);
            succeeded++;
        } catch (err) {
            console.warn(`[fbx-earliest-preconvert] preconvert failed for ${file}, normal import will run original path: ${(err as Error)?.message || String(err)}`);
        } finally {
            if (resolvers && resolvers[i]) resolvers[i]();
        }
    }
    for (const r of resolvers || []) r();
    console.log(`[fbx-earliest-preconvert] db=${db.options.name} done: ${succeeded}/${files.length} ok, durationMs=${Date.now() - t0}`);
}

export function __resetEarliestFbxPreconvertStartedForTest(): void {
    startedKeys.clear();
    smallStartedKeys.clear();
    smallPreconvertPromises.clear();
    earliestPreconvertPromises.clear();
}

const DEFAULT_SMALL_FBX_PRECONVERT_CONCURRENCY = 8;
const smallStartedKeys = new Set<string>();
const smallPreconvertPromises = new Map<string, Promise<void>>();

export function isSmallFbxPreconvertEnabled(): boolean {
    return isPerfSwitchEnabled('fbxPreconvertThenDistribute')
        && isPerfSwitchEnabled('fastDistributedImport')
        && !isPerfSwitchEnabled('distributedImport');
}

export function getSmallFbxPreconvertConcurrency(raw: string | undefined = process.env.COCOS_PERF_SMALL_FBX_PRECONVERT_CONCURRENCY): number {
    if (raw === undefined || raw.trim() === '') return DEFAULT_SMALL_FBX_PRECONVERT_CONCURRENCY;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1) return DEFAULT_SMALL_FBX_PRECONVERT_CONCURRENCY;
    return Math.min(32, n);
}

function smallPreconvertKey(filePath: string): string {
    return normalize(filePath).toLowerCase();
}

export function getSmallFbxPreconvertPromise(filePath: string): Promise<void> | undefined {
    return smallPreconvertPromises.get(smallPreconvertKey(filePath));
}

/**
 * 在 _startDirectly 串行启动 internal DB 之前，对所有已创建 DB 调用现有的两个早期预转换入口。
 * 两个入口内部均以 startedKeys / smallStartedKeys 同步去重，后续各 _startDB 中的原调用自动变成 no-op，绝不重复转换。
 */
export function startFbxPreconvertBeforeInternalDbs(assetDBMap: Record<string, assetdb.AssetDB>): void {
    if (!isPerfSwitchEnabled('fbxPreconvertBeforeInternalDb')) {
        return;
    }
    const dbs = Object.values(assetDBMap || {}).filter(db => db && db.options && typeof db.options.target === 'string');
    let kicked = 0;
    for (const db of dbs) {
        startEarliestFbxPreconvertIfEnabled(db);
        startSmallFbxPreconvertIfEnabled(db);
        kicked++;
    }
    console.log(`[fbx-preconvert-before-internal] ${JSON.stringify({ kickedDbCount: kicked })}`);
}

/**
 * 收集 < maxExclusiveBytes 的 .fbx（按字节数降序稳定排序），供小 FBX 预转换池与主进程原生转换共享。
 */
export function collectSmallFbxFiles(targetDir: string, maxExclusiveBytes: number): Array<{ file: string; size: number }> {
    const out: Array<{ file: string; size: number; index: number }> = [];
    let seq = 0;
    if (isPerfSwitchEnabled('sharedDirTreeSnapshot')) {
        const snap = getSharedDirTreeSnapshot(targetDir);
        const sharedList = collectFbxEntriesWithSharedTree(targetDir);
        if (snap && sharedList) {
            for (const re of snap.readdirErrors) {
                console.warn(`[fbx-small-preconvert] readdir failed on ${re.dir}, skip directory: ${re.message}`);
            }
            for (const item of sharedList) {
                if (item.statError !== null) {
                    console.warn(`[fbx-small-preconvert] stat failed on ${item.file}, fallback size 0: ${item.statError}`);
                }
                if (item.size < maxExclusiveBytes) {
                    out.push({ file: item.file, size: item.size, index: seq++ });
                }
            }
            out.sort((a, b) => (b.size - a.size) || (a.index - b.index));
            return out.map(({ file, size }) => ({ file, size }));
        }
    }
    const walk = (dir: string) => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch (err) {
            console.warn(`[fbx-small-preconvert] readdir failed on ${dir}, skip directory: ${(err as Error)?.message || String(err)}`);
            return;
        }
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.fbx') {
                let size = 0;
                try {
                    size = statSync(full).size;
                } catch (err) {
                    console.warn(`[fbx-small-preconvert] stat failed on ${full}, fallback size 0: ${(err as Error)?.message || String(err)}`);
                }
                if (size < maxExclusiveBytes) {
                    out.push({ file: full, size, index: seq++ });
                }
            }
        }
    };
    walk(targetDir);
    out.sort((a, b) => (b.size - a.size) || (a.index - b.index));
    return out.map(({ file, size }) => ({ file, size }));
}

/**
 * 早期在后台以有界并发池（默认 8）预跑所有 <4MB 中小 .fbx 的原生 preConvertFbxAsset，
 * 同步把所有候选文件路径的完成 Promise 登记到 smallPreconvertPromises（先登记再异步读 meta），供分布式委派前按 source 查找并 await 确保跨进程 workspace 串行。
 */
export function startSmallFbxPreconvertIfEnabled(db: assetdb.AssetDB): void {
    if (!isSmallFbxPreconvertEnabled()) {
        return;
    }
    const target = db.options && db.options.target;
    const temp = db.options && db.options.temp;
    if (!target || !temp) {
        console.warn('[fbx-small-preconvert] skip: asset-db target/temp not initialized on options');
        return;
    }
    const key = `${temp}::${target}`;
    if (smallStartedKeys.has(key)) {
        return;
    }
    smallStartedKeys.add(key);

    const concurrency = getSmallFbxPreconvertConcurrency();
    const t0 = Date.now();
    let picked: Array<{ file: string; size: number }> = [];
    try {
        picked = collectSmallFbxFiles(target, MIN_EARLIEST_FBX_BYTES);
    } catch (err) {
        console.warn(`[fbx-small-preconvert] collect small fbx failed on ${target}: ${(err as Error)?.message || String(err)}`);
        return;
    }
    if (picked.length === 0) {
        return;
    }

    const resolvers: Array<() => void> = [];
    for (const item of picked) {
        let resolveFn!: () => void;
        const p = new Promise<void>((resolve) => { resolveFn = resolve; });
        smallPreconvertPromises.set(smallPreconvertKey(item.file), p);
        resolvers.push(resolveFn);
    }

    runSmallFbxPreconvertBatch(db, picked.map(p => p.file), resolvers, concurrency, t0).catch(err => {
        console.warn(`[fbx-small-preconvert] background batch failed unexpectedly on db ${db.options.name}: ${(err as Error)?.message || String(err)}`);
        for (const r of resolvers) r();
    });
}

async function runSmallFbxPreconvertBatch(db: assetdb.AssetDB, files: string[], resolvers: Array<() => void>, concurrency: number, t0: number): Promise<void> {
    const pending = files.map(async (file) => {
        try {
            const meta: any = await readJson(file + '.meta');
            if (!meta || !meta.uuid) {
                console.warn(`[fbx-small-preconvert] skip ${file}: .meta missing uuid`);
                return null;
            }
            if (meta.userData && meta.userData.legacyFbxImporter) {
                return null;
            }
            return { file, uuid: meta.uuid as string, userData: meta.userData || {} };
        } catch (err) {
            console.warn(`[fbx-small-preconvert] read .meta failed for ${file}, skip preconvert: ${(err as Error)?.message || String(err)}`);
            return null;
        }
    });
    if (process.env.COCOS_PERF_FBX_META_PIPELINE === '1') {
        // Keep the per-source handoff barrier. A slow Meta read only blocks its own lane.
        const { preConvertFbxAsset } = await import('../asset-handler/assets/gltf/reader-manager');
        let cursor = 0;
        let eligible = 0;
        let succeeded = 0;
        console.log(`[fbx-small-preconvert] pipeline db=${db.options.name} candidates=${files.length} concurrency=${concurrency}`);
        await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, async () => {
            while (cursor < files.length) {
                const i = cursor++;
                try {
                    const item = await pending[i];
                    if (!item) continue;
                    eligible++;
                    await preConvertFbxAsset({
                        source: item.file,
                        uuid: item.uuid,
                        userData: item.userData,
                        _assetDB: db,
                    }, db, undefined);
                    succeeded++;
                } catch (err) {
                    console.warn(`[fbx-small-preconvert] preconvert failed for ${files[i]}, worker/main will run normal fallback: ${(err as Error)?.message || String(err)}`);
                } finally {
                    resolvers[i]();
                }
            }
        }));
        console.log(`[fbx-small-preconvert] db=${db.options.name} done: ${succeeded}/${eligible} ok, durationMs=${Date.now() - t0}`);
        return;
    }
    const metas = await Promise.all(pending);
    const taskIndices: number[] = [];
    const items: Array<{ file: string; uuid: string; userData: Record<string, unknown> }> = [];
    for (let i = 0; i < metas.length; i++) {
        const m = metas[i];
        if (!m) {
            resolvers[i]();
            continue;
        }
        taskIndices.push(i);
        items.push(m);
    }

    console.log(`[fbx-small-preconvert] start preconvert batch for db=${db.options.name} count=${items.length} concurrency=${concurrency}`);
    if (items.length === 0) {
        console.log(`[fbx-small-preconvert] db=${db.options.name} done: 0/0 ok, durationMs=${Date.now() - t0}`);
        return;
    }
    const { preConvertFbxAsset } = await import('../asset-handler/assets/gltf/reader-manager');
    let cursor = 0;
    let succeeded = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (true) {
            const k = cursor++;
            if (k >= items.length) return;
            const it = items[k];
            try {
                const assetLike = {
                    source: it.file,
                    uuid: it.uuid,
                    userData: it.userData,
                    _assetDB: db,
                };
                await preConvertFbxAsset(assetLike, db, undefined);
                succeeded++;
            } catch (err) {
                console.warn(`[fbx-small-preconvert] preconvert failed for ${it.file}, worker/main will run normal fallback: ${(err as Error)?.message || String(err)}`);
            } finally {
                resolvers[taskIndices[k]]();
            }
        }
    });
    await Promise.all(workers);
    console.log(`[fbx-small-preconvert] db=${db.options.name} done: ${succeeded}/${items.length} ok, durationMs=${Date.now() - t0}`);
}
