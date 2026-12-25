import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EngineSdkConfiguration } from '../../core/engine/selection';
import { importPackModule } from '../../core/packs';
import { MetadataProvider, resolveEngineIdentity, runIsolatedRuntimeExtraction, type RuntimeCompilationContext } from '../../core/metadata';
import { buildAssetIndex } from '../../core/tscene/asset-index';
import { prepareFormatDefaults } from '../../core/tscene/defaults';
import { isTextSceneFile } from '../../core/tscene/format-registry';
import {
    type AppliedFix, type Diagnostic, type FileReport, projectValidatableFiles, validate, validateStrict,
} from '../../core/tscene/validation';
import { conversionRecoveryError, convertAssets } from '../../core/tscene/convert';
import { assertNoLiveProjectConversion, ProjectBackendError, withProjectConversionAccess } from '../../core/project-backend/ownership';
import {
    claimPendingConversion, getPendingProjectFormatConversion, pendingConversionFailure, pendingConversionResult,
    type ConsumePendingConversionOptions, type PendingProjectFormatConversionRequest, type PendingProjectFormatConversionResult,
} from '../../core/tscene/pending-conversion';
import type {
    ConvertArgs,
    ConvertedFile,
    ConvertFormat,
    ConvertProgressEvent,
    ConvertProgressPhase,
    ConvertResult,
    ConvertTarget,
} from '../../core/tscene/convert';
import type { DecodeDiagnostic, TextEdit } from '../../core/tscene/decode';
import type { QuantizeReport } from '../../core/tscene/encode';
import type { ProjectFormatMode } from '../../core/tscene/format-registry';
import {
    EngineSelection,
    getEnginePathOverride,
    getEngineSelection,
    GlobalPaths,
} from '../../global';

const { resolveEngineSelection } = require('../../../workflow/engine-path') as {
    resolveEngineSelection: (
        root: string,
        options?: { explicitPath?: string; projectRoot?: string; projectConfig?: EngineSdkConfiguration },
    ) => EngineSelection;
};

export {
    inspectConversionRecovery as checkProjectFormatConversionRecovery,
    type ProjectConversionSummary,
    type ProjectFormatConversionRecovery,
} from '../../core/tscene/convert';
export { DiagnosticCode } from '../../core/tscene/codes';
export {
    requestProjectFormatConversion,
    getPendingProjectFormatConversion,
    cancelPendingProjectFormatConversion,
    getConversionStartupDisposition,
    type ConversionStartupAction,
    type ConversionStartupDisposition,
    type ConversionStartupReason,
    type ConsumePendingConversionOptions,
    type PendingConversionOutcome,
    type PendingProjectFormatConversionRequest,
    type PendingProjectFormatConversionResult,
} from '../../core/tscene/pending-conversion';
export {
    clearProjectFormatModeCache,
    inspectProjectFormatConfig,
    isPathAllowedByProjectFormat,
    type ProjectFormatSource,
    type ProjectFormatHealth,
    type ProjectFormatDiagnosticCode,
    type ProjectFormatDiagnostic,
    type ProjectFormatInspection,
    readExplicitProjectFormatMode,
    resolveProjectFormatMode,
} from '../../core/tscene/format-registry';
export {
    isSaveConflictError,
    SAVE_CONFLICT,
} from '../../core/tscene/errors';
export type {
    ConvertArgs,
    ConvertedFile,
    ConvertFormat,
    ConvertProgressEvent,
    ConvertProgressPhase,
    ConvertResult,
    ConvertTarget,
    DecodeDiagnostic,
    ProjectFormatMode,
    QuantizeReport,
    TextEdit,
};

export interface ConvertProjectOptions {
    /** When applying, reject changes to the scope confirmed by this preview. */
    expectedPlanId?: string;
    to?: ConvertFormat;
    dryRun?: boolean;
    quantize?: boolean;
    requireComplete?: boolean;
    enginePath?: string;
    onProgress?: (event: ConvertProgressEvent) => void;
}

function readProjectEngineSdkConfig(projectPath: string): EngineSdkConfiguration {
    const configPath = join(projectPath, 'settings', 'cocos.config.json');
    if (!existsSync(configPath)) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
        return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const engineSdk = (parsed as Record<string, unknown>).engineSdk;
    if (!engineSdk || typeof engineSdk !== 'object' || Array.isArray(engineSdk)) return {};
    const record = engineSdk as Record<string, unknown>;
    const config: EngineSdkConfiguration = {};
    if (Object.hasOwn(record, 'path')) config.path = record.path as string | undefined;
    if (Object.hasOwn(record, 'version')) config.version = record.version as string | undefined;
    return config;
}

function hasProjectEngineSdkConfig(config: EngineSdkConfiguration): boolean {
    return Object.hasOwn(config, 'path') || Object.hasOwn(config, 'version');
}

