import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as manager from '@cocos/asset-db/dist/libs/manager';
import {
    candidateMainUrls,
    canonicalSubSelector,
    DEFAULT_SUBASSET_IMPORTERS,
    isValidAlias,
    matchSubAsset,
    normalizeAssetUuid,
    parseAssetAliasRef,
    readRawMetaAlias,
} from '../../../tscene/asset-index';
import { addAliasSpelling, removeAliasSpelling } from '../../../tscene/alias';
import { subAssetId } from '../../../tscene/common';
import { isTextSceneFile } from '../../../tscene/format-registry';
import { IMPORTER_TYPES } from '../../../tscene/importer-types';
import {
    inferMainAssetUrl,
    isAssetReferenceObject,
    PathResolution,
    ReferenceLookup,
    resolveAssetReferences,
    ResolvedTarget,
    ResolveReferencesResult,
    UuidResolution,
} from '../../../tscene/ref-resolver';

export {
    inferMainAssetUrl,
    isAssetReferenceObject,
    PathResolution,
    ReferenceLookup,
    resolveAssetReferences,
    ResolvedTarget,
    ResolveReferencesResult,
    UuidResolution,
};

export const UNRESOLVED_REFERENCES_KEY = 'unresolvedReferences';

interface SubAssetCandidate {
    uuid: string;
    subId: string;
    subName?: string;
    importer: string;
    pathUrl: string;
}

interface LiveAliasIndex {
    hydratedSize: number;
    byAlias: Map<string, any | any[]>;
    byLowerAlias: Map<string, Set<string>>;
    assetToAlias: WeakMap<object, string>;
}

const metaAliasCache = new Map<string, { mtimeMs: number; alias?: string; invalidAlias?: string }>();
const urlIndexCache = new WeakMap<object, { size: number; byExactUrl: Map<string, any>; byLowerUrl: Map<string, any> }>();
const uuidIndexCache = new WeakMap<object, { size: number; byLowerUuid: Map<string, any> }>();
const aliasIndexCache = new WeakMap<object, LiveAliasIndex>();
const activeAliasDbs = new Set<any>();
let liveAliasVersion = 0;
const unresolvedAliasDependents = new Map<string, Set<string>>();
const dependentUnresolvedAliases = new Map<string, Set<string>>();

export function getLiveAliasVersion(): number {
    return liveAliasVersion;
}

function addAssetToAliasBucket({ byAlias, byLowerAlias, assetToAlias }: LiveAliasIndex, alias: string, asset: any): void {
    assetToAlias.set(asset, alias);
    const existing = byAlias.get(alias);
    if (existing === undefined) {
        byAlias.set(alias, asset);
        addAliasSpelling(byLowerAlias, alias);
        return;
    }
    if (Array.isArray(existing)) {
        if (!existing.includes(asset)) existing.push(asset);
        return;
    }
    if (existing !== asset) {
        byAlias.set(alias, [existing, asset]);
    }
}

function removeAssetFromAliasBucket(byAlias: Map<string, any | any[]>, alias: string, asset: any): void {
    const existing = byAlias.get(alias);
    if (existing === undefined) return;
    if (!Array.isArray(existing)) {
        if (existing === asset) byAlias.delete(alias);
        return;
    }
    const idx = existing.indexOf(asset);
    if (idx === -1) return;
    existing.splice(idx, 1);
    if (existing.length === 0) byAlias.delete(alias);
    else if (existing.length === 1) byAlias.set(alias, existing[0]);
}

function readInMemoryAssetAlias(asset: any): { alias?: string; invalidAlias?: string } {
    if (!asset) return {};
    if (asset.meta?.importer === 'directory') return {};
    if (typeof asset.url === 'string' && !asset.url.startsWith('db://assets/')) return {};
    const metaFile = typeof asset.source === 'string' && asset.source.length > 0 ? `${asset.source}.meta` : undefined;
    if (metaFile) {
        const diskCached = metaAliasCache.get(metaFile);
        if (diskCached) {
            return {
                ...(diskCached.alias !== undefined ? { alias: diskCached.alias } : {}),
                ...(diskCached.invalidAlias !== undefined ? { invalidAlias: diskCached.invalidAlias } : {}),
            };
        }
    }
    const raw = readRawMetaAlias(asset.meta);
    if (!raw.present) return {};
    if (typeof raw.value === 'string' && isValidAlias(raw.value)) return { alias: raw.value };
    return { invalidAlias: String(raw.value) };
}

