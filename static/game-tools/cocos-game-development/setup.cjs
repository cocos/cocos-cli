#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const base = require('./install.cjs');
const engines = require('./scripts/engine-selection.cjs');
const agent = require('./scripts/agent-release.cjs');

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

function isFile(filename) {
    return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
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
        chosen[`${name}Source`] = 'explicit';
    }
    if (values.playwright) {
        const module = values.playwright;
        if (!fs.existsSync(module) && (path.isAbsolute(module) || path.dirname(module) !== '.')) {
            throw new Error(`找不到 --playwright 的模块：${module}`);
        }
        chosen.playwright = fs.existsSync(module) ? fs.realpathSync.native(path.resolve(module)) : module;
        chosen.playwrightSource = 'explicit';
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
    const tools = engines.selectToolPaths(bindings);
    const node = engines.resolveExecutable(tools.node);
    if (!node) throw new Error(`找不到指定的 Node：${tools.node}`);
    const roots = bindings.sdk ? [project, bindings.sdk] : [project];
    const version = '1.62.1';
    const shared = path.join(path.dirname(path.dirname(engines.toolProfile(project))), 'browsers', `playwright-${version}`);
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    const env = { ...process.env, [pathKey]: [path.dirname(node), process.env[pathKey]].filter(Boolean).join(path.delimiter) };
    let module = resolvePlaywright(node, tools.playwright || 'playwright', roots);
    if (!module && (bindings.playwrightSource === 'explicit' || process.env.PLAYWRIGHT_MODULE)) {
        throw new Error(`找不到指定的 Playwright：${tools.playwright}`);
    }
    module ||= resolvePlaywright(node, 'playwright', [shared]);
    if (!module) {
        fs.mkdirSync(shared, { recursive: true });
        runNpm(node, ['install', '--prefix', shared, '--no-save', '--no-package-lock', '--ignore-scripts', '--no-audit', '--no-fund', `playwright@${version}`], env);
        module = resolvePlaywright(node, 'playwright', [shared]);
        if (!module) throw new Error('npm 安装结束后未找到 Playwright。');
    }
    let chrome = tools.chrome;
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

function saveProfile(project, chosen, saved, write) {
    const filename = engines.toolProfile(project);
    const old = base.fileHash(filename);
    const profile = { node: process.execPath, ...saved, ...chosen, agentRoot: __dirname };
    const data = base.jsonBytes(profile);
    if (old !== base.digest(data)) write(filename, data, 0o600, old);
}

function setup(project, values) {
    base.validateNodeRuntime();
    const { major } = require('./scripts/game-profile.cjs').identify(project);
    if (major && major !== 4) {
        throw new Error('此工程不使用 Cocos 4.x 托管构建。请用 cocos tools profile --guide 查看对应版本的开发与验收路径。');
    }
    base.validateProject(project);
    const previous = agent.installed(project, true);
    const sceneFormat = engines.projectSceneFormat(project, { strict: true });
    const release = agent.release(__dirname, sceneFormat);
    base.checkFormatUpgrade(previous, release, sceneFormat);
    const docs = base.checkedPath(project, base.DOCS_PATH);
    const skill = base.checkedPath(project, base.SKILL_PATH);
    const pinkDocs = !(base.lstat(skill) || (base.lstat(docs)?.isDirectory() && !base.hasDocsInstall(project)));
    // An explicit host adds a registration. Re-installing or upgrading retains the project's choices.
    const host = values.host;
    if (host !== undefined && !['pink', 'codex', 'claude'].includes(host)) throw new Error('选择 --host pink、codex 或 claude。');
    const selected = new Set(previous?.hosts ?? (previous || !host ? ['pink'] : []));
    if (host) selected.add(host);
    const pink = selected.has('pink');
    const hosts = pink && selected.size === 1 ? undefined : [...selected];
    const workspace = pink && workspaceSetting(project);
    const requestedTools = Boolean(values.sdk || values.engine || values.node || values.playwright || values.chrome || values['with-browser']);
    const migration = base.migrationOptions(values);
    const { upgrade } = migration;
    const useProject = Boolean(values['use-project-preview']);
    const installedWeb = ['web-install.json', 'web-install.pending.json'].some(name =>
        base.lstat(base.checkedPath(project, `.cocos-agent/${name}`))?.isFile());
    const managedPath = base.checkedPath(project, `${base.TOOLS_PATH}/web-playtest/bench-preview.cjs`);
    const pin = base.checkedPath(project, base.PREVIEW_PIN);
    const pinned = base.lstat(pin)?.isFile();
    const standaloneWeb = !installedWeb && base.lstat(managedPath)?.isFile()
        && base.lstat(base.checkedPath(project, `${base.TOOLS_PATH}/web-playtest/web-request.cjs`))?.isFile() && pinned;
    const legacy = !installedWeb && !standaloneWeb && pinned ? require('./legacy-web.cjs').legacyBoundWeb(project) : null;
    if (installedWeb || legacy) {
        // The Python and Node launchers cannot own the same pin. Check before
        // provisioning any tools or changing the project's machine bindings.
        const { checkLegacyWeb, webInstall } = require('./web-playtest/install.cjs');
        const receipt = base.checkedPath(project, webInstall);
        checkLegacyWeb(project, legacy?.files ?? (base.lstat(receipt) ? base.readJSON(receipt) : {}), migration);
    }
    const { assertManagedProtocol, authoredClient, projectClient } = require('./hooks/pink-project-preview.cjs');
    const authored = authoredClient(project);
    const oldAuthored = !authored ? base.checkedPath(project, 'bench-preview.py') : null;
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
    if (standaloneWeb) {
        assertManagedProtocol(project, managedPath, sceneFormat);
        // A pin authenticates the launcher, not our right to edit it. Older
        // standalone launchers embed paths and ignore the machine profile.
        if (requestedTools) {
            throw new Error('现有 Web 试玩客户端缺少安装清单，无法确认可安全换绑 SDK 或工具。请维护者核对原客户端与登记来源后迁移。未更改工具配置。');
        }
    }
    const custom = !installedWeb && !standaloneWeb && !legacy && Boolean(authored);
    const { planHost, planCodexUpgrade } = require('./hooks/host-install.cjs');
    const registerHost = host && host !== 'pink' && planHost(project, host, { custom });
    const upgradeCodex = upgrade && host !== 'codex' && planCodexUpgrade(project, previous?.hosts);
    const registerPreview = custom && base.planPinkPlaytest(project, pinkDocs, upgrade, useProject, pink);
    if (pink && !custom && !standaloneWeb) base.previewHookTarget(project);

    const currentProfile = engines.readToolProfile(project);
    const saved = legacy ? {
        ...currentProfile, sdk: legacy.tools.sdk, sdkSource: 'explicit', engine: legacy.tools.engine_override ?? null,
        node: legacy.tools.node, playwright: legacy.tools.playwright, chrome: legacy.tools.chrome,
        nodeSource: 'explicit', playwrightSource: 'explicit', chromeSource: legacy.tools.chrome ? 'explicit' : undefined,
    } : currentProfile;
    const [sdk, origin] = engines.selectCliSdk(project, { sdk: values.sdk, engineOverride: values.engine, fallback: values['default-sdk'], profile: saved });
    const chosen = toolOverrides(values, sdk);
    if (values.engine && !chosen.sdk) throw new Error('--engine 需要已登记的 CLI，或同时传 --sdk。');
    let explicitEngine;
    if (chosen.sdk) {
        chosen.sdkSource = origin;
        const binding = engines.sameSdk(saved, chosen.sdk) ? saved.engine : undefined;
        // A selected managed directory can be created by prepareEngine below.
        if (values.engine) chosen.engine = engines.realPath(values.engine);
        else if (saved.engine && !binding) chosen.engine = null;
        explicitEngine = chosen.engine || binding;
        const { node } = engines.selectToolPaths({ ...saved, ...chosen });
        const override = engines.engineOverrideFor(chosen.sdk, chosen.engine, binding);
        engines.selectedEngine(project, chosen.sdk, node, override.value, { prepare: true });
    }

    if (values['with-browser']) prepareBrowser(project, chosen, saved);
    const saveTools = (!custom && !standaloneWeb) || requestedTools;
    base.withInstallRollback(project, transaction => {
        const { write } = transaction;
        if (custom || standaloneWeb) {
            base.install(project, upgrade, pinkDocs, transaction, sceneFormat, hosts);
            base.projectEntry(project, pinkDocs, upgrade, write, pink);
            if (pink) base.pinkStartupHook(project, pinkDocs, upgrade, write);
            if (standaloneWeb) {
                if (pink) base.pinkFeedback(project, pinkDocs, upgrade, write);
                console.log('沿用本工程已登记的 Web 试玩客户端。');
            } else {
                registerPreview(write);
            }
        } else {
            const { installClient } = require('./web-playtest/install.cjs');
            installClient(project, null, {
                ...migration, pinkDocs, hosts, sceneFormat, legacyFiles: legacy?.files, previousRelease: previous,
            }, transaction);
        }
        if (saveTools) saveProfile(project, chosen, saved, write);
        if (custom && requestedTools) {
            console.log(`工具配置已登记到 ${engines.toolProfile(project)}。现有试玩客户端需自行读取这些配置。`);
        }
        if (pink) base.progressHook(project, pinkDocs, upgrade, write);
        if (registerHost) registerHost(write);
        if (upgradeCodex) upgradeCodex(write);
        if (workspace.data) {
            const mode = workspace.old === null ? 0o644 : fs.statSync(workspace.filename).mode & 0o777;
            write(workspace.filename, workspace.data, mode, workspace.old);
        }
        if (chosen.sdk) {
            const args = ['--disable-warning=ExperimentalWarning', path.join(__dirname, 'scripts/engine-update.cjs'),
                '--project', project];
            if (!saveTools) {
                args.push('--cli', chosen.sdk);
                if (explicitEngine) args.push('--engine', explicitEngine);
            }
            args.push('check');
            runChecked(process.execPath, args, { stdio: 'inherit', env: { ...process.env, COCOS_AGENT_INSTALLING: '1' } });
        }
        base.finishMigration(project, pinkDocs, migration, transaction);
        agent.record(base, project, previous, release, {
            pinkDocs, hosts, sceneFormat, web: !custom && !standaloneWeb,
            formatConflicts: transaction.formatConflicts, preservedGuides: transaction.preservedGuides,
        }, write);
    });
    console.log(`Cocos 游戏开发 Agent 已安装到 ${project}`);
    base.nextSteps(pinkDocs, sceneFormat);
    if (host === 'codex') console.log('请在受信任的本地 Codex 工程用 /hooks 核对命令后启用。');
    if (host === 'claude') console.log('请核对 Claude Code 的项目 Hook，确认支持 command args 且 PATH 能找到 Node.js 22.17+。');
    if (!custom && !standaloneWeb) console.log('本地试玩宿主：从游戏根运行 cocos tools playtest --serve。');
}

function main(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
        host: { type: 'string' }, sdk: { type: 'string' }, 'default-sdk': { type: 'string' }, engine: { type: 'string' }, node: { type: 'string' },
        playwright: { type: 'string' }, chrome: { type: 'string' }, 'with-browser': { type: 'boolean' },
        upgrade: { type: 'boolean' }, 'cleanup-legacy': { type: 'boolean' },
        'use-project-preview': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
        console.log('用法：cocos agent install [--project 工程目录] [--host pink|codex|claude] [--sdk SDK] [--upgrade [--cleanup-legacy]] [--with-browser] [--use-project-preview]');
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

module.exports = { main, setup, prepareBrowser };
