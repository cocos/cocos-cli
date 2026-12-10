import { EXTRACTOR_VERSION, MAX_SNAPSHOT_RETRIES } from './constants';
import { clearModuleSummaryCache, extractLayerSMetadata } from './ast';
import {
    clearBuiltinCaches,
    loadBuiltinManifestSync,
    LoadedBuiltinManifest,
    prepareBuiltinManifest,
} from './builtin';
import { CLI_ROOT, EngineSelectionInput, ResolvedEngine, resolveEngineIdentity } from './identity';
import { applyProjectLayersOverlay, loadProjectLayers, ProjectLayersTable } from './layers';
import { isSubclassOf, resolveFieldOnClass, unwrapFieldClass } from './projection';
import { sha256, stableJson } from './stable-json';
import {
    ClassInfo,
    ClassSelector,
    CoverageReason,
    FieldLookupResult,
    FieldSelector,
    LookupResult,
    MetadataSnapshotInfo,
    ScriptDiagnostic,
    TriStateFieldClass,
    TriStateTypeCid,
    TriStateTypeName,
} from './types';

export interface MetadataOpenOptions {
    projectPath: string;
    enginePath?: string;
    toolRoot?: string;
    useCache?: boolean;
    runtimeOverlay?: Readonly<Record<string, ClassInfo>>;
    runtimeOverlayIncomplete?: boolean;
}

export class MetadataView {
    private readonly byCid = new Map<string, ClassInfo>();
    private readonly byName = new Map<string, ClassInfo[]>();
    private readonly byShort = new Map<string, ClassInfo[]>();
    private readonly classFactsHashCache = new Map<string, string>();
    private readonly nameLookupHashCache = new Map<string, string>();

    constructor(
        public readonly classes: Readonly<Record<string, ClassInfo>>,
        public readonly layers: ProjectLayersTable,
        public readonly diagnostics: readonly ScriptDiagnostic[],
        public readonly info: MetadataSnapshotInfo,
        private readonly resolverConfigHash: string,
    ) {
        for (const cls of Object.values(classes)) {
            this.byCid.set(cls.cid, cls);
            for (const alias of cls.cidAliases) {
                if (!this.byCid.has(alias)) this.byCid.set(alias, cls);
            }
            if (cls.name) {
                const list = this.byName.get(cls.name) ?? [];
                list.push(cls);
                this.byName.set(cls.name, list);
            }
            if (cls.short) {
                const list = this.byShort.get(cls.short) ?? [];
                list.push(cls);
                this.byShort.set(cls.short, list);
            }
        }
    }

    getClass(selector: ClassSelector): LookupResult<ClassInfo> {
        if ('cid' in selector) {
            const direct = this.byCid.get(selector.cid);
            if (direct) return { status: 'ok', value: direct };
            if (selector.cid.startsWith('cc.') && this.info.tier0Status !== 'ok') {
                return { status: 'unknown', reason: 'tier0-missing', detail: this.info.tier0Reason ?? 'Builtin engine manifest unavailable' };
            }
            if (this.info.rosterOpen) {
                return { status: 'unknown', reason: 'roster-open', detail: this.info.rosterOpenReasons[0] ?? 'Project roster is open' };
            }
            return { status: 'not-found' };
        }

        const list = 'name' in selector ? this.byName.get(selector.name) : this.byShort.get(selector.short);
        if (!list || list.length === 0) {
            if (this.info.tier0Status !== 'ok') {
                return { status: 'unknown', reason: 'tier0-missing', detail: this.info.tier0Reason ?? 'Builtin engine manifest unavailable' };
            }
            if (this.info.rosterOpen) {
                return { status: 'unknown', reason: 'roster-open', detail: this.info.rosterOpenReasons[0] ?? 'Project roster is open' };
            }
            return { status: 'not-found' };
        }
        if (list.length === 1) return { status: 'ok', value: list[0] };
        return { status: 'ambiguous', candidates: list };
    }

    getField(cid: string, selector: FieldSelector): FieldLookupResult {
        const found = this.getClass({ cid });
        if (found.status === 'unknown') return found;
        if (found.status !== 'ok') return { status: 'not-found' };

        const cls = found.value;
        if (cls.fieldCoverage === 'opaque') {
            return { status: 'unknown', reason: 'class-opaque', detail: cls.coverageReason ?? `${cid} has opaque serialization` };
        }
        if (cls.fieldCoverage === 'reference-only') {
            return { status: 'unknown', reason: 'class-reference-only', detail: cls.coverageReason ?? `${cid} is reference-only` };
        }

        const matches = resolveFieldOnClass(cls, selector);
        if (matches.length === 1) {
            return { status: 'ok', value: matches[0] };
        }
        if (matches.length > 1) {
            return { status: 'ambiguous', candidates: matches };
        }

        if (cls.fieldCoverage === 'partial') {
            return {
                status: 'unknown',
                reason: !this.info.semanticsMatched ? 'semantics-mismatch' : 'class-open',
                detail: cls.coverageReason ?? `${cid} has partial field coverage`,
            };
        }
        return { status: 'not-found' };
    }