function resolveValidatedEnginePath(resolvedProjectPath: string, explicitEnginePath?: string): string {
    const projectConfig = readProjectEngineSdkConfig(resolvedProjectPath);
    const engineOverride = getEnginePathOverride();
    const activeSelection = getEngineSelection();

    const trimmedExplicitEnginePath = explicitEnginePath?.trim();
    let candidatePath: string;
    if (trimmedExplicitEnginePath) {
        candidatePath = resolveEngineSelection(GlobalPaths.workspace, {
            explicitPath: trimmedExplicitEnginePath,
        }).path;
    } else if (engineOverride !== undefined) {
        candidatePath = resolveEngineSelection(GlobalPaths.workspace, {
            explicitPath: engineOverride,
        }).path;
    } else if (hasProjectEngineSdkConfig(projectConfig)) {
        candidatePath = resolveEngineSelection(GlobalPaths.workspace, {
            projectRoot: resolvedProjectPath,
            projectConfig,
        }).path;
    } else if (activeSelection?.path) {
        candidatePath = activeSelection.path;
    } else {
        candidatePath = resolveEngineSelection(GlobalPaths.workspace, {
            projectRoot: resolvedProjectPath,
            projectConfig,
        }).path;
    }

    return resolveEngineIdentity({ enginePath: candidatePath, projectPath: resolvedProjectPath }).enginePath;
}

function validateProjectDirectory(projectPath: string): { resolvedProjectPath?: string; error?: ConvertResult } {
    if (typeof projectPath !== 'string' || !projectPath.trim()) {
        return {
            error: {
                committed: false,
                status: 'not-found',
                message: 'Project directory path must be a non-empty string',
                files: [],
                diagnostics: [],
            },
        };
    }
    const resolvedProjectPath = resolve(projectPath);
    try {
        if (!existsSync(resolvedProjectPath) || !statSync(resolvedProjectPath).isDirectory()) {
            return {
                error: {
                    committed: false,
                    status: 'not-found',
                    message: `Project directory does not exist: ${resolvedProjectPath}`,
                    files: [],
                    diagnostics: [],
                },
            };
        }
    } catch (error) {
        return {
            error: {
                committed: false,
                status: 'not-found',
                message: `Cannot access project directory ${resolvedProjectPath}: ${error instanceof Error ? error.message : String(error)}`,
                files: [],
                diagnostics: [],
            },
        };
    }
    return { resolvedProjectPath };
}

function validateConvertFormat(to: unknown): ConvertResult | undefined {
    if (to !== undefined && to !== 'text' && to !== 'json') {
        return {
            committed: false,
            status: 'error',
            message: `Invalid conversion target format: expected "text" or "json", got ${JSON.stringify(to)}`,
            files: [],
            diagnostics: [],
        };
    }
    return undefined;
}

/**
 * Prepare the built-in class metadata of the selected engine so the synchronous `convert` and
 * `convertProject` calls can run. Needed once per process when the engine ships no matching manifest.
 */
export async function prepareTsceneMetadata(projectPath: string, options: { enginePath?: string } = {}): Promise<void> {
    const resolvedProjectPath = resolve(projectPath);
    await prepareFormatDefaults({
        projectPath: resolvedProjectPath,
        enginePath: resolveValidatedEnginePath(resolvedProjectPath, options.enginePath),
    });
}

/**
 * Convert all scene and prefab assets in a Cocos project in place, preserving `.meta` UUIDs
 * and updating project format configuration (`sceneFormat`). Defaults to `'text'`.
 */
export function convertProject(projectPath: string, options: ConvertProjectOptions = {}): ConvertResult {
    const dirCheck = validateProjectDirectory(projectPath);
    if (dirCheck.error) return dirCheck.error;
    const resolvedProjectPath = dirCheck.resolvedProjectPath!;

    const formatError = validateConvertFormat(options.to);
    if (formatError) return formatError;

    let enginePath: string;
    try {
        enginePath = resolveValidatedEnginePath(resolvedProjectPath, options.enginePath);
    } catch (error) {
        return {
            committed: false,
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
            files: [],
            diagnostics: [],
        };
    }

    return convertAssets(
        { projectPath: resolvedProjectPath, enginePath },
        {
            to: options.to ?? 'text',
            inPlace: true,
            expectedPlanId: options.expectedPlanId,
            dryRun: options.dryRun,
            quantize: options.quantize,
            requireComplete: options.requireComplete,
            onProgress: options.onProgress,
        },
    );
}

function pendingAccessDenied(error: ProjectBackendError, request: PendingProjectFormatConversionRequest | null, requestCleared = false) {
    return pendingConversionResult(request, requestCleared, {
        committed: false, status: 'error', files: [], diagnostics: [], message: `${error.code}: ${error.message}`,
    }, false);
}

