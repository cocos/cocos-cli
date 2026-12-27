import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { inspect } from 'node:util';
import type { AssetDB } from '@cocos/asset-db';
import stripAnsi from 'strip-ansi';
import { contains } from '../../base/utils/path';
import type { IAsset } from '../@types/protected/asset';
import { pathToDbUrlIfAssetDBPath } from '../asset-db-url';
import { UNRESOLVED_REFERENCES_KEY } from '../asset-handler/utils/resolve-asset-references';

export interface IRefreshImportError {
    url: string;
    uuid?: string;
    importer: string;
    message: string;
    preexisting?: boolean;
}

export interface IRefreshAssetReport {
    count: number;
    importErrors: IRefreshImportError[];
    totalErrors: number;
    truncated?: boolean;
}

const MAX_IMPORT_ERRORS = 20;
const MAX_ERROR_MESSAGE_CHARS = 1500;
const MAX_CACHED_ASSETS = 2000;
const inside = (root: string, file: string) =>
    contains(root, file) || (process.platform === 'darwin' && contains(root.toLowerCase(), file.toLowerCase()));

export function formatImportErrorMessage(err: unknown): string {
    const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : inspect(err, { customInspect: false });
    // EFX2406 puts the driver's diagnostic between the banner and the numbered source.
    const message = stripAnsi(raw)
        .replace(/[ \t]*↓↓↓↓↓ EXPAND THIS MESSAGE FOR MORE INFO ↓↓↓↓↓/g, '')
        .replace(/\n1 #version 100\b[\s\S]*$/, '')
        .replace(/\n1\t[\s\S]*$/, '')
        .trim();
    const suffix = ' ...(truncated)';
    return message.length > MAX_ERROR_MESSAGE_CHARS
        ? message.slice(0, MAX_ERROR_MESSAGE_CHARS - suffix.length) + suffix
        : message;
}

const attemptStorage = new AsyncLocalStorage<{ errors: string[] }>();

export async function runWithImportAttempt<T>(fn: () => Promise<T>) {
    const recordedErrors: string[] = [];
    try {
        const result = await attemptStorage.run({ errors: recordedErrors }, fn);
        return { result, recordedErrors };
    } catch (thrown) {
        return { thrown, recordedErrors };
    }
}

export function recordCurrentImportError(err: unknown) {
    attemptStorage.getStore()?.errors.push(formatImportErrorMessage(err));
}

export function unresolvedReferenceMessage(asset: IAsset): string | undefined {
    // A restored or not-yet-imported sub-asset may have no data row yet.
    if (asset._assetDB?.dataManager?.has?.(asset) === false) return;
    const unresolved = typeof asset.getData === 'function' ? asset.getData(UNRESOLVED_REFERENCES_KEY) : undefined;
    if (Array.isArray(unresolved) && unresolved.length) {
        return unresolved.slice(0, 5).join('; ') + (unresolved.length > 5 ? ` (+${unresolved.length - 5} more)` : '');
    }
}

interface Collector {
    targetPath: string;
    byAsset: Map<string, IRefreshImportError[]>;
}

const refreshCollectorStorage = new AsyncLocalStorage<Collector>();
const activeCollectors = new Set<Collector>();
const lastImportErrors = new Map<string, IRefreshImportError[]>();
// AssetDB also sets invalid for a deferred false return. Do not synthesize a failure for it.
const deferredImports = new WeakSet<IAsset>();

function assetKey(asset: IAsset) {
    return asset.uuid || asset.url || asset.source;
}

function makeEntry(asset: IAsset, importer: string, message: string): IRefreshImportError {
    return {
        url: asset.url || asset.source,
        ...(asset.uuid ? { uuid: asset.uuid } : {}),
        importer,
        message: formatImportErrorMessage(message),
    };
}

export function notifyAssetImportOutcome(asset: IAsset, importer: string, messages: string[] | null) {
    const key = assetKey(asset);
    const entries = messages?.length ? [...new Set(messages)].map(message => makeEntry(asset, importer, message)) : null;
    if (messages?.length === 0) deferredImports.add(asset);
    else deferredImports.delete(asset);

    lastImportErrors.delete(key);
    if (entries) {
        lastImportErrors.set(key, entries);
        if (lastImportErrors.size > MAX_CACHED_ASSETS) {
            lastImportErrors.delete(lastImportErrors.keys().next().value!);
        }
    }

    if (!activeCollectors.size) return;
    let main = asset;
    while (main.parent) main = main.parent;
    for (const collector of activeCollectors) {
        if (refreshCollectorStorage.getStore() === collector
            || (collector.targetPath && main.source && inside(collector.targetPath, main.source))) {
            if (entries) collector.byAsset.set(key, entries);
            else collector.byAsset.delete(key);
        }
    }
}

function reconcile(collector: Collector, databases: AssetDB[], count: number): IRefreshAssetReport {
    const errors = new Map<string, IRefreshImportError>();
    function collect(asset: IAsset, inTarget: boolean) {
        const key = assetKey(asset);
        const fresh = collector.byAsset.get(key);
        if (!fresh && !inTarget) return;

        const unresolved = unresolvedReferenceMessage(asset);
        if (!unresolved && (!asset.invalid || deferredImports.has(asset))) return;

        const url = asset.url || asset.source;
        const importer = asset.meta?.importer || 'unknown';
        const entries = fresh ?? lastImportErrors.get(key) ?? [
            makeEntry(asset, importer, unresolved ?? `Importer "${importer}" failed for ${url}`),
        ];
        for (const entry of entries) {
            errors.set(`${url}\0${entry.importer}\0${entry.message}`, {
                ...entry, url, ...(!fresh ? { preexisting: true } : {}),
            });
        }
    }

    function visit(asset: IAsset, inTarget: boolean) {
        collect(asset, inTarget);
        for (const child of Object.values(asset.subAssets ?? {})) visit(child, inTarget);
    }

    // Walk the live index once. Removed assets disappear, and fresh dependency
    // failures outside the requested directory still belong to this refresh.
    for (const db of databases) {
        for (const asset of db.uuid2asset.values()) {
            const inTarget = !!collector.targetPath && inside(collector.targetPath, asset.source);
            if (inTarget || collector.byAsset.size) visit(asset, inTarget);
        }
    }
    const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    const sorted = [...errors.values()].sort((a, b) =>
        compare(a.url, b.url) || compare(a.importer, b.importer) || compare(a.message, b.message));
    return {
        count,
        importErrors: sorted.slice(0, MAX_IMPORT_ERRORS),
        totalErrors: sorted.length,
        ...(sorted.length > MAX_IMPORT_ERRORS ? { truncated: true } : {}),
    };
}

async function collectRefresh(pathOrUrlOrUUID: string): Promise<IRefreshAssetReport> {
    // Importers load this module while the asset managers themselves are initializing.
    const { assetDBManager, assetManager } = await import('..');
    const databases = () => Object.values(assetDBManager.assetDBMap ?? {});
    async function drain() {
        for (const db of databases()) {
            if (db.taskManager?.busy?.()) await db.taskManager.waitQueue();
        }
    }
    await drain();
    const target = pathToDbUrlIfAssetDBPath(pathOrUrlOrUUID, assetDBManager.assetDBInfo ?? {});
    const targetPath = isAbsolute(target) ? target : assetManager.queryPath(target);
    // AssetDB accepts missing files for deletion. An unknown target has neither
    // a file to import nor an indexed asset to remove.
    if (targetPath && target.startsWith('db://') && !existsSync(targetPath) && !assetManager.queryAsset(target)) {
        throw new Error(`can not find asset ${pathOrUrlOrUUID}`);
    }
    const collector: Collector = { targetPath, byAsset: new Map() };
    activeCollectors.add(collector);
    try {
        const count = await refreshCollectorStorage.run(collector, () => assetManager.refreshAsset(pathOrUrlOrUUID));
        await drain();
        return reconcile(collector, databases(), count);
    } finally {
        activeCollectors.delete(collector);
        collector.byAsset.clear();
    }
}

let refreshQueue = Promise.resolve();

export function refreshAssetWithReport(pathOrUrlOrUUID: string): Promise<IRefreshAssetReport> {
    const report = refreshQueue.then(() => collectRefresh(pathOrUrlOrUUID));
    refreshQueue = report.then(() => undefined, () => undefined);
    return report;
}
