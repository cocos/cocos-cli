'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { playwrightPackage } = require('./portable-tools.cjs');
const { scanBuildInputs } = require('../scripts/playtest-inputs.cjs');
const { managedWebOptions } = require('../scripts/project-files.cjs');

// A launcher may live outside both the SDK and the game. Follow official Playwright wrappers
// to playwright-core. Never infer that an arbitrary executable's parent is a package root.
function toolInputs({ node, chrome, playwright }) {
    const files = [node, playwright];
    if (chrome) files.push(chrome);
    const { manifest, pkg } = playwrightPackage(playwright);
    if (manifest) files.push(manifest);
    if (pkg) {
        files.unshift(path.dirname(manifest));
        if (pkg.dependencies?.['playwright-core']) {
            const resolve = createRequire(playwright).resolve;
            const core = resolve('playwright-core/package.json');
            files.unshift(path.dirname(core), core, resolve('playwright-core'));
        }
    }
    return new Set(files.map(file => fs.realpathSync.native(file)));
}

function buildInputFingerprint({ sdk, engine, ...tools }, project, artifacts, deadline) {
    // An unidentified browser may still be used for a fresh run, never for reuse.
    let files;
    try { files = toolInputs(tools); } catch { /* No reusable tool identity. */ }
    // An inherited compiler can differ from the SDK used to import assets.
    const { engineInfo } = managedWebOptions(project);
    const compileEngine = engineInfo ? engineInfo.typescript?.path : engine;
    if (typeof compileEngine !== 'string' || !path.isAbsolute(compileEngine)) {
        return { diagnostic: '请为试玩配置绝对路径 engineInfo.typescript.path。' };
    }
    const extensions = Object.hasOwn(process.env, 'VSCODE_DEV') ? process.env.COCOS_CLI_DEV_BUILTIN_EXTENSIONS_ROOT : undefined;
    if (extensions !== undefined && !path.isAbsolute(extensions)) return { diagnostic: '内置扩展目录需要绝对路径。' };
    const result = scanBuildInputs(project, { sdk, engine, compileEngine, extensions, artifacts, files, deadline });
    if (result?.digest) result.compileEngine = compileEngine;
    // Playwright delegates to Selenium before considering a local executablePath.
    if (result?.digest && (!files || !tools.chrome || process.env.SELENIUM_REMOTE_URL)) result.reusable = false;
    return result;
}

module.exports = { buildInputFingerprint };
