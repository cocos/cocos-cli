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
}

/**
 * 按路径查询时才从磁盘读取单个 <source>.meta 的惰性 Map（仅持有源路径索引，不在 boot 期批量读取 .meta 内容）。
 * 遵循与 LazyPathMap 相同的 Map 覆盖契约；物化成功的 Asset 同时写入传入的 uuidMap，避免同资产重复构建。
 */
export class LazyDiskPathMap extends PathMap<Asset> {
    private readonly lazySourceByIdKey = new Map<string, string>();
    private readonly ownerDb: unknown;
    private readonly uuidMap: Map<string, Asset>;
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

    private materialize(idk: string): void {
        const source = this.lazySourceByIdKey.get(idk);
        if (source === undefined) return;
        this.lazySourceByIdKey.delete(idk);
        const t0 = Date.now();
        try {
            const content = fs.readFileSync(`${source}.meta`, 'utf8');
            const meta = JSON.parse(content);
            if (meta && meta.uuid) {
                const asset = new Asset(source, meta as never, this.ownerDb as never);
                super.set(asset.source, asset);
                this.uuidMap.set(asset.uuid, asset);
                this.stats.lazyMetaLoads++;
                this.stats.lazyMetaReadMs += Date.now() - t0;
                return;
            }
            this.stats.lazyMetaMisses++;
            this.stats.lazyMetaReadMs += Date.now() - t0;
            console.warn(`[lazy-disk-prescan] meta missing uuid, skipped on lazy load: ${source}.meta`);
        } catch (err) {
            this.stats.lazyMetaMisses++;
            this.stats.lazyMetaReadMs += Date.now() - t0;
            console.warn(`[lazy-disk-prescan] lazy meta load failed, skipped: ${source}.meta`, (err as Error)?.message || String(err));
        }
    }

    private materializeAll(): void {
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
