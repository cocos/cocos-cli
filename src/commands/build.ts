import chalk from 'chalk';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { BaseCommand } from './base';
import { IBuildCommandOption, BuildExitCode } from '../core/builder/@types/protected';
import type { BuildConfiguration } from '../core/builder/@types/config-export';
import { ensureMangleConfig } from '../core/builder/worker/builder/asset-handler/script/default-mangle-config';
import { existsSync, readJSONSync } from 'fs-extra';
import { gameToolPath } from './tools';
import { getEnginePathOverride, GlobalConfig, GlobalPaths } from '../global';
import { resolveBuiltinExtensionsRoot } from '../core/extension-roots';
import { resolveToRaw } from '../core/base/utils/path';

interface BuildConfigProof {
    path: string;
    sha256: string;
}

// Keep lookup paths, not just their current targets. The importer resolves
// symlinks, while the Web compiler and templates honor engineInfo overrides.
function webBuildInputs(project: string, options: IBuildCommandOption) {
    const sdk = GlobalPaths.workspace;
    const { locateEngine } = require('../../workflow/engine-path');
    const { projectEngineSettings } = require('../../workflow/engine-diagnostics');
    const engine: string = locateEngine(sdk, {
        explicitPath: getEnginePathOverride(), projectRoot: project, projectConfig: projectEngineSettings(project),
    }).path;
    if (realpathSync.native(engine) !== realpathSync.native(GlobalPaths.enginePath)) {
        throw new Error('Engine selection changed during import. Retry the playtest build.');
    }

    const entry = options.engineInfo ? options.engineInfo.typescript?.path : engine;
    if (typeof entry !== 'string' || !entry.trim()) {
        throw new Error('--playtest-proof requires a valid engineInfo.typescript.path');
    }
    const compileEngine = resolve(entry);
    // The compiler worker uses the entry as its cwd and resolves the entry
    // again there. Do not certify an ambiguous relative path.
    if (!isAbsolute(entry)) {
        const workerEntry = resolve(compileEngine, entry);
        if (!existsSync(workerEntry) || realpathSync.native(compileEngine) !== realpathSync.native(workerEntry)) {
            throw new Error('Use an absolute engineInfo.typescript.path for --playtest-proof');
        }
    }
    const splashFiles: string[] = [];
    if (options.splashScreen && (options.useSplashScreen !== false || options.preview)) {
        for (const layer of [options.splashScreen.logo, options.splashScreen.background]) {
            if (layer?.type === 'custom' && layer.image) splashFiles.push(resolve(resolveToRaw(layer.image)));
        }
    }
    return { sdk, engine, compileEngine, extensions: resolveBuiltinExtensionsRoot(), splashFiles };
}

type WebBuildOptions = IBuildCommandOption & { platform: 'web-mobile' | 'web-desktop' };

// createBuildTask skips the default merge for skipCheck. Otherwise the command
// overrides platform and common options, including an explicit false.
async function usesPropertyMangling(options: WebBuildOptions) {
    if (options.skipCheck || options.mangleProperties != null) return options.mangleProperties;
    const { default: builderConfig } = await import('../core/builder/share/builder-config');
    await builderConfig.init();
    const { platforms, common } = await builderConfig.getProject<BuildConfiguration>();
    return platforms[options.platform]?.mangleProperties ?? common.mangleProperties;
}

// Keep the gate optional. Importing for the first time may create or upgrade
// .meta files. Snapshot the inputs after that import, under the same ownership
// as the build. Launcher.build reuses the already completed import.
async function buildForPlaytest(
    project: string,
    options: WebBuildOptions,
    buildConfig: BuildConfigProof | null,
) {
    const { default: Launcher } = await import('../core/launcher');
    const launcher = new Launcher(project);
    try {
        GlobalConfig.mode = 'simple';
        await launcher.import();
        // A first Web build can install engine parts. Complete that step before
        // snapshotting the exact engine and CLI used by the launcher.
        const { ensureEnginePlatform } = await import('../core/engine/parts');
        await ensureEnginePlatform(options.platform);
        const inputs = webBuildInputs(realpathSync.native(project), options);
        // The compiler reads this project file even on its first build. Keep
        // its exact bytes in the original snapshot, unlike generated caches.
        if (await usesPropertyMangling(options)) await ensureMangleConfig(project);
        const finish = require(gameToolPath('scripts/playtest-gate.cjs')).beginBuild(project, inputs, buildConfig);
        const result = await launcher.build(options.platform, options);
        if (result.code === BuildExitCode.BUILD_SUCCESS) finish(result.dest);
        return result;
    } finally {
        await launcher.close();
    }
}

/**
 * Build 命令类
 */
