import { streamUuidMap } from './uuid-stream';
import { readSharedIndexMeta } from './shared-meta-read';
import { markStartup } from './startup-trace';
import { createHash } from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { extractRootUuidFromMetaText } from './lazy-disk-prescan';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { canUseVooyaNative, listMetaFilesFastGlob, listMetaFilesVooya, readVooyaMetaUtf8WithFallback } from '@cocos/asset-db';

export const LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP = 8;

export interface LazyUuidSourceIndexFile {
    version: 1;
    dbs: Record<string, Record<string, string>>;
}

export interface LazyUuidIndexTargetInput {
    name: string;
    target: string;
}

const readDefaultMeta = (file: string) => fs.promises.readFile(file, 'utf8');

// AssetDB may truncate and rewrite a .meta while the index is being built.
// A successful read of zero bytes is not a successful UUID lookup.
async function readIndexedUuid(metaPath: string, useVooya: boolean, requireComplete: boolean, metrics?: BatchMetrics): Promise<string | undefined> {
    // Only the strict thread snapshot needs the longer rewrite window (2+4+8+16+32 ms).
    const limit = requireComplete ? 6 : 4;
    for (let attempt = 1; attempt <= limit; attempt++) {
        try {
            const start = metrics ? performance.now() : 0;
            const text = await readSharedIndexMeta(metaPath, useVooya ? readVooyaMetaUtf8WithFallback : readDefaultMeta);
            const readEnd = metrics ? performance.now() : 0;
            const uuid = extractRootUuidFromMetaText(text);
            if (metrics) {
                metrics.extract += performance.now() - readEnd;
                metrics.reads.push(readEnd - start);
            }
            if (uuid) return uuid;
            if (attempt === limit) throw new Error('missing UUID after bounded retries: ' + metaPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT' || attempt === limit) {
                if (requireComplete) throw err;
                console.warn(`[lazy-uuid-index] read meta failed on ${metaPath}, skip in index: ${(err as Error)?.message || String(err)}`);
                return undefined;
            }
        }
        if (metrics) metrics.retries++;
        markStartup('index-meta-retry', path.basename(metaPath), attempt);
        await new Promise(resolve => setTimeout(resolve, requireComplete ? 2 ** attempt : 2));
    }
    return undefined;
}

interface BatchMetrics {
    reads: number[];
    extract: number;
    retries: number;
}

/** Commit a batch in listing order, even when a later duplicate finishes reading first. */
async function readUuidBatches(
    files: string[], batchSize: number, useVooya = false, requireComplete = false, traceName?: string,
): Promise<Record<string, string>> {
    const map: Record<string, string> = {};
    for (let i = 0; i < files.length; i += batchSize) {
        const batch = files.slice(i, i + batchSize);
        const metrics: BatchMetrics | undefined = traceName ? { reads: [], extract: 0, retries: 0 } : undefined;
        const start = metrics ? performance.now() : 0;
        const uuids = await Promise.all(batch.map(metaPath => readIndexedUuid(metaPath, useVooya, requireComplete, metrics)));
        const merged = metrics ? performance.now() : 0;
        uuids.forEach((uuid, offset) => {
            if (uuid && !(uuid in map)) map[uuid] = batch[offset].slice(0, -'.meta'.length);
        });
        if (metrics) {
            const end = performance.now();
            markStartup('uuid-batch', traceName, i, batch.length, end - start, metrics.extract,
                end - merged, metrics.retries, ...metrics.reads);
        }
    }
    return map;
}

function traceDb(name: string, target: string, map: Record<string, string>): void {
    if (!isPerfSwitchEnabled('startupTrace')) return;
    const normalized = Object.keys(map).sort().map(key => [key, path.relative(target, map[key])]);
    markStartup('db-complete', name, normalized.length, createHash('sha256').update(JSON.stringify(normalized)).digest('hex'));
}

/**
 * 主进程为全部惰性 worker 构建一次共享的 uuid→source 索引（避免 8 个 worker 各自全量扫描 .meta）。
 * 使用与 worker prescanDbIndex 完全相同的 fast-glob 参数列路径，再以 64 路并发异步 readFile + 正则提取根 uuid（不做全量 JSON.parse）。
 */
