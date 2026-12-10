import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Asset, queryAsset } from '@cocos/asset-db';
import * as manager from '@cocos/asset-db/dist/libs/manager';
import { ClassInfo, MetadataProvider, MetadataView } from '../../../../metadata';
import { canonicalSubSelector } from '../../../../tscene/asset-index';
import { backfillAssetUuids } from '../../../../tscene/backfill';
import { DEFAULT_FLOAT_TOLERANCE, stabilizeAgainstBaseline } from '../../../../tscene/baseline';
import { DiagnosticCode, DIAGNOSTICS } from '../../../../tscene/codes';
import { TsceneSaveConflictError } from '../../../../tscene/errors';
import { DecodeDiagnostic, tsceneToSceneJson, UnknownFieldFact } from '../../../../tscene/decode';
import { SourceText } from '../../../../tscene/document/json';
import { sceneJsonToTscene } from '../../../../tscene/encode';
import { semanticDifferences } from '../../../../tscene/equivalence';
import {
    CONSUMED_FACTS_KEY,
    isTextSceneFile,
    SceneKind,
    TEXT_EXTRAS_KEY,
    UNKNOWN_FIELDS_KEY,
    UNRESOLVED_TYPES_KEY,
} from '../../../../tscene/format-registry';
import type { PrefabLoader } from '../../../../tscene/prefab-tree';
import {
    createAssetDBLookup,
    getLiveAliasVersion,
    readLiveAssetAlias,
    type ReferenceLookup,
} from '../../utils/resolve-asset-references';

export { CONSUMED_FACTS_KEY, UNKNOWN_FIELDS_KEY, UNRESOLVED_TYPES_KEY };
export const SOURCE_DIGEST_KEY = 'tsceneSourceDigest';

export const isTsceneSource = (source: string): boolean => isTextSceneFile(source);

export interface ObservedPrefabFact {
    key: string;
    state: 'missing' | string;
}

export interface ConsumedFacts {
    cids: Record<string, string>;
    names: Record<string, string>;
    layersHash: string;
    extractorVersion: string;
    tier0Hash: string;
    /** Unified observed prefab states (resolved digests + missing/unresolved keys) for cold-start staleness detection. */
    observedPrefabs?: ObservedPrefabFact[];
}

export interface TsceneStalenessCache {
    lookup: ReferenceLookup;
    states: Map<string, 'missing' | string>;
}

export function createTsceneStalenessCache(): TsceneStalenessCache {
    return { lookup: createAssetDBLookup(), states: new Map() };
}

export interface CompiledTscene {
    objects: any[];
    unresolvedTypes: string[];
    unknownFields: UnknownFieldFact[];
    consumedFacts: ConsumedFacts;
    sourceDigest: string;
}

export interface SceneAssetIdentity {
    uuid: string;
    url: string;
    basename: string;
    source?: string;
}

