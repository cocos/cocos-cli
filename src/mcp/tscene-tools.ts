import { realpath } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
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
    '- After external edits, run `assets-refresh` before validation or preview. Validate scenes/prefabs with `tscene-validate`.',
    '- Put flattened `BuiltinPipelineSettings` groups on the Camera node, enable `engine.macroConfig.ENABLE_FLOAT_OUTPUT` for HDR/Bloom, and avoid legacy `cc.PostProcess`.',
    '- Baking, LOD and 2D polygon tools take the scene file as `scenePath` and load it themselves; no scene has to be opened. If one answers `SAVE_CONFLICT`, the file was edited while it ran and was not written: re-read the file, confirm the path/index still identifies the intended target, then retry.',
].join('\n');

export interface CustomMcpToolDefinition {
    name: string;
    title: string;
    description: string;
    inputSchema: Record<string, z.ZodTypeAny>;
    outputSchema: z.ZodTypeAny;
    handler: (args: Record<string, any>) => Promise<Record<string, unknown>>;
}

async function sameDirectoryPath(a: string, b: string): Promise<boolean> {
    const [ra, rb] = await Promise.all([
        realpath(a).catch(() => resolve(a)),
        realpath(b).catch(() => resolve(b)),
    ]);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function refreshTier(filePath: string): number {
    const ext = extname(filePath).toLowerCase();
    if (ext === '.tprefab' || ext === '.prefab') return 1;
    if (ext === '.tscene' || ext === '.scene' || ext === '.fire') return 2;
    return 0;
}

function displayPath(projectPath: string, file: string): string {
    return relative(projectPath, file).replace(/\\/g, '/');
}

interface RefreshReceipt {
    refreshStatus: 'refreshed' | 'not-needed' | 'skipped';
    refreshReason?: string;
    refreshFailures?: { file: string; message: string }[];
}

async function refreshWrittenAssets(projectPath: string, written: ReadonlySet<string>): Promise<RefreshReceipt> {
    if (!written.size) return { refreshStatus: 'not-needed' };
    // Publish aliases (including .meta-only alias writes) before importing prefabs and scenes that reference them.
    const sourceWritten = new Set<string>();
    const sourceSet = new Set<string>();
    for (const file of written) {
        if (/\.meta$/i.test(file)) {
            sourceSet.add(file.replace(/\.meta$/i, ''));
        } else {
            sourceWritten.add(file);
            sourceSet.add(file);
        }
    }
    const sources = [...sourceSet].sort((a, b) => {
        const tierA = sourceWritten.has(a) ? refreshTier(a) : 0;
        const tierB = sourceWritten.has(b) ? refreshTier(b) : 0;
        return tierA - tierB;
    });
    const failure = (source: string, error: unknown) => ({
        file: displayPath(projectPath, source),
        message: error instanceof Error ? error.message : String(error),
    });
    let loaded;
    try {
        loaded = await loadAssets();
    } catch (error) {
        return {
            refreshStatus: 'skipped', refreshReason: 'Asset pipeline unavailable',
            refreshFailures: sources.map(source => failure(source, error)),
        };
    }
    const { assetDBManager, assetManager } = loaded;
    if (!assetDBManager?.ready) return { refreshStatus: 'skipped', refreshReason: 'AssetDB is not ready' };
    const mount = assetDBManager.assetDBInfo?.assets?.target;
    if (!mount || !(await sameDirectoryPath(mount, join(projectPath, 'assets')))) {
        return { refreshStatus: 'skipped', refreshReason: 'AssetDB is not mounted on this project' };
    }
    if (typeof assetManager?.refreshAsset !== 'function') {
        return { refreshStatus: 'skipped', refreshReason: 'refreshAsset is unavailable' };
    }
    const failures = [];
    for (const source of sources) {
        try {
            await assetManager.refreshAsset(source);
        } catch (error) {
            failures.push(failure(source, error));
        }
    }
    return failures.length
        ? { refreshStatus: 'skipped', refreshReason: 'Some assets failed to refresh', refreshFailures: failures }
        : { refreshStatus: 'refreshed' };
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
                files: z.array(z.string()).min(1).optional().describe('Relative or absolute file paths to validate. Defaults to the whole project.'),
                fix: z.boolean().optional().describe('Automatically allocate missing .meta aliases and fix canonical asset references.'),
                strict: z.boolean().optional().describe('Prepare built-in class manifest and escalate to runtime resolution when needed.'),
            },
            outputSchema: z.any(),
            handler: async (args) => {
                const projectPath = getProjectPath();
                const files = Array.isArray(args.files) ? (args.files as string[]) : undefined;
                if (files && files.length === 0) {
                    return {
                        status: 'error',
                        message: 'files must not be empty; omit files to validate the whole project',
                        files: [],
                        diagnostics: [],
                        fixes: [],
                        refreshStatus: 'not-needed',
                    };
                }
                const fix = Boolean(args.fix);
                const strict = Boolean(args.strict);
                const enginePath = await resolveEnginePath(projectPath);
                const { prepareFormatDefaults } = await loadFormatDefaults();
                await prepareFormatDefaults({ projectPath, enginePath });
                const { validate, validateStrict } = await loadTscene();
                const written = new Set<string>();
                const onWrite = fix ? (path: string) => { written.add(resolve(projectPath, path)); } : undefined;
                const options = { projectPath, enginePath, files, fix, onWrite };
                let result;
                try {
                    result = strict ? await validateStrict(options) : validate(options);
                } catch (error) {
                    if (!written.size) throw error;
                    result = {
                        status: 'error',
                        message: error instanceof Error ? error.message : String(error),
                        files: [], diagnostics: [], fixes: [],
                    };
                }
                const refresh = await refreshWrittenAssets(projectPath, written);
                if (!fix) return { ...result, ...refresh };
                const writtenFiles = [...written].map(file => displayPath(projectPath, file));
                return {
                    ...result,
                    writtenFiles,
                    touchedMetas: writtenFiles.filter(file => file.endsWith('.meta')),
                    ...refresh,
                };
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
                const mutated = inPlace && !dryRun && report.committed !== false
                    && report.status !== 'error' && report.status !== 'not-found'
                    && (report.files.length > 0 || (report.migration?.updatedFiles.length ?? 0) > 0);
                if (mutated) {
                    await refreshAssetBestEffort(resolve(projectPath, 'assets'));
                    try {
                        // A scene worker stopped before the conversion does not bring its old document back.
                        const { getSceneWorkerLifecycle } = await importPackModule<typeof import('../core/scene/main-process/lifecycle-registry')>('scene', 'core/scene/main-process/lifecycle-registry');
                        getSceneWorkerLifecycle()?.clearReopenOnStart();
                    } catch {
                        // Preserve the conversion report even if the scene pack is unavailable.
                    }
                }
                return report as unknown as Record<string, unknown>;
            },
        },
    ];
}
