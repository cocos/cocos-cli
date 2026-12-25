import fs from 'fs';
import { Asset } from '@cocos/asset-db';
import { PathMap, toPathKey } from '@cocos/asset-db/dist/libs/path-identity';

export interface LazyDiskStats {
    lazyMetaLoads: number;
    lazyMetaReadMs: number;
    lazyMetaMisses: number;
    fullMaterializeCalls: number;
    sourceCount?: number;
    sourceListMs?: number;
    lazyMetaRetries?: number;
    lazyUuidIndexBuilds?: number;
    lazyUuidIndexBuildMs?: number;
}

const RETRY_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const ROOT_UUID_RE = /"uuid"\s*:\s*"([^"]+)"/;

export function extractRootUuidFromMetaText(text: string): string | undefined {
    const m = ROOT_UUID_RE.exec(text);
    return m ? m[1] : undefined;
}

function readRootUuidFromMetaWithRetry(source: string, stats: LazyDiskStats): string | undefined {
    let lastErr: unknown;
    let retries = 0;
    for (let attempt = 1; attempt <= 4; attempt++) {
        try {
            const text = fs.readFileSync(`${source}.meta`, 'utf8');
            const uuid = extractRootUuidFromMetaText(text);
            if (uuid) {
                if (retries > 0) stats.lazyMetaRetries = (stats.lazyMetaRetries || 0) + retries;
                return uuid;
            }
            lastErr = new Error('uuid not found in meta text');
        } catch (err) {
            lastErr = err;
        }
        if (attempt < 4) {
            retries++;
            sleepSyncMs(1);
        }
    }
    if (retries > 0) stats.lazyMetaRetries = (stats.lazyMetaRetries || 0) + retries;
    console.warn(
        `[lazy-disk-prescan] failed to extract root uuid from ${source}.meta after bounded retries:`,
        (lastErr as Error)?.message || String(lastErr),
    );
    return undefined;
}

function sleepSyncMs(ms: number): void {
    if (ms <= 0) return;
    Atomics.wait(RETRY_SLEEP_ARRAY, 0, 0, ms);
}

/**
 * 读取单个 <source>.meta 并解析 JSON；针对并发写 .meta 的非原子截断窗口（半截 JSON / ENOENT）做有界重试。
 * 只有彻底失败才返回 undefined（由调用方负缓存并 warn 一次），避免把并发写入瞬间误判为资产永久缺失。
 */
export function readLazyMetaJsonWithRetry(
    source: string,
    stats: LazyDiskStats,
    maxAttempts = 8,
    retrySleepMs = 2,
): Record<string, unknown> | undefined {
    let lastErr: unknown;
    let lastCode = '';
    let retries = 0;
    const flushRetryCount = () => {
        if (retries > 0) {
            stats.lazyMetaRetries = (stats.lazyMetaRetries || 0) + retries;
        }
    };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const content = fs.readFileSync(`${source}.meta`, 'utf8');
            const parsed = JSON.parse(content) as Record<string, unknown> | null;
            if (parsed && typeof parsed === 'object') {
                flushRetryCount();
                return parsed;
            }
            lastErr = new Error('meta root is not an object');
            lastCode = '';
        } catch (err) {
            lastErr = err;
            lastCode = (err as NodeJS.ErrnoException)?.code || '';
        }
        const isEnoent = lastCode === 'ENOENT';
        if (isEnoent && attempt >= 2) {
            break;
        }
        if (attempt < maxAttempts) {
            retries++;
            sleepSyncMs(isEnoent ? 1 : retrySleepMs);
        }
    }
    flushRetryCount();
    console.warn(
        `[lazy-disk-prescan] failed to read/parse ${source}.meta after bounded retries:`,
        (lastErr as Error)?.message || String(lastErr),
    );
    return undefined;
}

export class LazyDiskPathMap extends PathMap<Asset> {
    private readonly lazySourceByIdKey = new Map<string, string>();
    private readonly ownerDb: unknown;
    private uuidMap: Map<string, Asset>;
    private readonly stats: LazyDiskStats;

    constructor(ownerDb: unknown, uuidMap: Map<string, Asset>, stats: LazyDiskStats) {
        super();
        this.ownerDb = ownerDb;
        this.uuidMap = uuidMap;
        this.stats = stats;
    }

    loadSources(sources: readonly string[]): void {
        for (const source of sources) {
            if (!source) continue;
            const idk = toPathKey(source);
            if (super.getStoredKey(source) === undefined && !this.lazySourceByIdKey.has(idk)) {
                this.lazySourceByIdKey.set(idk, source);
            }
        }
    }

    get pendingLazyCount(): number {
        return this.lazySourceByIdKey.size;
    }

    getUnmaterializedSources(): string[] {
        return Array.from(this.lazySourceByIdKey.values());
    }

    private materialize(idk: string): void {
        const source = this.lazySourceByIdKey.get(idk);
        if (source === undefined) return;
        const t0 = Date.now();
        const meta = readLazyMetaJsonWithRetry(source, this.stats);
        if (meta && typeof meta.uuid === 'string' && meta.uuid) {
            const asset = new Asset(source, meta as never, this.ownerDb as never);
            super.set(asset.source, asset);
            this.lazySourceByIdKey.delete(idk);
            this.uuidMap.set(asset.uuid, asset);
            this.stats.lazyMetaLoads++;
            this.stats.lazyMetaReadMs += Date.now() - t0;
            return;
        }
        this.stats.lazyMetaMisses++;
        this.stats.lazyMetaReadMs += Date.now() - t0;
        if (meta) {
            console.warn(`[lazy-disk-prescan] meta missing uuid, skipped on lazy load: ${source}.meta`);
        }
        this.lazySourceByIdKey.delete(idk);
    }

