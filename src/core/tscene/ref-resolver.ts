import { AssetIndex, candidateMainUrls, normalizeAssetUuid, parseAssetAliasRef, slashSubAssetAlias } from './asset-index';
import { DiagnosticCode } from './codes';
import { JsonValue, jsonPointer } from './document/json';

export interface ResolvedTarget {
    uuid: string;
    pathUrl: string;
    mainUrl: string;
    type: string | null;
    aliasRef?: string;
    pendingImport?: true;
}

export type PathResolution =
    | { status: 'found'; target: ResolvedTarget }
    | { status: 'pending-import'; mainUrl: string; pathUrl: string }
    | { status: 'case-mismatch'; target: ResolvedTarget; actualPath: string }
    | { status: 'subasset-missing'; mainUrl: string; subPath: string; candidates: string[] }
    | { status: 'alias-conflict'; alias: string; urls: string[] }
    | { status: 'alias-invalid'; alias: string; reason: string }
    | { status: 'missing'; mainUrl: string | null; candidates: string[] }
    | { status: 'unknown'; mainUrl: string | null; reason: string };

export type UuidResolution =
    | { status: 'found'; target: ResolvedTarget }
    | { status: 'conflict'; urls: string[] }
    | { status: 'subasset-missing'; mainUrl: string; subPath: string; candidates: string[] }
    | { status: 'missing' }
    | { status: 'unknown'; reason: string };

export interface ReferenceLookup {
    resolvePath(rawPath: string): PathResolution;
    resolveUuid(rawUuid: string): UuidResolution;
}

export type ReferenceFix =
    | {
        kind: 'update-uuid';
        path: readonly (string | number)[];
        pointer: string;
        oldUuid: unknown;
        newUuid: string;
        pathUrl: string;
        expectedType: string | null;
    }
    | {
        kind: 'update-path';
        path: readonly (string | number)[];
        pointer: string;
        oldPath: string;
        newPath: string;
        uuid: string;
    }
    | {
        kind: 'fix-case' | 'canonical-path';
        path: readonly (string | number)[];
        pointer: string;
        oldPath: string;
        newPath: string;
        newUuid: string;
        hadUuid: boolean;
        uuidStale: boolean;
        expectedType: string | null;
    };

export interface ReferenceDiagnostic {
    code:
        | typeof DiagnosticCode.UUID_MISSING
        | typeof DiagnosticCode.UUID_CONFLICT
        | typeof DiagnosticCode.UUID_STALE
        | typeof DiagnosticCode.PATH_STALE
        | typeof DiagnosticCode.PATH_CASE_MISMATCH
        | typeof DiagnosticCode.SUBASSET_MISSING
        | typeof DiagnosticCode.UUID_UNPINNED
        | typeof DiagnosticCode.ASSET_REF_NONCANONICAL
        | typeof DiagnosticCode.PENDING_IMPORT
        | typeof DiagnosticCode.ASSET_ALIAS_CONFLICT
        | typeof DiagnosticCode.ASSET_ALIAS_INVALID
        | typeof DiagnosticCode.ASSET_REF_CONFLICT
        | typeof DiagnosticCode.REFERENCE_UNDETERMINED;
    severity: 'error' | 'warning';
    message: string;
    path: (string | number)[];
    pointer: string;
    candidates?: string[];
    fix?: ReferenceFix;
    resolvedTarget?: ResolvedTarget;
}