export class BuildCommand extends BaseCommand {
    register(): void {
        this.program
            .command('build')
            .description('Build a Cocos project')
            .requiredOption('-j, --project <path>', 'Path to the Cocos project (required)')
            .requiredOption('-p, --platform <platform>', 'Target platform (web-desktop, web-mobile, android, ios, etc.)')
            .option('-c,--build-config <path>', 'Specify build config file path')
            .option('--playtest-proof', 'Record source and Web output hashes for the standalone playtest gate')
            .option('--ndkPath <path>', 'Android NDK path (for Android platform)')
            .option('--sdkPath <path>', 'Android SDK path (for Android platform)')
            .action(async (options: any) => {
                try {
                    const resolvedPath = this.validateProjectPath(options.project);
                    const recordPlaytest = options.playtestProof;
                    delete options.playtestProof;
                    if (recordPlaytest && !['web-mobile', 'web-desktop'].includes(options.platform)) {
                        throw new Error('--playtest-proof requires web-mobile or web-desktop');
                    }

                    let buildConfig: BuildConfigProof | null = null;
                    if (options.buildConfig !== undefined) {
                        if (!existsSync(options.buildConfig)) {
                            console.error(`config: ${options.buildConfig} is not exist!`);
                            process.exit(BuildExitCode.BUILD_FAILED);
                        }
                        console.debug(`Read config from path ${options.buildConfig}...`);
                        let data;
                        if (recordPlaytest) {
                            // Hash exactly what we parse, before import or any asynchronous SDK work.
                            const path = resolve(options.buildConfig);
                            const bytes = readFileSync(path);
                            buildConfig = { path, sha256: createHash('sha256').update(bytes).digest('hex') };
                            data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
                        } else {
                            data = readJSONSync(options.buildConfig);
                        }
                        // 功能点：options 传递的值，允许覆盖配置文件内的同属性值
                        data = Object.assign(data, options);
                        // 避免修改原始 options
                        Object.assign(options, data);
                        // 移除旧的 key 方便和 configPath 未读取的情况做区分
                        delete options.buildConfig;
                    }

                    // 处理 SDK\NDK 参数
                    if (options.sdkPath || options.ndkPath) {
                        if (!options.packages) {
                            options.packages = {};
                        }
                        if (options.ndkPath) {
                            if (options.platform === 'android') {
                                if (!options.packages.android) {
                                    options.packages.android = {};
                                }
                                options.packages.android.ndkPath = options.ndkPath;
                            } else if (options.platform == 'google-play') {
                                if (!options.packages['google-play']) {
                                    options.packages['google-play'] = {};
                                }
                                options.packages['google-play'].ndkPath = options.ndkPath;
                            } else if (options.platform === 'ohos') {
                                if (!options.packages.ohos) {
                                    options.packages.ohos = {};
                                }
                                options.packages.ohos.ndkPath = options.ndkPath;
                            } else if (options.platform === 'harmonyos-next') {
                                if (!options.packages['harmonyos-next']) {
                                    options.packages['harmonyos-next'] = {};
                                }
                                options.packages['harmonyos-next'].ndkPath = options.ndkPath;
                            }
                            delete options.ndkPath; // 清理，避免传递到其他地方
                        }

                        if (options.sdkPath) {
                            if (options.platform === 'android') {
                                if (!options.packages.android) {
                                    options.packages.android = {};
                                }
                                options.packages.android.sdkPath = options.sdkPath;
                            } else if (options.platform == 'google-play') {
                                if (!options.packages['google-play']) {
                                    options.packages['google-play'] = {};
                                }
                                options.packages['google-play'].sdkPath = options.sdkPath;
                            } else if (options.platform === 'ohos') {
                                if (!options.packages.ohos) {
                                    options.packages.ohos = {};
                                }
                                options.packages.ohos.sdkPath = options.sdkPath;
                            } else if (options.platform === 'harmonyos-next') {
                                if (!options.packages['harmonyos-next']) {
                                    options.packages['harmonyos-next'] = {};
                                }
                                options.packages['harmonyos-next'].sdkPath = options.sdkPath;
                            }
                            delete options.sdkPath; // 清理，避免传递到其他地方
                        }
                    }

                    const { CocosAPI } = await import('../api/index');
                    const result = recordPlaytest
                        ? await buildForPlaytest(resolvedPath, options, buildConfig)
                        : await CocosAPI.buildProject(resolvedPath, options.platform, options);
                    if (result.code === BuildExitCode.BUILD_SUCCESS) {
                        console.log(chalk.green('✓ Build completed successfully! Build Dest: ' + result.dest));
                    } else {
                        console.error(chalk.red('✗ Build failed!'));
                    }
                    process.exit(result.code);
                } catch (error) {
                    console.error(chalk.red('Failed to build project:'), error);
                    process.exit(1);
                }
            });
    }
}

export default BuildCommand;
