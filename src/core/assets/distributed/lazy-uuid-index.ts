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

/**
 * 主进程为全部惰性 worker 构建一次共享的 uuid→source 索引（避免 8 个 worker 各自全量扫描 .meta）。
 * 使用与 worker prescanDbIndex 完全相同的 fast-glob 参数列路径，再以 64 路并发异步 readFile + 正则提取根 uuid（不做全量 JSON.parse）。
 */
export async function buildLazyUuidSourceIndex(inputs: LazyUuidIndexTargetInput[]): Promise<LazyUuidSourceIndexFile> {
    if (isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency')) {
        return buildLazyUuidSourceIndexBounded(inputs, LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP);
    }
    const useVooya = isPerfSwitchEnabled('vooyaMetaFs') && canUseVooyaNative();
    const out: LazyUuidSourceIndexFile = { version: 1, dbs: {} };
    await Promise.all(inputs.map(async ({ name, target }) => {
        const metaFiles = useVooya ? await listMetaFilesVooya(target) : await listMetaFilesFastGlob(target);
        const map: Record<string, string> = {};
        const BATCH = 64;
        for (let i = 0; i < metaFiles.length; i += BATCH) {
            const slice = metaFiles.slice(i, i + BATCH);
            await Promise.all(slice.map(async (metaPath) => {
                const source = metaPath.slice(0, -'.meta'.length);
                try {
                    const text = useVooya ? await readVooyaMetaUtf8WithFallback(metaPath) : await fs.promises.readFile(metaPath, 'utf8');
                    const uuid = extractRootUuidFromMetaText(text);
                    if (uuid && !(uuid in map)) {
                        map[uuid] = source;
                    }
                } catch (err) {
                    console.warn(`[lazy-uuid-index] read meta failed on ${metaPath}, skip in index: ${(err as Error)?.message || String(err)}`);
                }
            }));
        }
        out.dbs[name] = map;
    }));
    return out;
}

/**
 * 主进程有界并发构建：全部 DB 共享一个全局并发上限 globalCap（默认 8）的游标池读取 .meta，
 * 读取结果按 metaFiles 原始顺序回填去重（与完成先后无关的确定性顺序），避免 3×64=192 路并发挤占主进程 libuv 线程池。
 */
export async function buildLazyUuidSourceIndexBounded(inputs: LazyUuidIndexTargetInput[], globalCap = LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP): Promise<LazyUuidSourceIndexFile> {
    const t0 = Date.now();
    const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
    const lists = await Promise.all(inputs.map(async ({ target }) => fg('**/*.meta', {
        cwd: target,
        absolute: true,
        dot: false,
        ignore: ['**/node_modules/**'],
    })));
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
            try {
                const text = await fs.promises.readFile(metaPath, 'utf8');
                uuids[idx] = extractRootUuidFromMetaText(text);
            } catch (err) {
                console.warn(`[lazy-uuid-index] read meta failed on ${metaPath}, skip in index: ${(err as Error)?.message || String(err)}`);
                uuids[idx] = undefined;
            }
        }
    });
    await Promise.all(workers);
    const out: LazyUuidSourceIndexFile = { version: 1, dbs: {} };
    for (const slice of dbSlices) {
        const map: Record<string, string> = {};
        for (let i = slice.start; i < slice.end; i++) {
            const uuid = uuids[i];
            if (uuid && !(uuid in map)) {
                map[uuid] = allMetaPaths[i].slice(0, -'.meta'.length);
            }
        }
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
        const metaFiles = await fg('**/*.meta', {
            cwd: target,
            absolute: true,
            dot: false,
            ignore: ['**/node_modules/**'],
        });
        const map: Record<string, string> = {};
        for (let i = 0; i < metaFiles.length; i += BATCH) {
            const slice = metaFiles.slice(i, i + BATCH);
            await Promise.all(slice.map(async (metaPath) => {
                const source = metaPath.slice(0, -'.meta'.length);
                try {
                    const text = await fs.promises.readFile(metaPath, 'utf8');
                    const uuid = extractRootUuidFromMetaText(text);
                    if (uuid && !(uuid in map)) {
                        map[uuid] = source;
                    }
                } catch (err) {
                    console.warn(`[lazy-uuid-index] read meta failed on ${metaPath}, skip in index: ${(err as Error)?.message || String(err)}`);
                }
            }));
        }
        out.dbs[name] = map;
    }
    return out;
}

export async function writeLazyUuidSourceIndexAtomic(filePath: string, data: LazyUuidSourceIndexFile): Promise<void> {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = filePath + '.tmp';
    await fs.promises.writeFile(tmpPath, JSON.stringify(data), 'utf8');
    await fs.promises.rename(tmpPath, filePath);
}
