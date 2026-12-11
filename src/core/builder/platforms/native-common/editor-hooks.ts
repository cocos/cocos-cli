import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pink from 'pink';

export interface ProgramPaths {
    cmakePath?: string;
    sdkPath?: string;
    ndkPath?: string;
    javaHome?: string;
    javaPath?: string;
}

export interface StageOptions {
    packages?: Record<string, ProgramPaths>;
}

/** Editor-only preferences must not introduce a dependency on PinK in CLI hooks. */
export function createPreStageHook(platform: string) {
    return async (options: StageOptions) => {
        const pkg = options.packages?.[platform] || {};
        const patch: ProgramPaths = {};
        const defaults: Partial<Record<keyof ProgramPaths, string>> = {
            cmakePath: 'programManager.cMake',
        };
        if (['android', 'google-play', 'huawei-agc'].includes(platform)) {
            Object.assign(defaults, {
                sdkPath: 'programManager.androidSDK',
                ndkPath: 'programManager.androidNDK',
                javaHome: 'programManager.javaHome',
            });
        } else if (platform === 'harmonyos-next') {
            Object.assign(defaults, {
                sdkPath: 'programManager.harmonyOSSDK',
                ndkPath: 'programManager.harmonyOSNDK',
            });
        }
        for (const [field, key] of Object.entries(defaults)) {
            const name = field as keyof ProgramPaths;
            if (pkg[name]) continue;
            const value = await pink.configuration.get<string>(key, 'global');
            if (typeof value === 'string' && value) {
                if (name === 'cmakePath') {
                    // The preference selects an installation/bin directory. Keep legacy executable values working.
                    const executable = process.platform === 'win32' ? 'cmake.exe' : 'cmake';
                    try {
                        if (fs.statSync(value).isDirectory()) {
                            const direct = path.join(value, executable);
                            patch.cmakePath = fs.existsSync(direct) ? direct : path.join(value, 'bin', executable);
                            continue;
                        }
                    } catch {
                        // Missing paths are validated when CMake is invoked.
                    }
                }
                patch[name] = value;
            }
        }

        const javaHome = pkg.javaHome || patch.javaHome;
        if (javaHome && !pkg.javaPath) {
            try {
                const isFile = fs.statSync(javaHome).isFile();
                const javaPath = isFile ? javaHome : path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
                if (fs.existsSync(javaPath)) {
                    patch.javaPath = javaPath;
                    // Normalize preferences, while preserving explicit API overrides.
                    if (isFile && !pkg.javaHome) patch.javaHome = path.dirname(path.dirname(javaPath));
                }
            } catch {
                // The CLI validates required tool paths when the tool is used.
            }
        }
        if (Object.keys(patch).length) return { packages: { [platform]: patch } };
    };
}
