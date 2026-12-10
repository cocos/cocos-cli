#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const base = require('./install.cjs');
const engines = require('./scripts/engine-selection.cjs');

// Keep JSONC comments, formatting and explicit user choices when adding the Hook setting.
const JSONC_TOKEN = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}\[\],:]|[^"/{}\[\],:\s]+|[^\s]/g;

function workspaceSetting(project) {
    const filename = base.checkedPath(project, '.vscode/settings.json');
    const old = base.fileHash(filename);
    if (old === null) return { filename, data: Buffer.from('{\n  "chat.useHooks": true\n}\n'), old };
    const raw = fs.readFileSync(filename, 'utf8');
    const source = raw.replace(/^\uFEFF/, '');
    const tokens = [...source.matchAll(JSONC_TOKEN)].filter(token => !token[0].startsWith('//') && !token[0].startsWith('/*'));
    const clean = tokens.filter(([text], index) => text !== ',' || !/^[}\]]$/.test(tokens[index + 1]?.[0])).map(([text]) => text).join(' ');
    let settings;
    try {
        settings = JSON.parse(clean);
    } catch (error) {
        throw new Error(`请保留并核对已有工作区设置 ${filename}：${error.message}`);
    }
    if (!base.isRecord(settings)) throw new Error(`工作区设置需要 JSON 对象：${filename}`);
    if (Object.hasOwn(settings, 'chat.useHooks')) {
        if (settings['chat.useHooks'] !== true) {
            console.log('保留项目显式的 chat.useHooks 设置。要启用 PinK 自动检查，请由维护者在受信任工作区打开此项。');
        }
        return { filename, data: null, old };
    }
    const delimiter = Object.keys(settings).length ? ',' : '';
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const index = tokens[0].index + tokens[0][0].length;
    const updated = `${raw.charCodeAt(0) === 0xfeff ? '\uFEFF' : ''}${source.slice(0, index)}${newline}  "chat.useHooks": true${delimiter}${newline}${source.slice(index)}`;
    return { filename, data: Buffer.from(updated), old };
}

function progressHook(project, pinkDocs, upgrade) {
    const folder = base.checkedPath(project, '.github/hooks');
    const filename = path.join(folder, 'cocos-game-progress.json');
    const events = [['UserPromptSubmit', 5], ['PreToolUse', 5], ['PostToolUse', 5]];
    const entry = 'hooks/pink-progress-guard.cjs';
    const data = base.hookConfig(events, timeout => base.hookAction(`${base.TOOLS_PATH}/${entry}`, timeout));
    const legacy = [base.TOOLS_PATH, pinkDocs ? base.DOCS_PATH : base.SKILL_PATH].map(layout =>
        base.hookConfig(events, timeout => base.legacyAction(`${layout}/hooks/pink_progress_guard.py`, timeout)));
    if (!base.lstat(filename) && base.lstat(folder)?.isDirectory()) {
        for (const name of fs.readdirSync(folder)) {
            const existing = path.join(folder, name);
            if (name.endsWith('.json') && base.lstat(existing)?.isFile()
                && /pink[_-]progress[_-]guard\.(?:py|cjs)/.test(fs.readFileSync(existing, 'utf8'))) return;
        }
    }
    if (!base.writeHookConfig(filename, data, legacy, upgrade)) {
        console.log(`保留已有自定义 Hook：${filename}。请核对重复读取保护的接入。`);
    }
}

function isFile(filename) {
    return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
}

function ancestors(filename) {
    const parents = [];
    for (let parent = path.dirname(filename); ; parent = path.dirname(parent)) {
        parents.push(parent);
        if (path.dirname(parent) === parent) return parents;
    }
}

function detectSdk(project, fallback, saved) {
    const environment = process.env.COCOS_AGENT_SDK || process.env.COCOS_CLI_ROOT;
    if (environment) return [environment, 'environment'];
    if (saved.sdk && (saved.sdkSource ?? 'explicit') === 'explicit') return [saved.sdk, 'explicit'];
    const local = path.join(project, 'node_modules/cocos-cli');
    if (isFile(path.join(local, 'dist/cli.js')) && engines.splitEngineSelection(local)) return [local, 'project'];
    const split = [[fallback, 'cli'], [saved.sdk, 'previous']].find(([candidate]) =>
        candidate && engines.splitEngineSelection(candidate));
    if (split) {
        const config = engines.projectEngineConfig(project);
        if (!base.isRecord(config) || 'path' in config) return split;
    }
    const wrapper = path.join(project, 'temp/declarations/cc.d.ts');
    if (isFile(wrapper)) {
        const fd = fs.openSync(wrapper, 'r');
        const buffer = Buffer.alloc(16384);
        let length;
        try {
            length = fs.readSync(fd, buffer, 0, buffer.length, 0);
        } finally {
            fs.closeSync(fd);
        }
        const link = /<reference\s+path=["']([^"']*cc\.d\.ts)["']/.exec(buffer.subarray(0, length).toString('utf8'));
        if (link) {
            const declaration = path.resolve(path.dirname(wrapper), link[1]);
            if (isFile(declaration)) {
                for (const parent of ancestors(fs.realpathSync.native(declaration))) {
                    if (path.basename(parent) !== 'engine' || path.basename(path.dirname(parent)) !== 'packages') continue;
                    const sdk = path.dirname(path.dirname(parent));
                    if (isFile(path.join(sdk, 'dist/cli.js')) && isFile(path.join(parent, 'package.json'))) return [sdk, 'declaration'];
                }
            }
        }
    }
    if (isFile(path.join(local, 'dist/cli.js')) && isFile(path.join(local, 'packages/engine/package.json'))) return [local, 'project'];
    if (fallback) return [fallback, 'cli'];
    if (saved.sdk) return [saved.sdk, 'previous'];
    return [engines.findCli(project), 'discovered'];
}