function hydrateAliasIndex(db: any): LiveAliasIndex {
    const index: LiveAliasIndex = {
        hydratedSize: db.path2asset?.size ?? 0,
        byAlias: new Map(),
        byLowerAlias: new Map(),
        assetToAlias: new WeakMap(),
    };
    if (db.path2asset) {
        const seen = new Set<any>();
        for (const asset of db.path2asset.values()) {
            if (!asset || seen.has(asset)) continue;
            seen.add(asset);
            const info = readInMemoryAssetAlias(asset);
            if (info.alias) {
                addAssetToAliasBucket(index, info.alias, asset);
            }
        }
    }
    aliasIndexCache.set(db, index);
    activeAliasDbs.add(db);
    return index;
}

function getAliasIndex(db: any): LiveAliasIndex {
    const size: number = db.path2asset?.size ?? 0;
    const cached = aliasIndexCache.get(db);
    if (cached && cached.hydratedSize === size) return cached;
    return hydrateAliasIndex(db);
}

export function syncLiveAliasIndex(db: any, asset: any, event: 'add' | 'change' | 'delete'): void {
    if (!db || !asset) return;
    urlIndexCache.delete(db);
    uuidIndexCache.delete(db);
    if (asset.source) {
        metaAliasCache.delete(`${asset.source}.meta`);
    }
    const index = aliasIndexCache.get(db);
    if (!index) {
        liveAliasVersion++;
        return;
    }
    const dbSize: number = db.path2asset?.size ?? index.hydratedSize;
    if (Math.abs(dbSize - index.hydratedSize) > 1) {
        // Out-of-band bulk DB mutations occurred; drop index so next lookup rehydrates cleanly.
        aliasIndexCache.delete(db);
        liveAliasVersion++;
        return;
    }
    const prevAlias = index.assetToAlias.get(asset);
    let nextAlias: string | undefined;
    if (prevAlias) {
        removeAssetFromAliasBucket(index.byAlias, prevAlias, asset);
        if (!index.byAlias.has(prevAlias)) removeAliasSpelling(index.byLowerAlias, prevAlias);
        index.assetToAlias.delete(asset);
    }
    if (event !== 'delete') {
        const info = readLiveAssetAlias(asset);
        if (info.alias) {
            nextAlias = info.alias;
            addAssetToAliasBucket(index, info.alias, asset);
        }
    }
    if (prevAlias !== nextAlias) {
        liveAliasVersion++;
    }
    index.hydratedSize = dbSize;
}

export function dropLiveAliasIndex(db: any): void {
    if (!db) return;
    aliasIndexCache.delete(db);
    urlIndexCache.delete(db);
    uuidIndexCache.delete(db);
    activeAliasDbs.delete(db);
    liveAliasVersion++;
}

export function isLiveAliasReserved(db: any, alias: string): boolean {
    if (!alias) return false;
    const dbMap: Record<string, any> = (manager as any).map ?? {};
    const targetDb = db ?? dbMap.assets;
    if (!targetDb) return false;
    return getAliasIndex(targetDb).byLowerAlias.has(alias.toLowerCase());
}

export function getReservedLiveAliases(db?: any): Set<string> {
    const reserved = new Set<string>();
    const dbMap: Record<string, any> = (manager as any).map ?? {};
    const targetDb = db ?? dbMap.assets;
    if (!targetDb) return reserved;
    const index = getAliasIndex(targetDb);
    for (const alias of index.byAlias.keys()) {
        reserved.add(alias);
    }
    return reserved;
}

