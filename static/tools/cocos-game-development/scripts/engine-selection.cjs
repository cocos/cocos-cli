'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { accessSync, constants, readFileSync, realpathSync, statSync } = require('node:fs');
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

function sameSdk(profile, cli) {
    return Boolean(profile.sdk && realPath(profile.sdk) === realPath(cli));
}

function projectEngineConfig(project) {
    const settings = path.join(project, 'settings/cocos.config.json');
    const file = statIfPresent(settings) ? settings : path.join(project, 'cocos.config.json');
    const config = statIfPresent(file) ? readJson(file) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`项目配置需要 JSON 对象：${file}`);
    return config.engineSdk || {};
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
    findCli, missing, projectEngineConfig, readJson, readToolProfile, realPath, resolveExecutable,
    sameSdk, selectedEngine, splitEngineSelection, statIfPresent, toolProfile,
};
