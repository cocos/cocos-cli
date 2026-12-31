'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { accessSync, closeSync, constants, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } = require('node:fs');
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

// These tools call the selected runtime directly, bypassing the npm entry.
// Only a downloaded runtime owns a component store. Full and legacy SDKs
// must keep working without a component manager.
function sdkComponentManagerPath(sdk) {
    if (!statIfPresent(path.join(sdk, '.cli-components/cli.json'))?.isFile()) return undefined;
    return path.resolve(sdk, 'dist/entry/components.js');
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

// Copied game tools must detect configuration changes without loading SDK code in a hook.
// The selected CLI still owns parsing, validation and directory selection.
function globalEngineConfigPath() {
    return path.resolve(process.env.COCOS_ENGINE_STORE || path.join(homedir(), '.cocos', 'engines'), 'config.json');
}

function selectCliSdk(project, { sdk, fallback, engineOverride, profile = readToolProfile(project) } = {}) {
    if (sdk) return [sdk, 'explicit'];
    if (profile.sdk && (profile.sdkSource ?? 'explicit') === 'explicit') return [profile.sdk, 'explicit'];
    const environment = environmentCliSdk();
    if (environment) return [environment, 'environment'];

    const hasCli = root => Boolean(statIfPresent(path.join(root, 'dist/cli.js'))?.isFile());
    const local = path.join(project, 'node_modules/cocos-cli');
    if (hasCli(local) && splitEngineSelection(local)) return [local, 'project'];
    const split = [[fallback, 'cli'], [profile.sdk, 'previous']].find(([candidate]) =>
        candidate && splitEngineSelection(candidate));
    // Let the split CLI resolve current configuration before consulting an old declaration.
    if (split) {
        const [candidate] = split;
        if (engineOverrideFor(candidate, engineOverride, sameSdk(profile, candidate) && profile.engine).value) return split;
        if (projectEngineConfig(project) !== undefined || statIfPresent(globalEngineConfigPath())) return split;
    }
    const wrapper = path.join(project, 'temp/declarations/cc.d.ts');
    if (statIfPresent(wrapper)?.isFile()) {
        if (split) {
            // Legacy settings need a migration diagnostic from the CLI.
            const legacy = projectConfigSection(project, 'engineSdk').value;
            if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy) || 'path' in legacy || 'version' in legacy) return split;
        }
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

function nonDirectoryAncestor(project, relativePath) {
    const parts = relativePath.split('/').slice(0, -1);
    let current = project;
    for (const part of parts) {
        current = path.join(current, part);
        try {
            if (!statSync(current).isDirectory()) return current;
        } catch (error) {
            if (error?.code === 'ENOENT') {
                // Distinguish a dangling symlink from a genuinely absent directory.
                try {
                    lstatSync(current);
                    return current;
                } catch {
                    return null;
                }
            }
            return current;
        }
    }
    return null;
}

function isDanglingSymlink(file) {
    try { return lstatSync(file).isSymbolicLink(); }
    catch { return false; }
}

function projectConfigSection(project, section, { local = false, onSection } = {}) {
    let value = {};
    let mtimeMs;
    const sources = ['cocos.config.json', 'settings/cocos.config.json'];
    if (local) sources.push('profiles/cocos.config.json');
    for (const name of sources) {
        const file = path.join(project, name);
        let info;
        try { info = statSync(file); }
        catch (error) {
            if (error?.code === 'ENOENT') {
                const blocked = nonDirectoryAncestor(project, name);
                if (!blocked) continue;
                const notDir = new Error(`ENOTDIR: not a directory, stat '${file}' (${blocked})`);
                notDir.code = 'ENOTDIR';
                throw notDir;
            }
            throw error;
        }
        const config = readJson(file);
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`项目配置需要 JSON 对象：${file}`);
        if (Object.hasOwn(config, section)) {
            // Staging and hashing both index rewrites by the native relative
            // path. The source list above uses "/" even on Windows.
            onSection?.(path.relative(project, file), config);
            value = mergeSection(value, config[section]);
        }
        mtimeMs = Math.max(mtimeMs ?? 0, info.mtimeMs);
    }
    return { value, mtimeMs };
}

function configuredEngine(file) {
    if (!statIfPresent(file)) return undefined;
    const config = readJson(file).engineSdk;
    if (config === undefined) return undefined;
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error(`Expected an engineSdk object in ${file}`);
    }
    return config.selection;
}

function projectEngineConfig(project) {
    return configuredEngine(path.join(project, 'package.json'));
}