export function invalidateMetaAliasCache(metaFile?: string): void {
    liveAliasVersion++;
    if (metaFile) {
        metaAliasCache.delete(metaFile);
        const sourcePath = metaFile.endsWith('.meta') ? metaFile.slice(0, -'.meta'.length) : undefined;
        for (const db of activeAliasDbs) {
            if (sourcePath && db?.path2asset?.has(sourcePath)) {
                const asset = db.path2asset.get(sourcePath);
                if (asset) {
                    syncLiveAliasIndex(db, asset, 'change');
                    continue;
                }
            }
            aliasIndexCache.delete(db);
        }
    } else {
        metaAliasCache.clear();
        for (const db of activeAliasDbs) {
            aliasIndexCache.delete(db);
        }
    }
}

export function recordUnresolvedAliasDependents(
    dependentSource: string | undefined,
    aliases: readonly string[] | undefined,
): void {
    if (!dependentSource) return;
    const prev = dependentUnresolvedAliases.get(dependentSource);
    if (prev) {
        for (const alias of prev) {
            const set = unresolvedAliasDependents.get(alias);
            if (set) {
                set.delete(dependentSource);
                if (set.size === 0) unresolvedAliasDependents.delete(alias);
            }
        }
        dependentUnresolvedAliases.delete(dependentSource);
    }
    if (!aliases || aliases.length === 0) return;
    const next = new Set<string>();
    for (const alias of aliases) {
        if (!alias) continue;
        next.add(alias);
        let set = unresolvedAliasDependents.get(alias);
        if (!set) {
            set = new Set<string>();
            unresolvedAliasDependents.set(alias, set);
        }
        set.add(dependentSource);
    }
    if (next.size > 0) dependentUnresolvedAliases.set(dependentSource, next);
}

export function getUnresolvedAliasDependents(alias: string | undefined): string[] {
    if (!alias) return [];
    const set = unresolvedAliasDependents.get(alias);
    return set ? [...set] : [];
}

export function readLiveAssetAlias(asset: any): { alias?: string; invalidAlias?: string } {
    if (!asset) return {};
    if (typeof asset.url === 'string' && !asset.url.startsWith('db://assets/')) return {};
    const metaFile = typeof asset.source === 'string' && asset.source.length > 0 ? `${asset.source}.meta` : undefined;
    if (metaFile) {
        try {
            const st = statSync(metaFile);
            const cached = metaAliasCache.get(metaFile);
            if (cached && cached.mtimeMs === st.mtimeMs) {
                return {
                    ...(cached.alias !== undefined ? { alias: cached.alias } : {}),
                    ...(cached.invalidAlias !== undefined ? { invalidAlias: cached.invalidAlias } : {}),
                };
            }
            const parsed = JSON.parse(readFileSync(metaFile, 'utf8'));
            const raw = readRawMetaAlias(parsed);
            const entry: { mtimeMs: number; alias?: string; invalidAlias?: string } = { mtimeMs: st.mtimeMs };
            if (raw.present) {
                if (typeof raw.value === 'string' && isValidAlias(raw.value)) entry.alias = raw.value;
                else entry.invalidAlias = String(raw.value);
            }
            metaAliasCache.set(metaFile, entry);
            return {
                ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
                ...(entry.invalidAlias !== undefined ? { invalidAlias: entry.invalidAlias } : {}),
            };
        } catch {
            metaAliasCache.delete(metaFile);
        }
    }
    const raw = readRawMetaAlias(asset.meta);
    if (!raw.present) return {};
    if (typeof raw.value === 'string' && isValidAlias(raw.value)) return { alias: raw.value };
    return { invalidAlias: String(raw.value) };
}

