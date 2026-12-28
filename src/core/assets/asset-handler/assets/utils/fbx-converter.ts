import { Asset } from '@cocos/asset-db';
import { IAbstractConverter } from './model-convert-routine';
import ps from 'path';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import fs, { pathExists } from 'fs-extra';
import cp from 'child_process';
import os from 'os';
import { i18nTranslate, linkToAssetTarget } from '../../utils';
import { fbxConversionCache } from './fbx-conversion-cache';
import { verifyFbxWasm } from './fbx-wasm-integrity';
import { runFbxWasmInWorker } from './fbx-wasm-pool';
import { I18nKeys } from '../../../../../i18n/types/generated';

interface FbxWasmStats { cacheHits: number; wasmRuns: number; wasmOk: number; wasmFallback: number; wasmTotalMs: number }
const fbxWasmStats: FbxWasmStats = { cacheHits: 0, wasmRuns: 0, wasmOk: 0, wasmFallback: 0, wasmTotalMs: 0 };
export function getFbxWasmStats(): FbxWasmStats { return { ...fbxWasmStats }; }

export function isFbxMainOffloadActive(): boolean {
    return isPerfSwitchEnabled('fbxMainOffload') && process.env.COCOS_DISTRIBUTED_IMPORT_WORKER !== '1';
}

export function normalizeDirectSpawnArgs(tool: string, args: string[]): { tool: string; args: string[] } {
    const unquote = (s: string) => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
    return { tool: unquote(tool), args: args.map(unquote) };
}

interface FbxWasmModule {
    convertFbxWithWasm(options: {
        source: string;
        outputDir: string;
        preferLocalTimeSpan?: boolean;
        unitConversion?: 'geometry-level' | 'hierarchy-level' | 'disabled';
        noFlipV?: boolean;
        animationBakeRate?: number;
    }): boolean;
}

let cachedWasmModule: FbxWasmModule | null | undefined;
let cachedWasmModulePath: string | null = null;

function resolveWasmConverter(): FbxWasmModule | null {
    if (cachedWasmModule !== undefined) return cachedWasmModule;
    cachedWasmModule = null;
    const candidates: string[] = [];
    try {
        candidates.push(require.resolve('@cocos/fbx-gltf-conv-wasm'));
    } catch (err) {
        console.warn(`[fbx-wasm-conv] require.resolve('@cocos/fbx-gltf-conv-wasm') failed, trying workspace sibling path: ${(err as Error)?.message || err}`);
    }
    candidates.push(ps.resolve(__dirname, '../../../../../../../fbx-gltf-conv-wasm'));
    for (const candidate of candidates) {
        try {
            const resolvedFile = require.resolve(candidate);
            verifyFbxWasm(resolvedFile);
            const mod = require(resolvedFile);
            if (mod && typeof mod.convertFbxWithWasm === 'function') {
                cachedWasmModule = mod as FbxWasmModule;
                cachedWasmModulePath = resolvedFile;
                return cachedWasmModule;
            }
        } catch (err) {
            console.warn(`[fbx-wasm-conv] failed to load converter module from ${candidate}: ${(err as Error)?.message || err}`);
        }
    }
    return null;
}