    fieldClass(cid: string, fieldName: string): TriStateFieldClass {
        const res = this.getField(cid, { serialized: fieldName });
        if (res.status === 'unknown') {
            return { status: 'unknown', reason: res.reason, detail: res.detail };
        }
        if (res.status !== 'ok') {
            const byPublic = this.getField(cid, { public: fieldName });
            if (byPublic.status === 'unknown') {
                return { status: 'unknown', reason: byPublic.reason, detail: byPublic.detail };
            }
            if (byPublic.status !== 'ok') {
                return { status: 'none' };
            }
            return this.projectFieldTypeToClass(byPublic.value.field.type);
        }
        return this.projectFieldTypeToClass(res.value.field.type);
    }

    private projectFieldTypeToClass(type: ClassInfo['fields'][string]['type']): TriStateFieldClass {
        const unwrapped = unwrapFieldClass(type);
        if (unwrapped) {
            return { status: 'class', cid: unwrapped.cid, isArray: unwrapped.isArray };
        }
        if (type.kind === 'unknown' || (type.kind === 'array' && type.element.kind === 'unknown')) {
            const reasonText = type.kind === 'unknown' ? type.reason : (type.element as { reason: string }).reason;
            return { status: 'unknown', reason: 'field-unknown', detail: reasonText };
        }
        return { status: 'none' };
    }

    typeName(cid: string): TriStateTypeName {
        const found = this.getClass({ cid });
        if (found.status === 'ok') {
            return { status: 'ok', name: found.value.source ? found.value.name : found.value.short };
        }
        if (found.status === 'unknown') {
            return { status: 'unknown', reason: found.reason, detail: found.detail };
        }
        return { status: 'none' };
    }

    typeCid(name: string): TriStateTypeCid {
        const byShort = this.getClass({ short: name });
        if (byShort.status === 'ok') return { status: 'ok', cid: byShort.value.cid };
        if (byShort.status === 'ambiguous') return { status: 'ambiguous', candidates: byShort.candidates.map(c => c.cid) };

        const byName = this.getClass({ name });
        if (byName.status === 'ok') return { status: 'ok', cid: byName.value.cid };
        if (byName.status === 'ambiguous') return { status: 'ambiguous', candidates: byName.candidates.map(c => c.cid) };
        if (byName.status === 'unknown') return { status: 'unknown', reason: byName.reason, detail: byName.detail };
        return { status: 'none' };
    }

    isCompatible(candidateCid: string, expectedCid: string): boolean {
        return isSubclassOf(this.classes, candidateCid, expectedCid);
    }

    classFactsHash(cid: string): string {
        const cached = this.classFactsHashCache.get(cid);
        if (cached !== undefined) return cached;
        const cls = this.byCid.get(cid);
        const computed = sha256(stableJson({
            cls: cls ?? null,
            tier0Hash: this.info.tier0Hash,
            layersHash: this.layers.hash,
            resolverConfigHash: this.resolverConfigHash,
            extractorVersion: EXTRACTOR_VERSION,
        }));
        this.classFactsHashCache.set(cid, computed);
        return computed;
    }

    nameLookupHash(name: string): string {
        const cached = this.nameLookupHashCache.get(name);
        if (cached !== undefined) return cached;
        const res = this.typeCid(name);
        const computed = sha256(stableJson({
            name,
            result: res,
            rosterOpen: this.info.rosterOpen,
            tier0Hash: this.info.tier0Hash,
        }));
        this.nameLookupHashCache.set(name, computed);
        return computed;
    }

    allUserClassNames(): string[] {
        const names: string[] = [];
        for (const cls of Object.values(this.classes)) {
            if (cls.source && cls.name) names.push(cls.name);
        }
        return names.sort();
    }
}

export class MetadataProvider {
    static async prepare(input: EngineSelectionInput & { retryFailed?: boolean } = {}): Promise<LoadedBuiltinManifest> {
        return prepareBuiltinManifest(input, { retryFailed: input.retryFailed });
    }