function collectSubAssets(mainAsset: any): SubAssetCandidate[] {
    const out: SubAssetCandidate[] = [];
    const seen = new Set<string>();
    const mainUrl: string = mainAsset.url;

    const visitVirtual = (virtualMap: Record<string, any> | undefined, idPrefix: string, namePrefix: string) => {
        if (!virtualMap) return;
        for (const [id, sub] of Object.entries(virtualMap)) {
            if (!sub) continue;
            const subId = idPrefix ? `${idPrefix}@${id}` : id;
            const rawName = typeof sub._name === 'string' && sub._name
                ? sub._name
                : typeof sub.meta?.name === 'string' && sub.meta.name
                    ? sub.meta.name
                    : undefined;
            const subName = rawName ? (namePrefix ? `${namePrefix}@${rawName}` : rawName) : undefined;
            const uuid: string = sub.uuid || `${mainAsset.uuid}@${subId}`;
            const importer: string = sub.meta?.importer || '';
            const pathUrl = `${mainUrl}@${subName ?? subId}`;
            if (!seen.has(subId)) {
                seen.add(subId);
                out.push({ uuid, subId, subName, importer, pathUrl });
            }
            if (sub.subAssets) visitVirtual(sub.subAssets, subId, subName ?? subId);
        }
    };

    const visitMeta = (subMetas: Record<string, any> | undefined, idPrefix: string, namePrefix: string) => {
        if (!subMetas) return;
        for (const [id, subMeta] of Object.entries(subMetas)) {
            if (!subMeta || typeof subMeta !== 'object') continue;
            const subId = idPrefix ? `${idPrefix}@${id}` : id;
            const rawName = typeof subMeta.name === 'string' && subMeta.name ? subMeta.name : undefined;
            const subName = rawName ? (namePrefix ? `${namePrefix}@${rawName}` : rawName) : undefined;
            const uuid: string = typeof subMeta.uuid === 'string' ? subMeta.uuid : `${mainAsset.uuid}@${subId}`;
            const importer: string = typeof subMeta.importer === 'string' ? subMeta.importer : '';
            const pathUrl = `${mainUrl}@${subName ?? subId}`;
            if (!seen.has(subId)) {
                seen.add(subId);
                out.push({ uuid, subId, subName, importer, pathUrl });
            }
            if (subMeta.subMetas) visitMeta(subMeta.subMetas, subId, subName ?? subId);
        }
    };

    visitVirtual(mainAsset.subAssets, '', '');
    visitMeta(mainAsset.meta?.subMetas, '', '');
    visitMeta(mainAsset.uuid2recycle, '', '');
    return out;
}

