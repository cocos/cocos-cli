'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { fileInfo } = require('./web-source.cjs');

function inside(root, file) {
    const relative = path.relative(root, file);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

// The disposable game lives under the project artifacts. Bare imports resolve
// through its linked local install and then each ancestor, including workspaces.
function dependencyRoots(project, artifacts, hash) {
    const roots = new Set();
    for (let dir = artifacts; ; dir = path.dirname(dir)) {
        const modules = path.join(dir, 'node_modules');
        if (path.basename(dir) !== 'node_modules' && fileInfo(modules)) {
            const target = fs.realpathSync.native(modules);
            if (!fileInfo(target)?.isDirectory() || inside(target, project) || inside(artifacts, target)) return;
            // Preserve lookup order even when two symlinks resolve to the same install.
            hash.update(`modules\0${modules}\0${target}\0`);
            roots.add(target);
        }
        if (path.dirname(dir) === dir) break;
    }
    const directories = [...roots];
    return directories.filter(root => !directories.some(other => root !== other && inside(other, root)));
}

// A launcher may live outside both the SDK and the game. Follow official Playwright wrappers
// to playwright-core. Never infer that an arbitrary executable's parent is a package root.
function toolInputs({ node, chrome, playwright }) {
    const files = [node, playwright];
    if (chrome) files.push(chrome);
    const manifest = path.join(path.dirname(playwright), 'package.json');
    const info = fileInfo(manifest);
    if (info?.isFile()) {
        if (info.size > 1048576) throw new Error('Playwright manifest exceeds 1 MiB');
        files.push(manifest);
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (pkg.name === 'playwright' || pkg.name === 'playwright-core') {
            files.unshift(path.dirname(manifest));
            if (pkg.dependencies?.['playwright-core']) {
                const resolve = createRequire(playwright).resolve;
                const core = resolve('playwright-core/package.json');
                files.unshift(path.dirname(core), core, resolve('playwright-core'));
            }
        }
    }
    return new Set(files.map(file => fs.realpathSync.native(file)));
}

function buildInputFingerprint({ sdk, engine, ...tools }, project, artifacts, requestDeadline = Infinity) {
    // SDK files and project dependencies can change while their manifests and lockfiles stay the same.
    // Scan metadata without rereading those files. ctime also changes when an editor restores mtime.
    const hash = createHash('sha256');
    // Large source SDKs can have several hundred thousand entries. Use spare request
    // time on a busy machine without extending the overall playtest deadline.
    const deadline = Math.min(requestDeadline - 1000, performance.now() + 60000);
    let remaining = 400000;
    const ignored = name => name === '.git' || name === '.DS_Store';
    try {
        const dependencies = dependencyRoots(project, artifacts, hash);
        if (!dependencies) return undefined;
        const engineRoot = fs.realpathSync.native(engine);
        const sdkRoots = [...new Set([fs.realpathSync.native(sdk), engineRoot])]
            .filter(root => !dependencies.some(modules => inside(modules, root)));
        // Asset DB rewrites these indexes even when their contents are identical.
        const assetIndexes = new Set(['.internal', '.internal-data.json', '.internal-dependency.json', '.internal-info.json']
            .map(name => path.join(engineRoot, 'editor', 'library', name)));
        // A game inside the SDK has its own source fingerprint. Scan its dependencies as a separate scope.
        const excluded = sdkRoots.some(root => inside(root, project)) ? project : fs.realpathSync.native(artifacts);
        if (sdkRoots.some(root => inside(excluded, root))) return undefined;
        const scopes = sdkRoots.filter(root => !sdkRoots.some(other => other !== root && inside(other, root)))
            .map(root => ({ root, skip: inside(root, excluded) ? path.relative(root, excluded) : undefined, dependencies: false }));

        function covered(scope, target) {
            if (!inside(scope.root, target)) return false;
            if (scope.skip && inside(path.join(scope.root, scope.skip), target)) return false;
            return scope.dependencies || !path.relative(scope.root, target).split(path.sep).some(ignored);
        }
        for (const root of dependencies) {
            if (!scopes.some(scope => covered(scope, root))) scopes.push({ root, dependencies: true });
        }

        // With no explicit executable Playwright can choose an unobserved headless shell.
        // Keep real playback available, but don't reuse receipts without a known tool identity.
        let reusable = Boolean(tools.chrome);
        try {
            for (const target of toolInputs(tools)) {
                hash.update(`tool\0${target}\0`);
                // Include entry point and manifest bytes even when metadata was preserved on replacement.
                const info = fileInfo(target);
                if (info?.isFile() && info.size <= 8388608) hash.update(fs.readFileSync(target));
                if (!scopes.some(scope => covered(scope, target))) scopes.push({ root: target });
            }
        } catch { reusable = false; }

        function visit(file, name, scope) {
            if (--remaining < 0 || (remaining % 128 === 0 && performance.now() > deadline)) return false;
            const info = fs.lstatSync(file, { bigint: true });
            if (info.isDirectory()) {
                hash.update(`directory\0${name}\0${info.mode}\0`);
                for (const entry of fs.readdirSync(file).sort()) {
                    const relative = name ? name + path.sep + entry : entry;
                    if ((scope.dependencies || !ignored(entry)) && relative !== scope.skip &&
                        !visit(file + path.sep + entry, relative, scope)) return false;
                }
            } else if (info.isFile()) {
                if (assetIndexes.has(file)) {
                    if (info.size > 8388608n) return false;
                    const bytes = fs.readFileSync(file);
                    hash.update(`index\0${name}\0${info.mode}\0${bytes.length}\0`).update(bytes);
                } else {
                    hash.update(`file\0${name}\0${info.dev}\0${info.ino}\0${info.mode}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}\0`);
                }
            } else if (info.isSymbolicLink()) {
                const target = fs.realpathSync.native(file);
                if (target === project && !inside(project, file) && dependencies.some(modules => inside(modules, file))) {
                    // npm workspaces can link the game back from a parent install.
                    // Its playable inputs have their own digest. Never scan back into temp.
                    reusable = false;
                } else if (!scopes.some(candidate => covered(candidate, target))) {
                    // Visit an external workspace package once under the same time and entry limits.
                    // Don't traverse an arbitrary parent directory or include our own build state.
                    if (!(scope.dependencies || name.split(path.sep).includes('node_modules')) ||
                        inside(artifacts, target) || inside(target, project) || scopes.some(s => inside(target, s.root))) return false;
                    if (fileInfo(target)?.isDirectory() &&
                        !['package.json', 'index.js'].some(entry => fileInfo(path.join(target, entry))?.isFile())) return false;
                    scopes.push({ root: target, dependencies: true });
                    reusable = false;
                }
                hash.update(`link\0${name}\0${target}\0${info.ctimeNs}\0`);
            } else {
                return false;
            }
            return true;
        }

        for (const scope of scopes) {
            hash.update(`root\0${scope.root}\0`);
            const complete = visit(scope.root, '', scope);
            if (performance.now() > deadline) return { diagnostic: '核对 SDK 和依赖超时，请在机器空闲时重试。' };
            if (remaining < 0) return { diagnostic: 'SDK 和项目依赖超过 40 万个条目的核对上限，请使用精简的 SDK 目录。' };
            if (!complete) return undefined;
        }
        return { digest: hash.digest('hex'), reusable };
    } catch { return undefined; }
}

module.exports = { buildInputFingerprint };
