import { existsSync } from 'node:fs';
import path, { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assetManager from '../assets/manager/asset';
import { reconcileStaleTsceneAssets } from '../assets/manager/asset-db';
import {
    type ConsumedFacts,
    resolveLiveProjectPaths,
    setLiveRuntimeMetadataOverlay,
} from '../assets/asset-handler/assets/scene/tscene';
import {
    loadProjectLayers,
    MetadataProvider,
    runIsolatedRuntimeExtraction,
    type RuntimeCompilationContext,
} from '../metadata';
import scripting from '../scripting';
import { assertCompatibleBuildAsset, isCompatibleBuildAsset } from './share/scene-format';
import { BUILD_BLOCKING_WARNING_CODES, DiagnosticCode } from '../tscene/codes';
import {
    CONSUMED_FACTS_KEY,
    detectFormatCollisionsInDirectory,
    detectProjectFormatCollisions,
    isTextSceneFile,
    type ProjectFormatMode,
    resolveFreshProjectFormatMode,
    sceneKindOfAny,
} from '../tscene/format-registry';
import {
    Diagnostic,
    needsRuntimeResolution,
    projectValidatableFiles,
    validate,
    type ValidationResult,
} from '../tscene/validation';

export interface TsceneBuildGateOptions {
    startScene?: string;
    scenes?: Array<{ uuid?: string; url?: string } | string>;
    bundleOnly?: boolean;
    bundleRoots?: string[];
}

export interface TsceneBuildGateHandle {
    releaseOverlay: () => void;
}

const DIVERGENT_SCRIPT_CODES = new Set<DiagnosticCode>([
    DiagnosticCode.PROPERTY_SERIALIZATION_DROPPED,
    DiagnosticCode.NOTIFY_DEV_UNSUPPORTED,
]);

const BUILD_TOLERATED_CODES = new Set<DiagnosticCode>([
    DiagnosticCode.OVERRIDE_TARGET_MISSING,
    DiagnosticCode.SCENE_NO_CAMERA,
    DiagnosticCode.SCENE_2D_NO_CANVAS,
]);

const NOOP_HANDLE: TsceneBuildGateHandle = { releaseOverlay: () => undefined };

export function isUnderDirectory(
    parentDir: string,
    candidatePath: string,
    p: Pick<typeof path, 'relative' | 'resolve' | 'isAbsolute' | 'sep'> = path,
): boolean {
    const rel = p.relative(p.resolve(parentDir), p.resolve(candidatePath));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

export function resolveConfiguredBundleRoots(configs?: readonly { root?: string }[]): string[] | undefined {
    return configs?.length ? configs.flatMap(config => config.root ? [config.root] : []) : undefined;
}

function collectDynamicRuntimeSeeds(projectPath: string, mode: ProjectFormatMode, options?: TsceneBuildGateOptions): string[] {
    const dynamicRoots: string[] = [];
    if (options?.bundleRoots) {
        for (const root of options.bundleRoots) {
            dynamicRoots.push(root.startsWith('db://') ? assetManager.queryAsset(root)?.source || root : root);
        }
    } else {
        const resourcesDir = resolve(projectPath, 'assets', 'resources');
        if (existsSync(resourcesDir)) {
            dynamicRoots.push(resourcesDir);
        }
        try {
            const allAssets = assetManager.queryAssets();
            for (const asset of allAssets) {
                if (!asset || !asset.source || asset.url?.startsWith('db://internal/')) continue;
                if ((asset.meta?.userData as Record<string, unknown> | undefined)?.isBundle === true) {
                    dynamicRoots.push(asset.source);
                }
            }
        } catch {
            // Standalone contexts without active AssetDB skip bundle scan gracefully.
        }
    }

    if (dynamicRoots.length === 0) return [];

    const seeds: string[] = [];
    try {
        for (const asset of assetManager.queryAssets()) {
            if (!asset?.source || asset.url?.startsWith('db://internal/') || sceneKindOfAny(asset.source) === undefined) continue;
            if (isCompatibleBuildAsset(mode, projectPath, asset) && dynamicRoots.some((root) => isUnderDirectory(root, asset.source))) {
                seeds.push(asset.uuid);
            }
        }
    } catch {
        // Fallback to disk scan when AssetDB queryAssets is unavailable.
        for (const file of projectValidatableFiles(projectPath)) {
            if (sceneKindOfAny(file) !== undefined && isCompatibleBuildAsset(mode, projectPath, { source: file })
                && dynamicRoots.some((root) => isUnderDirectory(root, file))) {
                seeds.push(file);
            }
        }
    }
    return seeds;
}

export function collectBuildClosureFiles(projectPath: string, options?: TsceneBuildGateOptions): string[] {
    const seeds: string[] = [];
    if (!options?.bundleOnly && options?.startScene) {
        seeds.push(options.startScene);
    }
    if (!options?.bundleOnly && Array.isArray(options?.scenes)) {
        for (const item of options.scenes) {
            if (typeof item === 'string') {
                seeds.push(item);
            } else if (item && typeof item === 'object') {
                if (item.uuid) seeds.push(item.uuid);
                else if (item.url) seeds.push(item.url);
            }
        }
    }

    const mode = resolveFreshProjectFormatMode(projectPath);
    // Filter implicit roots only. Explicit selections and their dependencies must still be checked.
    seeds.push(...collectDynamicRuntimeSeeds(projectPath, mode, options));

    if (seeds.length === 0) {
        if (options?.bundleOnly) return [];
        return projectValidatableFiles(projectPath).filter(file =>
            sceneKindOfAny(file) !== undefined && isCompatibleBuildAsset(mode, projectPath, { source: file }));
    }

    const visitedUuids = new Set<string>();
    const files = new Set<string>();
    // Finish selected scenes first, even if an intermediate prefab is also a dynamic root.
    const pending: Array<{ ref: string; root?: string }> = seeds.reverse().map(ref => ({ ref }));

    while (pending.length > 0) {
        const { ref, root } = pending.pop()!;
        const asset = assetManager.queryAsset(ref);
        if (!asset) {
            if (existsSync(ref) && sceneKindOfAny(ref) !== undefined) {
                assertCompatibleBuildAsset(mode, projectPath, { source: ref }, root);
                files.add(ref);
            }
            continue;
        }
        if (visitedUuids.has(asset.uuid)) continue;
        visitedUuids.add(asset.uuid);
        if (asset.url?.startsWith('db://internal/')) continue;

        assertCompatibleBuildAsset(mode, projectPath, asset, root);
        if (asset.source && existsSync(asset.source) && sceneKindOfAny(asset.source) !== undefined) {
            files.add(asset.source);
        }

        const depends = asset.getData?.('depends') as string[] | undefined;
        const dependencies = new Set(Array.isArray(depends) ? depends : []);
        if (asset.source && isTextSceneFile(asset.source)) {
            // Unpacked prefab instances no longer carry a UUID in the compiled Library JSON.
            // The compiler records their resolved UUID and digest, including transitive aliases.
            const facts = asset.getData?.(CONSUMED_FACTS_KEY) as ConsumedFacts | undefined;
            for (const { state } of facts?.observedPrefabs ?? []) {
                const separator = state.indexOf(':');
                if (separator > 0) dependencies.add(state.slice(0, separator));
            }
        }
        for (const depUuid of dependencies) {
            if (typeof depUuid === 'string' && !visitedUuids.has(depUuid)) {
                pending.push({ ref: depUuid, root: root || asset.url || asset.source });
            }
        }
    }

    return [...files].sort();
}

function buildRuntimeCompilationContext(
    projectPath: string,
    loaderContext: unknown,
    cceModuleMap: Record<string, unknown>,
): RuntimeCompilationContext {
    const scriptInfos = assetManager.queryAssetInfos({ ccType: 'cc.Script' });
    const modules = scriptInfos
        .filter((info) => typeof info.file === 'string' && info.file.length > 0)
        .map((info) => ({
            file: info.file,
            path: info.url,
            uuid: info.uuid,
        }));
    const layers = loadProjectLayers(projectPath);
    const customLayers = layers.entries.map((entry) => ({ name: entry.name, value: entry.value }));
    return {
        loaderContext,
        cceModuleMap,
        modules,
        // Internal scripts can be loaded transitively by QuickPack. Keep their identities
        // so the worker recognizes the built-in pipeline, but never import them as entries.
        entryUrls: modules.filter(mod => !mod.path?.startsWith('db://internal/')).map(mod => pathToFileURL(mod.file).href),
        customLayers,
    };
}

export function isBuildToleratedDiagnostic(diag: Diagnostic): boolean {
    return BUILD_TOLERATED_CODES.has(diag.code)
        || (diag.code === DiagnosticCode.REF_BROKEN && diag.prefabInternal === true);
}

export function isBlockingDiagnostic(diag: Diagnostic): boolean {
    if (isBuildToleratedDiagnostic(diag)) {
        return false;
    }
    if (diag.severity === 'error') {
        return true;
    }
    if (BUILD_BLOCKING_WARNING_CODES.has(diag.code)) {
        return true;
    }
    if (DIVERGENT_SCRIPT_CODES.has(diag.code)) {
        return true;
    }
    if (diag.code === DiagnosticCode.PREFAB_UNEXPANDED) {
        return true;
    }
    if (diag.code === DiagnosticCode.METADATA_INSUFFICIENT) {
        return diag.byteAffecting === true || diag.coverageReason === 'tier0-missing';
    }
    return false;
}

function formatBlockingReport(
    result: Extract<ValidationResult, { files: unknown }>,
    runtimeUnavailableReason?: string,
): string[] {
    const lines: string[] = [];
    for (const file of result.files) {
        const coveredUnknownKeys = new Set<string>();
        for (const diag of file.diagnostics) {
            if (!isBlockingDiagnostic(diag)) continue;
            if (diag.code === DiagnosticCode.METADATA_INSUFFICIENT && diag.field) {
                coveredUnknownKeys.add(`${diag.componentCid ?? ''}:${diag.field}`);
            }
            const loc = diag.line !== null ? `:${diag.line}${diag.column !== null ? `:${diag.column}` : ''}` : '';
            lines.push(`  [${diag.code}] ${diag.file}${loc}: ${diag.message}`);
        }
        // Only surface decode-time unknownFields not already reported as a blocking METADATA_INSUFFICIENT diagnostic.
        if (file.unknownFields && file.unknownFields.length > 0) {
            for (const uf of file.unknownFields) {
                if (coveredUnknownKeys.has(`${uf.cid}:${uf.field}`) || coveredUnknownKeys.has(`:${uf.field}`)) {
                    continue;
                }
                lines.push(`  [${DiagnosticCode.METADATA_INSUFFICIENT}] ${file.file}: unresolved asset-reference field "${uf.field}" on ${uf.cid} (${uf.reason})`);
            }
        }
    }
    if (lines.length > 0 && runtimeUnavailableReason) {
        lines.push(`  [runtime] Runtime metadata resolution unavailable: ${runtimeUnavailableReason}`);
    }
    return lines;
}

/**
 * Validates the build's text-format scene/prefab closure (including `resources/` and Asset Bundles)
 * before build tasks run. Escalates on-demand to the isolated Layer R worker only when Layer S
 * reports runtime-resolvable unknowns, and returns a handle to release any active runtime overlay
 * once the build finishes.
 */
export async function runTsceneBuildGate(options?: TsceneBuildGateOptions): Promise<TsceneBuildGateHandle> {
    let projectPath: string;
    let enginePath: string;
    try {
        ({ projectPath, enginePath } = resolveLiveProjectPaths());
    } catch {
        return NOOP_HANDLE;
    }

    const collectSnapshot = () => {
        const files = collectBuildClosureFiles(projectPath, options);
        const textFiles = files.filter(isTextSceneFile);
        const collisions = files.length > 0
            ? [...new Set(files.map((file) => dirname(file)))].flatMap((dir) => detectFormatCollisionsInDirectory(dir))
            : detectProjectFormatCollisions(projectPath);
        return { files, textFiles, hasTextCollision: collisions.some((c) => c.involvesTextFormat) };
    };

    let snapshot = collectSnapshot();
    if (options?.bundleOnly && !snapshot.files.length) return NOOP_HANDLE;

    if (snapshot.textFiles.length === 0 && !snapshot.hasTextCollision) {
        return NOOP_HANDLE;
    }

    await reconcileStaleTsceneAssets();

    // Recompute closure after reconciliation so newly resolved dependencies are checked and validated.
    snapshot = collectSnapshot();
    const textFilesInClosure = snapshot.textFiles;
    const filesToCheck = textFilesInClosure.length > 0 ? textFilesInClosure : snapshot.files;
    let result = validate({
        projectPath,
        enginePath,
        files: filesToCheck,
    });

    if (result.status === 'error') {
        throw new Error(`[tscene] Build gate failed: ${result.message}`);
    }

    let overlayActive = false;
    let runtimeUnavailableReason: string | undefined;

    if (needsRuntimeResolution(result)) {
        const flushed = await scripting.flushCompilation();
        if (!flushed.loaderContext) {
            runtimeUnavailableReason = 'scripting compiler loader context is not initialized';
        } else {
            const context = buildRuntimeCompilationContext(
                projectPath,
                flushed.loaderContext,
                flushed.cceModuleMap as unknown as Record<string, unknown>,
            );
            if (!context.entryUrls?.length) {
                runtimeUnavailableReason = 'no user script modules found in AssetDB';
            } else {
                const runtime = await runIsolatedRuntimeExtraction({
                    enginePath,
                    projectPath,
                    context,
                });
                const incomplete = runtime.failedModules.length > 0;
                if (incomplete) {
                    runtimeUnavailableReason = `${runtime.failedModules.length} script module(s) failed in Layer R worker (${runtime.failedModules[0].file}: ${runtime.failedModules[0].error})`;
                }
                setLiveRuntimeMetadataOverlay(runtime.userClasses, { incomplete });
                overlayActive = true;
                try {
                    for (const file of textFilesInClosure) {
                        const asset = assetManager.queryAsset(file);
                        if (asset?.uuid) {
                            await assetManager.reimportAsset(asset.uuid, { origin: 'build-gate' });
                        }
                    }
                    const overlayMetadata = MetadataProvider.open({
                        projectPath,
                        enginePath,
                        runtimeOverlay: runtime.userClasses,
                        runtimeOverlayIncomplete: incomplete,
                    });
                    result = validate({
                        projectPath,
                        enginePath,
                        files: filesToCheck,
                        metadata: overlayMetadata,
                    });
                } catch (error) {
                    setLiveRuntimeMetadataOverlay(undefined);
                    overlayActive = false;
                    throw error;
                }
            }
        }
    }

    if (result.status === 'error') {
        if (overlayActive) setLiveRuntimeMetadataOverlay(undefined);
        throw new Error(`[tscene] Build gate failed: ${result.message}`);
    }

    const blockingLines = formatBlockingReport(result, runtimeUnavailableReason);
    if (blockingLines.length > 0) {
        if (overlayActive) setLiveRuntimeMetadataOverlay(undefined);
        throw new Error(
            `[tscene] Build blocked by ${blockingLines.length} issue(s) in scene/prefab closure:\n${blockingLines.slice(0, 20).join('\n')}`,
        );
    }

    for (const file of result.files) {
        for (const diag of file.diagnostics) {
            if (!isBuildToleratedDiagnostic(diag) && diag.code !== DiagnosticCode.PIPELINE_MATERIAL_MISSING
                && diag.code !== DiagnosticCode.PIPELINE_SETTINGS_LEGACY) continue;
            const loc = diag.line !== null ? `:${diag.line}${diag.column !== null ? `:${diag.column}` : ''}` : '';
            console.warn(`[tscene] Build gate (non-blocking): [${diag.code}] ${diag.file}${loc}: ${diag.message}`);
        }
    }

    return overlayActive
        ? { releaseOverlay: () => setLiveRuntimeMetadataOverlay(undefined) }
        : NOOP_HANDLE;
}