export function createAssetDBLookup(): ReferenceLookup {
    const dbMap: Record<string, any> = (manager as any).map ?? {};

    const getUrlIndex = (db: any) => {
        const size: number = db.path2asset?.size ?? 0;
        const cached = urlIndexCache.get(db);
        if (cached && cached.size === size) return cached;
        const byExactUrl = new Map<string, any>();
        const byLowerUrl = new Map<string, any>();
        if (db.path2asset) {
            for (const asset of db.path2asset.values()) {
                if (!asset || typeof asset.url !== 'string') continue;
                byExactUrl.set(asset.url, asset);
                const lower = asset.url.toLowerCase();
                if (!byLowerUrl.has(lower)) byLowerUrl.set(lower, asset);
            }
        }
        const next = { size, byExactUrl, byLowerUrl };
        urlIndexCache.set(db, next);
        return next;
    };

    const getLowerUuidIndex = (db: any) => {
        const size: number = db.uuid2asset?.size ?? 0;
        const cached = uuidIndexCache.get(db);
        if (cached && cached.size === size) return cached.byLowerUuid;
        const byLowerUuid = new Map<string, any>();
        if (db.uuid2asset) {
            for (const [k, v] of db.uuid2asset.entries()) {
                if (typeof k === 'string' && v) byLowerUuid.set(k.toLowerCase(), v);
            }
        }
        uuidIndexCache.set(db, { size, byLowerUuid });
        return byLowerUuid;
    };

    const findExactByUrl = (url: string): any => {
        if (!url.startsWith('db://')) return null;
        const slash = url.indexOf('/', 5);
        if (slash === -1) return null;
        const dbName = url.slice(5, slash);
        const db = dbMap[dbName];
        if (!db || !db.path2asset) return null;

        const relPath = url.slice(slash + 1);
        const targetRoot: string | undefined = db.options?.target;
        if (typeof targetRoot === 'string' && targetRoot.length > 0) {
            const nativePath = join(targetRoot, ...relPath.split('/'));
            const direct = db.path2asset.get(nativePath);
            if (direct && direct.url === url) return direct;
            const forwardPath = `${targetRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${relPath}`;
            if (forwardPath !== nativePath) {
                const forwardHit = db.path2asset.get(forwardPath);
                if (forwardHit && forwardHit.url === url) return forwardHit;
            }
        }
        return getUrlIndex(db).byExactUrl.get(url) ?? null;
    };

    const findLowerByUrl = (url: string): any => {
        if (!url.startsWith('db://')) return null;
        const slash = url.indexOf('/', 5);
        if (slash === -1) return null;
        const dbName = url.slice(5, slash);
        const db = dbMap[dbName];
        if (!db || !db.path2asset) return null;
        return getUrlIndex(db).byLowerUrl.get(url.toLowerCase()) ?? null;
    };

    const findAssetsByAlias = (alias: string): any[] => {
        const assetsDb = dbMap.assets;
        const dbs = assetsDb ? [assetsDb] : Object.values(dbMap);
        const matches: any[] = [];
        for (const db of dbs) {
            if (!db?.path2asset) continue;
            const bucket = getAliasIndex(db).byAlias.get(alias);
            if (bucket === undefined) continue;
            if (Array.isArray(bucket)) {
                for (const asset of bucket) {
                    if (!matches.includes(asset)) matches.push(asset);
                }
            } else if (!matches.includes(bucket)) {
                matches.push(bucket);
            }
        }
        return matches;
    };

    return {
        resolvePath(rawPath: string): PathResolution {
            if (typeof rawPath === 'string' && rawPath.startsWith('asset://')) {
                const parsed = parseAssetAliasRef(rawPath);
                if (!parsed) return { status: 'missing', mainUrl: null, candidates: [] };
                if (!parsed.valid) return { status: 'alias-invalid', alias: parsed.alias, reason: parsed.reason! };
                const matches = findAssetsByAlias(parsed.alias);
                if (matches.length > 1) {
                    return { status: 'alias-conflict', alias: parsed.alias, urls: matches.map(m => String(m.url ?? m.source ?? m.uuid)) };
                }
                if (matches.length === 0) return { status: 'missing', mainUrl: null, candidates: [] };
                const mainAsset = matches[0];
                const mainUrl: string = mainAsset.url;
                const mainImporter: string = mainAsset.meta?.importer || '';
                if (!parsed.hasAt) {
                    return {
                        status: 'found',
                        target: {
                            uuid: mainAsset.uuid,
                            pathUrl: mainUrl,
                            mainUrl,
                            type: IMPORTER_TYPES[mainImporter] ?? null,
                            aliasRef: `asset://${parsed.alias}`,
                        },
                    };
                }
                const subs = collectSubAssets(mainAsset);
                const matched = matchSubAsset(subs, parsed.subSuffix);
                if (matched) {
                    const sel = canonicalSubSelector(parsed.alias, subs, matched);
                    return {
                        status: 'found',
                        target: {
                            uuid: matched.uuid,
                            pathUrl: matched.pathUrl,
                            mainUrl,
                            type: IMPORTER_TYPES[matched.importer] ?? null,
                            aliasRef: sel ? `asset://${parsed.alias}@${sel}` : `uuid://${matched.uuid}`,
                        },
                    };
                }
                return {
                    status: 'subasset-missing',
                    mainUrl,
                    subPath: parsed.subSuffix,
                    candidates: subs.map(s => {
                        const sel = canonicalSubSelector(parsed.alias, subs, s);
                        return sel ? `asset://${parsed.alias}@${sel}` : s.pathUrl;
                    }),
                };
            }

            const candidates = candidateMainUrls(rawPath);
            if (!candidates.length) return { status: 'missing', mainUrl: null, candidates: [] };

            let mainAsset: any = null;
            let subSuffix = '';
            let mainCaseMismatch = false;
            for (const cand of candidates) {
                const found = findExactByUrl(cand.mainUrl);
                if (found) {
                    mainAsset = found;
                    subSuffix = cand.subSuffix;
                    break;
                }
            }
            if (!mainAsset) {
                for (const cand of candidates) {
                    const found = findLowerByUrl(cand.mainUrl);
                    if (found) {
                        mainAsset = found;
                        subSuffix = cand.subSuffix;
                        mainCaseMismatch = true;
                        break;
                    }
                }
            }

            if (mainAsset) {
                const mainUrl: string = mainAsset.url;
                const mainImporter: string = mainAsset.meta?.importer || '';
                if (!subSuffix) {
                    const target: ResolvedTarget = {
                        uuid: mainAsset.uuid,
                        pathUrl: mainUrl,
                        mainUrl,
                        type: IMPORTER_TYPES[mainImporter] ?? null,
                    };
                    return mainCaseMismatch ? { status: 'case-mismatch', target, actualPath: mainUrl } : { status: 'found', target };
                }

                const subs = collectSubAssets(mainAsset);
                const toTarget = (sub: SubAssetCandidate): ResolvedTarget => ({
                    uuid: sub.uuid,
                    pathUrl: sub.pathUrl,
                    mainUrl,
                    type: IMPORTER_TYPES[sub.importer] ?? null,
                });

                const byName = subs.find(s => s.subName === subSuffix);
                if (byName) return mainCaseMismatch ? { status: 'case-mismatch', target: toTarget(byName), actualPath: byName.pathUrl } : { status: 'found', target: toTarget(byName) };
                const byId = subs.find(s => s.subId === subSuffix);
                if (byId) return mainCaseMismatch ? { status: 'case-mismatch', target: toTarget(byId), actualPath: `${mainUrl}@${byId.subId}` } : { status: 'found', target: toTarget(byId) };
                const defaultImporter = DEFAULT_SUBASSET_IMPORTERS[subSuffix];
                if (defaultImporter) {
                    const unnamed = subs.filter(s => !s.subName && s.importer === defaultImporter);
                    if (unnamed.length === 1) return mainCaseMismatch ? { status: 'case-mismatch', target: toTarget(unnamed[0]), actualPath: `${mainUrl}@${unnamed[0].subId}` } : { status: 'found', target: toTarget(unnamed[0]) };
                    const byImp = subs.filter(s => s.importer === defaultImporter);
                    if (byImp.length === 1) return mainCaseMismatch ? { status: 'case-mismatch', target: toTarget(byImp[0]), actualPath: byImp[0].pathUrl } : { status: 'found', target: toTarget(byImp[0]) };
                }
                const derivedId = subSuffix.split('@').map(subAssetId).join('@');
                const byDerived = subs.find(s => s.subId === derivedId);
                if (byDerived) return mainCaseMismatch ? { status: 'case-mismatch', target: toTarget(byDerived), actualPath: byDerived.pathUrl } : { status: 'found', target: toTarget(byDerived) };
                const lowerSuffix = subSuffix.toLowerCase();
                const byLowerName = subs.find(s => s.subName?.toLowerCase() === lowerSuffix);
                if (byLowerName) return { status: 'case-mismatch', target: toTarget(byLowerName), actualPath: byLowerName.pathUrl };
                const byLowerId = subs.find(s => s.subId?.toLowerCase() === lowerSuffix);
                if (byLowerId) return { status: 'case-mismatch', target: toTarget(byLowerId), actualPath: `${mainUrl}@${byLowerId.subId}` };
                return { status: 'subasset-missing', mainUrl, subPath: subSuffix, candidates: subs.map(s => s.pathUrl) };
            }

            return { status: 'missing', mainUrl: inferMainAssetUrl(rawPath), candidates: [] };
        },

        resolveUuid(rawUuid: string): UuidResolution {
            const norm = normalizeAssetUuid(rawUuid);
            if (!norm) return { status: 'missing' };
            const at = norm.indexOf('@');
            const baseUuid = at === -1 ? norm : norm.slice(0, at);
            const subSuffix = at === -1 ? '' : norm.slice(at + 1);

            const matchedMainAssets: any[] = [];
            const collect = (find: (db: any) => any) => {
                for (const db of Object.values(dbMap)) {
                    if (!db || typeof db.getAsset !== 'function') continue;
                    const mainAsset = find(db);
                    if (mainAsset && !matchedMainAssets.includes(mainAsset)) matchedMainAssets.push(mainAsset);
                }
            };
            collect(db => db.uuid2asset?.get(baseUuid) ?? db.getAsset(baseUuid));
            // The case-insensitive index is rebuilt whenever a database grows, so only a UUID no database knows pays for it.
            if (matchedMainAssets.length === 0) collect(db => (db.uuid2asset ? getLowerUuidIndex(db).get(baseUuid) : undefined));

            if (matchedMainAssets.length > 1) {
                return { status: 'conflict', urls: matchedMainAssets.map(a => String(a.url ?? a.source ?? a.uuid)) };
            }
            if (matchedMainAssets.length === 0) return { status: 'missing' };

            const mainAsset = matchedMainAssets[0];
            const mainUrl: string = mainAsset.url;
            if (!subSuffix) {
                const importer: string = mainAsset.meta?.importer || '';
                return {
                    status: 'found',
                    target: { uuid: mainAsset.uuid, pathUrl: mainUrl, mainUrl, type: IMPORTER_TYPES[importer] ?? null },
                };
            }
            const subs = collectSubAssets(mainAsset);
            const sub = matchSubAsset(subs, subSuffix, { allowCaseInsensitiveId: true })
                ?? subs.find(s => s.uuid.toLowerCase() === norm.toLowerCase());
            if (sub) {
                return {
                    status: 'found',
                    target: { uuid: sub.uuid, pathUrl: sub.pathUrl, mainUrl, type: IMPORTER_TYPES[sub.importer] ?? null },
                };
            }
            return { status: 'subasset-missing', mainUrl, subPath: subSuffix, candidates: subs.map(s => s.pathUrl) };
        },
    };
}