export async function buildLazyUuidSourceIndex(inputs: LazyUuidIndexTargetInput[], requireComplete = false,
    onDatabase?: (name: string, map: Record<string, string>) => void,
): Promise<LazyUuidSourceIndexFile> {
    if (isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency')) {
        return buildLazyUuidSourceIndexBounded(inputs, LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP, requireComplete);
    }
    const useVooya = isPerfSwitchEnabled('vooyaMetaFs') && canUseVooyaNative();
    const out: LazyUuidSourceIndexFile = { version: 1, dbs: {} };
    const lag = isPerfSwitchEnabled('uuidBatchTrace') && isPerfSwitchEnabled('startupTrace')
        ? monitorEventLoopDelay({ resolution: 10 }) : undefined;
    lag?.enable();
    const pending = inputs.map(async ({ name, target }) => {
        markStartup('scan-start', name);
        const streaming = isPerfSwitchEnabled('uuidStream') && !useVooya;
        const sliding = streaming || isPerfSwitchEnabled('uuidWindow') || isPerfSwitchEnabled('uuidStream');
        const files = streaming ? undefined : await (useVooya ? listMetaFilesVooya(target) : listMetaFilesFastGlob(target));
        const scanned = (count: number) => markStartup('scan-end', name, count);
        let map: Record<string, string>;
        if (sliding) {
            const requested = Number(process.env.COCOS_PERF_UUID_LIMIT);
            const limit = [16, 32, 64].includes(requested) ? requested : 32;
            markStartup('uuid-window', name, streaming ? 'stream' : 'list', limit);
            map = await streamUuidMap(target, limit, file => readIndexedUuid(file, useVooya, requireComplete), scanned, files);
        } else {
            scanned(files!.length);
            map = await readUuidBatches(files!, 64, useVooya, requireComplete, lag ? name : undefined);
        }
        traceDb(name, target, map);
        out.dbs[name] = map;
        onDatabase?.(name, map);
    });
    try {
        await Promise.all(pending);
    } finally {
        if (lag) {
            lag.disable();
            markStartup('uuid-loop', lag.percentile(95) / 1e6, lag.max / 1e6);
        }
    }
    return out;
}

/**
 * 主进程有界并发构建：全部 DB 共享一个全局并发上限 globalCap（默认 8）的游标池读取 .meta，
 * 读取结果按 metaFiles 原始顺序回填去重（与完成先后无关的确定性顺序），避免 3×64=192 路并发挤占主进程 libuv 线程池。
 */
export async function buildLazyUuidSourceIndexBounded(inputs: LazyUuidIndexTargetInput[], globalCap = LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP, requireComplete = false): Promise<LazyUuidSourceIndexFile> {
    const t0 = Date.now();
    const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
    const lists = await Promise.all(inputs.map(async ({ name, target }) => {
        markStartup('scan-start', name);
        const files = await fg('**/*.meta', {
            cwd: target,
            absolute: true,
            dot: false,
            ignore: ['**/node_modules/**'],
        });
        markStartup('scan-end', name, files.length);
        return files;
    }));
    const allMetaPaths: string[] = [];
    const dbSlices: Array<{ name: string; start: number; end: number }> = [];
    for (let k = 0; k < inputs.length; k++) {
        const start = allMetaPaths.length;
        for (const p of lists[k]) allMetaPaths.push(p);
        dbSlices.push({ name: inputs[k].name, start, end: allMetaPaths.length });
    }
    const uuids: Array<string | undefined> = new Array(allMetaPaths.length);
    const workerCount = Math.max(1, Math.min(Math.floor(globalCap) || LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP, allMetaPaths.length));
    let cursor = 0;
    const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
            const idx = cursor++;
            if (idx >= allMetaPaths.length) return;
            const metaPath = allMetaPaths[idx];
            uuids[idx] = await readIndexedUuid(metaPath, false, requireComplete);
        }
    });
    await Promise.all(workers);
    const out: LazyUuidSourceIndexFile = { version: 1, dbs: {} };
    for (const [index, slice] of dbSlices.entries()) {
        const map: Record<string, string> = {};
        for (let i = slice.start; i < slice.end; i++) {
            const uuid = uuids[i];
            if (uuid && !(uuid in map)) {
                map[uuid] = allMetaPaths[i].slice(0, -'.meta'.length);
            }
        }
        traceDb(slice.name, inputs[index].target, map);
        out.dbs[slice.name] = map;
    }
    console.log(`[lazy-uuid-index] bounded-concurrency (cap=${workerCount}) index built in ${Date.now() - t0} ms totalMetas=${allMetaPaths.length}`);
    return out;
}

