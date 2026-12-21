'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const fileInfo = file => fs.lstatSync(file, { throwIfNoEntry: false });

function inside(root, file) {
    const relative = path.relative(root, file);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

// A bare import can resolve at any ancestor of the game, its disposable copy,
// the CLI, the engine or a linked workspace package. Preserve lookup order even
// when several names lead to the same physical installation.
function dependencyRoots(project, artifacts, hash) {
    const seen = new Set();
    const roots = new Set();
    function collect(start) {
        for (let dir = start; !seen.has(dir); dir = path.dirname(dir)) {
            seen.add(dir);
            if (path.basename(dir) === 'node_modules') continue;
            const modules = path.join(dir, 'node_modules');
            if (!fileInfo(modules)) continue;
            const target = fs.realpathSync.native(modules);
            if (!fileInfo(target)?.isDirectory() || inside(target, project) || (artifacts && inside(artifacts, target))) {
                throw new Error('Invalid dependency root');
            }
            hash?.update(`modules\0${modules}\0${target}\0`);
            roots.add(target);
        }
    }
    return { roots, collect };
}

// Only skip package code when its physical file belongs to a dependency
// tree checked by the metadata scan. A workspace link can lead elsewhere.
function installedDependencies(project) {
    const { roots, collect } = dependencyRoots(project);
    collect(project);
    return file => {
        for (const root of roots) if (inside(root, file)) return true;
        return false;
    };
}

// Match the layout written by the Web engine compiler, not arbitrary siblings
// in bin/temp or a file masquerading as a cache directory.
function compilerOutput(entry, info) {
    if (info.isDirectory()) return /^[a-f0-9]{32}(?:\.meta)?$/.test(entry);
    return info.isFile() && /^(?:engine-cache\.json|[a-f0-9]{32}\.watch-files\.json)$/.test(entry);
}

function scanBuildInputs(project, {
    sdk, engine, compileEngine = engine, extensions, artifacts, files, deadline: requestDeadline = Infinity,
} = {}) {
    // SDK files and project dependencies can change while their manifests and lockfiles stay the same.
    // Scan metadata without rereading those files. ctime also changes when an editor restores mtime.
    const hash = createHash('sha256');
    const generated = createHash('sha256');
    // Large source SDKs can have several hundred thousand entries. Use spare request
    // time on a busy machine without extending the overall playtest deadline.
    const deadline = Math.min(requestDeadline - 1000, performance.now() + 60000);
    let remaining = 400000;
    const ignored = name => name === '.git' || name === '.DS_Store';
    try {
        project = fs.realpathSync.native(project);
        if (artifacts) artifacts = fs.realpathSync.native(artifacts);
        // Keep roles in the digest even when roots coincide. Resolve aliases
        // again on every check, but traverse each physical tree only once.
        const lookups = sdk ? [sdk, engine, compileEngine] : [];
        if (extensions) lookups.push(extensions);
        const toolchain = lookups.map(dir => fs.realpathSync.native(dir));
        const [, engineRoot, compileRoot] = toolchain;
        const binDir = compileRoot && path.join(compileRoot, 'bin');
        const cacheDir = binDir && path.join(binDir, 'temp');
        const { roots: dependencies, collect } = dependencyRoots(project, artifacts, hash);
        collect(artifacts || project);
        collect(project);
        // The outer project hooks see this engine as an ordinary dependency.
        let nestedCompiler = compileRoot && [...dependencies].some(root => inside(root, compileRoot));
        for (const root of new Set([...lookups, ...toolchain])) collect(root);
        hash.update(JSON.stringify(toolchain));
        const sdkRoots = [...new Set(toolchain)].filter(root => ![...dependencies].some(modules => inside(modules, root)));
        // Asset DB rewrites these indexes even when their contents are identical.
        const assetIndexes = new Set(engineRoot ? ['.internal', '.internal-data.json', '.internal-dependency.json', '.internal-info.json']
            .map(name => path.join(engineRoot, 'editor', 'library', name)) : []);
        // A nested game has its own source digest. Never include receipts or build output.
        const excluded = sdkRoots.some(root => inside(root, project)) ? project : artifacts;
        if (excluded && sdkRoots.some(root => inside(excluded, root))) return undefined;
        const scopes = sdkRoots.filter(root => !sdkRoots.some(other => other !== root && inside(other, root)))
            .map(root => ({ root, skip: excluded && inside(root, excluded) ? path.relative(root, excluded) : undefined }));

        function covered(scope, target) {
            if (!inside(scope.root, target)) return false;
            if (scope.skip && inside(path.join(scope.root, scope.skip), target)) return false;
            return scope.dependencies || !path.relative(scope.root, target).split(path.sep).some(ignored);
        }
        function addDependencies() {
            for (const root of dependencies) {
                // A linked node_modules can resolve bare imports from its
                // physical parents. Set iteration includes newly found roots.
                collect(root);
                if (!scopes.some(scope => covered(scope, root))) scopes.push({ root, dependencies: true });
            }
        }
        addDependencies();
        let reusable = true;
        for (const target of files || []) {
            hash.update(`tool\0${target}\0`);
            const info = fileInfo(target);
            if (info?.isFile() && info.size <= 8388608) hash.update(fs.readFileSync(target));
            if (!scopes.some(scope => covered(scope, target))) scopes.push({ root: target });
        }

        function visit(file, name, scope, output = false, cacheEntry) {
            if (--remaining < 0 || (remaining % 128 === 0 && performance.now() > deadline)) return false;
            const info = fs.lstatSync(file, { bigint: true });
            // A cold SDK can lack both parent directories. Only their own
            // directory records and the compiler's outputs may change at build time.
            const cache = file === cacheDir && info.isDirectory();
            const compiled = output || (cacheEntry && compilerOutput(cacheEntry, info));
            const stream = compiled || cache || (file === binDir && info.isDirectory()) ? generated : hash;
            if (info.isDirectory()) {
                stream.update(`directory\0${name}\0${info.mode}\0`);
                for (const entry of fs.readdirSync(file).sort()) {
                    const relative = name ? name + path.sep + entry : entry;
                    if ((scope.dependencies || !ignored(entry)) && relative !== scope.skip &&
                        !visit(file + path.sep + entry, relative, scope, compiled, cache && entry)) return false;
                }
            } else if (info.isFile()) {
                if (assetIndexes.has(file)) {
                    if (info.size > 8388608n) return false;
                    const bytes = fs.readFileSync(file);
                    hash.update(`index\0${name}\0${info.mode}\0${bytes.length}\0`).update(bytes);
                } else {
                    stream.update(`file\0${name}\0${info.dev}\0${info.ino}\0${info.mode}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}\0`);
                }
            } else if (info.isSymbolicLink()) {
                const target = fs.realpathSync.native(file);
                if (compileRoot && scope.dependencies && inside(target, compileRoot)) nestedCompiler = true;
                if (target === project && !inside(project, file) && [...dependencies].some(modules => inside(modules, file))) {
                    // npm workspaces can link the game back from a parent install.
                    // Its playable inputs have their own digest. Never scan back into temp.
                    reusable = false;
                } else if (!scopes.some(candidate => covered(candidate, target))) {
                    // Visit an external workspace package once under the same time and entry limits.
                    // Don't traverse an arbitrary parent directory or include our own build state.
                    if (!(scope.dependencies || name.split(path.sep).includes('node_modules')) ||
                        (artifacts && inside(artifacts, target)) || inside(target, project) || scopes.some(s => inside(target, s.root))) return false;
                    if (fileInfo(target)?.isDirectory() &&
                        !['package.json', 'index.js'].some(entry => fileInfo(path.join(target, entry))?.isFile())) return false;
                    scopes.push({ root: target, dependencies: true });
                    collect(fileInfo(target)?.isDirectory() ? target : path.dirname(target));
                    addDependencies();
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
        const sourceDigest = hash.digest('hex');
        return { sourceDigest, digest: generated.update(sourceDigest).digest('hex'), reusable, nestedCompiler };
    } catch { return undefined; }
}

// Only the compilation step can change generated files. All later checks
// (including replay and receipt reuse) must use the full post-build digest.
function sameBuildSources(before, after) {
    return Boolean(before?.digest && after?.digest && before.sourceDigest && before.sourceDigest === after.sourceDigest);
}

// Share the same failure policy for proof creation, revalidation and Hook baselines.
// A missing digest must never compare equal to a second missing digest.
function inputSnapshot(project, source, options) {
    const result = scanBuildInputs(project, options);
    if (!result?.digest) throw new Error(result?.diagnostic || '无法核对 SDK 和项目依赖，请检查依赖链接与扫描范围。');
    const combine = value => createHash('sha256').update(source).update(value).digest('hex');
    return { sourceDigest: combine(result.sourceDigest), digest: combine(result.digest) };
}

function inputFingerprint(project, source, options) {
    return inputSnapshot(project, source, options).digest;
}

module.exports = { installedDependencies, scanBuildInputs, sameBuildSources, inputSnapshot, inputFingerprint };