/**
 * Registers `asset -> target`, unless `target` already depends on `asset`. asset-db re-imports the
 * dependents of every imported asset, so two assets that depend on each other would re-import forever.
 */
export function dependOnAsset(asset: { depend?: (target: string) => void } | undefined, target: string): void {
    if (typeof asset?.depend !== 'function') return;
    const targetAsset = manager.queryAsset(target);
    if (targetAsset) {
        if (targetAsset === asset) return;
        const seen = new Set<unknown>([asset]);
        const pending: any[] = [asset];
        while (pending.length > 0) {
            for (const file of manager.getAssociatedAssets(pending.pop())) {
                const dependent = manager.queryAsset(file);
                if (!dependent || seen.has(dependent)) continue;
                if (dependent === targetAsset) return;
                seen.add(dependent);
                pending.push(dependent);
            }
        }
    }
    asset.depend(target);
}

export function resolveAssetReferencesForImporter<T>(
    asset: { depend?: (target: string) => void; url?: string; source?: string; setData?: (key: any, value: any) => void },
    json: T,
    lookup: ReferenceLookup = createAssetDBLookup(),
): ResolveReferencesResult<T> {
    const label = asset?.url || asset?.source || '';
    const isText = isTextSceneFile(asset?.source || asset?.url || '');
    const result = resolveAssetReferences(json, lookup, { preserveUnresolvedLegacyUuid: !isText });
    if (Array.isArray(json) && Array.isArray(result.json)) {
        json.length = result.json.length;
        for (let i = 0; i < result.json.length; i++) json[i] = result.json[i];
    } else if (typeof json === 'object' && json !== null && typeof result.json === 'object' && result.json !== null) {
        const targetRecord = json as Record<string, unknown>;
        for (const key of Object.keys(targetRecord)) delete targetRecord[key];
        Object.assign(targetRecord, result.json);
    }
    for (const diag of result.diagnostics) {
        const prefix = label ? `[${diag.code}] ${label} ${diag.pointer}: ` : `[${diag.code}] ${diag.pointer}: `;
        if (diag.severity === 'error') console.error(`${prefix}${diag.message}`);
        else console.warn(`${prefix}${diag.message}`);
    }
    for (const mainUrl of result.deps.urls) dependOnAsset(asset, mainUrl);
    recordUnresolvedAliasDependents(asset?.source || asset?.url, result.deps.unresolvedAliases);
    if (typeof asset?.setData === 'function') {
        asset.setData(
            UNRESOLVED_REFERENCES_KEY,
            result.diagnostics.filter(diag => diag.severity === 'error').map(diag => `[${diag.code}] ${diag.pointer}: ${diag.message}`),
        );
    }
    return result;
}