/**
 * 供指定 worker（worker 0）进程在自身 libuv 线程池内构建共享索引：按 DB 顺序逐批（默认 16 并发，不超过进程 libuv 池线程数）异步读取，
 * 避免主进程 3×64=192 路并发占用主进程 libuv 线程池；提取正则、去重与失败 warn 跳过语义与 buildLazyUuidSourceIndex 完全一致。
 */
export async function buildLazyUuidSourceIndexInWorker(inputs: LazyUuidIndexTargetInput[], batchSize = 16): Promise<LazyUuidSourceIndexFile> {
    const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
    const out: LazyUuidSourceIndexFile = { version: 1, dbs: {} };
    const BATCH = Math.max(1, Math.floor(batchSize) || 16);
    for (const { name, target } of inputs) {
        markStartup('scan-start', name);
        const metaFiles = await fg('**/*.meta', {
            cwd: target,
            absolute: true,
            dot: false,
            ignore: ['**/node_modules/**'],
        });
        markStartup('scan-end', name, metaFiles.length);
        const map = await readUuidBatches(metaFiles, BATCH);
        traceDb(name, target, map);
        out.dbs[name] = map;
    }
    return out;
}

export async function writeLazyUuidSourceIndexAtomic(filePath: string, data: LazyUuidSourceIndexFile): Promise<void> {
    markStartup('index-collected');
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = filePath + '.tmp';
    await fs.promises.writeFile(tmpPath, JSON.stringify(data), 'utf8');
    markStartup('write-complete');
    await fs.promises.rename(tmpPath, filePath);
    markStartup('index-published');
}

/** A missing notification must not silently leave UUID lookups dependent on materialization order. */
export async function resolveWorkerUuidMap(
    index: LazyUuidSourceIndexFile | null, name: string, target: string,
): Promise<Record<string, string>> {
    const map = index?.version === 1 && Object.hasOwn(index.dbs ?? {}, name) ? index.dbs[name] : undefined;
    if (map && typeof map === 'object' && !Array.isArray(map)) return map;
    console.warn(`[lazy-uuid-index] rebuilding missing database locally: ${name}`);
    markStartup('index-local-rebuild', name);
    const rebuilt = await buildLazyUuidSourceIndexInWorker([{ name, target }]);
    return rebuilt.dbs[name];
}

/** Only consume this worker's notification. On timeout or read failure, rebuild from current sources. */
export async function readNotifiedUuidIndex(notification: Promise<string>, timeoutMs = 15000): Promise<LazyUuidSourceIndexFile | null> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<string>(resolve => {
        timer = setTimeout(() => resolve(''), timeoutMs);
        timer.unref();
    });
    let filePath = '';
    try {
        filePath = await Promise.race([notification, deadline]);
        if (!filePath) {
            markStartup('index-unavailable');
            console.warn(`[lazy-uuid-index] missing index notification or build failed (${timeoutMs}ms deadline), rebuilding locally`);
            return null;
        }
        const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as LazyUuidSourceIndexFile;
        if (parsed?.version !== 1 || !parsed.dbs || typeof parsed.dbs !== 'object' || Array.isArray(parsed.dbs)) {
            throw new Error('Invalid UUID index format');
        }
        markStartup('index-parsed');
        return parsed;
    } catch (err) {
        markStartup('index-read-failed');
        console.warn(`[lazy-uuid-index] failed to read uuid index file ${filePath}, rebuilding locally: ${String(err)}`);
        return null;
    } finally {
        clearTimeout(timer);
    }
}