export interface ResolveReferencesResult<T = JsonValue> {
    json: T;
    diagnostics: ReferenceDiagnostic[];
    deps: {
        urls: string[];
        uuids: string[];
        unresolvedAliases?: string[];
    };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function inferMainAssetUrl(rawPath: string): string | null {
    if (typeof rawPath !== 'string' || !rawPath.startsWith('db://')) return null;
    const candidates = candidateMainUrls(rawPath);
    if (!candidates.length) return null;
    for (let i = 1; i < candidates.length; i++) {
        const mainUrl = candidates[i].mainUrl;
        const lastSlash = mainUrl.lastIndexOf('/');
        const base = lastSlash === -1 ? mainUrl : mainUrl.slice(lastSlash + 1);
        if (base.includes('.')) return mainUrl;
    }
    return candidates[0].mainUrl;
}

export function isAssetReferenceObject(value: unknown): value is Record<string, unknown> {
    if (!isObject(value)) return false;
    if ('__id__' in value) return false;
    return '__path__' in value || '__uuid__' in value;
}

type FixWithoutLocation<F> = F extends ReferenceFix ? Omit<F, 'path' | 'pointer'> : never;

export interface ReferenceIssue {
    code: ReferenceDiagnostic['code'];
    severity: 'error' | 'warning';
    message: string;
    candidates?: string[];
    fix?: FixWithoutLocation<ReferenceFix>;
}

export type ReferenceDecision =
    | { kind: 'resolved'; target: ResolvedTarget; mainUrl: string | null; issue?: ReferenceIssue; pathFromUuid?: true }
    | { kind: 'pending'; mainUrl: string; pathUrl: string; issue: ReferenceIssue }
    | { kind: 'unresolved'; mainUrl: string | null; issue: ReferenceIssue };

function checkPairedUuid(
    rawPath: string,
    rawUuid: unknown,
    target: ResolvedTarget,
    lookup: ReferenceLookup,
): { status: 'match' } | { status: 'stale' } | { status: 'conflict'; issue: ReferenceIssue } {
    if (typeof rawUuid !== 'string' || !rawUuid) return { status: 'stale' };
    const normRaw = normalizeAssetUuid(rawUuid);
    const normTarget = normalizeAssetUuid(target.uuid);
    if (normRaw !== null && normTarget !== null && normRaw.toLowerCase() === normTarget.toLowerCase()) {
        const uuidRes = lookup.resolveUuid(rawUuid);
        if (uuidRes.status === 'conflict') {
            return {
                status: 'conflict',
                issue: {
                    code: DiagnosticCode.UUID_CONFLICT,
                    severity: 'error',
                    message: `UUID ${rawUuid} is claimed by ${uuidRes.urls.join(', ')}`,
                },
            };
        }
        return { status: 'match' };
    }
    if (normRaw !== null) {
        const uuidRes = lookup.resolveUuid(rawUuid);
        if (uuidRes.status === 'conflict') {
            return {
                status: 'conflict',
                issue: {
                    code: DiagnosticCode.UUID_CONFLICT,
                    severity: 'error',
                    message: `UUID ${rawUuid} is claimed by ${uuidRes.urls.join(', ')}`,
                },
            };
        }
        if (uuidRes.status === 'found') {
            const resolvedNorm = normalizeAssetUuid(uuidRes.target.uuid);
            if (resolvedNorm !== null && normTarget !== null && resolvedNorm.toLowerCase() === normTarget.toLowerCase()) {
                return { status: 'match' };
            }
            return {
                status: 'conflict',
                issue: {
                    code: DiagnosticCode.ASSET_REF_CONFLICT,
                    severity: 'error',
                    message: `Asset reference conflict: "${rawPath}" (${target.pathUrl}) and __uuid__ ${JSON.stringify(rawUuid)} (${uuidRes.target.pathUrl}) name two distinct live assets`,
                    candidates: [target.pathUrl, uuidRes.target.pathUrl],
                },
            };
        }
    }
    return { status: 'stale' };
}

export interface DecidePathReferenceOptions {
    preferProjectAlias?: boolean;
    allowBareInternalPath?: boolean;
    requirePinnedUuidForAlias?: boolean;
}

export interface ResolveReferencesOptions extends DecidePathReferenceOptions {
    preserveUnresolvedLegacyUuid?: boolean;
}

export function decidePathReference(
    ref: Record<string, unknown>,
    lookup: ReferenceLookup,
    options: DecidePathReferenceOptions = {},
): ReferenceDecision {
    const hasUuid = '__uuid__' in ref && ref.__uuid__ !== undefined;
    const rawPath = ref.__path__;
    const rawUuid = ref.__uuid__;
    const uuidFallback = (mainUrl: string | null, why: string): ReferenceDecision | undefined => {
        if (!hasUuid || typeof rawUuid !== 'string' || !rawUuid) return undefined;
        const uuidRes = lookup.resolveUuid(rawUuid);
        if (uuidRes.status === 'found') {
            const target = uuidRes.target;
            return {
                kind: 'resolved',
                target,
                mainUrl,
                pathFromUuid: true,
                issue: {
                    code: DiagnosticCode.PATH_STALE,
                    severity: 'warning',
                    message: `__path__ ${why}; falling back to __uuid__ ${target.uuid} (${target.pathUrl})`,
                    candidates: [target.pathUrl],
                    fix: { kind: 'update-path', oldPath: String(rawPath), newPath: target.pathUrl, uuid: target.uuid },
                },
            };
        }
        if (uuidRes.status === 'conflict') {
            return {
                kind: 'unresolved',
                mainUrl,
                issue: {
                    code: DiagnosticCode.UUID_CONFLICT,
                    severity: 'error',
                    message: `UUID ${rawUuid} is claimed by ${uuidRes.urls.join(', ')}`,
                },
            };
        }
        return undefined;
    };

    if (typeof rawPath !== 'string' || rawPath.length === 0) {
        return uuidFallback(null, `${JSON.stringify(rawPath)} is invalid`)
            ?? {
                kind: 'unresolved',
                mainUrl: null,
                issue: {
                    code: DiagnosticCode.UUID_MISSING,
                    severity: 'error',
                    message: `${JSON.stringify(rawPath)} is not a valid asset reference`,
                },
            };
    }

    const isAlias = rawPath.startsWith('asset://');
    const pathRes = lookup.resolvePath(rawPath);

    if (pathRes.status === 'pending-import') {
        return {
            kind: 'pending',
            mainUrl: pathRes.mainUrl,
            pathUrl: pathRes.pathUrl,
            issue: {
                code: DiagnosticCode.PENDING_IMPORT,
                severity: 'warning',
                message: `Pending import: "${rawPath}" exists on disk without a .meta file`,
            },
        };
    }

    if (pathRes.status === 'alias-conflict') {
        return {
            kind: 'unresolved',
            mainUrl: null,
            issue: {
                code: DiagnosticCode.ASSET_ALIAS_CONFLICT,
                severity: 'error',
                message: `Asset alias "${pathRes.alias}" is claimed by multiple assets: ${pathRes.urls.join(', ')}`,
                candidates: pathRes.urls,
            },
        };
    }

    if (pathRes.status === 'alias-invalid') {
        return {
            kind: 'unresolved',
            mainUrl: null,
            issue: {
                code: DiagnosticCode.ASSET_ALIAS_INVALID,
                severity: 'error',
                message: `Invalid asset alias "${pathRes.alias}": ${pathRes.reason}`,
            },
        };
    }

    const mainUrl = pathRes.status === 'found' || pathRes.status === 'case-mismatch'
        ? pathRes.target.mainUrl
        : pathRes.status === 'subasset-missing'
            ? pathRes.mainUrl
            : pathRes.mainUrl ?? inferMainAssetUrl(rawPath);

    if (pathRes.status === 'found') {
        const target = pathRes.target;
        if (isAlias) {
            const uuidRes = lookup.resolveUuid(target.uuid);
            if (uuidRes.status === 'conflict') {
                return {
                    kind: 'unresolved',
                    mainUrl,
                    issue: {
                        code: DiagnosticCode.UUID_CONFLICT,
                        severity: 'error',
                        message: `UUID ${target.uuid} is claimed by ${uuidRes.urls.join(', ')}`,
                    },
                };
            }
            if (hasUuid) {
                const paired = checkPairedUuid(rawPath, rawUuid, target, lookup);
                if (paired.status === 'conflict') {
                    return { kind: 'unresolved', mainUrl, issue: paired.issue };
                }
                if (paired.status === 'stale') {
                    if (options.requirePinnedUuidForAlias) {
                        return {
                            kind: 'resolved',
                            target,
                            mainUrl,
                            issue: {
                                code: DiagnosticCode.ASSET_REF_NONCANONICAL,
                                severity: 'warning',
                                message: `JSON asset reference "${rawPath}" uses alias syntax and its __uuid__ ${JSON.stringify(rawUuid)} is stale; write "${target.pathUrl}" (${target.uuid})`,
                                candidates: [target.pathUrl],
                                fix: {
                                    kind: 'canonical-path',
                                    oldPath: rawPath,
                                    newPath: target.pathUrl,
                                    newUuid: target.uuid,
                                    hadUuid: true,
                                    uuidStale: true,
                                    expectedType: target.type,
                                },
                            },
                        };
                    }
                    return {
                        kind: 'resolved',
                        target,
                        mainUrl,
                        issue: {
                            code: DiagnosticCode.UUID_STALE,
                            severity: 'warning',
                            message: `__uuid__ ${JSON.stringify(rawUuid)} is stale and disagrees with __path__ "${rawPath}" (${target.uuid})`,
                            candidates: [target.uuid],
                            fix: {
                                kind: 'update-uuid',
                                oldUuid: rawUuid,
                                newUuid: target.uuid,
                                pathUrl: target.pathUrl,
                                expectedType: target.type,
                            },
                        },
                    };
                }
                if (options.requirePinnedUuidForAlias) {
                    return {
                        kind: 'resolved',
                        target,
                        mainUrl,
                        issue: {
                            code: DiagnosticCode.ASSET_REF_NONCANONICAL,
                            severity: 'warning',
                            message: `JSON asset reference "${rawPath}" uses alias syntax; write "${target.pathUrl}" (${target.uuid})`,
                            candidates: [target.pathUrl],
                            fix: {
                                kind: 'canonical-path',
                                oldPath: rawPath,
                                newPath: target.pathUrl,
                                newUuid: target.uuid,
                                hadUuid: true,
                                uuidStale: false,
                                expectedType: target.type,
                            },
                        },
                    };
                }
                return { kind: 'resolved', target, mainUrl };
            }
            if (options.requirePinnedUuidForAlias) {
                return {
                    kind: 'resolved',
                    target,
                    mainUrl,
                    issue: {
                        code: DiagnosticCode.UUID_UNPINNED,
                        severity: 'warning',
                        message: `JSON asset reference "${rawPath}" is not pinned to a UUID; write "${target.pathUrl}" with __uuid__ "${target.uuid}"`,
                        candidates: [target.pathUrl],
                        fix: {
                            kind: 'canonical-path',
                            oldPath: rawPath,
                            newPath: target.pathUrl,
                            newUuid: target.uuid,
                            hadUuid: false,
                            uuidStale: false,
                            expectedType: target.type,
                        },
                    },
                };
            }
            return { kind: 'resolved', target, mainUrl };
        }

        if (hasUuid) {
            const paired = checkPairedUuid(rawPath, rawUuid, target, lookup);
            if (paired.status === 'conflict') {
                return { kind: 'unresolved', mainUrl, issue: paired.issue };
            }
            const canonical = slashSubAssetAlias(rawPath, target);
            if (canonical) {
                const uuidStale = paired.status === 'stale';
                return {
                    kind: 'resolved',
                    target,
                    mainUrl,
                    issue: {
                        code: DiagnosticCode.ASSET_REF_NONCANONICAL,
                        severity: 'warning',
                        message: `Asset reference "${rawPath}" uses slash sub-asset syntax; write "${canonical}" (${target.uuid})${uuidStale ? `; its __uuid__ ${JSON.stringify(rawUuid)} names no live asset` : ''}`,
                        candidates: [canonical],
                        fix: {
                            kind: 'canonical-path',
                            oldPath: rawPath,
                            newPath: canonical,
                            newUuid: target.uuid,
                            hadUuid: true,
                            uuidStale,
                            expectedType: target.type,
                        },
                    },
                };
            }
            if (paired.status === 'match') {
                if (options.preferProjectAlias && target.mainUrl.startsWith('db://assets/')) {
                    const suggested = target.aliasRef ?? target.pathUrl;
                    return {
                        kind: 'resolved',
                        target,
                        mainUrl,
                        issue: {
                            code: DiagnosticCode.ASSET_REF_NONCANONICAL,
                            severity: 'warning',
                            message: `Project asset reference "${rawPath}" uses db://#uuid form; migrate to active alias${target.aliasRef ? ` "${target.aliasRef}"` : ''} (validate --fix rewrites it)`,
                            candidates: [suggested],
                            fix: {
                                kind: 'canonical-path',
                                oldPath: rawPath,
                                newPath: target.pathUrl,
                                newUuid: target.uuid,
                                hadUuid: true,
                                uuidStale: false,
                                expectedType: target.type,
                            },
                        },
                    };
                }
                return { kind: 'resolved', target, mainUrl };
            }
            return {
                kind: 'resolved',
                target,
                mainUrl,
                issue: {
                    code: DiagnosticCode.UUID_STALE,
                    severity: 'warning',
                    message: `__uuid__ ${JSON.stringify(rawUuid)} is stale and disagrees with __path__ "${rawPath}" (${target.uuid})`,
                    candidates: [target.uuid],
                    fix: {
                        kind: 'update-uuid',
                        oldUuid: rawUuid,
                        newUuid: target.uuid,
                        pathUrl: target.pathUrl,
                        expectedType: target.type,
                    },
                },
            };
        }

        const canonical = slashSubAssetAlias(rawPath, target);
        if (canonical) {
            return {
                kind: 'resolved',
                target,
                mainUrl,
                issue: {
                    code: DiagnosticCode.ASSET_REF_NONCANONICAL,
                    severity: 'warning',
                    message: `Asset reference "${rawPath}" uses slash sub-asset syntax; write "${canonical}" (${target.uuid})`,
                    candidates: [canonical],
                    fix: {
                        kind: 'canonical-path',
                        oldPath: rawPath,
                        newPath: canonical,
                        newUuid: target.uuid,
                        hadUuid: false,
                        uuidStale: false,
                        expectedType: target.type,
                    },
                },
            };
        }

        if (options.allowBareInternalPath && target.mainUrl.startsWith('db://internal/')) {
            const uuidRes = lookup.resolveUuid(target.uuid);
            if (uuidRes.status === 'conflict') {
                return {
                    kind: 'unresolved',
                    mainUrl,
                    issue: {
                        code: DiagnosticCode.UUID_CONFLICT,
                        severity: 'error',
                        message: `UUID ${target.uuid} is claimed by multiple assets`,
                        candidates: uuidRes.urls,
                    },
                };
            }
            return { kind: 'resolved', target, mainUrl };
        }

        const projectPath = options.preferProjectAlias && target.mainUrl.startsWith('db://assets/');
        return {
            kind: 'resolved',
            target,
            mainUrl,
            issue: {
                code: DiagnosticCode.UUID_UNPINNED,
                severity: 'warning',
                message: projectPath && !target.aliasRef
                    ? `Asset reference "${rawPath}" is unpinned. Run cocos validate --fix to register an alias and rewrite the reference.`
                    : `Asset reference "${rawPath}" is not anchored to an active alias or UUID (${target.uuid})`,
                candidates: target.aliasRef ? [target.aliasRef] : projectPath ? undefined : [target.uuid],
                fix: {
                    kind: 'update-uuid',
                    oldUuid: undefined,
                    newUuid: target.uuid,
                    pathUrl: target.pathUrl,
                    expectedType: target.type,
                },
            },
        };
    }

    if (pathRes.status === 'case-mismatch') {
        const target = pathRes.target;
        if (hasUuid) {
            const paired = checkPairedUuid(rawPath, rawUuid, target, lookup);
            if (paired.status === 'conflict') {
                return { kind: 'unresolved', mainUrl, issue: paired.issue };
            }
            const uuidStale = paired.status === 'stale';
            return {
                kind: 'resolved',
                target,
                mainUrl,
                issue: {
                    code: DiagnosticCode.PATH_CASE_MISMATCH,
                    severity: 'error',
                    message: `Path "${rawPath}" does not match disk case "${pathRes.actualPath}"`,
                    candidates: [pathRes.actualPath],
                    fix: {
                        kind: 'fix-case',
                        oldPath: rawPath,
                        newPath: pathRes.actualPath,
                        newUuid: target.uuid,
                        hadUuid: true,
                        uuidStale,
                        expectedType: target.type,
                    },
                },
            };
        }
        return {
            kind: 'resolved',
            target,
            mainUrl,
            issue: {
                code: DiagnosticCode.PATH_CASE_MISMATCH,
                severity: 'error',
                message: `Path "${rawPath}" does not match disk case "${pathRes.actualPath}"`,
                candidates: [pathRes.actualPath],
                fix: {
                    kind: 'fix-case',
                    oldPath: rawPath,
                    newPath: pathRes.actualPath,
                    newUuid: target.uuid,
                    hadUuid: false,
                    uuidStale: false,
                    expectedType: target.type,
                },
            },
        };
    }

    if (pathRes.status === 'subasset-missing') {
        return {
            kind: 'unresolved',
            mainUrl,
            issue: {
                code: DiagnosticCode.SUBASSET_MISSING,
                severity: 'error',
                message: `Sub-asset "${pathRes.subPath}" does not exist on ${pathRes.mainUrl}`,
                candidates: pathRes.candidates,
            },
        };
    }

    if (!isAlias) {
        const fallback = uuidFallback(mainUrl, `"${rawPath}" could not be resolved`);
        if (fallback) return fallback;
    }

    return pathRes.status === 'unknown'
        ? {
            kind: 'unresolved',
            mainUrl,
            issue: {
                code: DiagnosticCode.REFERENCE_UNDETERMINED,
                severity: 'warning',
                message: `Cannot determine whether ${rawPath} exists: ${pathRes.reason}`,
            },
        }
        : {
            kind: 'unresolved',
            mainUrl,
            issue: {
                code: DiagnosticCode.UUID_MISSING,
                severity: 'error',
                message: isAlias ? `No asset has alias "${rawPath}"` : `No asset exists at path "${rawPath}"`,
                candidates: pathRes.candidates,
            },
        };
}

export function resolveAssetReferences<T = JsonValue>(
    input: T,
    lookup: ReferenceLookup,
    options: ResolveReferencesOptions = {},
): ResolveReferencesResult<T> {
    const diagnostics: ReferenceDiagnostic[] = [];
    const urlDeps = new Set<string>();
    const uuidDeps = new Set<string>();
    const unresolvedAliases = new Set<string>();
    const pathStack: (string | number)[] = [];

    const emit = (issue: ReferenceIssue, resolvedTarget?: ResolvedTarget) => {
        const path = [...pathStack];
        const pointer = jsonPointer(path);
        diagnostics.push({
            code: issue.code,
            severity: issue.severity,
            message: issue.message,
            path,
            pointer,
            ...(issue.candidates?.length ? { candidates: issue.candidates } : {}),
            ...(issue.fix ? { fix: { ...issue.fix, path, pointer } as ReferenceFix } : {}),
            ...(resolvedTarget && issue.fix ? { resolvedTarget } : {}),
        });
    };

    const buildNormalizedRef = (
        original: Record<string, unknown>,
        target: ResolvedTarget,
        keepOriginalUuidText = false,
    ): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(original)) {
            if (k === '__path__') continue;
            out[k] = v;
        }
        out.__uuid__ = keepOriginalUuidText && typeof original.__uuid__ === 'string' ? original.__uuid__ : target.uuid;
        if ((typeof out.__expectedType__ !== 'string' || !out.__expectedType__) && target.type) {
            out.__expectedType__ = target.type;
        }
        uuidDeps.add(target.uuid);
        return out;
    };

    const resolveReferenceNode = (ref: Record<string, unknown>): Record<string, unknown> | null => {
        if ('__path__' in ref && ref.__path__ !== undefined) {
            const decision = decidePathReference(ref, lookup, {
                preferProjectAlias: options.preferProjectAlias,
                allowBareInternalPath: options.allowBareInternalPath,
                requirePinnedUuidForAlias: options.requirePinnedUuidForAlias,
            });
            if (decision.mainUrl) urlDeps.add(decision.mainUrl);
            if (decision.kind === 'unresolved' && typeof ref.__path__ === 'string' && ref.__path__.startsWith('asset://')) {
                const parsed = parseAssetAliasRef(ref.__path__);
                if (parsed?.valid) unresolvedAliases.add(parsed.alias);
            }
            if (decision.issue) emit(decision.issue, decision.kind === 'resolved' ? decision.target : undefined);
            if (decision.kind === 'unresolved') return null;
            if (decision.kind === 'pending') {
                const kept: Record<string, unknown> = { ...ref };
                delete kept.__uuid__;
                return kept;
            }
            return buildNormalizedRef(ref, decision.target);
        }

        const rawUuid = ref.__uuid__;
        if (options.preserveUnresolvedLegacyUuid) {
            if (typeof rawUuid === 'string' && rawUuid.length > 0) {
                const resolved = lookup.resolveUuid(rawUuid);
                if (resolved.status === 'found' && resolved.target.uuid !== rawUuid) {
                    return buildNormalizedRef(ref, resolved.target, false);
                }
                uuidDeps.add(rawUuid);
            }
            return { ...ref };
        }
        if (typeof rawUuid !== 'string' || normalizeAssetUuid(rawUuid) === null) {
            emit({ code: DiagnosticCode.UUID_MISSING, severity: 'error', message: `${JSON.stringify(rawUuid)} is not an asset UUID` });
            return null;
        }
        const uuidRes = lookup.resolveUuid(rawUuid);
        if (uuidRes.status === 'found') {
            return buildNormalizedRef(ref, uuidRes.target, false);
        }
        if (uuidRes.status === 'subasset-missing') {
            emit({
                code: DiagnosticCode.SUBASSET_MISSING,
                severity: 'error',
                message: `Sub-asset "${uuidRes.subPath}" does not exist on ${uuidRes.mainUrl}`,
                candidates: uuidRes.candidates,
            });
        } else if (uuidRes.status === 'conflict') {
            emit({
                code: DiagnosticCode.UUID_CONFLICT,
                severity: 'error',
                message: `UUID ${rawUuid} is claimed by ${uuidRes.urls.join(', ')}`,
            });
        } else if (uuidRes.status === 'unknown') {
            emit({
                code: DiagnosticCode.REFERENCE_UNDETERMINED,
                severity: 'warning',
                message: `Cannot determine whether ${rawUuid} exists: ${uuidRes.reason}`,
            });
        } else {
            emit({ code: DiagnosticCode.UUID_MISSING, severity: 'error', message: `No asset has UUID ${rawUuid}` });
        }
        return null;
    };

    const visit = (value: unknown): unknown => {
        if (Array.isArray(value)) {
            const out = new Array(value.length);
            for (let i = 0; i < value.length; i++) {
                pathStack.push(i);
                out[i] = visit(value[i]);
                pathStack.pop();
            }
            return out;
        }
        if (!isObject(value)) return value;
        if (isAssetReferenceObject(value)) return resolveReferenceNode(value);
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value)) {
            pathStack.push(key);
            out[key] = visit(value[key]);
            pathStack.pop();
        }
        return out;
    };

    const json = visit(input) as T;
    return {
        json,
        diagnostics,
        deps: {
            urls: [...urlDeps],
            uuids: [...uuidDeps],
            ...(unresolvedAliases.size ? { unresolvedAliases: [...unresolvedAliases] } : {}),
        },
    };
}

