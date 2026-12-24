import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileFunction } from 'node:vm';
import { ENGINE_DEV_CACHE_RELATIVE_PATH } from '../constants';
import { metadataRulesPath } from '../identity';
import { readMetadataRules } from '../rules';
import { ClassInfo } from '../types';
import { extractPureRuntimeMetadata, RuntimeModuleSource } from './extract';
import { runEngineSemanticsProbe } from './probe';
import { installMemoryStorage } from './storage';

export interface RuntimeCompilationContext {
    loaderContext: unknown;
    cceModuleMap: Record<string, unknown>;
    /** Source identities for all scripts, including transitive internal dependencies. */
    modules: RuntimeModuleSource[];
    /** Scripts to import explicitly. Defaults to the user scripts in modules. */
    entryUrls?: string[];
    customLayers?: { name: string; value: number }[];
}

export interface RuntimeExtractRequest {
    enginePath: string;
    projectPath?: string;
    toolRoot?: string;
    builtinOnly?: boolean;
    context?: RuntimeCompilationContext;
    resultFile?: string;
}

export interface RuntimeExtractResult {
    builtinClasses: Record<string, ClassInfo>;
    userClasses: Record<string, ClassInfo>;
    semanticsDigest: string;
    failedModules: { file: string; error: string }[];
    peakMemoryBytes: number;
}