function pendingRecovery(
    projectPath: string, request: PendingProjectFormatConversionRequest | null, ownMarker?: string,
): PendingProjectFormatConversionResult | null {
    try {
        assertNoLiveProjectConversion(projectPath, ownMarker);
        const result = conversionRecoveryError(projectPath);
        // A peer may have acquired access between the read-only check and the directory scan.
        if (result && !ownMarker) assertNoLiveProjectConversion(projectPath);
        return result ? pendingConversionResult(null, false, result, false) : null;
    } catch (error) {
        if (error instanceof ProjectBackendError && error.code === 'PROJECT_CONVERTING') return pendingAccessDenied(error, request);
        // An inaccessible temp directory cannot establish that startup is safe.
        const failure = pendingConversionFailure(error);
        return { ...failure, startup: { ...failure.startup, action: 'block' } };
    }
}

/** Check for interrupted writes and consume at most one request before opening the project or starting AssetDB. */
export async function consumePendingProjectFormatConversion(
    projectPath: string, options: ConsumePendingConversionOptions = {},
): Promise<PendingProjectFormatConversionResult | null> {
    let request: PendingProjectFormatConversionRequest | null = null;
    let requestCleared = false;
    try {
        request = getPendingProjectFormatConversion(projectPath);
        if (!request) return pendingRecovery(projectPath, null);
        // Only Launcher supplies the private token for its reserved initialization lease.
        const { enginePath, launcherToken }: ConsumePendingConversionOptions & { launcherToken?: symbol } = options;
        // Host callbacks must not inherit permission to start another synchronous migration.
        const onProgress = options.onProgress && AsyncLocalStorage.bind(options.onProgress);
        return await withProjectConversionAccess(projectPath, async ownMarker => {
            // Keep any new request queued while an earlier migration requires recovery.
            const blocked = pendingRecovery(projectPath, request, ownMarker);
            if (blocked) return blocked;
            const claimed = claimPendingConversion(projectPath);
            if (!claimed) return pendingRecovery(projectPath, null, ownMarker);
            request = claimed;
            requestCleared = true;
            await prepareTsceneMetadata(projectPath, { enginePath });
            let commitStarted = false;
            const result = convertProject(projectPath, {
                to: claimed.to, quantize: claimed.quantize, expectedPlanId: claimed.expectedPlanId,
                requireComplete: true, enginePath,
                onProgress(event) {
                    if (event.phase === 'committing') commitStarted = true;
                    return onProgress?.(event);
                },
            });
            return pendingConversionResult(claimed, requestCleared, result, commitStarted);
        }, launcherToken);
    } catch (error) {
        if (error instanceof ProjectBackendError && error.code === 'PROJECT_CONVERTING') return pendingAccessDenied(error, request);
        const blocked = pendingRecovery(projectPath, request);
        if (blocked) return blocked;
        if (error instanceof ProjectBackendError && error.code === 'PROJECT_BUSY') return pendingAccessDenied(error, request, requestCleared);
        return pendingConversionFailure(error, request, requestCleared);
    }
}

/**
 * Convert scene or prefab assets between text (`.tscene`/`.tprefab`) and JSON (`.scene`/`.prefab`)
 * formats, automatically resolving the engine path when not explicitly provided.
 */
export function convert(projectPath: string, options: ConvertArgs & { enginePath?: string } = {}): ConvertResult {
    const dirCheck = validateProjectDirectory(projectPath);
    if (dirCheck.error) return dirCheck.error;
    const resolvedProjectPath = dirCheck.resolvedProjectPath!;

    const formatError = validateConvertFormat(options.to);
    if (formatError) return formatError;

    const { enginePath: explicitEnginePath, ...args } = options;
    let enginePath: string;
    try {
        enginePath = resolveValidatedEnginePath(resolvedProjectPath, explicitEnginePath);
    } catch (error) {
        return {
            committed: false,
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
            files: [],
            diagnostics: [],
        };
    }

    return convertAssets({ projectPath: resolvedProjectPath, enginePath }, args);
}

export interface ValidateProjectOptions {
    files?: string[];
    fix?: boolean;
    strict?: boolean;
    enginePath?: string;
    /** Optional compiled script context from the host, used only by strict validation. */
    runtimeContext?: RuntimeCompilationContext;
}

export interface ValidateProjectResult {
    status: 'valid' | 'invalid' | 'incomplete' | 'error';
    files: FileReport[];
    diagnostics: Array<Diagnostic | { code: 'VALIDATION_FAILED' | 'REFRESH_FAILED'; severity: 'error'; file: string; message: string }>;
    summary: { files: number; errors: number; warnings: number };
    fixes: AppliedFix[];
    /** Project-relative paths including the metadata written for referenced assets. */
    writtenFiles: string[];
    touchedMetas: string[];
    /** True when strict validation needed no runtime metadata or resolved all requested runtime checks via host context. */
    runtimeResolved: boolean;
}

