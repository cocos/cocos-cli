const fs = require('node:fs/promises');
const path = require('node:path');
const { copy } = require('fs-extra');
const { verifiedInstalledDigest, installedDigest } = require('./tool-integrity');
const { foreignHostTool, isQuickGameCache, requiredQuickGameTool } = require('./host-tools');
const { globby, convertPathToPattern } = require('globby');
const { getToolsForPlatform, isKnownToolUrl, platformVariantToolDirs } = require('./download-tools');
const { runCommand } = require('./utils');

const privateFiles = ['**/.npmrc', '**/.env', '**/.env.*', 'workflow/test/**', 'workflow/*.test.cjs'];
const toolsDir = 'static/tools';
const toolManifestPath = `${toolsDir}/manifest.json`;
const legacySceneRuntimeFiles = [
    'static/web/editor-extends.bundle.js',
    'static/web/polyfills.bundle.js',
    'static/web/scene-bundle.js',
    'static/web/scene-bundle.js.map',
];
const platformsDir = 'packages/platforms';

// A third-party plugin may ship a real tool under the same directory name.
// Read the registered builders before pruning any large extracted trees.
async function localQuickGameTools(options, onlyDirectory) {
    const tools = new Map();
    for (const file of await globby(platformsDir + '/*/package.json', options)) {
        const directory = file.split('/')[2];
        if (onlyDirectory && directory !== onlyDirectory) continue;
        const manifest = JSON.parse((await fs.readFile(path.join(options.cwd, file), 'utf8')).replace(/^\uFEFF/, ''));
        const tool = requiredQuickGameTool(manifest, directory);
        if (tool) tools.set(directory, tool);
    }
    return tools;
}

function isPlatformCache(file, tools) {
    const match = /^packages\/platforms\/([^/]+)\/(.+)$/.exec(file);
    return Boolean(match && isQuickGameCache(match[2], tools.get(match[1])));
}

const platformRuntimeDirs = ['dist', 'static', 'i18n', 'tools', 'webgame'];
const platformPatterns = [...platformRuntimeDirs.map(dir => `${dir}/**`), 'loader/**', 'node_modules/**', 'package.json', 'package.nls*.json', 'README*', 'LICENSE*', 'NOTICE*']
    .map(pattern => `${platformsDir}/*/${pattern}`);