export function normalizeSourceKey(filePath: string): string {
    const resolved = resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function indexChunkSources(imports: Record<string, unknown>, workspace: string): Map<string, string> {
    const chunkSources = new Map<string, string>();
    for (const [url, target] of Object.entries(imports)) {
        if (!url.startsWith('file:') || typeof target !== 'string') continue;
        chunkSources.set(normalizeSourceKey(resolve(workspace, target)), fileURLToPath(url));
    }
    return chunkSources;
}

export async function runWorkerExtraction(request: RuntimeExtractRequest): Promise<RuntimeExtractResult> {
    const tempWritableDir = mkdtempSync(join(tmpdir(), 'cocos-meta-'));
    try {
        const extensions = require('../../engine/editor-extends');
        (globalThis as any).EditorExtends = extensions;
        if (extensions.UuidUtils?.compressUUID && !extensions.UuidUtils.compressUuid) {
            extensions.UuidUtils.compressUuid = extensions.UuidUtils.compressUUID;
        }

        const preload = require('cc/preload');
        await preload.default({
            engineRoot: request.enginePath,
            engineDev: join(request.enginePath, ENGINE_DEV_CACHE_RELATIVE_PATH),
            writablePath: tempWritableDir,
            requiredModules: ['cc', 'cc/editor/serialization', 'cc/editor/populate-internal-constants'],
        });

        const cc = require('cc');
        if (cc.game?.inited) {
            throw new Error('Metadata extraction must not initialize cc.game');
        }
        cc.game.init = () => {
            throw new Error('game.init is forbidden during metadata extraction');
        };
        installMemoryStorage(cc.sys);

        const netModule = require('node:net');
        netModule.Server.prototype.listen = () => {
            throw new Error('Network servers are forbidden during metadata extraction');
        };
        const childProcess = require('node:child_process');
        for (const fnName of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
            childProcess[fnName] = () => {
                throw new Error('Child processes are forbidden during metadata extraction');
            };
        }

        const rules = readMetadataRules(metadataRulesPath(request.toolRoot));
        const probe = runEngineSemanticsProbe(cc);
        const emptySources = new Map<any, RuntimeModuleSource>();
        const builtinOnly = request.builtinOnly || !request.context;
        const builtinClasses = extractPureRuntimeMetadata(cc, rules, emptySources, builtinOnly
            ? { captureInstances: require('../../engine/editor-extends/utils/serialize').serialize }
            : {});

        if (builtinOnly || !request.context) {
            return {
                builtinClasses,
                userClasses: Object.create(null),
                semanticsDigest: probe.digest,
                failedModules: [],
                peakMemoryBytes: process.resourceUsage().maxRSS * 1024,
            };
        }

        const context = request.context;
        if (Array.isArray(context.customLayers)) {
            for (const layer of context.customLayers) {
                const bit = Math.log2(layer.value >>> 0);
                if (Number.isInteger(bit)) {
                    cc.Layers.addLayer(layer.name, bit);
                }
            }
        }

        (globalThis as any).self = globalThis;
        (globalThis as any).Editor = { Project: { path: request.projectPath ?? '' } };

        const activeSource = new AsyncLocalStorage<string>();
        const moduleMap = new Map<string, RuntimeModuleSource>();
        for (const mod of context.modules) {
            moduleMap.set(normalizeSourceKey(mod.file), mod);
        }

        const originalRoot = cc.director.root;
        const registrationRoot = Object.freeze({ pipelineEvent: new cc.PipelineEventProcessor() });
        Object.defineProperty(cc.director, 'root', {
            configurable: true,
            get: () => {
                const file = activeSource.getStore();
                return file && moduleMap.get(normalizeSourceKey(file))?.path === 'db://internal/default_renderpipeline/builtin-pipeline.ts'
                    ? registrationRoot
                    : originalRoot;
            },
        });

        const sources = new Map<any, RuntimeModuleSource>();
        const onRegistered = (ctor: any) => {
            const file = activeSource.getStore();
            const source = file ? moduleMap.get(normalizeSourceKey(file)) : undefined;
            if (source && !source.path?.startsWith('db://internal/')) {
                sources.set(ctor, source);
            }
        };
        extensions.on('class-registered', onRegistered);

        const runModule = (file: string, execute: () => unknown) =>
            activeSource.run(file, () => {
                const before = new Set(Object.values(cc.js._idToClass));
                const result = execute();
                for (const ctor of Object.values(cc.js._idToClass)) {
                    if (!before.has(ctor) && !sources.has(ctor)) {
                        onRegistered(ctor);
                    }
                }
                return result;
            });

        const { Executor } = require('@cocos/lib-programming/dist/executor');
        const { QuickPackLoader, QuickPackLoaderContext } = require('@cocos/creator-programming-quick-pack/lib/loader');
        const loaderContext = QuickPackLoaderContext.deserialize(context.loaderContext);
        const loader = new QuickPackLoader(loaderContext);
        await loader.reload();
        const importMap = await loader.loadImportMap();

        const chunkSources = indexChunkSources((importMap.imports ?? {}) as Record<string, unknown>, loaderContext.workspace);

        const failedModules: { file: string; error: string }[] = [];
        const executor = await Executor.create({
            importEngineMod: (id: string) => preload.loadDynamic(id),
            quickPackLoaderContext: loaderContext,
            cceModuleMap: context.cceModuleMap,
            importExceptionHandler: (error: unknown) => {
                failedModules.push({ file: activeSource.getStore() ?? '<unknown>', error: String(error) });
            },
            packModuleEvaluator: {
                async evaluate(file: string) {
                    const code = await readFile(file, 'utf8');
                    const sourceFile = chunkSources.get(normalizeSourceKey(file)) ?? file;
                    const evaluateChunk = compileFunction(code, ['System'], { filename: file });
                    // SystemJS runs the body after registration, outside this call: carry the file identity over to it.
                    const system = Object.create((globalThis as any).System);
                    system.register = (...args: any[]) => {
                        const declareAt = args.findIndex(arg => typeof arg === 'function');
                        const declare = args[declareAt];
                        args[declareAt] = (...inner: any[]) => {
                            const declared = declare(...inner);
                            const execute = declared?.execute;
                            return typeof execute === 'function'
                                ? { ...declared, execute: () => runModule(sourceFile, () => execute.call(declared)) }
                                : declared;
                        };
                        return (globalThis as any).System.register(...args);
                    };
                    return runModule(sourceFile, () => evaluateChunk(system));
                },
            },
        });

        await executor.reload();
        const entryList = context.entryUrls ?? context.modules
            .filter(m => !m.path?.startsWith('db://internal/'))
            .map(m => pathToFileURL(m.file).href);
        for (const entryUrl of entryList) {
            try {
                await executor.import(entryUrl);
            } catch (error) {
                failedModules.push({ file: entryUrl, error: String(error) });
            }
        }

        const userClasses = extractPureRuntimeMetadata(cc, rules, sources, { onlyUserSources: true });
        return {
            builtinClasses,
            userClasses,
            semanticsDigest: probe.digest,
            failedModules,
            peakMemoryBytes: process.resourceUsage().maxRSS * 1024,
        };
    } finally {
        try {
            rmSync(tempWritableDir, { recursive: true, force: true });
        } catch {
            // Best-effort cleanup of temp runtime directory.
        }
    }
}

if (require.main === module) {
    let rawInput = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
        rawInput += chunk;
    });
    process.stdin.on('end', () => {
        const request = JSON.parse(rawInput) as RuntimeExtractRequest;
        runWorkerExtraction(request)
            .then(result => {
                if (request.resultFile) {
                    writeFileSync(request.resultFile, JSON.stringify(result), 'utf8');
                    process.exit(0);
                    return;
                }
                process.stdout.write(`__COCOS_META_RESULT__${JSON.stringify(result)}\n`, () => {
                    process.exit(0);
                });
            })
            .catch(error => {
                process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
                process.exit(1);
            });
    });
}
