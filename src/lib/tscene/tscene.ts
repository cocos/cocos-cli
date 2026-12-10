import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { EngineSdkConfiguration } from '../../core/engine/selection';
import { resolveEngineIdentity } from '../../core/metadata';
import { convertAssets } from '../../core/tscene/convert';
import type {
    ConvertArgs,
    ConvertedFile,
    ConvertFormat,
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

export { DiagnosticCode } from '../../core/tscene/codes';
export {
    clearProjectFormatModeCache,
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
    ConvertResult,
    ConvertTarget,
    DecodeDiagnostic,
    ProjectFormatMode,
    QuantizeReport,
    TextEdit,
};

export interface ConvertProjectOptions {
    to?: ConvertFormat;
    dryRun?: boolean;
    quantize?: boolean;
    enginePath?: string;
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
    if (Object.hasOwn(record, 'revision')) config.revision = record.revision as string | undefined;
    return config;
}

function hasProjectEngineSdkConfig(config: EngineSdkConfiguration): boolean {
    return Object.hasOwn(config, 'path') || Object.hasOwn(config, 'version') || Object.hasOwn(config, 'revision');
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

    return resolveEngineIdentity(
        { enginePath: candidatePath, projectPath: resolvedProjectPath },
        { hashArtifacts: false },
    ).enginePath;
}

function validateProjectDirectory(projectPath: string): { resolvedProjectPath?: string; error?: ConvertResult } {
    if (typeof projectPath !== 'string' || !projectPath.trim()) {
        return {
            error: {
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
            status: 'error',
            message: `Invalid conversion target format: expected "text" or "json", got ${JSON.stringify(to)}`,
            files: [],
            diagnostics: [],
        };
    }
    return undefined;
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
            dryRun: options.dryRun,
            quantize: options.quantize,
        },
    );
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
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
            files: [],
            diagnostics: [],
        };
    }

    return convertAssets({ projectPath: resolvedProjectPath, enginePath }, args);
}
