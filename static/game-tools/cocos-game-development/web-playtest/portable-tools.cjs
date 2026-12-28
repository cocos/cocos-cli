'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { resolveExecutable } = require('../scripts/engine-selection.cjs');

function resolvePlaywright(node, moduleName, roots) {
    const query = 'require.resolve(process.argv[1], { paths: process.argv.slice(2) })';
    const result = spawnSync(node, ['-p', query, '--', moduleName, ...roots], { encoding: 'utf8', timeout: 15000 });
    return result.status === 0 ? result.stdout.trim() : undefined;
}

function playwrightPackage(entry) {
    const manifest = path.join(path.dirname(entry), 'package.json');
    const info = fs.lstatSync(manifest, { throwIfNoEntry: false });
    if (!info?.isFile()) return {};
    if (info.size > 1048576) throw new Error('Playwright manifest exceeds 1 MiB');
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    return { manifest, pkg: ['playwright', 'playwright-core'].includes(pkg.name) ? pkg : undefined };
}

// Probe with the selected Node and Playwright, without starting a browser. Recent
// Playwright defaults to a separate headless shell, while executablePath() names
// full Chromium. Pass the resolved path to launch as well as the input scanner.
function defaultChromium(node, playwright) {
    // Never load an arbitrary launcher just to read Goal status.
    try {
        if (!playwrightPackage(playwright).pkg) return '';
    } catch { return ''; }
    const probe = `
        const entry = process.argv[1];
        const local = require('node:module').createRequire(entry);
        let shell;
        try {
            if (['', 'false', '0', 'console'].includes(process.env.PWDEBUG || '')) {
                const { registry } = local('playwright-core/lib/coreBundle').registry;
                shell = registry.findExecutable('chromium-headless-shell')?.executablePath();
            }
        } catch { /* Older versions may only expose the public executablePath(). */ }
        process.stdout.write(JSON.stringify([shell, require(entry).chromium.executablePath()]));
    `;
    const result = spawnSync(node, ['-e', probe, '--', playwright], { encoding: 'utf8', timeout: 15000 });
    if (result.status !== 0) return '';
    try {
        for (const candidate of JSON.parse(result.stdout)) {
            const resolved = typeof candidate === 'string' && path.isAbsolute(candidate) && resolveExecutable(candidate);
            if (resolved) return resolved;
        }
    } catch { /* An unknown launcher can still perform a one-off replay. */ }
    return '';
}

function locateBrowser(project, { sdk, node, paths: tools }) {
    const playwright = resolvePlaywright(node, tools.playwright || 'playwright', [project, sdk]);
    if (!playwright) throw new Error('找不到 Playwright，请运行 cocos agent install --with-browser 或用 --playwright 指定已有模块。');
    const chrome = tools.chrome ? resolveExecutable(tools.chrome) : defaultChromium(node, playwright);
    if (tools.chrome && !chrome) throw new Error('找不到已登记的 Chrome，请用 --chrome 指定浏览器。');
    return { playwright, chrome };
}

module.exports = { locateBrowser, resolvePlaywright, playwrightPackage };