export function createFbxConverter(options: {
    unitConversion?: 'geometry-level' | 'hierarchy-level' | 'disabled';
    animationBakeRate?: number;
    preferLocalTimeSpan?: boolean;
    smartMaterialEnabled?: boolean;
    matchMeshNames?: boolean;
}): IAbstractConverter<string> {
    const outFileName = 'out.gltf';
    let { tool: toolPath } = require('@cocos/fbx-gltf-conv');

    const temp = toolPath.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(temp)) {
        toolPath = temp;
    }

    return {
        get options() {
            return options;
        },

        get(asset: Asset, outputDir: string) {
            return ps.join(outputDir, outFileName);
        },

        async convert(asset: Asset, outputDir: string) {
            const unitConversion = options.unitConversion ?? ('geometry-level' as const);
            const smartMaterialEnabled = options.smartMaterialEnabled ?? false;
            // WASM 路径暂只覆盖 geometry-level 与关闭 smartMaterial 的参数组合，其余组合回退原生保证参数语义一致。
            if (isPerfSwitchEnabled('fbxWasmConverter') && !smartMaterialEnabled && unitConversion === 'geometry-level') {
                const wasmMod = resolveWasmConverter();
                if (wasmMod) {
                    const convOptions = {
                        source: asset.source,
                        outputDir,
                        preferLocalTimeSpan: options.preferLocalTimeSpan ?? true,
                        unitConversion: 'geometry-level' as const,
                        animationBakeRate: options.animationBakeRate ?? 0,
                        matchMeshNames: options.matchMeshNames ?? true,
                    };
                    const cache = fbxConversionCache(cachedWasmModulePath, convOptions);
                    if (cache?.restore()) {
                        fbxWasmStats.cacheHits++;
                        return true;
                    }
                    fbxWasmStats.wasmRuns++;
                    const t0 = Date.now();
                    try {
                        const wasmOk = (isPerfSwitchEnabled('fbxWasmWorkers') && cachedWasmModulePath)
                            ? await runFbxWasmInWorker(cachedWasmModulePath, convOptions)
                            : await wasmMod.convertFbxWithWasm(convOptions);
                        fbxWasmStats.wasmTotalMs += Date.now() - t0;
                        const outWasm = ps.join(outputDir, outFileName);
                        if (wasmOk && await pathExists(outWasm)) {
                            fbxWasmStats.wasmOk++;
                            cache?.publish();
                            return true;
                        }
                        console.warn(`[fbx-wasm-conv] WASM converter returned incomplete output (ok=${wasmOk}), fallback to native for ${asset.source}`);
                    } catch (err) {
                        fbxWasmStats.wasmTotalMs += Date.now() - t0;
                        console.warn(`fbx-gltf-conv-wasm fallback to native for ${asset.source}: ${(err as Error)?.message || err}`);
                    }
                    fbxWasmStats.wasmFallback++;
                }
            }
            const cliArgs: string[] = [];

            // <input file>
            cliArgs.push(quotPathArg(asset.source));

            // --unit-conversion
            cliArgs.push('--unit-conversion', options.unitConversion ?? 'geometry-level');

            // --animation-bake-rate
            cliArgs.push('--animation-bake-rate', `${options.animationBakeRate ?? 0}`);

            // --prefer-local-time-span
            // Note for boolean parameters, `--o false` does not work.
            cliArgs.push(`--prefer-local-time-span=${options.preferLocalTimeSpan ?? true}`);

            cliArgs.push(`--match-mesh-names=${options.matchMeshNames ?? true}`);

            if (options.smartMaterialEnabled ?? false) {
                cliArgs.push('--export-fbx-file-header-info');
                cliArgs.push('--export-raw-materials');
            }

            // --out
            const outFile = ps.join(outputDir, outFileName);
            await fs.ensureDir(ps.dirname(outFile));
            cliArgs.push('--out', quotPathArg(outFile));

            // --fbm-dir
            const fbmDir = ps.join(outputDir, '.fbm');
            await fs.ensureDir(fbmDir);
            cliArgs.push('--fbm-dir', quotPathArg(fbmDir));

            // --log-file
            const logFile = getLogFile(outputDir);
            await fs.ensureDir(ps.dirname(logFile));
            cliArgs.push('--log-file', quotPathArg(logFile));

            const minFbxBytesForParallel = 4 * 1024 * 1024;
            let sourceSizeForParallel = 0;
            if (isPerfSwitchEnabled('fbxParallelAnimStacks')) {
                try {
                    sourceSizeForParallel = fs.statSync(asset.source).size;
                } catch (statErr) {
                    console.warn(`[fbx-parallel-stacks] stat source failed for ${asset.source}, skip parallel check: ${(statErr as Error)?.message || String(statErr)}`);
                }
            }
            if (isPerfSwitchEnabled('fbxParallelAnimStacks') && sourceSizeForParallel >= minFbxBytesForParallel) {
                try {
                    const { convertFbxWithParallelAnimStacks, MIN_PARALLEL_FBX_BYTES } = await import('./fbx-parallel-stack-converter');
                    const directTool = normalizeDirectSpawnArgs(toolPath, []).tool;
                    const directCommonArgs = cliArgs.slice(1, -6).map(a => normalizeDirectSpawnArgs('', [a]).args[0]);
                    const parParams = {
                        tool: directTool,
                        commonArgs: directCommonArgs,
                        source: asset.source,
                        outputDir,
                        minBytes: MIN_PARALLEL_FBX_BYTES,
                    };
                    let par: Awaited<ReturnType<typeof convertFbxWithParallelAnimStacks>>;
                    if (isFbxMainOffloadActive()) {
                        const { getSharedFbxMainOffloadPool, isOffloadTransportError } = await import('./fbx-main-offload-pool');
                        try {
                            par = await getSharedFbxMainOffloadPool().parallelFbxInWorker(parParams);
                        } catch (offErr) {
                            if (!isOffloadTransportError(offErr)) throw offErr;
                            console.warn(`[fbx-main-offload] worker-thread parallel FBX transport failed for ${asset.source}, running parallel converter on main thread: ${(offErr as Error)?.message || String(offErr)}`);
                            par = await convertFbxWithParallelAnimStacks(parParams);
                        }
                    } else {
                        par = await convertFbxWithParallelAnimStacks(parParams);
                    }
                    if (par.ok) {
                        console.log(`[fbx-parallel-stacks] ${ps.basename(asset.source)} converted in ${par.groups} parallel native stack groups (stacks=${par.stackCount}, splitMs=${par.splitMs}, convMs=${par.convMs}, mergeMs=${par.mergeMs}, totalMs=${par.totalMs})`);
                        return true;
                    }
                    const reasonText = String(par.reason || '');
                    const expectedSkip = reasonText.startsWith('source size ') || reasonText.startsWith('stack count ') || reasonText.startsWith('not a Kaydara') || reasonText.includes('missing Objects or Connections');
                    if (expectedSkip) {
                        console.debug(`[fbx-parallel-stacks] parallel path skipped for ${asset.source} (${reasonText}), using single native conversion`);
                    } else {
                        console.warn(`[fbx-parallel-stacks] parallel path not used for ${asset.source}, fallback to single native conversion: ${reasonText}`);
                    }
                } catch (err) {
                    console.warn(`[fbx-parallel-stacks] unexpected error for ${asset.source}, fallback to single native conversion: ${(err as Error)?.message || String(err)}`);
                }
            }
            let callOk = await callFbxGLTFConv(toolPath, cliArgs, outputDir, isPerfSwitchEnabled('fbxNativeHighPriority'));
            if (callOk && !(await pathExists(outFile))) {
                callOk = false;
                console.error(`Tool FBX-glTF-conv ends abnormally(spawn ${toolPath} ${cliArgs.join(' ')}).`);
            }

            return callOk;
        },

        async printLogs(asset, outputDir) {
            const logFile = getLogFile(outputDir);

            if (await pathExists(logFile)) {
                let logs: IFbxGlTfConvLog | undefined;
                try {
                    logs = await fs.readJson(logFile);
                } catch {
                    console.debug('No logs are generated, it should not happen indeed.');
                }
                if (Array.isArray(logs)) {
                    // We are lazy here.
                    // If any exception happen due to log printing.
                    // We simply ignore.
                    try {
                        printConverterLogs(logs, asset);
                    } catch (err) {
                        console.error(err);
                    }
                }
            }
        },
    };

    function quotPathArg(p: string) {
        return `"${p}"`;
    }

    function handleConvCloseResult(output: string, errOutput: string, code: number | null): boolean {
        if (output) {
            console.log(output);
        }
        if (errOutput) {
            console.error(errOutput);
        }
        // non-zero exit code is failure
        if (code === 0) {
            return true;
        }
        if (code === 1) {
            // Defined by FBX-glTF-conv: Error happened, result may not complete, but errors are logged.
        } else if (code === 3221225781) {
            console.error(i18nTranslate('importer.fbx.fbx_gltf_conv.missing_dll'));
        } else if (code === 126 && process.platform === 'darwin') {
            console.error(i18nTranslate('importer.fbx.fbx_gltf_conv.bad_cpu'));
        } else {
            console.error(`FBX-glTF-conv existed with unexpected non-zero code ${code}`);
        }
        return false;
    }

    function callFbxGLTFConvLocal(tool: string, args: string[], cwd: string, highPriority = false) {
        return new Promise<boolean>((resolve, reject) => {
            let child: cp.ChildProcess;
            if (highPriority) {
                const direct = normalizeDirectSpawnArgs(tool, args);
                child = cp.spawn(direct.tool, direct.args, {
                    cwd,
                    shell: false,
                });
                const pid = child.pid;
                if (typeof pid === 'number') {
                    try {
                        os.setPriority(pid, os.constants.priority.PRIORITY_HIGH);
                    } catch (err) {
                        console.warn(`[fbx-converter] setPriority HIGH failed on pid ${pid}, continuing at current priority: ${(err as Error)?.message || String(err)}`);
                    }
                } else {
                    console.warn('[fbx-converter] child.pid undefined on highPriority spawn, cannot apply priority');
                }
            } else {
                child = cp.spawn(quotPathArg(tool), args, {
                    cwd,
                    shell: true,
                });
            }

            let output = '';
            if (child.stdout) {
                child.stdout.on('data', (data) => (output += data));
            }
            let errOutput = '';
            if (child.stderr) {
                child.stderr.on('data', (data) => (errOutput += data));
            }
            child.on('error', reject);
            child.on('close', (code) => {
                resolve(handleConvCloseResult(output, errOutput, code));
            });
        });
    }

    function callFbxGLTFConv(tool: string, args: string[], cwd: string, highPriority = false): Promise<boolean> {
        if (isFbxMainOffloadActive()) {
            return (async () => {
                try {
                    const { getSharedFbxMainOffloadPool, isOffloadTransportError } = await import('./fbx-main-offload-pool');
                    try {
                        const r = await getSharedFbxMainOffloadPool().spawnInWorker(tool, args, cwd, highPriority);
                        return handleConvCloseResult(r.output, r.errOutput, r.code);
                    } catch (innerErr) {
                        if (!isOffloadTransportError(innerErr)) throw innerErr;
                        console.warn(`[fbx-main-offload] worker spawn transport failed for ${tool}, fallback to local main-thread spawn: ${(innerErr as Error)?.message || String(innerErr)}`);
                        return await callFbxGLTFConvLocal(tool, args, cwd, highPriority);
                    }
                } catch (outerErr) {
                    throw outerErr;
                }
            })();
        }
        return callFbxGLTFConvLocal(tool, args, cwd, highPriority);
    }

    function getLogFile(outputDir: string) {
        return ps.join(outputDir, 'log.json');
    }

    function printConverterLogs(logs: IFbxGlTfConvLog, asset: Asset) {
        const getLogger = (level: number) => {
            let logger: (text: string) => void;
            switch (level) {
                case FbxGlTfConvLogLevel.verbose:
                    logger = console.debug;
                    break;
                case FbxGlTfConvLogLevel.info:
                    logger = console.log;
                    break;
                case FbxGlTfConvLogLevel.warning:
                    logger = console.warn;
                    break;
                case FbxGlTfConvLogLevel.error:
                case FbxGlTfConvLogLevel.fatal:
                default:
                    logger = console.error;
                    break;
            }
            return (text: string) => {
                logger.call(console, addAssetMark(text, asset));
            };
        };
        const inheritTypeMessageCode = 'unsupported_inherit_type';
        const mergedInheritTypeMessages: Record<string, string[]> = {};
        for (const { level, message } of logs) {
            const logger = getLogger(level);
            if (typeof message === 'string') {
                logger(message);
            } else {
                const code = message.code;
                if (code === inheritTypeMessageCode) {
                    const type = message.type;
                    const node = message.node;
                    if (!(type in mergedInheritTypeMessages)) {
                        mergedInheritTypeMessages[type] = [];
                    }
                    mergedInheritTypeMessages[type].push(node);
                } else if (typeof code === 'string') {
                    logger(getI18nMessage(code, message));
                } else {
                    logger(JSON.stringify(message, undefined, 2));
                }
            }
        }
        for (const [type, nodes] of Object.entries(mergedInheritTypeMessages)) {
            getLogger(FbxGlTfConvLogLevel.verbose)(
                getI18nMessage(inheritTypeMessageCode, {
                    type,
                    nodes,
                }),
            );
        }
    }

    function getI18nMessage(code: string, message?: any) {
        return i18nTranslate(`importer.fbx.fbxGlTfConv.${code}` as I18nKeys, message);
    }

    function addAssetMark(text: string, asset: Asset) {
        return `${text} [${linkToAssetTarget(asset.uuid)}]`;
    }
}

type IFbxGlTfConvLog = Array<{
    level: number;
    message: string | (Record<string, string> & { code?: string });
}>;

enum FbxGlTfConvLogLevel {
    verbose,
    info,
    warning,
    error,
    fatal,
}
