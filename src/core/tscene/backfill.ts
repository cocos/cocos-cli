import { AssetIndex, normalizeAssetUuid } from './asset-index';
import { assetOccurrences } from './asset-paths';
import { DiagnosticCode } from './codes';
import type { JsonObject } from './common';
import type { DecodeDiagnostic } from './decode';
import { TEXT_EXTRAS_KEY } from './format-registry';
import {
    createAssetIndexLookup,
    decidePathReference,
    isAssetReferenceObject,
    ReferenceIssue,
    ReferenceLookup,
    ResolvedTarget,
} from './ref-resolver';

export interface BackfillOptions {
    mode: 'author-json' | 'compile';
    offsetSource?: string;
}

export interface BackfillResult {
    ok: boolean;
    diagnostics: DecodeDiagnostic[];
    unresolvedPaths: string[];
    pendingPaths: string[];
    message?: string;
}

function toReferenceLookup(input: ReferenceLookup | { assets: AssetIndex }): ReferenceLookup {
    return 'resolvePath' in input ? input : createAssetIndexLookup(input.assets);
}

function applyUuid(obj: Record<string, unknown>, target: ResolvedTarget, path: unknown): void {
    const expectedType = typeof obj.__expectedType__ === 'string' && obj.__expectedType__.length > 0
        ? obj.__expectedType__
        : target.type ?? undefined;
    const rest: [string, unknown][] = [];
    for (const [k, v] of Object.entries(obj)) {
        if (k !== '__uuid__' && k !== '__path__' && k !== '__expectedType__') rest.push([k, v]);
        delete obj[k];
    }
    obj.__uuid__ = target.uuid;
    if (path !== undefined) obj.__path__ = path;
    if (expectedType !== undefined) obj.__expectedType__ = expectedType;
    for (const [k, v] of rest) obj[k] = v;
}

export function backfillAssetUuids(
    objects: JsonObject[],
    lookupOrAssets: ReferenceLookup | { assets: AssetIndex },
    options: BackfillOptions,
): BackfillResult {
    const authoring = options.mode === 'author-json';
    const lookup = toReferenceLookup(lookupOrAssets);
    const diagnostics: DecodeDiagnostic[] = [];
    const unresolvedSet = new Set<string>();
    const pendingSet = new Set<string>();
    const emitted = new Set<string>();

    let offsetsByPath: Map<string, number> | undefined;
    const offsetOf = (rawPath: string): number | null => {
        if (!options.offsetSource) return null;
        if (!offsetsByPath) {
            offsetsByPath = new Map<string, number>();
            for (const occ of assetOccurrences(options.offsetSource) ?? []) {
                if (!offsetsByPath.has(occ.path)) offsetsByPath.set(occ.path, occ.range.start);
            }
        }
        return offsetsByPath.get(rawPath) ?? null;
    };

    const report = (rawPath: string, issue: Pick<ReferenceIssue, 'code' | 'severity' | 'message' | 'candidates'>) => {
        if (!authoring || emitted.has(`${issue.code}:${rawPath}`)) return;
        emitted.add(`${issue.code}:${rawPath}`);
        diagnostics.push({
            code: issue.code,
            severity: issue.severity,
            message: issue.message,
            offset: offsetOf(rawPath),
            ...(issue.candidates?.length ? { candidates: issue.candidates } : {}),
        });
    };

    const visit = (value: unknown, parentKey?: string): void => {
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        if (typeof value !== 'object' || value === null) return;
        const obj = value as Record<string, unknown>;
        if (parentKey === '__editorExtras__') {
            for (const [k, v] of Object.entries(obj)) if (k !== TEXT_EXTRAS_KEY) visit(v, k);
            return;
        }
        if (!isAssetReferenceObject(obj)) {
            for (const [k, v] of Object.entries(obj)) visit(v, k);
            return;
        }
        if (typeof obj.__path__ !== 'string' || !obj.__path__) return;
        const rawPath = obj.__path__;
        const decision = decidePathReference(obj, lookup);
        if (decision.kind === 'unresolved' || decision.issue?.severity === 'error') {
            if (authoring) unresolvedSet.add(rawPath);
            if (decision.issue) report(rawPath, decision.issue);
            return;
        }
        if (decision.kind === 'pending') {
            if (authoring) {
                pendingSet.add(rawPath);
                report(rawPath, {
                    code: DiagnosticCode.PENDING_IMPORT,
                    severity: 'warning',
                    message: `Pending import: "${rawPath}" has no .meta UUID yet; import assets before converting to JSON`,
                });
            }
            return;
        }
        const { target } = decision;
        if (decision.issue && decision.issue.code !== DiagnosticCode.UUID_UNPINNED) report(rawPath, decision.issue);
        const pinned = typeof obj.__uuid__ === 'string' && normalizeAssetUuid(obj.__uuid__) === normalizeAssetUuid(target.uuid);
        const rewriteAliasToUrl = authoring && rawPath.startsWith('asset://');
        if (pinned && !rewriteAliasToUrl && !decision.pathFromUuid && decision.issue?.code !== DiagnosticCode.ASSET_REF_NONCANONICAL) {
            if ((typeof obj.__expectedType__ !== 'string' || !obj.__expectedType__) && target.type) {
                obj.__expectedType__ = target.type;
            }
            return;
        }
        applyUuid(
            obj,
            target,
            rewriteAliasToUrl || decision.pathFromUuid || decision.issue?.code === DiagnosticCode.ASSET_REF_NONCANONICAL
                ? target.pathUrl
                : rawPath,
        );
    };

    visit(objects);

    const unresolvedPaths = [...unresolvedSet];
    const pendingPaths = [...pendingSet];
    const firstError = diagnostics.find(d => d.severity === 'error');
    const message = unresolvedPaths.length
        ? firstError
            ? `Cannot resolve asset reference to a persistent UUID: ${firstError.message}`
            : `Cannot resolve asset references (${unresolvedPaths.join(', ')}) to persistent UUIDs`
        : pendingPaths.length
            ? `JSON output cannot reference unimported assets without .meta (${pendingPaths.join(', ')})`
            : undefined;
    return {
        ok: !unresolvedPaths.length && !pendingPaths.length,
        diagnostics,
        unresolvedPaths,
        pendingPaths,
        ...(message ? { message } : {}),
    };
}
