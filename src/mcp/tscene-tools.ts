import { resolve } from 'node:path';
import { z } from 'zod';
import { assetManager } from '../core/assets';
import { resolveEngineIdentity } from '../core/metadata';
import { GlobalPaths } from '../global';
import {
    convertAssets,
    validate,
    validateStrict,
} from '../core/tscene';

export const TEXT_MODE_INSTRUCTIONS = [
    'This project uses Cocos text scene/prefab format (.tscene / .tprefab).',
    '- Author and edit scenes (.tscene) and prefabs (.tprefab) directly as YAML files, or create template assets via `assets-create-asset-by-type`.',
    '- Reference project assets via `asset://<alias>[@sub]` (or authoring sugar `db://assets/...`, then run `tscene-validate` with `fix: true` to allocate `.meta` aliases and anchor refs).',
    '- Validate scenes/prefabs with `tscene-validate` after edits.',
].join('\n');

export interface CustomMcpToolDefinition {
    name: string;
    title: string;
    description: string;
    inputSchema: Record<string, z.ZodTypeAny>;
    outputSchema: z.ZodTypeAny;
    handler: (args: Record<string, any>) => Promise<Record<string, unknown>>;
}

async function refreshAssetBestEffort(filePath: string): Promise<void> {
    try {
        await assetManager.refreshAsset(filePath);
    } catch {
        // Standalone tests or non-imported paths may not have an active AssetDB.
    }
}

export function createTsceneMcpTools(
    projectPathOrProvider: string | (() => string | undefined),
): CustomMcpToolDefinition[] {
    const getProjectPath = (): string => {
        const current = typeof projectPathOrProvider === 'function' ? projectPathOrProvider() : projectPathOrProvider;
        if (!current) {
            throw new Error('No active Cocos project path is available.');
        }
        return current;
    };
    const resolveEnginePath = (projectPath: string): string => {
        if (GlobalPaths.enginePath) return GlobalPaths.enginePath;
        return resolveEngineIdentity({ projectPath }, { hashArtifacts: false }).enginePath;
    };

    return [
        {
            name: 'tscene-validate',
            title: 'Validate Text Scenes and Prefabs',
            description: 'Validate .tscene/.tprefab (and legacy scene/prefab/material/anim) files against live metadata and asset references. Use fix: true to allocate .meta aliases and anchor authoring references.',
            inputSchema: {
                files: z.array(z.string()).optional().describe('Relative or absolute file paths to validate. Defaults to the whole project.'),
                fix: z.boolean().optional().describe('Automatically allocate missing .meta aliases and fix canonical asset references.'),
                strict: z.boolean().optional().describe('Prepare Tier 0 builtin manifest and escalate to runtime resolution when needed.'),
            },
            outputSchema: z.any(),
            handler: async (args) => {
                const projectPath = getProjectPath();
                const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
                const fix = Boolean(args.fix);
                const strict = Boolean(args.strict);
                const enginePath = resolveEnginePath(projectPath);
                const result = strict
                    ? await validateStrict({ projectPath, enginePath, files, fix })
                    : validate({ projectPath, enginePath, files, fix });
                if (fix && result.status !== 'error' && result.fixes?.length) {
                    const touched = new Set<string>(result.fixes.map((item) => resolve(projectPath, item.file)));
                    for (const file of touched) {
                        await refreshAssetBestEffort(file);
                    }
                }
                return result as unknown as Record<string, unknown>;
            },
        },
        {
            name: 'tscene-convert',
            title: 'Convert Scene and Prefab Formats',
            description: 'Convert between text (.tscene/.tprefab) and JSON (.scene/.prefab) formats for a single file, directory, or whole project.',
            inputSchema: {
                target: z.string().optional().describe('File or directory to convert. Omit together with inPlace: true to convert the entire project.'),
                to: z.enum(['text', 'json']).optional().describe('Target format: "text" (.tscene/.tprefab) or "json" (.scene/.prefab). Inferred from single-file inputs when omitted; defaults to "text" for in-place project migration.'),
                inPlace: z.boolean().optional().describe('Replace source files in place (preserving UUIDs) instead of returning converted text.'),
                dryRun: z.boolean().optional().describe('Preview conversion plan without modifying files.'),
                quantize: z.boolean().optional().describe('Round floating-point noise during whole-project forward migration.'),
            },
            outputSchema: z.any(),
            handler: async (args) => {
                const projectPath = getProjectPath();
                const inPlace = Boolean(args.inPlace);
                const dryRun = Boolean(args.dryRun);
                if (inPlace && !dryRun) {
                    try {
                        const { Scene } = await import('../core/scene');
                        const { Rpc } = await import('../core/scene/main-process/rpc');
                        const hasOpen = await Scene.hasOpen();
                        if (hasOpen) {
                            const dirty = await Rpc.getInstance().request('Undo', 'isDirty', []).catch(() => false);
                            if (dirty) {
                                return {
                                    status: 'error',
                                    message: 'Refusing in-place format conversion while the currently open scene/prefab has unsaved changes. Save and close the active editor first, or run `cocos tscene convert` from the CLI.',
                                    files: [],
                                    diagnostics: [],
                                };
                            }
                        }
                    } catch {
                        // Standalone contexts without an active Scene RPC session proceed normally.
                    }
                }
                const report = convertAssets(
                    { projectPath, enginePath: resolveEnginePath(projectPath) },
                    {
                        target: typeof args.target === 'string' ? args.target : undefined,
                        to: args.to === 'json' || args.to === 'text' ? args.to : undefined,
                        inPlace,
                        dryRun,
                        quantize: Boolean(args.quantize),
                    },
                );
                const mutated = inPlace && !dryRun && report.status !== 'error' && report.status !== 'not-found'
                    && (report.files.length > 0 || (report.migration?.updatedFiles.length ?? 0) > 0);
                if (mutated) {
                    await refreshAssetBestEffort(resolve(projectPath, 'assets'));
                }
                return report as unknown as Record<string, unknown>;
            },
        },
    ];
}
