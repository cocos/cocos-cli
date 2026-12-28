import { randomUUID } from 'node:crypto';
import { Dirent, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import utils from '../base/utils';
import {
    addAliasSpelling,
    aliasInvalidReason,
    computeDeterministicAliases,
    formatMetaWithAlias,
    isEligibleAliasAsset,
    isValidAlias,
    parseAssetAliasRef,
    readRawMetaAlias,
    removeAliasSpelling,
    writeMetaAlias,
} from './alias';
import { subAssetId } from './common';
import { IMPORTER_TYPES } from './importer-types';
import { editDistance } from './suggest';
import { isPlainSafe } from './yaml-subset';

export {
    aliasInvalidReason,
    allocateFreshCopyAlias,
    computeDeterministicAliases,
    formatMetaWithAlias,
    isEligibleAliasAsset,
    isValidAlias,
    parseAssetAliasRef,
    readMetaAlias,
    readRawMetaAlias,
    writeMetaAlias,
} from './alias';

export const DEFAULT_SUBASSET_IMPORTERS: Readonly<Record<string, string>> = {
    spriteFrame: 'sprite-frame',
    texture: 'texture',
};

const HEX_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ALIAS_SUGGESTIONS = 5;
const MAX_PATH_SUGGESTIONS = 3;

export interface AssetEntry {
    uuid: string;
    url: string;
    pathUrl: string;
    database: string;
    metaFile?: string;
    sourceFile: string;
    importer: string;
    type: string | null;
    subId?: string;
    subName?: string;
    mainUrl?: string;
    alias?: string;
    invalidAlias?: string;
}

export interface AliasCaseGroup {
    lowerAlias: string;
    aliases: string[];
    entries: AssetEntry[];
}

export interface IndexSource {
    database: string;
    root: string;
    library?: string;
    readonly?: boolean;
    metaFiles: number;
    complete: boolean;
    errors: string[];
}

export type AssetLookup =
    | { status: 'found'; entry: AssetEntry }
    | { status: 'conflict'; entries: AssetEntry[] }
    | { status: 'subasset-missing'; mainEntry: AssetEntry; subPath: string; candidates: string[] }
    | { status: 'missing' }
    | { status: 'unknown'; reason: string };

export type PathLookup =
    | { status: 'found'; entry: AssetEntry }
    | { status: 'pending-import'; mainUrl: string; pathUrl: string; sourceFile: string }
    | { status: 'case-mismatch'; entry: AssetEntry; actualPath: string }
    | { status: 'subasset-missing'; mainEntry: AssetEntry; subPath: string; candidates: string[] }
    | { status: 'missing'; candidates: string[] }
    | { status: 'unknown'; reason: string };

export type AliasLookup =
    | { status: 'found'; entry: AssetEntry; canonicalRef: string }
    | { status: 'conflict'; alias: string; entries: AssetEntry[] }
    | { status: 'invalid-alias'; alias: string; entry?: AssetEntry; reason: string }
    | { status: 'subasset-missing'; mainEntry: AssetEntry; alias: string; subPath: string; candidates: string[] }
    | { status: 'missing'; alias: string; candidates: string[] }
    | { status: 'unknown'; reason: string };

export interface StagedMetaAlias {
    metaFile: string;
    alias: string;
    aliasRef: string;
    previousText: string;
    nextText: string;
    mainUrl?: string;
}

export interface AliasStagingTransaction {
    stage(entry: AssetEntry): StagedMetaAlias | undefined;
    readonly staged: readonly StagedMetaAlias[];
    rollback(): void;
    commit(): readonly StagedMetaAlias[];
}

function libraryArtifactPath(libraryRoot: string, uuid: string, ext = '.json'): string | undefined {
    const normalized = uuid.trim();
    if (normalized.length < 2) return undefined;
    return join(libraryRoot, normalized.slice(0, 2), `${normalized}${ext}`);
}

export function normalizeAssetUuid(text: string): string | null {
    const at = text.indexOf('@');
    const base = at === -1 ? text : text.slice(0, at);
    const suffix = at === -1 ? '' : text.slice(at);
    let uuid = base;
    if (/^[0-9a-fA-F]{32}$/.test(base)) {
        uuid = `${base.slice(0, 8)}-${base.slice(8, 12)}-${base.slice(12, 16)}-${base.slice(16, 20)}-${base.slice(20)}`;
    } else if (/^[0-9a-zA-Z+/]{22,23}$/.test(base)) {
        uuid = utils.UUID.decompressUUID(base);
    }
    uuid = uuid.toLowerCase();
    if (!HEX_UUID.test(uuid) || (suffix && !/^(@[^@#\s]+)+$/.test(suffix))) return null;
    return uuid + suffix;
}

export function matchSubAsset<T extends { subId?: string; subName?: string; importer: string }>(
    subs: readonly T[],
    subSuffix: string,
    options?: { allowCaseInsensitiveId?: boolean },
): T | undefined {
    if (!subSuffix) return undefined;
    const exactId = subs.filter(sub => sub.subId === subSuffix);
    if (exactId.length === 1) return exactId[0];

    const exactName = subs.filter(sub => sub.subName === subSuffix);
    if (exactName.length === 1) return exactName[0];

    const importer = DEFAULT_SUBASSET_IMPORTERS[subSuffix];
    if (importer) {
        const unnamed = subs.filter(sub => !sub.subName && sub.importer === importer);
        if (unnamed.length === 1) return unnamed[0];
        const byImporter = subs.filter(sub => sub.importer === importer);
        if (byImporter.length === 1) return byImporter[0];
    }

    const derivedId = subSuffix.split('@').map(subAssetId).join('@');
    const byDerived = subs.filter(sub => sub.subId === derivedId);
    if (byDerived.length === 1) return byDerived[0];

    if (options?.allowCaseInsensitiveId) {
        const lower = subSuffix.toLowerCase();
        const byLowerId = subs.filter(sub => sub.subId?.toLowerCase() === lower);
        if (byLowerId.length === 1) return byLowerId[0];
    }
    return undefined;
}

function preferredSubName(sub: { subName?: string; importer: string }): string | undefined {
    return sub.subName ?? (sub.importer === 'sprite-frame' ? 'spriteFrame' : sub.importer === 'texture' ? 'texture' : undefined);
}

export function canonicalSubSelector<T extends { subId?: string; subName?: string; importer: string }>(
    alias: string,
    subs: readonly T[],
    sub: T,
): string | undefined {
    const candidateName = preferredSubName(sub);
    if (candidateName && !candidateName.includes('#') && isPlainSafe(`asset://${alias}@${candidateName}`, true, true)) {
        const nameUnique = subs.every(
            other => other === sub || (other.subName !== candidateName && other.subId !== candidateName),
        );
        if (nameUnique && matchSubAsset(subs, candidateName) === sub) {
            return candidateName;
        }
    }
    if (sub.subId && !sub.subId.includes('#') && isPlainSafe(`asset://${alias}@${sub.subId}`, true, true)) {
        if (matchSubAsset(subs, sub.subId) === sub) {
            return sub.subId;
        }
    }
    return undefined;
}

export function candidateMainUrls(pathUrl: string): { mainUrl: string; subSuffix: string }[] {
    if (!pathUrl.startsWith('db://')) return [];
    const slash = pathUrl.indexOf('/', 5);
    if (slash === -1 || slash + 1 >= pathUrl.length) return [];
    const candidates: { mainUrl: string; subSuffix: string }[] = [{ mainUrl: pathUrl, subSuffix: '' }];
    for (let i = pathUrl.length - 1; i > slash; i--) {
        if (pathUrl.charCodeAt(i) === 64 /* '@' */) {
            const mainUrl = pathUrl.slice(0, i);
            const subSuffix = pathUrl.slice(i + 1);
            if (mainUrl.length > slash + 1 && subSuffix.length > 0) {
                candidates.push({ mainUrl, subSuffix });
            }
        }
    }
    const lastSlash = pathUrl.lastIndexOf('/');
    if (lastSlash > slash && lastSlash + 1 < pathUrl.length) {
        const mainUrl = pathUrl.slice(0, lastSlash);
        const fileName = mainUrl.slice(mainUrl.lastIndexOf('/') + 1);
        if (/\.[^./@]+$/.test(fileName)) {
            candidates.push({ mainUrl, subSuffix: pathUrl.slice(lastSlash + 1) });
        }
    }
    return candidates;
}

export function slashSubAssetAlias(rawPath: string, target: { pathUrl: string; mainUrl: string }): string | undefined {
    if (target.pathUrl === target.mainUrl || rawPath === target.pathUrl) return undefined;
    return rawPath.toLowerCase().startsWith(`${target.mainUrl.toLowerCase()}/`) ? target.pathUrl : undefined;
}

export class AssetIndex {
    private readonly entries = new Map<string, AssetEntry[]>();
    private readonly mainByUrl = new Map<string, AssetEntry>();
    private readonly mainByLowerUrl = new Map<string, AssetEntry>();
    private readonly subAssetsByMainUrl = new Map<string, AssetEntry[]>();
    private readonly mainByAlias = new Map<string, AssetEntry[]>();
    private readonly mainByLowerAlias = new Map<string, Set<string>>();
    private readonly invalidAliasList: { entry: AssetEntry; rawAlias: string; reason: string }[] = [];
    private readonly pendingByUrl = new Map<string, string>();
    private readonly mountsByDatabase = new Map<string, Mount>();
    private readonly allEntries: readonly AssetEntry[];

    constructor(
        entries: AssetEntry[],
        readonly sources: readonly IndexSource[],
        pendingSources: ReadonlyMap<string, string> = new Map(),
        mounts?: readonly Mount[],
    ) {
        this.allEntries = entries;
        if (mounts) {
            for (const mount of mounts) {
                this.mountsByDatabase.set(mount.database, mount);
            }
        } else {
            for (const source of sources) {
                if (!this.mountsByDatabase.has(source.database)) {
                    this.mountsByDatabase.set(source.database, {
                        database: source.database,
                        root: source.root,
                        library: source.library,
                        readonly: source.readonly ?? source.database !== 'assets',
                    });
                }
            }
        }
        for (const [url, sourceFile] of pendingSources) {
            this.pendingByUrl.set(url, sourceFile);
        }
        for (const entry of entries) {
            const key = entry.uuid.toLowerCase();
            this.entries.set(key, [...(this.entries.get(key) ?? []), entry]);
            if (entry.mainUrl === undefined) {
                this.mainByUrl.set(entry.url, entry);
                this.mainByLowerUrl.set(entry.url.toLowerCase(), entry);
                if (entry.alias) {
                    this.registerAliasInMemory(entry, entry.alias);
                } else if (entry.invalidAlias !== undefined) {
                    this.invalidAliasList.push({
                        entry,
                        rawAlias: entry.invalidAlias,
                        reason: aliasInvalidReason(entry.invalidAlias),
                    });
                }
            } else {
                const list = this.subAssetsByMainUrl.get(entry.mainUrl);
                if (list) list.push(entry);
                else this.subAssetsByMainUrl.set(entry.mainUrl, [entry]);
            }
        }
    }

    all(): readonly AssetEntry[] {
        return this.allEntries;
    }

    values(): readonly AssetEntry[] {
        return this.allEntries;
    }

    get complete(): boolean {
        return this.sources.every(source => source.complete);
    }

    lookup(uuid: string): AssetLookup {
        const norm = normalizeAssetUuid(uuid);
        if (norm === null) return { status: 'unknown', reason: `Not a UUID: ${uuid}` };
        const at = norm.indexOf('@');
        const baseUuid = at === -1 ? norm : norm.slice(0, at);
        const subSuffix = at === -1 ? '' : norm.slice(at + 1);

        const baseFound = this.entries.get(baseUuid);
        if (!subSuffix) {
            if (baseFound && baseFound.length > 1) return { status: 'conflict', entries: baseFound };
            if (baseFound) return { status: 'found', entry: baseFound[0] };
        } else {
            if (baseFound && baseFound.length > 1) return { status: 'conflict', entries: baseFound };
            if (baseFound && baseFound.length === 1) {
                const mainEntry = baseFound[0];
                const subs = this.subAssetsByMainUrl.get(mainEntry.url) ?? [];
                const matched = matchSubAsset(subs, subSuffix, { allowCaseInsensitiveId: true });
                if (matched) {
                    const exactAll = this.entries.get(matched.uuid.toLowerCase());
                    if (exactAll && exactAll.length > 1) return { status: 'conflict', entries: exactAll };
                    return { status: 'found', entry: matched };
                }
                return {
                    status: 'subasset-missing',
                    mainEntry,
                    subPath: subSuffix,
                    candidates: subs.map(sub => sub.pathUrl),
                };
            }
            const directFound = this.entries.get(norm.toLowerCase());
            if (directFound && directFound.length > 1) return { status: 'conflict', entries: directFound };
            if (directFound) return { status: 'found', entry: directFound[0] };
        }

        const incomplete = this.sources.filter(source => !source.complete).map(source => source.database);
        return incomplete.length
            ? { status: 'unknown', reason: `Incomplete asset sources: ${incomplete.join(', ')}` }
            : { status: 'missing' };
    }

    lookupAlias(rawRef: string): AliasLookup {
        const parsed = parseAssetAliasRef(rawRef);
        if (!parsed) return { status: 'missing', alias: rawRef, candidates: [] };
        if (!parsed.valid) {
            const badEntry = this.invalidAliasList.find(item => item.rawAlias === parsed.alias)?.entry;
            return {
                status: 'invalid-alias',
                alias: parsed.alias,
                ...(badEntry ? { entry: badEntry } : {}),
                reason: parsed.reason!,
            };
        }

        const hits = this.mainByAlias.get(parsed.alias);
        if (hits && hits.length > 1) {
            return { status: 'conflict', alias: parsed.alias, entries: hits };
        }
        if (hits && hits.length === 1) {
            const mainEntry = hits[0];
            if (!parsed.hasAt) {
                return { status: 'found', entry: mainEntry, canonicalRef: `asset://${parsed.alias}` };
            }
            const subs = this.subAssetsByMainUrl.get(mainEntry.url) ?? [];
            const matched = matchSubAsset(subs, parsed.subSuffix);
            if (matched) {
                const canonicalSub = canonicalSubSelector(parsed.alias, subs, matched);
                const canonicalRef = canonicalSub ? `asset://${parsed.alias}@${canonicalSub}` : `uuid://${matched.uuid}`;
                return { status: 'found', entry: matched, canonicalRef };
            }
            return {
                status: 'subasset-missing',
                mainEntry,
                alias: parsed.alias,
                subPath: parsed.subSuffix,
                candidates: subs.map(sub => {
                    const sel = canonicalSubSelector(parsed.alias, subs, sub);
                    return sel ? `asset://${parsed.alias}@${sel}` : sub.pathUrl;
                }),
            };
        }

        const assetsSource = this.sources.find(item => item.database === 'assets');
        if (assetsSource && !assetsSource.complete) {
            return { status: 'unknown', reason: `Incomplete asset sources: ${assetsSource.database}` };
        }
        return { status: 'missing', alias: parsed.alias, candidates: this.suggestForAlias(parsed.alias, parsed.subSuffix) };
    }

    suggestForAlias(alias: string, subSuffix = ''): string[] {
        const targetLower = alias.toLowerCase();
        const targetLeaf = basename(targetLower);
        const subLower = subSuffix.toLowerCase();
        const scored: { ref: string; score: number }[] = [];
        const seen = new Set<string>();
        const push = (ref: string, score: number) => {
            if (seen.has(ref)) return;
            seen.add(ref);
            scored.push({ ref, score });
        };

        const findSubForSuggestion = (subs: readonly AssetEntry[]): AssetEntry | undefined => {
            const exact = matchSubAsset(subs, subSuffix, { allowCaseInsensitiveId: true });
            if (exact) return exact;
            const byPreferred = subs.filter(s => preferredSubName(s)?.toLowerCase() === subLower);
            if (byPreferred.length === 1) return byPreferred[0];
            const byName = subs.filter(s => s.subName?.toLowerCase() === subLower);
            if (byName.length === 1) return byName[0];
            const byId = subs.filter(s => s.subId?.toLowerCase() === subLower);
            if (byId.length === 1) return byId[0];
            const defaultImp = Object.entries(DEFAULT_SUBASSET_IMPORTERS).find(([k]) => k.toLowerCase() === subLower)?.[1];
            if (defaultImp) {
                const unnamed = subs.filter(s => !s.subName && s.importer === defaultImp);
                if (unnamed.length === 1) return unnamed[0];
                const byImp = subs.filter(s => s.importer === defaultImp);
                if (byImp.length === 1) return byImp[0];
            }
            return undefined;
        };

        for (const [candidateAlias, entries] of this.mainByAlias.entries()) {
            if (entries.length !== 1) continue;
            const main = entries[0];
            const candLower = candidateAlias.toLowerCase();
            const candLeaf = basename(candLower);
            const dist = Math.min(editDistance(targetLower, candLower), editDistance(targetLeaf, candLeaf));
            const maxAllowed = Math.max(2, Math.floor(Math.max(targetLeaf.length, candLeaf.length) / 2));
            if (dist <= maxAllowed) {
                let ref = `asset://${candidateAlias}`;
                if (subLower) {
                    const subs = this.subAssetsByMainUrl.get(main.url) ?? [];
                    const subMatch = findSubForSuggestion(subs);
                    const sel = subMatch ? canonicalSubSelector(candidateAlias, subs, subMatch) : undefined;
                    if (sel) ref = `asset://${candidateAlias}@${sel}`;
                }
                push(ref, targetLower === candLower ? -1 : dist);
            }
        }

        for (const main of this.mainByUrl.values()) {
            if (!isEligibleAliasAsset(main)) continue;
            const fileName = basename(main.url).toLowerCase();
            const dot = fileName.lastIndexOf('.');
            const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
            const relNoExt = main.url.slice('db://assets/'.length).replace(/\.[^./]+$/, '').toLowerCase();
            const dist = Math.min(editDistance(targetLeaf, stem), editDistance(targetLower, relNoExt));
            const maxAllowed = Math.max(2, Math.floor(Math.max(targetLeaf.length, stem.length) / 2));
            if (dist <= maxAllowed) {
                let ref = main.pathUrl;
                if (subLower) {
                    const subs = this.subAssetsByMainUrl.get(main.url) ?? [];
                    const subMatch = findSubForSuggestion(subs);
                    if (subMatch) ref = subMatch.pathUrl;
                }
                push(ref, dist + 0.1);
            }
        }

        return scored
            .sort((a, b) => a.score - b.score || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
            .slice(0, MAX_ALIAS_SUGGESTIONS)
            .map(item => item.ref);
    }

    mainEntryOf(entry: AssetEntry): AssetEntry | undefined {
        return entry.mainUrl === undefined ? entry : this.mainByUrl.get(entry.mainUrl);
    }

    canonicalAliasFor(entry: AssetEntry): string | undefined {
        if (entry.database !== 'assets') return undefined;
        const mainEntry = this.mainEntryOf(entry);
        if (!mainEntry || !mainEntry.alias) return undefined;
        if ((this.mainByAlias.get(mainEntry.alias)?.length ?? 0) !== 1) return undefined;
        if (entry.mainUrl === undefined) return `asset://${mainEntry.alias}`;
        const subs = this.subAssetsByMainUrl.get(mainEntry.url) ?? [];
        const sel = canonicalSubSelector(mainEntry.alias, subs, entry);
        return sel ? `asset://${mainEntry.alias}@${sel}` : undefined;
    }

    private registerAliasInMemory(mainEntry: AssetEntry, alias: string): void {
        if (mainEntry.alias !== alias) mainEntry.alias = alias;
        if (mainEntry.database === 'assets') addAliasSpelling(this.mainByLowerAlias, alias);
        const list = this.mainByAlias.get(alias);
        if (list) {
            if (!list.includes(mainEntry)) list.push(mainEntry);
        } else {
            this.mainByAlias.set(alias, [mainEntry]);
        }
    }

    ensureAlias(entry: AssetEntry, options: { persist?: boolean; onWrite?: (path: string) => void } = {}): string | undefined {
        if (entry.database !== 'assets') return undefined;
        const mainEntry = this.mainEntryOf(entry);
        if (!mainEntry || !mainEntry.metaFile) return undefined;
        if (mainEntry.alias) return this.canonicalAliasFor(entry);
        if (mainEntry.invalidAlias !== undefined) return undefined;
        if (!options.persist) return undefined;
        if (!isEligibleAliasAsset(mainEntry)) return undefined;

        const plan = computeDeterministicAliases(this.allEntries);
        const allocated = plan.get(mainEntry.url);
        if (!allocated) return undefined;
        const written = writeMetaAlias(mainEntry.metaFile, allocated);
        if (written.previousText !== written.nextText) options.onWrite?.(mainEntry.metaFile);
        this.registerAliasInMemory(mainEntry, allocated);
        return this.canonicalAliasFor(entry);
    }

    private unregisterAliasInMemory(mainEntry: AssetEntry, alias: string): void {
        if (mainEntry.alias === alias) {
            delete mainEntry.alias;
        }
        const list = this.mainByAlias.get(alias);
        if (list) {
            const idx = list.indexOf(mainEntry);
            if (idx >= 0) list.splice(idx, 1);
            if (list.length === 0) this.mainByAlias.delete(alias);
            if (!list.some(entry => entry.database === 'assets')) removeAliasSpelling(this.mainByLowerAlias, alias);
        }
    }

    stageAlias(entry: AssetEntry): StagedMetaAlias | undefined {
        if (entry.database !== 'assets') return undefined;
        const mainEntry = this.mainEntryOf(entry);
        if (!mainEntry || !mainEntry.metaFile) return undefined;
        if (mainEntry.alias || mainEntry.invalidAlias !== undefined) return undefined;
        if (!isEligibleAliasAsset(mainEntry)) return undefined;

        const plan = computeDeterministicAliases(this.allEntries);
        const allocated = plan.get(mainEntry.url);
        if (!allocated) return undefined;
        const previousText = readFileSync(mainEntry.metaFile, 'utf8');
        const nextText = formatMetaWithAlias(previousText, allocated);
        this.registerAliasInMemory(mainEntry, allocated);
        const aliasRef = this.canonicalAliasFor(entry);
        if (!aliasRef) {
            this.unregisterAliasInMemory(mainEntry, allocated);
            return undefined;
        }
        return { metaFile: mainEntry.metaFile, alias: allocated, aliasRef, previousText, nextText, mainUrl: mainEntry.url };
    }

    unstageAlias(staged: Pick<StagedMetaAlias, 'metaFile' | 'alias'> & { mainUrl?: string }): boolean {
        let mainEntry = staged.mainUrl ? this.mainByUrl.get(staged.mainUrl) : undefined;
        if (!mainEntry) {
            const list = this.mainByAlias.get(staged.alias);
            mainEntry = list?.find(item => item.metaFile === staged.metaFile);
        }
        if (!mainEntry || mainEntry.alias !== staged.alias) return false;
        this.unregisterAliasInMemory(mainEntry, staged.alias);
        return true;
    }

    unstageAliases(stagedList: readonly (Pick<StagedMetaAlias, 'metaFile' | 'alias'> & { mainUrl?: string })[]): void {
        for (let i = stagedList.length - 1; i >= 0; i--) {
            this.unstageAlias(stagedList[i]);
        }
    }

    beginAliasStaging(): AliasStagingTransaction {
        const items: StagedMetaAlias[] = [];
        let closed = false;
        return {
            stage: (entry: AssetEntry): StagedMetaAlias | undefined => {
                if (closed) return undefined;
                const staged = this.stageAlias(entry);
                if (staged) items.push(staged);
                return staged;
            },
            get staged(): readonly StagedMetaAlias[] {
                return items;
            },
            rollback: (): void => {
                if (closed) return;
                closed = true;
                this.unstageAliases(items);
                items.length = 0;
            },
            commit: (): readonly StagedMetaAlias[] => {
                if (closed) return [];
                closed = true;
                return [...items];
            },
        };
    }

    aliasCaseCollisions(): AliasCaseGroup[] {
        const out: AliasCaseGroup[] = [];
        for (const [lowerAlias, spellings] of this.mainByLowerAlias) {
            if (spellings.size < 2) continue;
            const aliases = [...spellings].sort();
            const entries = aliases.flatMap(alias => this.mainByAlias.get(alias) ?? []).filter(entry => entry.database === 'assets');
            out.push({ lowerAlias, aliases, entries });
        }
        return out.sort((a, b) => a.lowerAlias < b.lowerAlias ? -1 : a.lowerAlias > b.lowerAlias ? 1 : 0);
    }

    subAssetCaseCollisions(alias: string, subSuffix: string): string[] {
        const mains = this.mainByAlias.get(alias);
        if (mains?.length !== 1 || mains[0].database !== 'assets' || !subSuffix) return [];
        const subs = this.subAssetsByMainUrl.get(mains[0].url) ?? [];
        const matched = matchSubAsset(subs, subSuffix);
        if (!matched) return [];
        const lower = subSuffix.toLowerCase();
        const refs = new Set<string>();
        const resolvesTo = (selector: string | undefined, target: AssetEntry): string | undefined => {
            if (!selector) return undefined;
            const ref = `asset://${alias}@${selector}`;
            const lookup = this.lookupAlias(ref);
            return lookup.status === 'found' && lookup.entry === target ? ref : undefined;
        };
        for (const sub of subs) {
            if (sub === matched) continue;
            const name = preferredSubName(sub);
            const nameCollides = Boolean(name && name !== subSuffix && name.toLowerCase() === lower);
            const idCollides = Boolean(sub.subId && sub.subId !== subSuffix && sub.subId.toLowerCase() === lower);
            if (nameCollides) {
                const ref = resolvesTo(name, sub) ?? resolvesTo(sub.subId, sub);
                if (ref) refs.add(ref);
            }
            if (idCollides) {
                const ref = resolvesTo(sub.subId, sub);
                if (ref) refs.add(ref);
            }
        }
        return [...refs].sort();
    }

    aliasConflicts(): { alias: string; entries: AssetEntry[] }[] {
        const out: { alias: string; entries: AssetEntry[] }[] = [];
        for (const [alias, entries] of this.mainByAlias.entries()) {
            if (entries.length > 1) out.push({ alias, entries });
        }
        return out.sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));
    }

    invalidAliases(): readonly { entry: AssetEntry; rawAlias: string; reason: string }[] {
        return this.invalidAliasList;
    }

    lookupPath(rawPath: string): PathLookup {
        if (typeof rawPath !== 'string' || !rawPath.startsWith('db://')) {
            return { status: 'missing', candidates: [] };
        }
        const candidates = candidateMainUrls(rawPath);
        if (!candidates.length) {
            return { status: 'missing', candidates: [] };
        }

        let mainEntry: AssetEntry | undefined;
        let subSuffix = '';
        let mainCaseMismatch = false;
        for (const candidate of candidates) {
            const exact = this.mainByUrl.get(candidate.mainUrl);
            if (exact) {
                mainEntry = exact;
                subSuffix = candidate.subSuffix;
                break;
            }
        }

        if (!mainEntry) {
            for (const candidate of candidates) {
                const lower = this.mainByLowerUrl.get(candidate.mainUrl.toLowerCase());
                if (lower) {
                    mainEntry = lower;
                    subSuffix = candidate.subSuffix;
                    mainCaseMismatch = true;
                    break;
                }
            }
        }

        if (mainEntry) {
            if (!subSuffix) {
                return mainCaseMismatch
                    ? { status: 'case-mismatch', entry: mainEntry, actualPath: mainEntry.pathUrl }
                    : { status: 'found', entry: mainEntry };
            }
            const subs = this.subAssetsByMainUrl.get(mainEntry.url) ?? [];
            const matched = matchSubAsset(subs, subSuffix);
            if (matched) {
                const actualPath = matched.subId === subSuffix ? `${mainEntry.pathUrl}@${matched.subId}` : matched.pathUrl;
                return mainCaseMismatch
                    ? { status: 'case-mismatch', entry: matched, actualPath }
                    : { status: 'found', entry: matched };
            }
            const lowerSuffix = subSuffix.toLowerCase();
            const byLowerId = subs.filter(sub => sub.subId?.toLowerCase() === lowerSuffix);
            if (byLowerId.length === 1) {
                return { status: 'case-mismatch', entry: byLowerId[0], actualPath: `${mainEntry.pathUrl}@${byLowerId[0].subId}` };
            }
            const byLowerName = subs.filter(sub => sub.subName?.toLowerCase() === lowerSuffix);
            if (byLowerName.length === 1) {
                return { status: 'case-mismatch', entry: byLowerName[0], actualPath: byLowerName[0].pathUrl };
            }
            return {
                status: 'subasset-missing',
                mainEntry,
                subPath: subSuffix,
                candidates: subs.map(sub => sub.pathUrl),
            };
        }

        // Check unimported source files without `.meta` (`PENDING_IMPORT`).
        for (const candidate of candidates) {
            const pendingFile = this.pendingByUrl.get(candidate.mainUrl);
            if (pendingFile) {
                const pathUrl = candidate.subSuffix ? `${candidate.mainUrl}@${candidate.subSuffix}` : candidate.mainUrl;
                return { status: 'pending-import', mainUrl: candidate.mainUrl, pathUrl, sourceFile: pendingFile };
            }
        }

        const slash = rawPath.indexOf('/', 5);
        const db = slash === -1 ? rawPath.slice(5) : rawPath.slice(5, slash);
        const source = this.sources.find(item => item.database === db);
        if (source && !source.complete) {
            return { status: 'unknown', reason: `Incomplete asset sources: ${source.database}` };
        }
        const incomplete = this.sources.filter(item => !item.complete).map(item => item.database);
        if (!source && incomplete.length) {
            return { status: 'unknown', reason: `Incomplete asset sources: ${incomplete.join(', ')}` };
        }

        return { status: 'missing', candidates: this.suggestPaths(rawPath) };
    }

    suggestPaths(rawPath: string): string[] {
        const at = rawPath.lastIndexOf('@');
        const mainTarget = (at > 5 ? rawPath.slice(0, at) : rawPath).toLowerCase();
        const subTarget = at > 5 ? rawPath.slice(at + 1).toLowerCase() : '';
        const targetBase = basename(mainTarget);
        const scored: { pathUrl: string; score: number }[] = [];
        for (const main of this.mainByUrl.values()) {
            const mainLower = main.url.toLowerCase();
            const mainBase = basename(mainLower);
            const dist = Math.min(editDistance(targetBase, mainBase), editDistance(mainTarget, mainLower));
            const maxAllowed = Math.max(2, Math.floor(targetBase.length / 2));
            if (dist <= maxAllowed) {
                if (subTarget) {
                    const subs = this.subAssetsByMainUrl.get(main.url) ?? [];
                    const subMatch = subs.find(sub => sub.subName?.toLowerCase() === subTarget || sub.subId?.toLowerCase() === subTarget);
                    scored.push({ pathUrl: (subMatch ?? subs[0] ?? main).pathUrl, score: dist });
                } else {
                    scored.push({ pathUrl: main.pathUrl, score: dist });
                }
            }
        }
        return scored
            .sort((a, b) => a.score - b.score || (a.pathUrl < b.pathUrl ? -1 : a.pathUrl > b.pathUrl ? 1 : 0))
            .slice(0, MAX_PATH_SUGGESTIONS)
            .map(item => item.pathUrl);
    }

    conflicts(): AssetEntry[][] {
        return [...this.entries.values()].filter(entries => entries.length > 1);
    }

    mountOf(database: string): Mount | undefined {
        return this.mountsByDatabase.get(database);
    }

    mountLibraryFor(entryOrDatabase: Pick<AssetEntry, 'database'> | string): string | undefined {
        const database = typeof entryOrDatabase === 'string' ? entryOrDatabase : entryOrDatabase.database;
        return this.mountsByDatabase.get(database)?.library;
    }

    libraryFile(entryOrUuid: AssetEntry | string, ext = '.json'): string | undefined {
        const entry = typeof entryOrUuid === 'string'
            ? (() => {
                const looked = this.lookup(entryOrUuid);
                return looked.status === 'found' ? looked.entry : undefined;
            })()
            : entryOrUuid;
        if (!entry || !entry.uuid) return undefined;
        const lib = this.mountLibraryFor(entry);
        if (!lib) return undefined;
        return libraryArtifactPath(lib, entry.uuid, ext);
    }

    subAssetLibraryFile(uuid: string, ext = '.json'): string | undefined {
        const looked = this.lookup(uuid);
        if (looked.status === 'found') {
            return this.libraryFile(looked.entry, ext);
        }
        if (looked.status === 'subasset-missing') {
            const norm = normalizeAssetUuid(uuid);
            if (!norm) return undefined;
            const lib = this.mountLibraryFor(looked.mainEntry);
            if (!lib) return undefined;
            return libraryArtifactPath(lib, norm, ext);
        }
        return undefined;
    }
}

export interface Mount {
    database: string;
    root: string;
    library?: string;
    readonly?: boolean;
}

function mountsOf(projectPath: string, enginePath: string, sources: IndexSource[]): Mount[] {
    const library = join(projectPath, 'library');
    const internalLibrary = join(enginePath, 'editor/library');
    const mounts: Mount[] = [
        { database: 'assets', root: join(projectPath, 'assets'), library, readonly: false },
        { database: 'internal', root: join(enginePath, 'editor/assets'), library: internalLibrary, readonly: true },
    ];
    const extensions = join(projectPath, 'extensions');
    let entries: Dirent[] = [];
    try {
        entries = readdirSync(extensions, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            sources.push({ database: 'extensions', root: extensions, metaFiles: 0, complete: false, errors: [String(error)] });
        }
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const directory = join(extensions, entry.name);
        let pkg: { name?: string; contributions?: { 'asset-db'?: { mount?: { path?: string } } } };
        try {
            pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            sources.push({ database: entry.name, root: directory, metaFiles: 0, complete: false, errors: [`Unreadable package.json: ${error}`] });
            continue;
        }
        const mount = pkg.contributions?.['asset-db']?.mount?.path;
        if (mount) mounts.push({ database: pkg.name || entry.name, root: join(directory, mount) });
    }
    return mounts;
}

interface MetaJson {
    uuid?: unknown;
    importer?: unknown;
    name?: unknown;
    alias?: unknown;
    userData?: Record<string, unknown>;
    subMetas?: Record<string, MetaJson>;
}

const ASSET_INDEX_CACHE_VERSION = 1;

interface CachedMetaFileEntry {
    ino: number;
    size: number;
    mtimeMs: number;
    entries: AssetEntry[];
}

interface PersistedAssetIndexCache {
    version: number;
    byMetaFile: Record<string, CachedMetaFileEntry>;
}

function readAssetIndexDiskCache(cacheFile: string): PersistedAssetIndexCache | undefined {
    try {
        if (!existsSync(cacheFile)) return undefined;
        const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as PersistedAssetIndexCache;
        if (!parsed || parsed.version !== ASSET_INDEX_CACHE_VERSION || typeof parsed.byMetaFile !== 'object' || parsed.byMetaFile === null) {
            return undefined;
        }
        return parsed;
    } catch {
        return undefined;
    }
}

function writeAssetIndexDiskCache(cacheFile: string, payload: PersistedAssetIndexCache): void {
    const dir = dirname(cacheFile);
    const tmp = join(dir, `.asset-index-${process.pid}-${randomUUID()}.tmp`);
    try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(tmp, JSON.stringify(payload), 'utf8');
        renameSync(tmp, cacheFile);
    } catch {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
}

function cloneEntry(entry: AssetEntry): AssetEntry {
    return { ...entry };
}

function scan(
    mount: Mount,
    entries: AssetEntry[],
    pendingSources: Map<string, string>,
    cacheState?: {
        previousByMeta: Record<string, CachedMetaFileEntry>;
        nextByMeta: Record<string, CachedMetaFileEntry>;
        dirty: boolean;
    },
): IndexSource {
    const source: IndexSource = { database: mount.database, root: mount.root, metaFiles: 0, complete: true, errors: [] };
    const fail = (message: string) => {
        source.complete = false;
        source.errors.push(message);
    };

    const addSubs = (
        target: AssetEntry[],
        meta: MetaJson,
        parentUuid: string,
        parentSlashUrl: string,
        mainUrl: string,
        metaFile: string,
        idPrefix: string,
        namePrefix: string,
    ) => {
        for (const [id, sub] of Object.entries(meta.subMetas ?? {})) {
            if (!sub || typeof sub !== 'object') continue;
            const subUuid = typeof sub.uuid === 'string' ? sub.uuid : `${parentUuid}@${id}`;
            const subNamePart = typeof sub.name === 'string' && sub.name ? sub.name : undefined;
            const fullSubId = idPrefix ? `${idPrefix}@${id}` : id;
            const fullSubName = subNamePart ? (namePrefix ? `${namePrefix}@${subNamePart}` : subNamePart) : undefined;
            const slashUrl = `${parentSlashUrl}/${subNamePart ?? id}`;
            const pathUrl = `${mainUrl}@${fullSubName ?? fullSubId}`;
            const importer = typeof sub.importer === 'string' ? sub.importer : '';
            target.push({
                uuid: subUuid,
                url: slashUrl,
                pathUrl,
                database: mount.database,
                metaFile,
                sourceFile: metaFile.slice(0, -5),
                importer,
                type: IMPORTER_TYPES[importer] ?? null,
                subId: fullSubId,
                subName: fullSubName,
                mainUrl,
            });
            addSubs(target, sub, subUuid, slashUrl, mainUrl, metaFile, fullSubId, fullSubName ?? fullSubId);
        }
    };

    const parseMainEntries = (meta: MetaJson, uuid: string, mainUrl: string, metaFile: string): AssetEntry[] => {
        const out: AssetEntry[] = [];
        const importer = typeof meta.importer === 'string' ? meta.importer : '';
        let alias: string | undefined;
        let invalidAlias: string | undefined;
        if (mount.database === 'assets') {
            const raw = readRawMetaAlias(meta);
            if (raw.present) {
                if (typeof raw.value === 'string' && isValidAlias(raw.value)) alias = raw.value;
                else invalidAlias = String(raw.value);
            }
        }
        out.push({
            uuid,
            url: mainUrl,
            pathUrl: mainUrl,
            database: mount.database,
            metaFile,
            sourceFile: metaFile.slice(0, -5),
            importer,
            type: IMPORTER_TYPES[importer] ?? null,
            ...(alias !== undefined ? { alias } : {}),
            ...(invalidAlias !== undefined ? { invalidAlias } : {}),
        });
        addSubs(out, meta, uuid, mainUrl, mainUrl, metaFile, '', '');
        return out;
    };

    const visit = (directory: string, directoryUrl: string) => {
        let items: Dirent[];
        try {
            items = readdirSync(directory, { withFileTypes: true });
        } catch (error) {
            fail(`${directory}: ${(error as NodeJS.ErrnoException).code ?? error}`);
            return;
        }
        const names = new Set(items.map(item => item.name));
        for (const item of items) {
            if (item.name.startsWith('.')) continue;
            const file = `${directory}${sep}${item.name}`;
            if (item.isDirectory()) {
                visit(file, `${directoryUrl}${item.name}/`);
                continue;
            }
            if (!item.name.endsWith('.meta')) {
                if (!names.has(`${item.name}.meta`) && mount.database === 'assets') {
                    pendingSources.set(directoryUrl + item.name, file);
                }
                continue;
            }
            if (!names.has(item.name.slice(0, -'.meta'.length))) continue;
            source.metaFiles++;

            const url = directoryUrl + item.name.slice(0, -'.meta'.length);
            let metaStat: { ino: number; size: number; mtimeMs: number } | undefined;
            if (cacheState) {
                try {
                    const st = statSync(file);
                    metaStat = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
                    const cached = cacheState.previousByMeta[file];
                    if (
                        cached
                        && cached.ino === metaStat.ino
                        && cached.size === metaStat.size
                        && cached.mtimeMs === metaStat.mtimeMs
                        && cached.entries.length > 0
                        && cached.entries[0].url === url
                    ) {
                        for (const entry of cached.entries) entries.push(cloneEntry(entry));
                        cacheState.nextByMeta[file] = cached;
                        continue;
                    }
                } catch {
                    // Fall through to full readFileSync so error reporting stays identical.
                }
            }

            let meta: MetaJson;
            try {
                meta = JSON.parse(readFileSync(file, 'utf8'));
            } catch (error) {
                fail(`${file}: ${error}`);
                continue;
            }
            if (typeof meta.uuid !== 'string') {
                fail(`${file}: no uuid`);
                continue;
            }
            const fileEntries = parseMainEntries(meta, meta.uuid, url, file);
            for (const entry of fileEntries) entries.push(entry);
            if (cacheState && metaStat) {
                cacheState.nextByMeta[file] = {
                    ino: metaStat.ino,
                    size: metaStat.size,
                    mtimeMs: metaStat.mtimeMs,
                    entries: fileEntries.map(cloneEntry),
                };
                cacheState.dirty = true;
            }
        }
    };

    visit(mount.root.replace(/[\\/]$/, ''), `db://${mount.database}/`);
    return source;
}

export function buildAssetIndex(options: { projectPath: string; enginePath: string; useCache?: boolean }): AssetIndex {
    const sources: IndexSource[] = [];
    const entries: AssetEntry[] = [];
    const pendingSources = new Map<string, string>();
    const useCache = options.useCache !== false;
    const cacheFile = join(options.projectPath, 'temp', 'tscene', 'asset-index-cache.json');
    const previousCache = useCache ? readAssetIndexDiskCache(cacheFile) : undefined;
    const cacheState = useCache
        ? {
            previousByMeta: previousCache?.byMetaFile ?? Object.create(null) as Record<string, CachedMetaFileEntry>,
            nextByMeta: Object.create(null) as Record<string, CachedMetaFileEntry>,
            dirty: !previousCache,
        }
        : undefined;

    const mounts = mountsOf(options.projectPath, options.enginePath, sources);
    for (const mount of mounts) {
        sources.push(scan(mount, entries, pendingSources, cacheState));
    }

    if (useCache && cacheState) {
        const prevKeys = Object.keys(cacheState.previousByMeta).length;
        const nextKeys = Object.keys(cacheState.nextByMeta).length;
        if (prevKeys !== nextKeys) cacheState.dirty = true;
        if (cacheState.dirty && sources.every(s => s.complete)) {
            writeAssetIndexDiskCache(cacheFile, {
                version: ASSET_INDEX_CACHE_VERSION,
                byMetaFile: cacheState.nextByMeta,
            });
        }
    }

    return new AssetIndex(entries, sources, pendingSources, mounts);
}