export function computeSourceDigest(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function resolveLiveProjectPaths(): { projectPath: string; enginePath: string } {
    const assetConfig = require('../../../asset-config').default;
    let projectPath: string | undefined;
    let internalTarget: string | undefined;
    try {
        const data = assetConfig.data;
        projectPath = data?.root;
        internalTarget = (data?.assetDBList as { name: string; target: string }[] | undefined)?.find(db => db.name === 'internal')?.target;
    } catch {
        const assetDBInfo = require('../../../manager/asset-db').assetDBManager?.assetDBInfo as
            | Record<string, { target?: string }>
            | undefined;
        if (assetDBInfo?.assets?.target) {
            projectPath = dirname(assetDBInfo.assets.target);
        }
        internalTarget = assetDBInfo?.internal?.target;
    }
    if (!projectPath) {
        throw new Error('Unable to resolve live project root for tscene metadata');
    }
    const enginePath: string = internalTarget
        ? join(internalTarget, '..', '..')
        : require('../../../../engine').Engine.getInfo().typescript.path;
    return { projectPath, enginePath };
}

interface CachedCompiledPrefab {
    snapshotId: string;
    aliasVersion: number;
    digest: string;
    ok: boolean;
    objects?: any[];
    depDigests: Map<string, string>;
    observedPrefabs: Map<string, ObservedPrefabFact>;
    consumedCids: Set<string>;
    consumedNames: Set<string>;
}

const compiledPrefabCache = new Map<string, CachedCompiledPrefab>();

export function invalidateCompiledPrefabCache(uuid?: string): void {
    if (!uuid) {
        compiledPrefabCache.clear();
        return;
    }
    compiledPrefabCache.delete(uuid);
    for (const [key, entry] of compiledPrefabCache.entries()) {
        if (entry.depDigests.has(uuid)) {
            compiledPrefabCache.delete(key);
        }
    }
}

let cachedMetadataSnapshot: MetadataView | undefined;
let cachedRuntimeOverlay: Readonly<Record<string, ClassInfo>> | undefined;
let cachedRuntimeOverlayIncomplete = false;

export function setLiveRuntimeMetadataOverlay(
    overlay: Readonly<Record<string, ClassInfo>> | undefined,
    options: { incomplete?: boolean } = {},
): void {
    cachedRuntimeOverlay = overlay;
    cachedRuntimeOverlayIncomplete = Boolean(options.incomplete);
    cachedMetadataSnapshot = undefined;
    compiledPrefabCache.clear();
}

export function invalidateLiveMetadata(): void {
    // Only drop the snapshot view so MetadataProvider retains its racilyClean per-file AST cache.
    cachedMetadataSnapshot = undefined;
    compiledPrefabCache.clear();
}

export function clearAllLiveMetadataCaches(): void {
    MetadataProvider.clearCaches();
    cachedMetadataSnapshot = undefined;
    compiledPrefabCache.clear();
}

export function getLiveMetadata(): MetadataView {
    if (!cachedMetadataSnapshot) {
        const { projectPath, enginePath } = resolveLiveProjectPaths();
        cachedMetadataSnapshot = MetadataProvider.open({
            projectPath,
            enginePath,
            runtimeOverlay: cachedRuntimeOverlay,
            runtimeOverlayIncomplete: cachedRuntimeOverlayIncomplete,
        });
    }
    return cachedMetadataSnapshot;
}

function observePrefabState(key: string, lookup: ReferenceLookup, cache?: Map<string, 'missing' | string>): 'missing' | string {
    if (cache?.has(key)) return cache.get(key)!;
    const compute = (): 'missing' | string => {
        const uuid = (key.startsWith('asset://') || key.startsWith('db://'))
            ? (() => {
                const found = lookup.resolvePath(key);
                return found.status === 'found' ? found.target.uuid : undefined;
            })()
            : key;
        if (!uuid) return 'missing';
        const depAsset = queryAsset(uuid);
        if (!depAsset) return 'missing';
        const depFile = (!depAsset.uuid.includes('@') && 'source' in depAsset && (depAsset as Asset).source)
            ? (depAsset as Asset).source
            : ('library' in depAsset && typeof (depAsset as any).library === 'string' ? `${(depAsset as any).library}.json` : undefined);
        if (!depFile || !existsSync(depFile)) return 'missing';
        try {
            return `${uuid}:${computeSourceDigest(readFileSync(depFile, 'utf8'))}`;
        } catch {
            return 'unreadable';
        }
    };
    const state = compute();
    cache?.set(key, state);
    return state;
}

export function isTsceneAssetStale(
    asset: { getData?: (key: any) => any },
    metadata: MetadataView = getLiveMetadata(),
    cache?: TsceneStalenessCache,
): boolean {
    if (typeof asset.getData !== 'function') return false;
    const facts = asset.getData(CONSUMED_FACTS_KEY) as ConsumedFacts | undefined;
    if (!facts) return true;
    if (
        facts.extractorVersion !== metadata.info.extractorVersion
        || facts.tier0Hash !== metadata.info.tier0Hash
        || facts.layersHash !== metadata.layers.hash
    ) {
        return true;
    }
    for (const [cid, hash] of Object.entries(facts.cids ?? {})) {
        if (metadata.classFactsHash(cid) !== hash) return true;
    }
    for (const [name, hash] of Object.entries(facts.names ?? {})) {
        if (metadata.nameLookupHash(name) !== hash) return true;
    }
    const unresolved = asset.getData(UNRESOLVED_TYPES_KEY) as string[] | undefined;
    if (Array.isArray(unresolved) && unresolved.length > 0) {
        for (const name of unresolved) {
            if (metadata.typeCid(name).status === 'ok') return true;
        }
    }
    if (facts.observedPrefabs === undefined) {
        // One-time upgrade from pre-v2 libraries that did not record resolved prefab digests.
        return true;
    }
    if (facts.observedPrefabs.length > 0) {
        const lookup = cache?.lookup ?? createAssetDBLookup();
        const states = cache?.states;
        for (const entry of facts.observedPrefabs) {
            if (observePrefabState(entry.key, lookup, states) !== entry.state) {
                return true;
            }
        }
    }
    return false;
}

function liveAssetClassLookup() {
    const lookup = createAssetDBLookup();
    const assetClass = (url: string): string | undefined => {
        const found = lookup.resolvePath(url);
        return found.status === 'found' ? found.target.type ?? undefined : undefined;
    };
    const resolveAlias = (ref: string): string | undefined => {
        const found = lookup.resolvePath(ref);
        return found.status === 'found' ? found.target.uuid : undefined;
    };
    return { lookup, assetClass, resolveAlias };
}

interface TrackedMetadataCallbacks {
    typeCid: (name: string) => string | 'ambiguous' | undefined;
    typeName: (cid: string) => string | undefined;
    fieldClass: (cid: string, field: string) => ReturnType<MetadataView['fieldClass']>;
    fieldIsPrimitive: (cid: string, field: string) => boolean;
    consumedCids: Set<string>;
    consumedNames: Set<string>;
    mergeFrom: (other: { consumedCids: Iterable<string>; consumedNames: Iterable<string> }) => void;
    finalize: () => ConsumedFacts;
}

function makeTrackedMetadataCallbacks(metadata: MetadataView): TrackedMetadataCallbacks {
    const consumedCids = new Set<string>();
    const consumedNames = new Set<string>();

    const typeCid = (name: string): string | 'ambiguous' | undefined => {
        consumedNames.add(name);
        const res = metadata.typeCid(name);
        if (res.status === 'ambiguous') return 'ambiguous';
        if (res.status === 'ok') {
            consumedCids.add(res.cid);
            return res.cid;
        }
        return undefined;
    };

    const typeName = (cid: string): string | undefined => {
        consumedCids.add(cid);
        const res = metadata.typeName(cid);
        if (res.status === 'ok') {
            consumedNames.add(res.name);
            return res.name;
        }
        return undefined;
    };

    const fieldClass = (cid: string, field: string) => {
        consumedCids.add(cid);
        return metadata.fieldClass(cid, field);
    };

    const fieldIsPrimitive = (cid: string, field: string): boolean => {
        consumedCids.add(cid);
        const found = metadata.getField(cid, { serialized: field });
        const type = found.status === 'ok' ? found.value.field.type : undefined;
        return type?.kind === 'primitive' || type?.kind === 'enum' || type?.kind === 'bitmask';
    };

    const mergeFrom = (other: { consumedCids: Iterable<string>; consumedNames: Iterable<string> }) => {
        for (const cid of other.consumedCids) consumedCids.add(cid);
        for (const name of other.consumedNames) consumedNames.add(name);
    };

    const finalize = (): ConsumedFacts => {
        const cids: Record<string, string> = {};
        for (const cid of consumedCids) cids[cid] = metadata.classFactsHash(cid);
        const names: Record<string, string> = {};
        for (const name of consumedNames) names[name] = metadata.nameLookupHash(name);
        return {
            cids,
            names,
            layersHash: metadata.layers.hash,
            extractorVersion: metadata.info.extractorVersion,
            tier0Hash: metadata.info.tier0Hash,
        };
    };

    return { typeCid, typeName, fieldClass, fieldIsPrimitive, consumedCids, consumedNames, mergeFrom, finalize };
}

function trackAliasLookups(resolveAlias: (ref: string) => string | undefined) {
    const aliasToUuid = new Map<string, string>();
    const trackedResolveAlias = (ref: string): string | undefined => {
        const resolved = resolveAlias(ref);
        if (resolved) aliasToUuid.set(ref, resolved);
        return resolved;
    };
    return { aliasToUuid, trackedResolveAlias };
}

function foldAliasFacts(observed: Map<string, ObservedPrefabFact>, aliasToUuid: Map<string, string>): void {
    for (const [aliasRef, targetUuid] of aliasToUuid.entries()) {
        const targetFact = observed.get(targetUuid);
        if (targetFact && !observed.has(aliasRef)) {
            observed.set(aliasRef, { key: aliasRef, state: targetFact.state });
        }
    }
}

export function compileTsceneSource(asset: Asset, kind: SceneKind): CompiledTscene {
    const metadata = getLiveMetadata();
    const tracked = makeTrackedMetadataCallbacks(metadata);
    const text = readFileSync(asset.source, 'utf8');
    const { lookup, assetClass, resolveAlias } = liveAssetClassLookup();
    const observedPrefabs = new Map<string, ObservedPrefabFact>();
    const { aliasToUuid, trackedResolveAlias } = trackAliasLookups(resolveAlias);
    const compiled = tsceneToSceneJson(text, {
        kind,
        sceneUuid: asset.uuid,
        assetName: asset.basename,
        typeCid: tracked.typeCid,
        typeName: tracked.typeName,
        fieldClass: tracked.fieldClass,
        fieldIsPrimitive: tracked.fieldIsPrimitive,
        assetClass,
        resolveAlias: trackedResolveAlias,
        layers: metadata.layers.symbols,
        prefabLoader: sourcePrefabs(asset, metadata, asset, tracked, undefined, observedPrefabs),
        unresolved: 'keep',
        tolerantOverrides: true,
    });
    if (!compiled.ok) throw new Error(`${asset.url} does not compile: ${describeErrors(text, compiled.diagnostics)}`);
    for (const item of compiled.diagnostics) console.warn(`[tscene] ${asset.url}: ${item.code} ${item.message}`);
    backfillAssetUuids(compiled.objects, lookup, { mode: 'compile' });
    const sourceDigest = computeSourceDigest(text);
    invalidateSavedDigestChain(asset.uuid, sourceDigest);
    const rootObject = compiled.objects[1] as Record<string, any> | undefined;
    if (rootObject && typeof rootObject === 'object') {
        if (!rootObject.__editorExtras__ || typeof rootObject.__editorExtras__ !== 'object' || Array.isArray(rootObject.__editorExtras__)) {
            rootObject.__editorExtras__ = {};
        }
        const extras = rootObject.__editorExtras__ as Record<string, any>;
        if (!extras[TEXT_EXTRAS_KEY] || typeof extras[TEXT_EXTRAS_KEY] !== 'object') {
            extras[TEXT_EXTRAS_KEY] = {};
        }
        extras[TEXT_EXTRAS_KEY].sourceDigest = sourceDigest;
    }
    const consumedFacts = tracked.finalize();
    foldAliasFacts(observedPrefabs, aliasToUuid);
    consumedFacts.observedPrefabs = [...observedPrefabs.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return {
        objects: compiled.objects,
        unresolvedTypes: compiled.unresolvedTypes,
        unknownFields: compiled.unknownFields,
        consumedFacts,
        sourceDigest,
    };
}

/**
 * Read-only lookup of existing `userData.alias` for live assets.
 * Saving a `.tscene` / `.tprefab` NEVER mutates other assets' `.meta` files as a side effect;
 * assets without an alias fall back to `uuid://` until allocated on import or `cocos validate --fix`.
 */
function createLiveAliasResolver(baseLookup: ReferenceLookup): (uuid: string) => string | undefined {
    const dbMap: Record<string, any> = (manager as any).map ?? {};
    return (uuid: string): string | undefined => {
        const resolved = baseLookup.resolveUuid(uuid);
        if (resolved.status !== 'found') return undefined;
        if (!resolved.target.mainUrl.startsWith('db://assets/')) return undefined;

        const baseUuid = resolved.target.uuid.split('@')[0];
        const liveMain = dbMap.assets?.uuid2asset?.get(baseUuid) ?? queryAsset(baseUuid);
        if (!liveMain || typeof liveMain.url !== 'string' || !liveMain.url.startsWith('db://assets/')) return undefined;

        const existingInfo = readLiveAssetAlias(liveMain);
        if (existingInfo.invalidAlias !== undefined || !existingInfo.alias) return undefined;
        const alias = existingInfo.alias;

        if (resolved.target.uuid === liveMain.uuid) {
            return `asset://${alias}`;
        }
        const subId = resolved.target.uuid.slice(liveMain.uuid.length + 1);
        const subMetaMap = liveMain.meta?.subMetas ?? {};
        const subs = Object.entries<any>(subMetaMap).map(([id, sub]) => ({
            subId: id,
            subName: typeof sub?.name === 'string' && sub.name ? sub.name : undefined,
            importer: typeof sub?.importer === 'string' ? sub.importer : '',
        }));
        const targetSub = subs.find(s => s.subId === subId) ?? {
            subId,
            subName: resolved.target.pathUrl.includes('@') ? resolved.target.pathUrl.slice(resolved.target.mainUrl.length + 1) : undefined,
            importer: '',
        };
        const sel = canonicalSubSelector(alias, subs.length ? subs : [targetSub], targetSub);
        return sel ? `asset://${alias}@${sel}` : undefined;
    };
}

/**
 * Tracks the latest saved disk digest per scene/prefab UUID so repeated saves in an open PinK session
 * (where the caller's in-memory object graph still carries the initial `sourceDigest`) do not trigger
 * false-positive `Save conflict`, while true external disk edits are still rejected.
 */
interface SavedDigestChain {
    diskDigest: string;
    acceptedDigests: Set<string>;
}
const savedDigestChains = new Map<string, SavedDigestChain>();

function isExpectedDigestCompatible(uuid: string, expectedDigest: string, currentDiskDigest: string): boolean {
    if (currentDiskDigest === expectedDigest) return true;
    if (!uuid) return false;
    const chain = savedDigestChains.get(uuid);
    return Boolean(chain && chain.diskDigest === currentDiskDigest && chain.acceptedDigests.has(expectedDigest));
}

function recordSavedDigest(
    uuid: string,
    previousExpectedDigest: string | undefined,
    previousDiskDigest: string | undefined,
    savedText: string,
    incomingObjects?: any[],
): void {
    const newDigest = computeSourceDigest(savedText);
    if (incomingObjects && incomingObjects.length > 1) {
        const root = incomingObjects[1];
        if (root && typeof root === 'object' && !Array.isArray(root)) {
            const extras = (root as Record<string, any>).__editorExtras__;
            if (extras && typeof extras === 'object' && !Array.isArray(extras)) {
                const tscene = extras[TEXT_EXTRAS_KEY];
                if (tscene && typeof tscene === 'object' && !Array.isArray(tscene)) {
                    tscene.sourceDigest = newDigest;
                }
            }
        }
    }
    if (!uuid) return;
    const existing = savedDigestChains.get(uuid);
    const accepted = existing && previousDiskDigest && existing.diskDigest === previousDiskDigest
        ? new Set(existing.acceptedDigests)
        : new Set<string>();
    if (previousExpectedDigest) accepted.add(previousExpectedDigest);
    if (previousDiskDigest) accepted.add(previousDiskDigest);
    accepted.add(newDigest);
    savedDigestChains.set(uuid, { diskDigest: newDigest, acceptedDigests: accepted });
}

export function invalidateSavedDigestChain(uuid: string, importedDigest: string): void {
    if (!uuid) return;
    const existing = savedDigestChains.get(uuid);
    if (existing && existing.diskDigest !== importedDigest) {
        savedDigestChains.delete(uuid);
    }
}

export function clearSavedDigestChains(): void {
    savedDigestChains.clear();
}

function extractEmbeddedSourceDigest(objects: unknown): string | undefined {
    if (!Array.isArray(objects) || objects.length < 2) return undefined;
    const root = objects[1];
    if (!root || typeof root !== 'object' || Array.isArray(root)) return undefined;
    const extras = (root as Record<string, unknown>).__editorExtras__;
    if (!extras || typeof extras !== 'object' || Array.isArray(extras)) return undefined;
    const tscene = (extras as Record<string, unknown>)[TEXT_EXTRAS_KEY];
    if (!tscene || typeof tscene !== 'object' || Array.isArray(tscene)) return undefined;
    const digest = (tscene as Record<string, unknown>).sourceDigest;
    return typeof digest === 'string' && digest.length > 0 ? digest : undefined;
}

export function tsceneTextToSave(
    asset: SceneAssetIdentity & { getData?: (key: any) => any },
    kind: SceneKind,
    content: string | Buffer,
    checkJson: (content: string) => string | null,
    options?: { rekey?: boolean; checkConflict?: boolean },
): string {
    const checkConflict = options?.checkConflict === true;
    const text = typeof content === 'string' ? content : content.toString('utf8');
    const isJsonPayload = text.trimStart().startsWith('[');
    let incomingObjects: any[] | undefined;
    let baselineText: string | undefined;
    let expectedDigest: string | undefined;
    let initialDiskDigest: string | undefined;

    // Fail fast on external disk modifications before opening live project metadata.
    // Prefer the sourceDigest carried by the opened scene root so watcher reimports cannot mask external edits.
    if (isJsonPayload) {
        try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) incomingObjects = parsed;
        } catch {
            // Defer syntax reporting to checkJson below.
        }
        const embeddedDigest = extractEmbeddedSourceDigest(incomingObjects);
        expectedDigest = embeddedDigest
            ?? (typeof asset.getData === 'function' ? (asset.getData(SOURCE_DIGEST_KEY) as string | undefined) : undefined);
        if (asset.source && existsSync(asset.source)) {
            baselineText = readFileSync(asset.source, 'utf8');
            initialDiskDigest = computeSourceDigest(baselineText);
            if (checkConflict && expectedDigest && !isExpectedDigestCompatible(asset.uuid, expectedDigest, initialDiskDigest)) {
                throw new TsceneSaveConflictError(asset.url, 'opened');
            }
        }
    }

    const metadata = getLiveMetadata();
    const { lookup, assetClass, resolveAlias } = liveAssetClassLookup();

    if (isJsonPayload) {
        const error = checkJson(text);
        if (error) throw new Error(`Invalid scene/prefab asset content: ${error}`);
        const parsedObjects = incomingObjects ?? (JSON.parse(text) as any[]);
        const prefabLoader = sourcePrefabs(asset, metadata);
        const resolveExistingAlias = createLiveAliasResolver(lookup);

        const encoded = sceneJsonToTscene(parsedObjects, {
            kind,
            sceneUuid: asset.uuid,
            ...(options?.rekey ? { rekey: true } : {}),
            assetUrl: uuid => {
                const found = lookup.resolveUuid(uuid);
                return found.status === 'found' ? found.target.pathUrl : undefined;
            },
            assetUuid: url => {
                const found = lookup.resolvePath(url);
                return found.status === 'found' ? found.target.uuid : undefined;
            },
            assetAlias: resolveExistingAlias,
            typeName: cid => {
                const res = metadata.typeName(cid);
                return res.status === 'ok' ? res.name : undefined;
            },
            layers: metadata.layers.symbols,
            prefabLoader,
            respectExplicitFields: true,
        });

        const fatalEncodeIssues = encoded.issues.filter(
            (issue) => DIAGNOSTICS[issue.code as DiagnosticCode]?.severity === 'error'
                && (issue.code !== DiagnosticCode.OVERRIDE_TARGET_MISSING || /mounted (children|components)|saved instance\b/.test(issue.message)),
        );
        if (fatalEncodeIssues.length > 0) {
            throw new Error(
                `Refusing to save ${asset.url}: encoder reported ${fatalEncodeIssues.length} error(s): ${fatalEncodeIssues.map(i => `[${i.code}] ${i.message}`).join('; ')}`,
            );
        }
        for (const issue of encoded.issues) console.warn(`[tscene] ${asset.url}: ${issue.code} ${issue.message}`);

        const stabilized = baselineText !== undefined
            ? stabilizeAgainstBaseline(encoded.text, baselineText)
            : { text: encoded.text, unchanged: false, preservedFloats: 0 };
        const finalCandidateText = stabilized.text;

        // Full round-trip compile + semantic equivalence check before returning.
        const tracked = makeTrackedMetadataCallbacks(metadata);
        const verified = tsceneToSceneJson(finalCandidateText, {
            kind,
            sceneUuid: asset.uuid,
            assetName: asset.basename,
            typeCid: tracked.typeCid,
            typeName: tracked.typeName,
            fieldClass: tracked.fieldClass,
            fieldIsPrimitive: tracked.fieldIsPrimitive,
            assetClass,
            resolveAlias,
            layers: metadata.layers.symbols,
            prefabLoader,
            unresolved: 'keep',
            tolerantOverrides: true,
        });
        if (!verified.ok) {
            throw new Error(`Encoded ${kind === 'scene' ? '.tscene' : '.tprefab'} failed verification: ${describeErrors(finalCandidateText, verified.diagnostics)}`);
        }
        backfillAssetUuids(verified.objects, lookup, { mode: 'compile' });
        const diffs = semanticDifferences(parsedObjects, verified.objects, {
            prefabLoader,
            ...(options?.rekey ? { rekeyed: true } : {}),
            ...(stabilized.preservedFloats > 0 ? { tolerance: DEFAULT_FLOAT_TOLERANCE, toleranceAllNumbers: true } : {}),
        });
        if (diffs.length > 0) {
            // If baseline stabilization caused an unexpected semantic difference, fall back to raw encoded text once.
            if (finalCandidateText !== encoded.text) {
                const rawVerified = tsceneToSceneJson(encoded.text, {
                    kind,
                    sceneUuid: asset.uuid,
                    assetName: asset.basename,
                    typeCid: tracked.typeCid,
                    typeName: tracked.typeName,
                    fieldClass: tracked.fieldClass,
                    fieldIsPrimitive: tracked.fieldIsPrimitive,
                    assetClass,
                    resolveAlias,
                    layers: metadata.layers.symbols,
                    prefabLoader,
                    unresolved: 'keep',
                    tolerantOverrides: true,
                });
                if (rawVerified.ok) {
                    backfillAssetUuids(rawVerified.objects, lookup, { mode: 'compile' });
                    if (semanticDifferences(parsedObjects, rawVerified.objects, { prefabLoader, ...(options?.rekey ? { rekeyed: true } : {}) }).length === 0) {
                        if (checkConflict && expectedDigest && asset.source && existsSync(asset.source)) {
                            const latestDiskDigest = computeSourceDigest(readFileSync(asset.source, 'utf8'));
                            if (!isExpectedDigestCompatible(asset.uuid, expectedDigest, latestDiskDigest)) {
                                throw new TsceneSaveConflictError(asset.url, 'saving');
                            }
                        }
                        recordSavedDigest(asset.uuid, expectedDigest, initialDiskDigest, encoded.text, incomingObjects);
                        return encoded.text;
                    }
                }
            }
            const summary = diffs.slice(0, 5).join('; ');
            throw new Error(
                `Encoded ${kind === 'scene' ? '.tscene' : '.tprefab'} failed semantic equivalence check (${diffs.length} difference(s)): ${summary}`,
            );
        }

        // Re-check disk digest to close any TOCTOU window before returning text to save.
        if (checkConflict && expectedDigest && asset.source && existsSync(asset.source)) {
            const latestDiskDigest = computeSourceDigest(readFileSync(asset.source, 'utf8'));
            if (!isExpectedDigestCompatible(asset.uuid, expectedDigest, latestDiskDigest)) {
                throw new TsceneSaveConflictError(asset.url, 'saving');
            }
        }

        recordSavedDigest(asset.uuid, expectedDigest, initialDiskDigest, finalCandidateText, incomingObjects);
        return finalCandidateText;
    }

    const tracked = makeTrackedMetadataCallbacks(metadata);
    const compiled = tsceneToSceneJson(text, {
        kind,
        sceneUuid: asset.uuid,
        assetName: asset.basename,
        typeCid: tracked.typeCid,
        typeName: tracked.typeName,
        fieldClass: tracked.fieldClass,
        fieldIsPrimitive: tracked.fieldIsPrimitive,
        assetClass,
        resolveAlias,
        layers: metadata.layers.symbols,
        prefabLoader: sourcePrefabs(asset, metadata),
        unresolved: 'keep',
        tolerantOverrides: true,
    });
    if (!compiled.ok) {
        throw new Error(`Invalid ${kind === 'scene' ? '.tscene' : '.tprefab'} content: ${describeErrors(text, compiled.diagnostics)}`);
    }
    for (const item of compiled.diagnostics) console.warn(`[tscene] ${asset.url}: ${item.code} ${item.message}`);
    return text;
}

