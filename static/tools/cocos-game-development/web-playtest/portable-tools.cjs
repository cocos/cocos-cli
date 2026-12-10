'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { findCli, readToolProfile, resolveExecutable, sameSdk } = require('../scripts/engine-selection.cjs');

function resolvePlaywright(node, moduleName, roots) {
    const query = 'require.resolve(process.argv[1], { paths: process.argv.slice(2) })';
    const result = spawnSync(node, ['-p', query, '--', moduleName, ...roots], { encoding: 'utf8', timeout: 15000 });
    return result.status === 0 ? result.stdout.trim() : undefined;
}

function locateTools(project) {
    const saved = readToolProfile(project);
    const sdk = process.env.COCOS_AGENT_SDK || process.env.COCOS_CLI_ROOT || saved.sdk || findCli(project);
    if (!sdk || !fs.statSync(path.join(sdk, 'dist/cli.js'), { throwIfNoEntry: false })?.isFile()) {
        throw new Error('找不到本工程可构建 Web 的 SDK。用 cocos agent install --sdk <实际SDK> 登记，或设置 COCOS_AGENT_SDK。');
    }
    const node = resolveExecutable(process.env.COCOS_AGENT_NODE || saved.node || process.execPath);
    if (!node) throw new Error('找不到已登记的 Node，请运行 cocos agent install --node <Node 路径>。');
    const requested = process.env.PLAYWRIGHT_MODULE || saved.playwright || 'playwright';
    const playwright = resolvePlaywright(node, requested, [project, sdk]);
    if (!playwright) throw new Error('找不到 Playwright，请运行 cocos agent install --with-browser 或用 --playwright 指定已有模块。');
    const browser = process.env.CHROME_BIN || saved.chrome;
    const chrome = browser ? resolveExecutable(browser) : '';
    if (browser && !chrome) throw new Error('找不到已登记的 Chrome，请用 --chrome 指定浏览器。');
    return {
        sdk: fs.realpathSync.native(sdk), node, playwright, chrome,
        ...(sameSdk(saved, sdk) && saved.engine && { engine_override: saved.engine }),
    };
}

module.exports = { locateTools, resolvePlaywright };