export function createAssetIndexLookup(assets: AssetIndex): ReferenceLookup {
    return {
        resolvePath(rawPath: string): PathResolution {
            if (typeof rawPath === 'string' && rawPath.startsWith('asset://')) {
                const res = assets.lookupAlias(rawPath);
                switch (res.status) {
                    case 'found':
                        return {
                            status: 'found',
                            target: {
                                uuid: res.entry.uuid,
                                pathUrl: res.entry.pathUrl,
                                mainUrl: res.entry.mainUrl ?? res.entry.url,
                                type: res.entry.type,
                                aliasRef: res.canonicalRef,
                            },
                        };
                    case 'conflict':
                        return { status: 'alias-conflict', alias: res.alias, urls: res.entries.map(e => e.url) };
                    case 'invalid-alias':
                        return { status: 'alias-invalid', alias: res.alias, reason: res.reason };
                    case 'subasset-missing':
                        return {
                            status: 'subasset-missing',
                            mainUrl: res.mainEntry.pathUrl,
                            subPath: res.subPath,
                            candidates: res.candidates,
                        };
                    case 'unknown':
                        return { status: 'unknown', mainUrl: null, reason: res.reason };
                    case 'missing':
                        return { status: 'missing', mainUrl: null, candidates: res.candidates };
                }
            }
            const res = assets.lookupPath(rawPath);
            switch (res.status) {
                case 'found': {
                    const aliasRef = assets.canonicalAliasFor(res.entry);
                    return {
                        status: 'found',
                        target: {
                            uuid: res.entry.uuid,
                            pathUrl: res.entry.pathUrl,
                            mainUrl: res.entry.mainUrl ?? res.entry.url,
                            type: res.entry.type,
                            ...(aliasRef ? { aliasRef } : {}),
                        },
                    };
                }
                case 'pending-import':
                    return { status: 'pending-import', mainUrl: res.mainUrl, pathUrl: res.pathUrl };
                case 'case-mismatch':
                    return {
                        status: 'case-mismatch',
                        actualPath: res.actualPath,
                        target: {
                            uuid: res.entry.uuid,
                            pathUrl: res.entry.pathUrl,
                            mainUrl: res.entry.mainUrl ?? res.entry.url,
                            type: res.entry.type,
                        },
                    };
                case 'subasset-missing':
                    return {
                        status: 'subasset-missing',
                        mainUrl: res.mainEntry.pathUrl,
                        subPath: res.subPath,
                        candidates: res.candidates,
                    };
                case 'unknown':
                    return { status: 'unknown', mainUrl: inferMainAssetUrl(rawPath), reason: res.reason };
                case 'missing':
                    return { status: 'missing', mainUrl: inferMainAssetUrl(rawPath), candidates: res.candidates };
            }
        },
        resolveUuid(rawUuid: string): UuidResolution {
            const res = assets.lookup(rawUuid);
            switch (res.status) {
                case 'found': {
                    const aliasRef = assets.canonicalAliasFor(res.entry);
                    return {
                        status: 'found',
                        target: {
                            uuid: res.entry.uuid,
                            pathUrl: res.entry.pathUrl,
                            mainUrl: res.entry.mainUrl ?? res.entry.url,
                            type: res.entry.type,
                            ...(aliasRef ? { aliasRef } : {}),
                        },
                    };
                }
                case 'conflict':
                    return { status: 'conflict', urls: res.entries.map(e => e.url) };
                case 'subasset-missing':
                    return {
                        status: 'subasset-missing',
                        mainUrl: res.mainEntry.pathUrl,
                        subPath: res.subPath,
                        candidates: res.candidates,
                    };
                case 'unknown':
                    return { status: 'unknown', reason: res.reason };
                case 'missing':
                    return { status: 'missing' };
            }
        },
    };
}