function describeErrors(text: string, diagnostics: DecodeDiagnostic[]): string {
    const source = new SourceText(text);
    const lines = text.split(/\r\n|\r|\n/);
    return diagnostics
        .filter(item => item.severity === 'error')
        .slice(0, 5)
        .map(item => {
            if (item.offset === null) return `${item.code} ${item.message}`;
            const { line, column } = source.position(item.offset);
            return `line ${line}:${column} ${item.code} ${item.message} | ${(lines[line - 1] ?? '').trim().slice(0, 120)}`;
        })
        .join('; ');
}

function isCachedPrefabFresh(
    cached: CachedCompiledPrefab,
    snapshotId: string,
    aliasVersion: number,
    digest: string,
): boolean {
    if (cached.snapshotId !== snapshotId || cached.aliasVersion !== aliasVersion || cached.digest !== digest) {
        return false;
    }
    for (const [depUuid, depDigest] of cached.depDigests.entries()) {
        const depAsset = queryAsset(depUuid);
        if (!depAsset) return false;
        const depFile = (!depAsset.uuid.includes('@') && 'source' in depAsset && (depAsset as Asset).source)
            ? (depAsset as Asset).source
            : ('library' in depAsset && typeof (depAsset as any).library === 'string' ? `${(depAsset as any).library}.json` : undefined);
        if (!depFile) return false;
        try {
            const curDigest = computeSourceDigest(readFileSync(depFile, 'utf8'));
            if (curDigest !== depDigest) return false;
        } catch {
            return false;
        }
    }
    return true;
}

