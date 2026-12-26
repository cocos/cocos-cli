import fs from 'node:fs';
import path from 'node:path';
import { extractRootUuidFromMetaText } from './lazy-disk-prescan';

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
    const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
    const out: LazyUuidSourceIndexFile = { version: 1, dbs: {} };
    await Promise.all(inputs.map(async ({ name, target }) => {
        const metaFiles = await fg('**/*.meta', {
            cwd: target,
            absolute: true,
            dot: false,
            ignore: ['**/node_modules/**'],
        });
        const map: Record<string, string> = {};
        const BATCH = 64;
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
    }));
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
