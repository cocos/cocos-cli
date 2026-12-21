'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const installer = require('../install.cjs');
const { checkPreviewScripts } = require('../legacy-web.cjs');
const { registerDistribution } = require('../scripts/agent-release.cjs');
const { resolveExecutable, selectedEngine } = require('../scripts/engine-selection.cjs');
const { resolvePlaywright } = require('./portable-tools.cjs');

const webTools = `${installer.TOOLS_PATH}/web-playtest`;
const legacyNames = [
    'bench-preview.py', '.cocos-agent/web_source.py', '.cocos-agent/web-request.py',
    `${webTools}/bench-preview.py`, `${webTools}/web_source.py`, `${webTools}/web-request.py`,
];
const webInstall = '.cocos-agent/web-install.json';
const webPending = '.cocos-agent/web-install.pending.json';
const stopConfig = '.github/hooks/cocos-game-development-preview.json';

function bundle(sources, entry) {
    const factories = sources.map(name => {
        // Keep the generated launcher byte-identical across LF and CRLF SDK checkouts.
        const source = fs.readFileSync(path.resolve(__dirname, name), 'utf8').replaceAll('\r\n', '\n').replace(/^#![^\r\n]*/, '');
        return `${JSON.stringify(name)}: function (require, module, exports, __filename, __dirname) {\n${source}\n}`;
    });
    return `'use strict';\n` +
`const factories = {${factories.join(',\n')}};
const modules = new Map();
function load(name) {
    if (!Object.hasOwn(factories, name)) return require(name);
    if (modules.has(name)) return modules.get(name).exports;
    const module = { exports: {} };
    modules.set(name, module);
    // Keep sibling imports in scripts/ inside the same pinned bundle.
    const local = name.startsWith('../scripts/')
        ? id => load(id.startsWith('./') ? '../scripts/' + id.slice(2) : id)
        : load;
    factories[name](local, module, module.exports, __filename, __dirname);
    return module.exports;
}
${entry}\n`;
}

function clientSource(tools) {
    // Both processes run only the modules bundled into the pinned launcher.
    const browser = bundle(['../scripts/playtest-control.cjs', '../scripts/playtest-build.cjs', './hud.cjs', './replay.cjs'],
        "load('./replay.cjs');");
    const sources = ['../scripts/engine-selection.cjs', '../scripts/serve-web.cjs', '../scripts/project-files.cjs',
        '../scripts/playtest-inputs.cjs', '../scripts/playtest-modules.cjs',
        './web-source.cjs', './build-inputs.cjs', './portable-tools.cjs', './client.cjs'];
    return Buffer.from(bundle(sources, `void load('./client.cjs').main(process.argv.slice(2), {
    root: require('node:path').resolve(__dirname, '../../..'), clientFile: __filename,
    tools: ${JSON.stringify(tools)}, browser: ${JSON.stringify(browser)},
});`));
}

function nextFiles(tools, pinkDocs) {
    const client = clientSource(tools);
    const entry = `${webTools}/web-request.cjs`;
    const guide = fs.readFileSync(path.join(installer.MARKDOWN, 'references/web-playtest.md'), 'utf8');
    const hook = installer.hookConfig([['UserPromptSubmit', 75], ['Stop', 570]], timeout => installer.hookAction(entry, timeout));
    return {
        [`${webTools}/bench-preview.cjs`]: client,
        [entry]: fs.readFileSync(path.join(__dirname, 'request-hook.cjs')),
        [`${webTools}/web-source.cjs`]: fs.readFileSync(path.join(__dirname, 'web-source.cjs')),
        '.cocos-agent/web-playtest.md': Buffer.from(pinkDocs ? guide : guide.replaceAll(installer.DOCS_PATH, installer.SKILL_PATH)),
        [installer.PREVIEW_PIN]: Buffer.from(`${installer.digest(client)}\n`),
        [stopConfig]: hook,
    };
}

function assertExclusiveHook(project) {
    const hooks = installer.checkedPath(project, '.github/hooks');
    if (!installer.lstat(hooks)) return;
    for (const name of fs.readdirSync(hooks).filter(name => name.endsWith('.json')).sort()) {
        const file = path.join(hooks, name);
        if (file === path.join(project, stopConfig)) continue;
        if (!installer.lstat(file)?.isFile() || /pink[_-]delivery[_-]stop\.[cjmpys]+|web-request\.[cjmpys]+/.test(fs.readFileSync(file, 'utf8'))) {
            throw new Error(`请维护者核对 ${file} 并选择一套交付检查，已有文件保留。`);
        }
    }
}

// Python and Node share one launcher pin. Updating that pin while keeping
// the Python launcher would silently disable an existing preview host.
function checkLegacyWeb(project, previous, { upgrade, cleanupLegacy } = {}) {
    const retired = legacyNames.filter(name => Object.hasOwn(previous, name));
    if (!retired.length) return retired;
    if (!upgrade || !cleanupLegacy) {
        throw new Error('新旧试玩客户端共用启动校验文件。请先迁移旧调用方，再用 cocos agent install --upgrade --cleanup-legacy 替换旧试玩工具。');
    }
    checkPreviewScripts(project, retired);
    const managed = [stopConfig, ...retired].map(name => path.join(project, name));
    if (installer.automationReferences(project, '', retired, managed)) {
        throw new Error('保留项目自动化仍引用的旧试玩工具，请先核对调用方。');
    }
    for (const name of retired) {
        const current = installer.fileHash(installer.checkedPath(project, name));
        if (current !== null && current !== previous[name]) {
            throw new Error(`保留开发者修改过的旧试玩工具，请核对后重试：${name}`);
        }
    }
    return retired;
}

function installClient(project, tools = null, { upgrade = false, cleanupLegacy = false, pinkDocs = true, legacyFiles } = {}) {
    project = fs.realpathSync.native(project);
    assertExclusiveHook(project);
    const file = installer.checkedPath(project, webInstall);
    let oldReceipt = installer.fileHash(file);
    const managed = tools === null || oldReceipt !== null;
    const previous = oldReceipt ? installer.validateHashes(installer.readJSON(file)) :
        legacyFiles ? installer.validateHashes(legacyFiles) : {};
    const retired = checkLegacyWeb(project, previous, { upgrade, cleanupLegacy });
    const generated = nextFiles(tools, pinkDocs);
    const targets = [];
    for (const [name, data] of Object.entries(generated)) {
        const destination = installer.checkedPath(project, name);
        const current = installer.fileHash(destination);
        if (current === installer.digest(data)) continue;
        if (!installer.matchesRelease(destination, current, previous[name] ?? null, upgrade)) {
            throw new Error(`保留开发者修改或删除的文件，请核对后重试：${destination}`);
        }
        if (current !== null && !upgrade) throw new Error(`已有分发版本，请显式传 --upgrade：${destination}`);
        targets.push([destination, data, current]);
    }
    const manifest = installer.jsonBytes(Object.fromEntries(Object.entries(generated)
        .sort(([a], [b]) => a.localeCompare(b)).map(([name, data]) => [name, installer.digest(data)])));
    const marker = installer.checkedPath(project, webPending);
    const expectedMarker = installer.digest(manifest);
    let markerHash = installer.fileHash(marker);
    if (markerHash && (!managed || !installer.matchesRelease(marker, markerHash, expectedMarker, upgrade))) {
        throw new Error(`上次 Web 安装尚未完成，请先使用原分发版本恢复。已保留 ${marker}。`);
    }
    installer.install(project, upgrade, pinkDocs);
    if (managed && oldReceipt === null && legacyFiles) {
        // Record the verified old files before changing the first one so an interrupted upgrade can resume.
        const baseline = installer.jsonBytes(previous);
        installer.writeFile(file, baseline, 0o644, null);
        oldReceipt = installer.digest(baseline);
    }
    if (managed && targets.length && !oldReceipt && !markerHash) {
        installer.writeFile(marker, manifest, 0o644, null);
        markerHash = expectedMarker;
    }
    const created = [];
    try {
        for (const [destination, data, previousHash] of targets) {
            installer.writeFile(destination, data, 0o644, previousHash);
            if (previousHash === null) created.push([destination, data]);
        }
        for (const name of retired) {
            const target = installer.checkedPath(project, name);
            const current = installer.fileHash(target);
            if (current === null) continue;
            if (current !== previous[name]) throw new Error(`旧试玩工具在升级过程中发生变化，已保留：${target}`);
            fs.unlinkSync(target);
        }
        if (managed && expectedMarker !== oldReceipt) installer.writeFile(file, manifest, 0o644, oldReceipt);
    } catch (error) {
        if (!managed) {
            for (const [filename, data] of created.reverse()) {
                if (installer.lstat(filename)?.isFile() && installer.fileHash(filename) === installer.digest(data)) fs.unlinkSync(filename);
            }
        }
        throw error;
    }
    if (markerHash && installer.fileHash(marker) === markerHash) fs.unlinkSync(marker);
    installer.projectEntry(project, pinkDocs, upgrade);
    installer.pinkStartupHook(project, pinkDocs, upgrade);
    installer.pinkFeedback(project, pinkDocs, upgrade);
    console.log('已接入普通 Web 游戏试玩。');
}

function main(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
        sdk: { type: 'string' }, engine: { type: 'string' }, node: { type: 'string' },
        playwright: { type: 'string', default: 'playwright' }, chrome: { type: 'string' },
        upgrade: { type: 'boolean', default: false }, 'cleanup-legacy': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
        console.log('Usage: node install.cjs <game> --sdk <cli> [--engine <sdk>] [--playwright <module>] [--chrome <executable>] [--upgrade [--cleanup-legacy]]');
        return;
    }
    if (positionals.length !== 1 || !values.sdk) throw new Error('请选择已有游戏工程根目录并传入 --sdk。');
    const migration = installer.migrationOptions(values);
    const project = fs.realpathSync.native(positionals[0]);
    const sdk = fs.realpathSync.native(values.sdk);
    if (!installer.lstat(path.join(sdk, 'dist/cli.js'))?.isFile()) throw new Error('所选 SDK 缺少 dist/cli.js');
    const node = resolveExecutable(values.node ?? process.execPath);
    if (!node) throw new Error('找不到 Node，请用 --node 指定当前 SDK 所需的版本');
    const engine = values.engine && fs.realpathSync.native(values.engine);
    selectedEngine(project, sdk, node, engine);
    const playwright = resolvePlaywright(node, values.playwright, [project]);
    if (!playwright) throw new Error('找不到 Playwright，请安装或用 --playwright 指定已有模块的绝对路径');
    const chrome = values.chrome ? resolveExecutable(values.chrome) : '';
    if (values.chrome && !chrome) throw new Error('找不到所选 Chrome 可执行文件');
    installClient(project, { sdk, node, playwright, chrome, ...(engine && { engine_override: engine }) }, migration);
    installer.finishMigration(project, true, migration);
    registerDistribution(installer, project);
}

module.exports = { clientSource, installClient, checkLegacyWeb, nextFiles, webInstall, webPending };
if (require.main === module) {
    try { main(process.argv.slice(2)); } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