function sourcePrefabs(
    asset: SceneAssetIdentity,
    metadata: MetadataView,
    depend?: Asset,
    parentTracked?: TrackedMetadataCallbacks,
    parentDepDigests?: Map<string, string>,
    parentObserved?: Map<string, ObservedPrefabFact>,
    onUnresolved?: () => void,
): PrefabLoader {
    const localCache = new Map<string, any[] | undefined>();
    const active = new Set<string>();
    const cycles = new Set<string>();
    const sharedLookup = createAssetDBLookup();

    const recordUnresolved = (k: string, state?: 'missing' | string) => {
        onUnresolved?.();
        parentObserved?.set(k, { key: k, state: state ?? observePrefabState(k, sharedLookup) });
    };

    const resolveKeyToUuid = (key: string): string | undefined => {
        if (key.startsWith('asset://') || key.startsWith('db://')) {
            const found = sharedLookup.resolvePath(key);
            return found.status === 'found' ? found.target.uuid : undefined;
        }
        return key;
    };

    const loader: PrefabLoader = key => {
        const canonicalKey = key.startsWith('asset://') || key.startsWith('db://') ? resolveKeyToUuid(key) : key;
        if (!canonicalKey) {
            recordUnresolved(key, 'missing');
            return undefined;
        }
        if (active.has(canonicalKey)) {
            cycles.add(canonicalKey);
            return undefined;
        }
        if (localCache.has(canonicalKey)) return localCache.get(canonicalKey);
        let result: any[] | undefined;
        const source = queryAsset(canonicalKey);
        if (source && source.uuid !== asset.uuid && !source.uuid.includes('@') && 'source' in source && (source as Asset).source) {
            const file = (source as Asset).source;
            depend?.depend(source.uuid);
            active.add(canonicalKey);
            try {
                const text = readFileSync(file, 'utf8');
                const digest = computeSourceDigest(text);
                parentDepDigests?.set(source.uuid, digest);
                parentObserved?.set(source.uuid, { key: source.uuid, state: `${source.uuid}:${digest}` });
                if (isTsceneSource(file)) {
                    const snapshotId = metadata.info.snapshotId;
                    const aliasVersion = getLiveAliasVersion();
                    const cached = compiledPrefabCache.get(source.uuid);
                    if (cached && isCachedPrefabFresh(cached, snapshotId, aliasVersion, digest)) {
                        for (const [depUuid, depDigest] of cached.depDigests.entries()) {
                            depend?.depend(depUuid);
                            parentDepDigests?.set(depUuid, depDigest);
                        }
                        for (const [obsKey, obsFact] of cached.observedPrefabs.entries()) {
                            parentObserved?.set(obsKey, obsFact);
                        }
                        parentTracked?.mergeFrom(cached);
                        result = cached.ok ? cached.objects : undefined;
                    } else {
                        const childTracked = makeTrackedMetadataCallbacks(metadata);
                        const childDepDigests = new Map<string, string>();
                        const childObserved = new Map<string, ObservedPrefabFact>();
                        let childHadUnresolved = false;
                        const { lookup, assetClass, resolveAlias } = liveAssetClassLookup();
                        const { aliasToUuid: childAliasToUuid, trackedResolveAlias: trackedChildResolveAlias } = trackAliasLookups(resolveAlias);
                        const nestedLoader = sourcePrefabs(
                            {
                                uuid: source.uuid,
                                url: source.url,
                                basename: (source as Asset).basename,
                                source: file,
                            },
                            metadata,
                            depend,
                            childTracked,
                            childDepDigests,
                            childObserved,
                            () => {
                                childHadUnresolved = true;
                                onUnresolved?.();
                            },
                        );
                        const compiled = tsceneToSceneJson(text, {
                            kind: 'prefab',
                            sceneUuid: source.uuid,
                            assetName: (source as Asset).basename,
                            typeCid: childTracked.typeCid,
                            typeName: childTracked.typeName,
                            fieldClass: childTracked.fieldClass,
                            fieldIsPrimitive: childTracked.fieldIsPrimitive,
                            assetClass,
                            resolveAlias: trackedChildResolveAlias,
                            layers: metadata.layers.symbols,
                            prefabLoader: nestedLoader,
                            unresolved: 'keep',
                            tolerantOverrides: true,
                        });
                        foldAliasFacts(childObserved, childAliasToUuid);
                        if (compiled.ok) {
                            backfillAssetUuids(compiled.objects, lookup, { mode: 'compile' });
                            result = compiled.objects;
                        } else {
                            console.warn(`[tscene] Nested prefab ${source.url} failed to compile: ${describeErrors(text, compiled.diagnostics)}`);
                        }
                        if (!childHadUnresolved) {
                            compiledPrefabCache.set(source.uuid, {
                                snapshotId,
                                aliasVersion,
                                digest,
                                ...(compiled.ok ? { ok: true as const, objects: compiled.objects } : { ok: false as const }),
                                depDigests: childDepDigests,
                                observedPrefabs: childObserved,
                                consumedCids: childTracked.consumedCids,
                                consumedNames: childTracked.consumedNames,
                            });
                        }
                        for (const [depUuid, depDigest] of childDepDigests.entries()) {
                            parentDepDigests?.set(depUuid, depDigest);
                        }
                        for (const [obsKey, obsFact] of childObserved.entries()) {
                            parentObserved?.set(obsKey, obsFact);
                        }
                        parentTracked?.mergeFrom(childTracked);
                    }
                } else {
                    const parsed = JSON.parse(text);
                    if (Array.isArray(parsed)) result = parsed;
                }
            } catch {
                result = undefined;
            } finally {
                active.delete(canonicalKey);
            }
        } else if (source && source.uuid !== asset.uuid && 'library' in source && typeof (source as any).library === 'string') {
            depend?.depend(source.uuid);
            const libJson = `${(source as any).library}.json`;
            if (existsSync(libJson)) {
                active.add(canonicalKey);
                try {
                    const text = readFileSync(libJson, 'utf8');
                    const digest = computeSourceDigest(text);
                    parentDepDigests?.set(source.uuid, digest);
                    parentObserved?.set(source.uuid, { key: source.uuid, state: `${source.uuid}:${digest}` });
                    const parsed = JSON.parse(text);
                    if (Array.isArray(parsed)) result = parsed;
                } catch {
                    result = undefined;
                } finally {
                    active.delete(canonicalKey);
                }
            }
        }
        if (result === undefined && source?.uuid !== asset.uuid && !cycles.has(canonicalKey)) {
            recordUnresolved(canonicalKey);
        }
        localCache.set(canonicalKey, result);
        return result;
    };
    loader.identify = key => {
        if (key.startsWith('asset://') || key.startsWith('db://')) {
            const uuid = resolveKeyToUuid(key);
            if (!uuid) recordUnresolved(key, 'missing');
            return uuid;
        }
        const found = sharedLookup.resolveUuid(key);
        return found.status === 'found' ? found.target.uuid : undefined;
    };
    loader.isLoading = key => {
        const canonicalKey = key.startsWith('asset://') || key.startsWith('db://') ? resolveKeyToUuid(key) : key;
        return canonicalKey ? active.has(canonicalKey) : false;
    };
    loader.hasCycle = key => {
        const canonicalKey = key.startsWith('asset://') || key.startsWith('db://') ? resolveKeyToUuid(key) : key;
        return canonicalKey ? cycles.has(canonicalKey) : false;
    };
    return loader;
}

export function withoutTsceneExtras(content: string | Buffer): string | Buffer {
    const text = typeof content === 'string' ? content : content.toString('utf8');
    if (!text.includes(`"${TEXT_EXTRAS_KEY}"`)) return content;
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        return content;
    }
    if (!Array.isArray(data)) return content;
    let changed = false;
    for (const object of data) {
        const extras = object && typeof object === 'object' ? (object as any).__editorExtras__ : undefined;
        if (extras && typeof extras === 'object' && TEXT_EXTRAS_KEY in extras) {
            delete extras[TEXT_EXTRAS_KEY];
            changed = true;
        }
    }
    if (!changed) return content;
    const out = JSON.stringify(data, null, 2) + (text.endsWith('\n') ? '\n' : '');
    return Buffer.isBuffer(content) ? Buffer.from(out, 'utf8') : out;
}