const sourceMapDirective = /^[\t ]*\/\/[#@][\t ]*sourceMappingURL[\t ]*=[^\r\n]*$|\/\*[#@][\t ]*sourceMappingURL[\t ]*=[^*\r\n]*\*\/[\t ]*$/gm;

function isPlatformPath(file) {
    return file === platformsDir || file.startsWith(`${platformsDir}/`);
}

// CLI builds use the compiler API and tsc, including version-specific copies nested
// under build tools. Only drop editor entry points, not declarations or diagnostics.
function isTypeScriptPackage(name) {
    return name === 'typescript' || name === '@cocos/typescript';
}

function isTypeScriptEditorFile(relative) {
    return relative === 'bin/tsserver' || relative === 'loc/lcl' || relative.startsWith('loc/lcl/')
        || /^lib\/(?:_?tsserver|tsserverlibrary|typescriptServices|_?typingsInstaller|watchGuard|cancellationToken)\.js$/.test(relative);
}

// Bin entries are relative to the package. Do not advertise a removed launcher
// or mutate the installed manifest used to resolve the dependency graph.
function typeScriptRuntimeManifest(manifest) {
    if (!['bin/tsserver', './bin/tsserver'].includes(manifest.bin?.tsserver)) return;
    const bin = { ...manifest.bin };
    delete bin.tsserver;
    return Buffer.from(JSON.stringify({ ...manifest, bin }, null, 2) + '\n');
}

// npm aliases change the install path in either direction. For file-based scans,
// only read manifests already validated by the caller, once per candidate package.
async function planTypeScriptTrim(sources) {
    const packages = new Map();
    const omit = new Set();
    const manifests = new Map();
    for (const file of sources.keys()) {
        // Standalone tools ship with their own dependencies and installation digests.
        if (!/^(?:packages\/(?:platforms\/)?[^/]+\/)?node_modules\//.test(file)) continue;
        // Start at the innermost package, even under another package's lib/node_modules.
        const match = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+\/((?:lib|bin|loc)\/.+)$/.exec(file);
        if (!match) continue;
        // Some plugin packages already omit the editor files but still advertise tsserver.
        const editorFile = isTypeScriptEditorFile(match[1]);
        if (!editorFile && match[1] !== 'lib/typescript.js') continue;
        const root = file.slice(0, -match[1].length);
        const fileName = root + 'package.json';
        const source = sources.get(fileName);
        if (!source) continue;
        if (!packages.has(root)) {
            const manifest = JSON.parse((await fs.readFile(source, 'utf8')).replace(/^\uFEFF/, ''));
            const trim = isTypeScriptPackage(manifest.name);
            packages.set(root, trim);
            if (trim) {
                // Also match stale npm shims whose target was stripped upstream.
                omit.add(root + 'bin/tsserver');
                const content = typeScriptRuntimeManifest(manifest);
                if (content) manifests.set(fileName, content);
            }
        }
        if (editorFile && packages.get(root)) omit.add(file);
    }
    return { omit, manifests };
}

// npm creates the launchers after the release input scan. Include Unix symlinks
// as well as Windows shims, without following links into the developer workspace.
async function pruneTypeScriptEditorFiles(dir) {
    const entries = await globby([
        '**/node_modules/{*,@*/*}/{package.json,bin/tsserver,lib/*.js,loc/lcl/**}',
        '**/node_modules/.bin/tsserver{,.cmd,.ps1}',
    ], {
        cwd: dir, dot: true, onlyFiles: false, objectMode: true, followSymbolicLinks: false,
        expandDirectories: false, ignore: ['packages/engine/**', 'static/tools/**', 'packages/platforms/*/tools/**'],
    });
    const sources = new Map();
    for (const { path: file, dirent } of entries) {
        if (dirent.isFile() || (dirent.isDirectory() && /\/loc\/lcl(?:\/|$)/.test(file))) {
            sources.set(file, path.join(dir, file));
        }
    }
    const { omit, manifests } = await planTypeScriptTrim(sources);
    // A different package can own the tsserver command. Only remove launchers
    // pointing at a bin/tsserver that we are actually removing.
    for (const { path: file, dirent } of entries) {
        if (!/\/\.bin\/tsserver(?:\.cmd|\.ps1)?$/.test(file) || dirent.isDirectory()) continue;
        const launcher = path.join(dir, file);
        if (dirent.isSymbolicLink()) {
            const target = path.resolve(path.dirname(launcher), await fs.readlink(launcher));
            if (omit.has(path.relative(dir, target).split(path.sep).join('/'))) omit.add(file);
        } else if (dirent.isFile()) {
            const shim = (await fs.readFile(launcher, 'utf8')).replaceAll('\\', '/');
            // A shim may point to a hoisted package several levels up.
            const target = /"(?:%dp0%\/|%~dp0\/?|\$basedir\/)(\.\.\/[^"\r\n]+\/bin\/tsserver)"/.exec(shim);
            if (target && omit.has(path.posix.join(path.posix.dirname(file), target[1]))) omit.add(file);
        }
    }
    // Both ZIP backends can preserve empty directories. Only remove empty
    // ancestors of the omitted localization files, leaving other resources intact.
    const directories = new Set();
    for (const { path: file, dirent } of entries) {
        if (!omit.has(file)) continue;
        if (dirent.isDirectory()) {
            directories.add(file);
            if (file.endsWith('/loc/lcl')) directories.add(path.posix.dirname(file));
        } else {
            await fs.unlink(path.join(dir, file));
        }
    }
    for (const relative of [...directories].sort((a, b) => b.length - a.length)) {
        try {
            await fs.rmdir(path.join(dir, relative));
        } catch (error) {
            if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
        }
    }
    for (const [file, content] of manifests) {
        // Replace the staged file so hard-linked source manifests stay intact.
        const target = sources.get(file);
        const { mode } = await fs.stat(target);
        await fs.unlink(target);
        await fs.writeFile(target, content, { flag: 'wx', mode: mode & 0o777 });
    }
}