// Mirror core/tscene/format-registry. The legacy root config is pending migration.
function projectSceneFormat(project, { strict = false } = {}) {
    let resolved;
    for (const name of ['settings/cocos.config.json', 'settings/v2/packages/project.json']) {
        let config;
        const file = path.join(project, name);
        try { config = readJson(file); }
        catch (error) {
            if (strict) {
                if (error?.code !== 'ENOENT') throw new Error(`无法读取场景格式配置 ${file}：${error.message}`, { cause: error });
                const blocked = nonDirectoryAncestor(project, name);
                if (blocked) throw new Error(`无法读取场景格式配置 ${file}：父路径不可用或不是目录（${blocked}）`, { cause: error });
                if (isDanglingSymlink(file)) throw new Error(`无法读取场景格式配置 ${file}：符号链接目标不存在`, { cause: error });
            }
            continue;
        }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            if (strict) throw new Error(`无效的场景格式配置 ${file}：配置文件根节点需要 JSON 对象。`);
            continue;
        }
        const candidates = [];
        if (Object.hasOwn(config, 'sceneFormat')) candidates.push(['sceneFormat', config.sceneFormat]);
        if (config.project && typeof config.project === 'object' && !Array.isArray(config.project)
            && Object.hasOwn(config.project, 'sceneFormat')) {
            candidates.push(['project.sceneFormat', config.project.sceneFormat]);
        }
        for (const [field, mode] of candidates) {
            if (mode === 'text' || mode === 'json') {
                if (!strict) return mode;
                resolved ??= mode;
            } else if (strict) {
                throw new Error(`无效的场景格式配置 ${file}：${field}=${JSON.stringify(mode)}（仅支持 "json" 或 "text"）。`);
            }
        }
    }
    return resolved ?? 'json';
}

function engineOverrideFor(sdk, explicit, saved) {
    if (explicit) return { value: explicit, source: 'argument' };
    if (saved) return { value: saved, source: 'binding' };
    if (process.env.COCOS_ENGINE_ROOT && splitEngineSelection(sdk)) {
        return { value: process.env.COCOS_ENGINE_ROOT, source: 'environment' };
    }
    return { source: 'project' };
}

// A pre-package.json SDK can only honor a project pin via a verified explicit directory.
function legacyEngineConfig(project, explicit) {
    const pin = projectEngineConfig(project);
    if (pin === undefined) {
        const legacy = projectConfigSection(project, 'engineSdk').value;
        if (explicit || legacy?.path !== undefined || legacy?.version !== undefined) return legacy;
        const file = globalEngineConfigPath();
        if (configuredEngine(file) !== undefined) {
            throw new Error(`当前 CLI 不支持全局 engineSdk.selection（${file}），请升级 CLI 或用 --engine-path 指定引擎。`);
        }
        return legacy;
    }
    if (!explicit) throw new Error('当前 CLI 不支持 package.json 的 engineSdk.selection，请升级 CLI 或用 --engine-path 指定匹配版本的引擎。');
    // Old SDKs cannot validate a package binding. Check its shape before
    // translating it to the version-only request those SDKs understand.
    if (pin?.type !== 'official' && pin?.type !== 'custom') throw new Error('engineSdk.selection.type must be official or custom');
    if ('path' in pin) throw new Error('engineSdk.selection.path is not supported');
    if (pin.type === 'official' && 'dirName' in pin) throw new Error('engineSdk.selection.dirName is only valid for custom engines');
    if (pin.type === 'custom' && (typeof pin.dirName !== 'string' || !pin.dirName.trim()
        || pin.dirName === '.' || pin.dirName === '..' || /[\\/:\0]/.test(pin.dirName))) {
        throw new Error('engineSdk.selection.dirName must be a single directory name');
    }
    const { version } = readJson(path.join(explicit, 'package.json'));
    if (typeof pin.version !== 'string' || !pin.version || pin.version !== version) {
        throw new Error(`engineSdk.selection.version requires ${pin?.version}; actual ${version}`);
    }
    return { version };
}

