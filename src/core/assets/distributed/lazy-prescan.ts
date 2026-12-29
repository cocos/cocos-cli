import { Asset } from '@cocos/asset-db';
import { PathMap, toPathKey } from '@cocos/asset-db/dist/libs/path-identity';
import { PrescanDbEntry } from './prescan-snapshot';

export class LazyUuidMap extends Map<string, Asset> {
    private readonly lazyByUuid = new Map<string, PrescanDbEntry>();
    private readonly ownerDb: unknown;

    constructor(ownerDb: unknown) {
        super();
        this.ownerDb = ownerDb;
    }

    load(entries: readonly PrescanDbEntry[]): void {
        this.lazyByUuid.clear();
        for (const e of entries) {
            if (e && e.meta && e.meta.uuid) {
                const u = String(e.meta.uuid);
                if (!super.has(u)) {
                    this.lazyByUuid.set(u, e);
                }
            }
        }
    }

    private materialize(uuid: string): void {
        const entry = this.lazyByUuid.get(uuid);
        if (!entry) return;
        this.lazyByUuid.delete(uuid);
        const asset = new Asset(entry.source, entry.meta as never, this.ownerDb as never);
        super.set(asset.uuid, asset);
    }

    private materializeAll(): void {
        if (this.lazyByUuid.size === 0) return;
        const keys = Array.from(this.lazyByUuid.keys());
        for (const k of keys) this.materialize(k);
    }

    override get size(): number {
        return super.size + this.lazyByUuid.size;
    }

    override get(key: string): Asset | undefined {
        if (this.lazyByUuid.has(key)) this.materialize(key);
        return super.get(key);
    }

    override has(key: string): boolean {
        if (this.lazyByUuid.has(key)) this.materialize(key);
        return super.has(key);
    }

    override set(key: string, value: Asset): this {
        this.lazyByUuid.delete(key);
        return super.set(key, value);
    }

    override delete(key: string): boolean {
        this.lazyByUuid.delete(key);
        return super.delete(key);
    }

    override clear(): void {
        this.lazyByUuid.clear();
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

export class LazyPathMap extends PathMap<Asset> {
    private readonly lazyByIdentityKey = new Map<string, PrescanDbEntry>();
    private readonly ownerDb: unknown;

    constructor(ownerDb: unknown) {
        super();
        this.ownerDb = ownerDb;
    }

    load(entries: readonly PrescanDbEntry[]): void {
        this.lazyByIdentityKey.clear();
        for (const e of entries) {
            if (e && e.source) {
                const idk = toPathKey(e.source);
                if (super.getStoredKey(e.source) === undefined) {
                    this.lazyByIdentityKey.set(idk, e);
                }
            }
        }
    }

    private materialize(idk: string): void {
        const entry = this.lazyByIdentityKey.get(idk);
        if (!entry) return;
        this.lazyByIdentityKey.delete(idk);
        const asset = new Asset(entry.source, entry.meta as never, this.ownerDb as never);
        super.set(asset.source, asset);
    }

    private materializeAll(): void {
        if (this.lazyByIdentityKey.size === 0) return;
        const keys = Array.from(this.lazyByIdentityKey.keys());
        for (const k of keys) this.materialize(k);
    }

    override get size(): number {
        return super.size + this.lazyByIdentityKey.size;
    }

    override getStoredKey(key: string): string | undefined {
        const idk = toPathKey(key);
        if (this.lazyByIdentityKey.has(idk)) this.materialize(idk);
        return super.getStoredKey(key);
    }

    override has(key: string): boolean {
        const idk = toPathKey(key);
        if (this.lazyByIdentityKey.has(idk)) this.materialize(idk);
        return super.has(key);
    }

    override get(key: string): Asset | undefined {
        const idk = toPathKey(key);
        if (this.lazyByIdentityKey.has(idk)) this.materialize(idk);
        return super.get(key);
    }

    override set(key: string, value: Asset): this {
        this.lazyByIdentityKey.delete(toPathKey(key));
        return super.set(key, value);
    }

    override delete(key: string): boolean {
        this.lazyByIdentityKey.delete(toPathKey(key));
        return super.delete(key);
    }

    override clear(): void {
        this.lazyByIdentityKey.clear();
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