    materializeAll(): void {
        this.stats.fullMaterializeCalls++;
        if (this.lazySourceByIdKey.size === 0) return;
        const keys = Array.from(this.lazySourceByIdKey.keys());
        for (const k of keys) this.materialize(k);
    }

    override get size(): number {
        return super.size + this.lazySourceByIdKey.size;
    }

    override getStoredKey(key: string): string | undefined {
        const idk = toPathKey(key);
        if (this.lazySourceByIdKey.has(idk)) this.materialize(idk);
        return super.getStoredKey(key);
    }

    override has(key: string): boolean {
        const idk = toPathKey(key);
        if (this.lazySourceByIdKey.has(idk)) this.materialize(idk);
        return super.has(key);
    }

    override get(key: string): Asset | undefined {
        const idk = toPathKey(key);
        if (this.lazySourceByIdKey.has(idk)) this.materialize(idk);
        return super.get(key);
    }

    override set(key: string, value: Asset): this {
        this.lazySourceByIdKey.delete(toPathKey(key));
        return super.set(key, value);
    }

    override delete(key: string): boolean {
        this.lazySourceByIdKey.delete(toPathKey(key));
        return super.delete(key);
    }

    override clear(): void {
        this.lazySourceByIdKey.clear();
        super.clear();
    }

    override forEach(callbackfn: (value: Asset, key: string, map: Map<string, Asset>) => void, thisArg?: unknown): void {
        this.materializeAll();
        super.forEach(callbackfn, thisArg);
    }

    override keys(): MapIterator<string> {
        this.materializeAll();
        return super.keys();
    }

    override values(): MapIterator<Asset> {
        this.materializeAll();
        return super.values();
    }

    override entries(): MapIterator<[string, Asset]> {
        this.materializeAll();
        return super.entries();
    }

    override [Symbol.iterator](): MapIterator<[string, Asset]> {
        this.materializeAll();
        return super[Symbol.iterator]();
    }
}

/**
 * 完整 Map 契约的惰性 uuid2asset：覆盖 get/has/size/迭代/set/delete。
 * 未物化 uuid 首次 miss 时按尚未物化的 .meta 懒建一次 uuid→source 轻量索引（仅读盘解析取 uuid，不批量 new Asset），
 * 再经共享的 LazyDiskPathMap 物化对应单个资产，保证 path2asset 与 uuid2asset 返回同一 Asset 引用且任何 uuid 都查得到。
 */
export class LazyDiskUuidMap extends Map<string, Asset> {
    private readonly stats: LazyDiskStats;
    private pathMap: LazyDiskPathMap | null = null;
    private uuidToSource: Map<string, string> | null = null;

    constructor(stats: LazyDiskStats) {
        super();
        this.stats = stats;
    }

    bindPathMap(pathMap: LazyDiskPathMap): void {
        this.pathMap = pathMap;
    }

    private ensureUuidSourceIndex(): Map<string, string> {
        if (this.uuidToSource) return this.uuidToSource;
        const t0 = Date.now();
        this.stats.lazyUuidIndexBuilds = (this.stats.lazyUuidIndexBuilds || 0) + 1;
        const map = new Map<string, string>();
        if (this.pathMap) {
            for (const source of this.pathMap.getUnmaterializedSources()) {
                const uuid = readRootUuidFromMetaWithRetry(source, this.stats);
                if (uuid) {
                    if (!map.has(uuid)) {
                        map.set(uuid, source);
                    }
                }
            }
        }
        this.stats.lazyUuidIndexBuildMs = (this.stats.lazyUuidIndexBuildMs || 0) + (Date.now() - t0);
        this.uuidToSource = map;
        return map;
    }

    private materializeByUuid(key: string): void {
        if (!this.pathMap) {
            console.warn('[lazy-disk-prescan] uuid2asset pathMap not bound yet, cannot lazy materialize uuid', key);
            return;
        }
        const idx = this.ensureUuidSourceIndex();
        const source = idx.get(key);
        if (source !== undefined) {
            this.pathMap.get(source);
        }
    }

    override get size(): number {
        if (!this.pathMap) return super.size;
        if (!this.uuidToSource) {
            return super.size + this.pathMap.pendingLazyCount;
        }
        let pending = 0;
        for (const k of this.uuidToSource.keys()) {
            if (!super.has(k)) pending++;
        }
        return super.size + pending;
    }

    override get(key: string): Asset | undefined {
        const hit = super.get(key);
        if (hit) return hit;
        this.materializeByUuid(key);
        return super.get(key);
    }

    override has(key: string): boolean {
        if (super.has(key)) return true;
        this.materializeByUuid(key);
        return super.has(key);
    }

    override set(key: string, value: Asset): this {
        return super.set(key, value);
    }

    override delete(key: string): boolean {
        return super.delete(key);
    }

    override clear(): void {
        return super.clear();
    }

    private materializeAllUuids(): void {
        if (this.pathMap) {
            this.pathMap.materializeAll();
        }
    }

    override forEach(callbackfn: (value: Asset, key: string, map: Map<string, Asset>) => void, thisArg?: unknown): void {
        this.materializeAllUuids();
        super.forEach(callbackfn, thisArg);
    }

    override keys(): MapIterator<string> {
        this.materializeAllUuids();
        return super.keys();
    }

    override values(): MapIterator<Asset> {
        this.materializeAllUuids();
        return super.values();
    }

    override entries(): MapIterator<[string, Asset]> {
        this.materializeAllUuids();
        return super.entries();
    }

    override [Symbol.iterator](): MapIterator<[string, Asset]> {
        this.materializeAllUuids();
        return super[Symbol.iterator]();
    }
}