function platformRuntimePath(file, { includeDependencies = false, includeDirectories = false, target = process.platform + '-' + process.arch } = {}) {
    const [, , , area, ...children] = file.split('/');
    if (!area) return true;
    if (area === 'node_modules') return includeDependencies;
    if (area === 'loader') {
        const relative = children.join('/');
        if (includeDirectories && (!relative || relative === target)) return true;
        return relative === target + '/platform-loader.node'
            || /^(?:(?:config|hooks|extension-host|pink-\d+|loader)\.cjs|modules\.json)$/.test(relative);
    }
    if (!platformRuntimeDirs.includes(area)) {
        return children.length === 0 && /^(?:package(?:\.nls(?:\.[\w-]+)?)?\.json$|README|LICENSE|NOTICE)/i.test(area);
    }
    return !children.some(part => /^(?:\.|__tests__$|tests?$)/i.test(part)) && !/\.(?:map|jsx|tsx?|mts|cts)$/i.test(file);
}

async function collectReleaseFiles(rootDir, ignore, platform = process.platform, { receiptPath, artifactName, requireTools = false, includePlatforms = true } = {}) {
    ignore = [...ignore, ...privateFiles, '**/__MACOSX/**', '**/.DS_Store',
        // Match the ZIP exclusions before hashing the tool payload.
        'static/tools/**/*.DS_Store', 'static/tools/**/*.Thumbs.db'];
    const tools = getToolsForPlatform(platform);
    // Globs with a literal prefix start inside that directory, even with link traversal disabled.
    const inputDirs = ['static', toolsDir, 'packages', ...tools.map(tool => toolsDir + '/' + tool.dist)];
    if (includePlatforms) inputDirs.push(platformsDir);
    for (const prefix of inputDirs) {
        const stat = await fs.lstat(path.join(rootDir, prefix)).catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (stat?.isSymbolicLink()) throw new Error('Refusing linked release input: ' + prefix);
    }
    const toolPatterns = tools.flatMap(({ dist }) => [`${toolsDir}/${dist}`, `${toolsDir}/${dist}/**`]);
    const options = { cwd: rootDir, dot: true, onlyFiles: true, followSymbolicLinks: false, expandDirectories: false, ignore };
    const pluginTools = includePlatforms ? await localQuickGameTools(options) : new Map();
    for (const [directory, tool] of pluginTools) {
        for (const cache of tool.caches) {
            ignore.push(convertPathToPattern(platformsDir + '/' + directory + '/' + cache) + '/**');
        }
    }
    const projectIgnore = [...ignore, `${toolsDir}/**`, `${platformsDir}/**`, 'packages/engine/**', '.temp/**', 'temp/engine-sdk/**',
        'config.local.json', ...legacySceneRuntimeFiles];
    const [projectFiles, toolEntries, platformFiles] = await Promise.all([
        globby(['**/*'], { ...options, ignore: projectIgnore }),
        globby([...toolPatterns, toolManifestPath], { ...options, onlyFiles: false, objectMode: true }),
        includePlatforms ? globby(platformPatterns, options) : [],
    ]);
    const toolFiles = toolEntries.filter(entry => entry.dirent.isFile()).map(entry => entry.path);
    const toolPaths = new Set(toolEntries.map(entry => entry.path));
    const realRoot = await fs.realpath(rootDir);
    for (const entry of toolEntries.filter(entry => entry.dirent.isSymbolicLink())) {
        const file = entry.path;
        const toolDir = file.split('/').slice(0, 3).join('/');
        const source = path.join(realRoot, file);
        const target = await fs.readlink(source);
        const relativeTarget = path.relative(realRoot, path.resolve(path.dirname(source), target)).split(path.sep).join('/');
        if (path.isAbsolute(target) || !relativeTarget.startsWith(toolDir + '/')) {
            throw new Error('Refusing external release tool link: ' + file);
        }
        const resolved = await fs.realpath(source);
        const resolvedTarget = path.relative(realRoot, resolved).split(path.sep).join('/');
        if (!resolvedTarget.startsWith(toolDir + '/') || !toolPaths.has(resolvedTarget)) {
            throw new Error('Release tool link target is outside the packaged tool files: ' + file);
        }
        toolFiles.push(file);
    }
    // The receipt and its sibling ZIP can live inside the CLI checkout, outside the extracted SDK.
    const inputs = receiptPath ? [path.resolve(receiptPath), path.resolve(path.dirname(receiptPath), artifactName)] : [];
    const platformRuntimeFiles = platformFiles.filter(file => !isPlatformCache(file, pluginTools)
        && platformRuntimePath(file, { includeDependencies: true, target: platform + '-' + process.arch }));
    const files = [...projectFiles, ...toolFiles, ...platformRuntimeFiles].filter(file =>
        !inputs.some(input => path.relative(input, path.join(rootDir, file)) === '')
        && !foreignHostTool(file, platform, path.join(rootDir, file)));
    const sourceManifest = toolFiles.includes(toolManifestPath)
        ? JSON.parse(await fs.readFile(path.join(rootDir, toolManifestPath), 'utf8')) : {};
    const included = new Set(files.filter(file => file.startsWith(toolsDir + '/')));
    // Globs can omit files before host filtering, so any scanned tool may
    // have a smaller payload than the original installation.
    const scanned = new Set(toolFiles.map(file => file.split('/')[2]));
    for (const tool of tools) {
        const { dist, requiredFile } = tool;
        if (requireTools && requiredFile) {
            const entry = `${toolsDir}/${dist}/${requiredFile}`;
            const stat = included.has(entry) && await fs.lstat(path.join(rootDir, entry));
            if (!stat || !stat.isFile() || !stat.size) throw new Error('Missing or empty release tool: ' + entry);
            if (platform === 'darwin' && process.platform !== 'win32' && !path.extname(requiredFile) && !(stat.mode & 0o111)) {
                throw new Error('Release tool is not executable: ' + entry);
            }
        }
    }
    const toolManifest = await filterToolManifest(rootDir, platform, included, sourceManifest, { trimmed: scanned, requireTools });
    return { files, toolManifest };
}