function toolOverrides(values, sdk) {
    const chosen = {};
    if (sdk) {
        const root = path.resolve(sdk);
        if (!isFile(path.join(root, 'dist/cli.js'))) throw new Error('--sdk 需要含 dist/cli.js 的实际 CLI 安装目录。');
        chosen.sdk = fs.realpathSync.native(root);
    }
    for (const name of ['node', 'chrome']) {
        if (!values[name]) continue;
        const found = engines.resolveExecutable(values[name]);
        if (!found) throw new Error(`找不到 --${name} 的程序：${values[name]}`);
        chosen[name] = fs.realpathSync.native(found);
    }
    if (values.playwright) {
        const module = values.playwright;
        if (!fs.existsSync(module) && (path.isAbsolute(module) || path.dirname(module) !== '.')) {
            throw new Error(`找不到 --playwright 的模块：${module}`);
        }
        chosen.playwright = fs.existsSync(module) ? fs.realpathSync.native(path.resolve(module)) : module;
    }
    return chosen;
}

function runChecked(executable, args, options) {
    const result = spawnSync(executable, args, { encoding: 'utf8', ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        const detail = result.stderr?.trim() || result.stdout?.trim();
        throw new Error(detail || `命令未能完成：${path.basename(executable)}（退出码 ${result.status}）。`);
    }
    return result.stdout;
}

function runNpm(node, args, env) {
    // Resolve npm's JavaScript entry on Windows instead of evaluating a .cmd shim through a shell.
    const locations = [path.join(path.dirname(node), 'node_modules/npm/bin/npm-cli.js'),
        path.resolve(path.dirname(node), '../lib/node_modules/npm/bin/npm-cli.js')];
    if (process.env.npm_execpath && path.basename(process.env.npm_execpath) === 'npm-cli.js') {
        locations.unshift(process.env.npm_execpath);
    }
    const entry = locations.find(isFile);
    if (entry) {
        runChecked(node, [entry, ...args], { env, stdio: 'inherit' });
        return;
    }
    const npm = engines.resolveExecutable(path.join(path.dirname(node), 'npm')) || engines.resolveExecutable('npm');
    if (!npm || (process.platform === 'win32' && /\.(cmd|bat)$/i.test(npm))) {
        throw new Error('准备 Playwright 需要可执行的 npm。请使用随 Node.js 安装的 npm。');
    }
    runChecked(npm, args, { env, stdio: 'inherit' });
}

function prepareBrowser(project, chosen, saved) {
    const { resolvePlaywright } = require('./web-playtest/portable-tools.cjs');
    const bindings = { ...saved, ...chosen };
    const node = bindings.node || process.execPath;
    const roots = bindings.sdk ? [project, bindings.sdk] : [project];
    const version = '1.62.1';
    const shared = path.join(path.dirname(path.dirname(engines.toolProfile(project))), 'browsers', `playwright-${version}`);
    const explicit = chosen.playwright || process.env.PLAYWRIGHT_MODULE;
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    const env = { ...process.env, [pathKey]: [path.dirname(node), process.env[pathKey]].filter(Boolean).join(path.delimiter) };
    let module = resolvePlaywright(node, explicit || bindings.playwright || 'playwright', roots);
    if (explicit && !module) throw new Error(`找不到指定的 Playwright：${explicit}`);
    module ||= resolvePlaywright(node, 'playwright', [shared]);
    if (!module) {
        fs.mkdirSync(shared, { recursive: true });
        runNpm(node, ['install', '--prefix', shared, '--no-save', '--no-package-lock', '--ignore-scripts', '--no-audit', '--no-fund', `playwright@${version}`], env);
        module = resolvePlaywright(node, 'playwright', [shared]);
        if (!module) throw new Error('npm 安装结束后未找到 Playwright。');
    }
    let chrome = chosen.chrome || process.env.CHROME_BIN || bindings.chrome;
    if (!chrome) {
        const executable = runChecked(node, ['-p', 'require(process.argv[1]).chromium.executablePath()', '--', module], { env }).trim();
        const candidates = [executable];
        if (process.platform === 'darwin') {
            candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
        } else if (process.platform === 'win32') {
            for (const name of ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA']) {
                if (process.env[name]) candidates.push(path.join(process.env[name], 'Google/Chrome/Application/chrome.exe'));
            }
        }
        for (const name of ['chromium', 'chromium-browser', 'google-chrome']) {
            const candidate = engines.resolveExecutable(name);
            if (candidate) candidates.push(candidate);
        }
        chrome = candidates.find(candidate => engines.resolveExecutable(candidate));
        if (!chrome) {
            const lookup = 'require.resolve("playwright/package.json",{paths:[require("node:path").dirname(process.argv[1])]})';
            const manifest = runChecked(node, ['-p', lookup, '--', module], { env }).trim();
            const cli = path.join(path.dirname(manifest), base.readJSON(manifest).bin.playwright);
            runChecked(node, [cli, 'install', '--no-shell', 'chromium'], { env, stdio: 'inherit' });
            chrome = executable;
        }
    }
    const executable = engines.resolveExecutable(chrome);
    if (!executable) throw new Error(`Chromium 未就绪：${chrome}`);
    Object.assign(chosen, { node, playwright: module, chrome: fs.realpathSync.native(executable) });
}

function saveProfile(project, chosen, saved) {
    const filename = engines.toolProfile(project);
    const old = base.fileHash(filename);
    const profile = { node: process.execPath, ...saved, ...chosen };
    const data = base.jsonBytes(profile);
    if (old !== base.digest(data)) base.writeFile(filename, data, 0o600, old);
}

function setup(project, values) {
    base.validateNodeRuntime();
    base.validateProject(project);
    const docs = base.checkedPath(project, base.DOCS_PATH);
    const skill = base.checkedPath(project, base.SKILL_PATH);
    const pinkDocs = !(base.lstat(skill) || (base.lstat(docs)?.isDirectory() && !base.hasDocsInstall(project)));
    const workspace = workspaceSetting(project);
    const requestedTools = Boolean(values.sdk || values.engine || values.node || values.playwright || values.chrome || values['with-browser']);
    const upgrade = Boolean(values.upgrade);
    const useProject = Boolean(values['use-project-preview']);
    const installedWeb = ['web-install.json', 'web-install.pending.json'].some(name =>
        base.lstat(base.checkedPath(project, `.cocos-agent/${name}`))?.isFile());
    const managedPath = base.checkedPath(project, `${base.TOOLS_PATH}/web-playtest/bench-preview.cjs`);
    const pin = base.checkedPath(project, base.PREVIEW_PIN);
    const pinned = base.lstat(pin)?.isFile();
    const standaloneWeb = !installedWeb && base.lstat(managedPath)?.isFile()
        && base.lstat(base.checkedPath(project, `${base.TOOLS_PATH}/web-playtest/web-request.cjs`))?.isFile() && pinned;
    const legacy = !installedWeb && !standaloneWeb && pinned ? require('./legacy-web.cjs').legacyBoundWeb(project) : null;
    if (legacy && !upgrade) throw new Error('迁移已有试玩工具需要显式传 --upgrade。');
    const currentProfile = engines.readToolProfile(project);
    const saved = legacy ? {
        ...currentProfile, sdk: legacy.tools.sdk, sdkSource: 'explicit', engine: legacy.tools.engine_override ?? null,
        node: legacy.tools.node, playwright: legacy.tools.playwright, chrome: legacy.tools.chrome,
    } : currentProfile;
    const [sdk, origin] = values.sdk ? [values.sdk, 'explicit'] : detectSdk(project, values['default-sdk'], saved);
    const chosen = toolOverrides(values, sdk);
    if (values.engine && !chosen.sdk) throw new Error('--engine 需要已登记的 CLI，或同时传 --sdk。');
    let explicitEngine;
    if (chosen.sdk) {
        chosen.sdkSource = origin;
        if (values.engine) {
            explicitEngine = fs.realpathSync.native(path.resolve(values.engine));
            chosen.engine = explicitEngine;
        } else if (engines.sameSdk(saved, chosen.sdk)) {
            explicitEngine = saved.engine;
        } else if (saved.engine) {
            chosen.engine = null;
        }
        const node = process.env.COCOS_AGENT_NODE || chosen.node || saved.node || process.execPath;
        const inferred = engines.splitEngineSelection(chosen.sdk) ? process.env.COCOS_ENGINE_ROOT : undefined;
        engines.selectedEngine(project, chosen.sdk, node, explicitEngine || inferred);
    }

    const { authoredClient, projectClient } = require('./hooks/pink-project-preview.cjs');
    const authored = authoredClient(project);
    const oldAuthored = useProject || !authored ? base.checkedPath(project, 'bench-preview.py') : null;
    if (useProject && !authored) throw new Error('请提供自有 bench-preview.cjs、.js 或 .mjs；已有 Python 预览脚本保持原样。');
    if (useProject && (installedWeb || standaloneWeb || legacy)) {
        throw new Error('工程已有已登记的 Web 客户端，切换自有试玩前请核对现有试玩 Hook。');
    }
    if (!installedWeb && !standaloneWeb && !legacy && !authored && oldAuthored && base.lstat(oldAuthored)?.isFile()) {
        throw new Error('保留已有 bench-preview.py。可将其迁移为自有 JavaScript 预览并显式传 --use-project-preview。');
    }
    const needsAuthoredReview = !installedWeb && !standaloneWeb && !legacy && authored && !useProject && !pinned;
    if (needsAuthoredReview) throw new Error('已保留自有试玩命令。核对脚本后加 --use-project-preview 重新执行。');
    if (standaloneWeb && fs.readFileSync(pin, 'utf8').trim() !== base.fileHash(projectClient(project))) {
        throw new Error('保留本地修改的 Web 客户端，请核对原登记与本地差异。');
    }
    if (!installedWeb && !standaloneWeb && !legacy && authored && pinned
        && fs.readFileSync(pin, 'utf8').trim() !== base.fileHash(authored)) {
        const original = oldAuthored && base.lstat(oldAuthored)?.isFile() ? base.fileHash(oldAuthored) : null;
        if (!upgrade || !useProject || !original || fs.readFileSync(pin, 'utf8').trim() !== original) {
            throw new Error('自有试玩脚本与原登记不一致，请核对原登记与本地差异。');
        }
    }

    if (values['with-browser']) prepareBrowser(project, chosen, saved);
    const custom = !installedWeb && !standaloneWeb && !legacy && Boolean(authored);
    if (custom || standaloneWeb) {
        base.install(project, upgrade, pinkDocs);
        base.projectEntry(project, pinkDocs, upgrade);
        base.pinkStartupHook(project, pinkDocs, upgrade);
        if (standaloneWeb) {
            base.pinkFeedback(project, pinkDocs, upgrade);
            console.log('沿用本工程已登记的 Web 试玩客户端。');
        } else {
            base.pinkPlaytest(project, pinkDocs, upgrade);
        }
    } else {
        const { installClient } = require('./web-playtest/install.cjs');
        if (legacy) saveProfile(project, chosen, saved);
        installClient(project, null, { upgrade, pinkDocs, legacyFiles: legacy?.files });
    }
    if (!legacy && ((!custom && !standaloneWeb) || requestedTools)) saveProfile(project, chosen, saved);
    if ((custom || standaloneWeb) && requestedTools) {
        console.log(`工具配置已登记到 ${engines.toolProfile(project)}。现有试玩客户端需自行读取这些配置。`);
    }
    progressHook(project, pinkDocs, upgrade);
    if (workspace.data) {
        const mode = workspace.old === null ? 0o644 : fs.statSync(workspace.filename).mode & 0o777;
        base.writeFile(workspace.filename, workspace.data, mode, workspace.old);
    }
    if (chosen.sdk) {
        const args = ['--disable-warning=ExperimentalWarning', path.join(__dirname, 'scripts/engine-update.cjs'),
            '--project', project, '--cli', chosen.sdk];
        if (explicitEngine) args.push('--engine', explicitEngine);
        args.push('check');
        runChecked(process.execPath, args, { stdio: 'inherit' });
    }
    base.finishMigration(project, pinkDocs, upgrade);
    console.log(`Cocos 游戏开发 Agent 已安装到 ${project}`);
    if (!custom && !standaloneWeb) console.log('本地试玩宿主：从游戏根运行 cocos tools playtest --serve。');
}

function main(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
        sdk: { type: 'string' }, 'default-sdk': { type: 'string' }, engine: { type: 'string' }, node: { type: 'string' },
        playwright: { type: 'string' }, chrome: { type: 'string' }, 'with-browser': { type: 'boolean' },
        upgrade: { type: 'boolean' }, 'use-project-preview': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
        console.log('用法：cocos agent install [--project 工程目录] [--sdk SDK] [--upgrade] [--with-browser] [--use-project-preview]');
        return;
    }
    if (positionals.length > 1) throw new Error('安装时请只指定一个游戏工程路径。');
    setup(fs.realpathSync.native(path.resolve(positionals[0] ?? '.')), values);
}

if (require.main === module) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { main, setup };
