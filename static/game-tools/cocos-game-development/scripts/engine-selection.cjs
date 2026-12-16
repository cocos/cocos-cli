'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { accessSync, closeSync, constants, openSync, readFileSync, readSync, realpathSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');

function missing(error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

function statIfPresent(name, options) {
    try {
        return statSync(name, options);
    } catch (error) {
        if (!missing(error)) throw error;
        return undefined;
    }
}

function realPath(name) {
    const absolute = path.resolve(name);
    try {
        return realpathSync.native(absolute);
    } catch (error) {
        if (!missing(error)) throw error;
        const parent = path.dirname(absolute);
        return parent === absolute ? absolute : path.join(realPath(parent), path.basename(absolute));
    }
}

function readJson(name) {
    return JSON.parse(readFileSync(name, 'utf8').replace(/^\uFEFF/, ''));
}

function resolveExecutable(command) {
    const direct = path.isAbsolute(command) || /[/\\]/.test(command);
    const roots = direct ? [''] : (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const windows = process.platform === 'win32';
    const endings = windows && !path.extname(command)
        ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
    for (const root of roots) {
        for (const suffix of endings) {
            const candidate = path.resolve(root, command + suffix);
            try {
                accessSync(candidate, windows ? constants.F_OK : constants.X_OK);
                if (statSync(candidate).isFile()) return candidate;
            } catch (error) {
                if (!missing(error) && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
            }
        }
    }
    return undefined;
}

function toolProfile(project) {
    let config;
    if (process.platform === 'darwin') {
        config = path.join(homedir(), 'Library/Application Support');
    } else if (process.platform === 'win32') {
        config = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData/Local');
    } else {
        config = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
    }
    const identity = createHash('sha256').update(realPath(project)).digest('hex');
    return path.join(config, 'cocos-game-agent', 'projects', `${identity}.json`);
}

function readToolProfile(project) {
    try {
        return readJson(toolProfile(project));
    } catch (error) {
        if (!missing(error)) throw error;
        return {};
    }
}

function selectToolPaths(profile) {
    // Older profiles also saved automatically discovered paths. Only pin known explicit choices.
    function choose(key, env) {
        if (profile[`${key}Source`] === 'explicit' && profile[key]) return profile[key];
        return env || profile[key];
    }
    return {
        node: choose('node', process.env.COCOS_AGENT_NODE) || process.execPath,
        playwright: choose('playwright', process.env.PLAYWRIGHT_MODULE),
        chrome: choose('chrome', process.env.CHROME_BIN),
    };
}

function splitEngineSelection(cli) {
    return Boolean(statIfPresent(path.join(cli, 'workflow/engine-path.js'))?.isFile());
}

function findCli(project) {
    const candidates = [project, path.join(project, 'node_modules/cocos-cli')];
    const executable = resolveExecutable('cocos');
    if (executable) {
        const bin = path.dirname(realPath(executable));
        candidates.push(bin, path.resolve(bin, '..'), path.resolve(bin, '../..'), path.join(bin, 'node_modules/cocos-cli'));
    }
    return candidates.find(root => statIfPresent(path.join(root, 'dist/cli.js'))?.isFile()
        && (splitEngineSelection(root) || statIfPresent(path.join(root, 'packages/engine'))?.isDirectory()));
}

function environmentCliSdk() {
    return process.env.COCOS_AGENT_SDK || process.env.COCOS_CLI_ROOT;
}

function selectCliSdk(project, { sdk, fallback, profile = readToolProfile(project) } = {}) {
    if (sdk) return [sdk, 'explicit'];
    if (profile.sdk && (profile.sdkSource ?? 'explicit') === 'explicit') return [profile.sdk, 'explicit'];
    const environment = environmentCliSdk();
    if (environment) return [environment, 'environment'];

    const hasCli = root => Boolean(statIfPresent(path.join(root, 'dist/cli.js'))?.isFile());
    const local = path.join(project, 'node_modules/cocos-cli');
    if (hasCli(local) && splitEngineSelection(local)) return [local, 'project'];
    const split = [[fallback, 'cli'], [profile.sdk, 'previous']].find(([candidate]) =>
        candidate && splitEngineSelection(candidate));
    if (split) {
        const config = projectEngineConfig(project);
        if (!config || typeof config !== 'object' || Array.isArray(config) || 'path' in config) return split;
    }
    const wrapper = path.join(project, 'temp/declarations/cc.d.ts');
    if (statIfPresent(wrapper)?.isFile()) {
        const fd = openSync(wrapper, 'r');
        const buffer = Buffer.alloc(16384);
        let length;
        try { length = readSync(fd, buffer, 0, buffer.length, 0); }
        finally { closeSync(fd); }
        const link = /<reference\s+path=["']([^"']*cc\.d\.ts)["']/.exec(buffer.subarray(0, length).toString('utf8'));
        const declaration = link && path.resolve(path.dirname(wrapper), link[1]);
        if (declaration && statIfPresent(declaration)?.isFile()) {
            let directory = path.dirname(realPath(declaration));
            while (directory !== path.dirname(directory)) {
                const packages = path.dirname(directory);
                if (path.basename(directory) === 'engine' && path.basename(packages) === 'packages'
                    && hasCli(path.dirname(packages)) && statIfPresent(path.join(directory, 'package.json'))?.isFile()) {
                    return [path.dirname(packages), 'declaration'];
                }
                directory = packages;
            }
        }
    }
    if (hasCli(local) && statIfPresent(path.join(local, 'packages/engine/package.json'))?.isFile()) return [local, 'project'];
    if (fallback) return [fallback, 'cli'];
    if (profile.sdk) return [profile.sdk, 'previous'];
    return [findCli(project), 'discovered'];
}

function sameSdk(profile, cli) {
    return Boolean(profile.sdk && realPath(profile.sdk) === realPath(cli));
}

// Match ConfigurationManager.relocateLegacyRootConfig without migrating the project.
// Object fields merge recursively. Arrays, scalars and explicit null replace the old field.
function mergeSection(previous, next) {
    const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!record(previous) || !record(next)) return next;
    const merged = { ...previous, ...next };
    for (const key of Object.keys(next)) {
        if (Object.hasOwn(previous, key)) merged[key] = mergeSection(previous[key], next[key]);
    }
    return merged;
}

function projectConfigSection(project, section) {
    let value = {};
    let mtimeMs;
    for (const name of ['cocos.config.json', 'settings/cocos.config.json']) {
        const file = path.join(project, name);
        const info = statIfPresent(file);
        if (!info) continue;
        const config = readJson(file);
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`项目配置需要 JSON 对象：${file}`);
        if (Object.hasOwn(config, section)) value = mergeSection(value, config[section]);
        mtimeMs = Math.max(mtimeMs ?? 0, info.mtimeMs);
    }
    return { value, mtimeMs };
}

function projectEngineConfig(project) {
    return projectConfigSection(project, 'engineSdk').value;
}

function selectedEngine(project, sdk, node, explicit) {
    const cli = realPath(sdk);
    if (!splitEngineSelection(cli)) {
        const legacy = realPath(path.join(cli, 'packages/engine'));
        if (!statIfPresent(path.join(legacy, 'package.json'))?.isFile()) {
            throw new Error(`找不到 CLI 的引擎选择入口或旧版一体式 SDK：${cli}`);
        }
        if (explicit && realPath(explicit) !== legacy) throw new Error(`旧版一体式 SDK 不支持独立引擎路径：${cli}`);
        return { path: legacy };
    }
    const executable = resolveExecutable(node || process.env.COCOS_AGENT_NODE || process.execPath);
    if (!executable) throw new Error('定位本工程使用的引擎需要 Node，请用 --node 指定。');
    const script = `
const fs = require('node:fs');
const [root, projectRoot, explicitPath] = process.argv.slice(1);
try {
    const { resolveEngineSelection } = require(require('node:path').join(root, 'workflow/engine-path.js'));
    const projectConfig = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify(resolveEngineSelection(root, { projectRoot, explicitPath, projectConfig })));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
`;
    const args = ['-e', script, '--', cli, project];
    if (explicit) args.push(realPath(path.resolve(project, explicit)));
    const result = spawnSync(executable, args, { input: JSON.stringify(projectEngineConfig(project)), encoding: 'utf8', timeout: 15_000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim().slice(0, 1500) || `无法确定 CLI 引擎：${cli}`);
    return JSON.parse(result.stdout);
}

module.exports = {
    environmentCliSdk, findCli, missing, projectConfigSection, projectEngineConfig, readJson, readToolProfile, realPath, resolveExecutable,
    sameSdk, selectCliSdk, selectedEngine, selectToolPaths, splitEngineSelection, statIfPresent, toolProfile,
};
