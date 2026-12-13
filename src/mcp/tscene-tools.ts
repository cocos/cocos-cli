import { resolve } from 'node:path';
import { z } from 'zod';
import { importPackModule } from '../core/packs';
import { GlobalPaths } from '../global';

// The MCP server depends on the backend alone: the packs these tools work with are loaded by name when a tool runs.
const loadAssets = () => importPackModule<typeof import('../core/assets')>('asset-pipeline', 'core/assets');
const loadMetadata = () => importPackModule<typeof import('../core/metadata')>('metadata', 'core/metadata');
const loadFormatDefaults = () => importPackModule<typeof import('../core/tscene/defaults')>('tscene', 'core/tscene/defaults');
const loadTscene = () => importPackModule<typeof import('../core/tscene')>('tscene', 'core/tscene');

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
        const { assetManager } = await loadAssets();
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
    const resolveEnginePath = async (projectPath: string): Promise<string> => {
        if (GlobalPaths.enginePath) return GlobalPaths.enginePath;
        const { resolveEngineIdentity } = await loadMetadata();
        return resolveEngineIdentity({ projectPath }).enginePath;
    };

    return [
        {
            name: 'tscene-validate',
            title: 'Validate Text Scenes and Prefabs',
            description: 'Validate .tscene/.tprefab (and JSON scene/prefab/material/anim) files against live metadata and asset references. Use fix: true to allocate .meta aliases and anchor authoring references.',
            inputSchema: {
                files: z.array(z.string()).optional().describe('Relative or absolute file paths to validate. Defaults to the whole project.'),
                fix: z.boolean().optional().describe('Automatically allocate missing .meta aliases and fix canonical asset references.'),
                strict: z.boolean().optional().describe('Prepare built-in class manifest and escalate to runtime resolution when needed.'),
            },
            outputSchema: z.any(),
            handler: async (args) => {
                const projectPath = getProjectPath();
                const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
                const fix = Boolean(args.fix);
                const strict = Boolean(args.strict);
                const enginePath = await resolveEnginePath(projectPath);
                const { prepareFormatDefaults } = await loadFormatDefaults();
                await prepareFormatDefaults({ projectPath, enginePath });
                const { validate, validateStrict } = await loadTscene();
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
                        const { Scene } = await importPackModule<typeof import('../core/scene')>('scene', 'core/scene');
                        const { Rpc } = await importPackModule<typeof import('../core/scene/main-process/rpc')>('scene', 'core/scene/main-process/rpc');
                        const hasOpen = await Scene.hasOpen();
                        if (hasOpen) {
                            const dirty = await Rpc.getInstance().request('Undo', 'isDirty', []).catch(() => false);
                            if (dirty) {
                                return {
                                    status: 'error',
                                    message: 'Refusing in-place format conversion while the currently open scene/prefab has unsaved changes. Save and close the active editor first, or run `cocos scene convert` from the CLI.',
                                    files: [],
                                    diagnostics: [],
                                };
                            }
                        }
                    } catch {
                        // Standalone contexts without an active Scene RPC session proceed normally.
                    }
                }
                const enginePath = await resolveEnginePath(projectPath);
                const { prepareFormatDefaults } = await loadFormatDefaults();
                await prepareFormatDefaults({ projectPath, enginePath });
                const { convertAssets } = await loadTscene();
                const report = convertAssets(
                    { projectPath, enginePath },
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