async function filterToolManifest(root, platform, included, sourceManifest, { trimmed, dryRun = false, requireTools = false }) {
    const installed = new Set([...included].map(file => file.split('/')[2]));
    const toolManifest = {};
    for (const tool of getToolsForPlatform(platform)) {
        const { dist, url } = tool;
        if (!installed.has(dist) && !trimmed.has(dist)) continue;
        const record = sourceManifest[dist];
        const prefix = toolsDir + '/' + dist + '/';
        const include = file => included.has(prefix + file);
        if (requireTools && tool.requiredFile) {
            const installedSha256 = await verifiedInstalledDigest(path.join(root, prefix), tool, record, include);
            if (!installedSha256) throw new Error('Release tool integrity mismatch: ' + dist + '. Run npm run download-tools.');
            toolManifest[dist] = { ...record, installedSha256 };
            continue;
        }
        const legacy = dryRun && isKnownToolUrl(tool, record?.url);
        if (platformVariantToolDirs.has(dist) && record?.url !== url && !legacy) {
            throw new Error(`Tool ${dist} has no matching download record for ${platform}. Check the setup:dev tool download log.`);
        }
        if (!record || !installed.has(dist)) continue;
        if (record.installedSha256 && trimmed.has(dist)) {
            const installedSha256 = await installedDigest(path.join(root, prefix), include);
            toolManifest[dist] = { ...record, installedSha256 };
        } else toolManifest[dist] = record;
    }
    return toolManifest;
}