    static open(options: MetadataOpenOptions): MetadataView {
        const toolRoot = options.toolRoot ?? CLI_ROOT;
        let resolved: ResolvedEngine | undefined;
        let tier0: LoadedBuiltinManifest | undefined;
        let tier0Reason: string | undefined;

        try {
            resolved = resolveEngineIdentity(
                { enginePath: options.enginePath, projectPath: options.projectPath, toolRoot },
                { hashArtifacts: false },
            );
            tier0 = loadBuiltinManifestSync(resolved);
            if (!tier0) {
                // Retry with full artifact hash in case Level 2 cache was written by prepare() with content digest.
                const hashed = resolveEngineIdentity(
                    { enginePath: options.enginePath, projectPath: options.projectPath, toolRoot },
                    { hashArtifacts: true },
                );
                resolved = hashed;
                tier0 = loadBuiltinManifestSync(hashed);
            }
            if (!tier0) {
                tier0Reason = `Builtin engine manifest missing for engine ${resolved.engineVersion}. Run "npm run build:component-manifest" or "cocos validate --strict".`;
            }
        } catch (error) {
            tier0Reason = error instanceof Error ? error.message : String(error);
        }

        const baseBuiltins: Record<string, ClassInfo> = tier0
            ? { ...tier0.manifest.classes }
            : Object.create(null);
        const semanticsMatched = tier0 ? tier0.semanticsMatched : true;

        const TRANSIENT_FS_RACE_CODES = new Set(['ENOENT', 'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'EPERM', 'ESTALE']);
        const isTransientFsRaceError = (error: unknown): boolean => {
            const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
            return typeof code === 'string' && TRANSIENT_FS_RACE_CODES.has(code);
        };

        const tier0Hash = tier0?.hash ?? '';
        let lastError: unknown;
        for (let attempt = 0; attempt <= MAX_SNAPSHOT_RETRIES; attempt++) {
            try {
                const layers = loadProjectLayers(options.projectPath);
                const builtinsWithLayers = applyProjectLayersOverlay(baseBuiltins, layers);
                const layerS = extractLayerSMetadata(options.projectPath, builtinsWithLayers, {
                    enginePath: resolved?.enginePath,
                    tier0Available: Boolean(tier0),
                    tier0Hash,
                    semanticsMatched,
                    useCache: options.useCache,
                });

                const merged: Record<string, ClassInfo> = { ...builtinsWithLayers, ...layerS.userClasses };
                if (options.runtimeOverlay) {
                    for (const [cid, cls] of Object.entries(options.runtimeOverlay)) {
                        const existing = merged[cid];
                        // Preserve statically-detected divergent fields so DEV Layer R never turns them into FIELD_UNKNOWN.
                        if (existing) {
                            const mergedFields = { ...cls.fields };
                            for (const [fieldName, fieldInfo] of Object.entries(existing.fields)) {
                                if (fieldInfo.serialization === 'divergent' && !mergedFields[fieldName]) {
                                    mergedFields[fieldName] = fieldInfo;
                                }
                            }
                            merged[cid] = { ...cls, fields: mergedFields };
                        } else {
                            merged[cid] = cls;
                        }
                    }
                }

                const pairedUserClasses = Object.entries(layerS.userClasses)
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .map(([cid, cls]) => [cid, cls.source?.hash ?? '']);
                const runtimeOverlayHash = options.runtimeOverlay
                    ? sha256(stableJson(options.runtimeOverlay))
                    : '';
                const snapshotId = sha256(stableJson({
                    tier0Hash,
                    layersHash: layers.hash,
                    resolverConfigHash: layerS.resolverConfigHash,
                    userClasses: pairedUserClasses,
                    runtimeOverlayHash,
                    runtimeOverlayIncomplete: Boolean(options.runtimeOverlayIncomplete),
                }));

                const info: MetadataSnapshotInfo = {
                    snapshotId,
                    tier0Status: tier0 ? 'ok' : 'incomplete',
                    tier0Hash,
                    ...(tier0Reason ? { tier0Reason } : {}),
                    semanticsMatched,
                    rosterOpen: layerS.rosterOpen && (!options.runtimeOverlay || Boolean(options.runtimeOverlayIncomplete)),
                    rosterOpenReasons: options.runtimeOverlay && !options.runtimeOverlayIncomplete ? [] : layerS.rosterOpenReasons,
                    layersHash: layers.hash,
                    extractorVersion: EXTRACTOR_VERSION,
                    userClassCount: Object.keys(layerS.userClasses).length,
                    builtinClassCount: Object.keys(builtinsWithLayers).length,
                };

                return new MetadataView(merged, layers, layerS.diagnostics, info, layerS.resolverConfigHash);
            } catch (error) {
                if (!isTransientFsRaceError(error)) {
                    throw error;
                }
                lastError = error;
            }
        }

        const layers = loadProjectLayers(options.projectPath);
        const builtinsWithLayers = applyProjectLayersOverlay(baseBuiltins, layers);
        const fallbackInfo: MetadataSnapshotInfo = {
            snapshotId: sha256(`fallback:${Date.now()}`),
            tier0Status: tier0 ? 'ok' : 'incomplete',
            tier0Hash: tier0?.hash ?? '',
            ...(tier0Reason ? { tier0Reason } : {}),
            semanticsMatched,
            rosterOpen: true,
            rosterOpenReasons: [`Snapshot read exceeded retries: ${lastError instanceof Error ? lastError.message : String(lastError)}`],
            layersHash: layers.hash,
            extractorVersion: EXTRACTOR_VERSION,
            userClassCount: 0,
            builtinClassCount: Object.keys(builtinsWithLayers).length,
        };
        return new MetadataView(builtinsWithLayers, layers, [], fallbackInfo, '');
    }

    static clearCaches(): void {
        clearModuleSummaryCache();
        clearBuiltinCaches();
    }
}

export function isRuntimeResolvableCoverageReason(reason: CoverageReason): boolean {
    return reason === 'field-unknown' || reason === 'class-open' || reason === 'roster-open';
}