/** Validate text scenes and prefabs. Only an explicit, bounded list may be repaired. */
export async function validateProject(projectPath: string, options: ValidateProjectOptions = {}): Promise<ValidateProjectResult> {
    const result: ValidateProjectResult = {
        status: 'valid', files: [], diagnostics: [], fixes: [],
        summary: { files: 0, errors: 0, warnings: 0 },
        writtenFiles: [], touchedMetas: [], runtimeResolved: false,
    };
    const fail = (file: string, error: unknown, code: 'VALIDATION_FAILED' | 'REFRESH_FAILED' = 'VALIDATION_FAILED') => {
        result.status = 'error';
        result.diagnostics.push({ code, severity: 'error', file, message: error instanceof Error ? error.message : String(error) });
    };
    const written = new Set<string>();
    const root = resolve(projectPath);
    const display = (file: string) => relative(root, file).replace(/\\/g, '/');
    try {
        if (!projectPath.trim() || !statSync(root).isDirectory()) throw new Error('Expected an existing project directory');
        if (options.fix && !options.files?.length) throw new Error('fix requires a non-empty files list');
        const files = [...new Set((options.files ?? projectValidatableFiles(root)).map(file => resolve(root, file)))];
        if (options.fix) {
            for (const file of files) {
                const path = relative(join(root, 'assets'), file);
                if (!isTextSceneFile(file) || isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) {
                    throw new Error('fix requires .tscene or .tprefab files under assets/: ' + display(file));
                }
            }
        }
        const targets = files.filter(isTextSceneFile);
        if (!targets.length) return result;
        const enginePath = resolveValidatedEnginePath(root, options.enginePath);
        const base = { projectPath: root, enginePath };
        if (options.strict) await MetadataProvider.prepare(base);
        await prepareFormatDefaults(base);
        const metadata = MetadataProvider.open(base);
        const assets = buildAssetIndex(base);
        const reports = new Map<string, FileReport>();
        // Repairs run per file, but their compiled script context belongs to this project.
        let extraction: ReturnType<typeof runIsolatedRuntimeExtraction> | undefined;
        const extract: typeof runIsolatedRuntimeExtraction = request => extraction ??= runIsolatedRuntimeExtraction(request);
        let runtimeResolved: boolean | undefined;
        // Isolate repair failures so a missing or unwritable file cannot hide other successful writes.
        for (const batch of options.fix ? targets.map(file => [file]) : [targets]) {
            try {
                const args = { ...base, metadata, assets, files: batch, fix: options.fix, onWrite: (path: string) => written.add(path) };
                const report = options.strict
                    ? await validateStrict({ ...args, runtimeContext: options.runtimeContext }, extract)
                    : validate(args);
                if (report.status === 'error') {
                    for (const file of report.files ?? batch.map(display)) fail(file, report.message);
                    continue;
                }
                if (report.runtimeResolved !== undefined) {
                    runtimeResolved = (runtimeResolved ?? true) && report.runtimeResolved;
                }
                for (const file of report.files) {
                    if (isTextSceneFile(file.file)) reports.set(file.file, file);
                }
                result.fixes.push(...report.fixes ?? []);
            } catch (error) {
                fail(display(batch[0]), error);
            }
        }
        result.runtimeResolved = runtimeResolved === true && result.status !== 'error';
        result.files = [...reports.values()];
        result.diagnostics.push(...result.files.flatMap(file => file.diagnostics));
        if (result.status !== 'error') {
            if (result.files.some(file => file.status === 'invalid')) result.status = 'invalid';
            else if (result.files.some(file => file.status === 'incomplete')) result.status = 'incomplete';
        }
    } catch (error) {
        fail('', error);
    }
    result.writtenFiles = [...written].map(display);
    result.touchedMetas = result.writtenFiles.filter(file => file.endsWith('.meta'));
    if (written.size) {
        try {
            // A standalone SDK call must not refresh another project's running AssetDB.
            const { assetDBManager, assetManager } = await importPackModule<typeof import('../../core/assets')>('asset-pipeline', 'core/assets');
            const mount = assetDBManager.assetDBInfo.assets?.target;
            if (assetDBManager.ready && mount && resolve(mount) === join(root, 'assets')) {
                const sources = new Set([...written].map(path => path.replace(/\.meta$/, '')));
                for (const file of sources) {
                    try { await assetManager.refreshAsset(file); }
                    catch (error) { fail(display(file), error, 'REFRESH_FAILED'); }
                }
            }
        } catch (error) {
            fail('', error, 'REFRESH_FAILED');
        }
    }
    result.summary.files = result.files.length;
    for (const diag of result.diagnostics) result.summary[diag.severity === 'error' ? 'errors' : 'warnings']++;
    return result;
}