// Signing changes executable bytes and sometimes modes after the input scan.
// Update only affected directories in this target's staging area.
async function refreshSignedToolDigests(root, binaries) {
    const changed = new Set();
    for (const binary of binaries) {
        const parts = path.relative(root, binary).split(path.sep);
        if (parts[0] === 'static' && parts[1] === 'tools' && parts[2]) changed.add(parts[2]);
    }
    if (!changed.size) return;
    const file = path.join(root, toolManifestPath);
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    for (const name of changed) {
        if (manifest[name]?.installedSha256) manifest[name].installedSha256 = await installedDigest(path.join(root, toolsDir, name));
    }
    await fs.writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
}

async function platformRuntimeContent(source, file) {
    if (file.startsWith(`${platformsDir}/`) && platformRuntimeDirs.includes(file.split('/', 4)[3]) && /\.(?:[cm]?js|css)$/i.test(file)) {
        const text = await fs.readFile(source, 'utf8');
        const contents = text.replace(sourceMapDirective, '');
        if (contents !== text) return Buffer.from(contents);
    }
}

async function copyReleaseFile(source, destination, file) {
    const content = await platformRuntimeContent(source, file);
    if (content) {
        const { mode } = await fs.stat(source);
        await fs.writeFile(destination, content, { mode: mode & 0o777 });
        return;
    }
    await copy(source, destination);
}

// npm install and rebuild may add files that weren't present during the initial scan.
// Never traverse workspace links or alter a verified embedded Engine SDK.
async function removePrivateReleaseFiles(dir) {
    const files = await globby(privateFiles, {
        cwd: dir, dot: true, caseSensitiveMatch: false, followSymbolicLinks: false, expandDirectories: false,
    });
    for (const file of files) {
        if (file.startsWith('packages/engine/')) throw new Error('Private configuration in Engine SDK: ' + file);
        await fs.unlink(path.join(dir, file));
    }
}

// npm install / rebuild can bring back prebuilt tools after the input scan.
async function removeForeignDependencyTools(dir, platform = process.platform) {
    const files = await globby('**/node_modules/**', {
        cwd: dir, followSymbolicLinks: false, expandDirectories: false, ignore: ['packages/engine/**'],
    });
    for (const file of files) {
        const absolute = path.join(dir, file);
        if (foreignHostTool(file, platform, absolute)) await fs.unlink(absolute);
    }
}

// setup-dev writes references to the temporary Engine SDK into the developer's workspace.
// Restore the original bytes even if the build subprocess exits unsuccessfully.
async function withTemporaryCcDeclaration(root, build) {
    const file = path.join(root, 'packages/cc-module/cc.d.ts');
    const stat = await fs.lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (stat && !stat.isFile()) throw new Error('Expected a regular cc declaration file: ' + file);
    const original = stat && await fs.readFile(file);
    try {
        await build();
    } finally {
        if (original) await fs.writeFile(file, original);
        else await fs.rm(file, { force: true });
    }
}

async function installPlatformDependencies(root, platforms) {
    for (const relative of platforms) {
        await runCommand('npm', ['install', '--omit=dev', '--no-package-lock'], {
            cwd: path.join(root, relative), env: { ...process.env, COCOS_SKIP_POSTINSTALL_PREPARE: 'true' },
        });
    }
}

module.exports = { localQuickGameTools, isPlatformCache, filterToolManifest, isPlatformPath, platformRuntimePath, platformRuntimeContent, collectReleaseFiles, copyReleaseFile,
    isTypeScriptPackage, isTypeScriptEditorFile, typeScriptRuntimeManifest, planTypeScriptTrim, pruneTypeScriptEditorFiles,
    refreshSignedToolDigests, removeForeignDependencyTools, removePrivateReleaseFiles, withTemporaryCcDeclaration, installPlatformDependencies, toolManifestPath, legacySceneRuntimeFiles };
