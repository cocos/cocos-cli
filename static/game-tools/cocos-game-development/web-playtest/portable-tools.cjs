'use strict';

const { spawnSync } = require('node:child_process');
const { resolveExecutable } = require('../scripts/engine-selection.cjs');

function resolvePlaywright(node, moduleName, roots) {
    const query = 'require.resolve(process.argv[1], { paths: process.argv.slice(2) })';
    const result = spawnSync(node, ['-p', query, '--', moduleName, ...roots], { encoding: 'utf8', timeout: 15000 });
    return result.status === 0 ? result.stdout.trim() : undefined;
}

function locateBrowser(project, { sdk, node, paths: tools }) {
    const playwright = resolvePlaywright(node, tools.playwright || 'playwright', [project, sdk]);
    if (!playwright) throw new Error('找不到 Playwright，请运行 cocos agent install --with-browser 或用 --playwright 指定已有模块。');
    const chrome = tools.chrome ? resolveExecutable(tools.chrome) : '';
    if (tools.chrome && !chrome) throw new Error('找不到已登记的 Chrome，请用 --chrome 指定浏览器。');
    return { playwright, chrome };
}

module.exports = { locateBrowser, resolvePlaywright };