function selectedEngine(project, sdk, node, explicit, { prepare = false } = {}) {
    const cli = realPath(sdk);
    const requested = explicit && realPath(path.resolve(project, explicit));
    if (!splitEngineSelection(cli)) {
        const legacy = realPath(path.join(cli, 'packages/engine'));
        if (!statIfPresent(path.join(legacy, 'package.json'))?.isFile()) {
            throw new Error(`找不到 CLI 的引擎选择入口或旧版一体式 SDK：${cli}`);
        }
        if (requested && requested !== legacy) throw new Error(`旧版一体式 SDK 不支持独立引擎路径：${cli}`);
        legacyEngineConfig(project, requested);
        return { path: legacy };
    }
    const executable = resolveExecutable(node || process.env.COCOS_AGENT_NODE || process.execPath);
    if (!executable) throw new Error('定位本工程使用的引擎需要 Node，请用 --node 指定。');
    const script = `
const fs = require('node:fs');
const path = require('node:path');
const [root, projectRoot, mode, helper, explicitPath] = process.argv.slice(1);
(async () => {
    const { resolveEngineSelection, readProjectEngineConfig } = require(path.join(root, 'workflow/engine-path.js'));
    const request = { projectRoot, explicitPath };
    // Only old split SDKs require the caller to supply legacy settings.
    if (!readProjectEngineConfig) {
        const tools = require(helper);
        request.projectConfig = tools.legacyEngineConfig(projectRoot, explicitPath);
    }
    // Older split SDKs can select an engine but have no component installer.
    const parts = path.join(root, 'dist/core/engine/parts/index.js');
    if (mode === 'prepare' && fs.existsSync(parts)) {
        console.log = console.error; // Keep SDK download progress out of the JSON result.
        await require(parts).prepareEngine(request);
    }
    process.stdout.write(JSON.stringify(resolveEngineSelection(root, request)));
})().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
`;
    const args = ['-e', script, '--', cli, project, prepare ? 'prepare' : 'inspect', __filename];
    if (requested) args.push(requested);
    const result = spawnSync(executable, args, { encoding: 'utf8',
        timeout: prepare ? 300_000 : 15_000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim().slice(0, 1500) || `无法确定 CLI 引擎：${cli}`);
    const selection = JSON.parse(result.stdout);
    if (requested && realPath(selection.path) !== requested) {
        throw new Error('SDK 返回的引擎目录与本次指定的引擎不一致。');
    }
    return selection;
}

// A CLI --engine-path is a one-shot selection. Only the learning tool's own
// --engine option should update its saved binding.
function inspectionEngineOverride(project, args) {
    const explicit = args['engine-path'];
    if (explicit === undefined) return undefined;
    if (args.engine !== undefined) throw new Error('请单独使用 --engine-path 或 --engine。');
    const [sdk] = selectCliSdk(project, { sdk: args.cli, fallback: args['default-sdk'], engineOverride: explicit });
    if (!sdk || !explicit.trim()) throw new Error('--engine-path 需要可用的 CLI 和有效的引擎目录。');
    return { cli: sdk, engine: selectedEngine(project, sdk, process.execPath, path.resolve(explicit)).path };
}

// Read the binding without loading an SDK or requiring an installed browser.
// Prompt and Stop hooks can compare these inputs even before the first build.
function playtestBinding(project, { tools, engineOverride } = {}) {
    const saved = tools ? null : readToolProfile(project);
    const candidate = tools ? tools.sdk : selectCliSdk(project, { profile: saved, engineOverride })[0];
    const sdk = candidate && realPath(candidate);
    const paths = tools || selectToolPaths(saved);
    const binding = tools ? tools.engine_override : sdk && sameSdk(saved, sdk) && saved.engine;
    const override = sdk && engineOverrideFor(sdk, engineOverride, binding);
    return { sdk, paths, override };
}

// Resolve on both sides of the host queue. The client needs no browser to
// identify its engine. The host must always use its own trusted bindings.
function resolvePlaytestEngine(project, options, { prepare = false } = {}) {
    const { sdk, paths, override } = playtestBinding(project, options);
    if (!sdk || !statIfPresent(path.join(sdk, 'dist/cli.js'))?.isFile()) {
        throw new Error('找不到本工程可构建 Web 的 SDK。用 cocos agent install --sdk <实际SDK> 登记，或设置 COCOS_AGENT_SDK。');
    }
    const node = resolveExecutable(paths.node);
    if (!node) throw new Error('找不到已登记的 Node，请运行 cocos agent install --node <Node 路径>。');
    const selection = selectedEngine(project, sdk, node, override.value, { prepare });
    const engine = realpathSync.native(selection.path);
    const manifest = path.join(sdk, 'package.json');
    const sdkVersion = statIfPresent(manifest)?.isFile() ? readJson(manifest).version : undefined;
    const split = splitEngineSelection(sdk);
    const expectsRecord = split && Boolean(statIfPresent(path.join(sdk, 'workflow/engine-diagnostics.js'))?.isFile());
    // Include how the engine was selected. An explicit host cannot silently
    // take over a project request even when the paths currently coincide.
    const engineKey = createHash('sha256').update(JSON.stringify([
        sdk, sdkVersion, split, expectsRecord, engine, selection.version, selection.revision, selection.source, override.source,
    ])).digest('hex');
    return { sdk, sdkVersion, cli: path.join(sdk, 'dist/cli.js'), node, paths, split, engine, selection, expectsRecord, engineKey };
}

function matchesPlaytestEngine(result, resolved) {
    const { sdk, sdkVersion, engine, selection, expectsRecord, engineKey } = resolved;
    const same = (name, expected) => typeof name === 'string' && path.isAbsolute(name) && realpathSync.native(name) === expected;
    try {
        if (result.engine_key !== engineKey || !same(result.sdk, sdk) || !same(result.engine, engine)) return false;
        const record = result.sdk_initialization;
        // Legacy SDKs write no initialization record. A malformed record is
        // different from an absent one, regardless of the SDK version.
        if (record === null) return !expectsRecord;
        return same(record.cli.path, sdk) && same(record.engine.path, engine) &&
            (!sdkVersion || sdkVersion === record.cli.version) &&
            (!selection.version || selection.version === record.engine.version) &&
            (selection.revision ?? null) === (record.engine.revision ?? null);
    } catch { return false; }
}

module.exports = {
    engineOverrideFor, inspectionEngineOverride, matchesPlaytestEngine, playtestBinding, resolvePlaytestEngine,
    environmentCliSdk, findCli, globalEngineConfigPath, legacyEngineConfig, mergeSection, missing, projectConfigSection, projectEngineConfig, projectSceneFormat, readJson, readToolProfile, realPath, resolveExecutable,
    sameSdk, sdkComponentManagerPath, selectCliSdk, selectedEngine, selectToolPaths, splitEngineSelection, statIfPresent, toolProfile,
};
