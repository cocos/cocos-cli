/** Local SDK snapshots, with an explicit build step for the Engine SDK command. */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');
const semver = require('semver');
const { assertSdkComplete, resolveEnginePath } = require('./engine-path');
const { readGitCommit, hasGitChanges, runCommand } = require('./utils');
const { platformArtifacts } = require('./build-simulator');
const { foreignHostTool, assertQuickGameUnzip, requiredQuickGameTool } = require('./host-tools');
const { prepareReleaseFiles, usesPlatformReleaseLock } = require('./release-extension.cjs');

const { filterToolManifest, localQuickGameTools, isPlatformCache, isPlatformPath, platformRuntimePath, platformRuntimeContent,
    installPlatformDependencies, isTypeScriptPackage, isTypeScriptEditorFile, typeScriptRuntimeManifest, legacySceneRuntimeFiles } = require('./release-files');
const { ToolDownloader, getToolsForPlatform, isKnownToolUrl } = require('./download-tools');
const snapshotTools = getToolsForPlatform();
const hostToolDirs = new Set(snapshotTools.map(tool => tool.dist));
const CLI_TYPES = ['packages/cocos-cli-types/cc.d.ts', 'packages/cocos-cli-types/cc.editor.d.ts'];
// Windows MAX_PATH (260) minus typical install root + "resources/toolchain/cli/" (~95 chars) leaves ~160 chars for CLI-relative paths.
const MAX_CLI_RELATIVE_PATH_LENGTH = 160;
// Both packages/cc-module and node_modules/cc are two levels below the SDK root.
const portableCcDeclarations = CLI_TYPES.map(file => `/// <reference path="../../${file}" />\n`).join('');
const CLI_ROOTS = [...CLI_TYPES, 'dist', 'static', 'docs/en', 'docs/zh', 'docs/dev/environment-setup.md', 'readme.md', 'README-zh.md', 'config.local.example.json', 'engine-compatibility.json', 'engine-parts.json', 'workflow/engine-path.js', 'workflow/engine-parts.js', 'workflow/engine-compatibility.js', 'workflow/engine-diagnostics.js', 'workflow/engine-update.js', 'workflow/build-simulator.js', 'workflow/build-simulator-runtime.js', 'workflow/simulator-artifact.js', 'workflow/utils.js', 'packages/cc-module', 'packages/engine-compiler/dist', 'packages/platforms', 'LICENSE'];
const XCODE_TOOL = 'scripts/native-pack-tool/xcode';
const ENGINE_COMPILER_OUTPUTS = ['bin/.cache/dev-cli/editor/loader.js', 'bin/.cache/dev-cli/web/loader.js', 'bin/.editor/web-adapter.js', 'bin/.editor/engine-adapter.js'];
// Built-in class metadata extracted from bin/.cache/dev-cli by workflow/build-component-manifest.js.
const BUILTIN_MANIFEST = 'bin/components.builtin.manifest.json';
const BUILTIN_MANIFEST_CAPABILITY = 'builtin-class-manifest';
const ENGINE_ROOTS = ['cocos', 'editor', 'exports', 'extensions', 'external', 'native', 'pal', 'templates', 'vendor', 'licenses', '@types', XCODE_TOOL, 'bin/.cache/dev-cli', 'bin/.declarations', 'bin/.editor', 'bin/adapter', 'bin/dev/cc-min', 'bin/simulator', 'bin/native-preview', BUILTIN_MANIFEST, 'cc.config.json', 'cc.config.schema.json', 'DebugInfos.json', 'DebugInfos.d.ts', 'predefine.ts', 'tsconfig.json', 'LICENSE', 'AUTHORS.txt'];
const REQUIRED = {
    cli: [...CLI_TYPES, 'dist/cli.js', 'dist/index.js', 'workflow/engine-path.js', 'workflow/engine-parts.js', 'workflow/engine-compatibility.js', 'workflow/engine-diagnostics.js', 'workflow/engine-update.js', 'workflow/build-simulator.js', 'workflow/build-simulator-runtime.js', 'workflow/simulator-artifact.js', 'workflow/utils.js', 'engine-compatibility.json', 'engine-parts.json', 'packages/cc-module/loader.js', 'packages/cc-module/preload.js', 'packages/engine-compiler/dist/index.js'],
    engine: ['cc.config.json', 'cocos/core/platform/macro.ts', 'editor/engine-features/render-config.json', ...ENGINE_COMPILER_OUTPUTS, 'bin/.declarations/cc.d.ts', 'bin/.declarations/cc.editor.d.ts'],
};
const slash = value => value.split(path.sep).join('/');
const readJson = filename => JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
function inside(parent, child) {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function findPackage(name, from) {
    if (!/^(?:@[a-z0-9_][a-z0-9._-]*\/)?[a-z0-9_][a-z0-9._-]*$/i.test(name)) throw new Error(`Invalid dependency name: ${name}`);
    for (let current = from; ; current = path.dirname(current)) {
        const candidate = path.join(current, 'node_modules', name);
        if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
        if (current === path.dirname(current)) return undefined;
    }
}

/** Preserve npm's installed layout; materialize workspace links within the SDK. */
function dependencies(root, manifest, bundledPackages = [], manifests = new Map()) {
    root = fs.realpathSync.native(root);
    const nodes = new Map();
    const mappings = [{ source: root, destination: '' }];
    const queue = [{ source: root, destination: '', manifest }];
    for (const destination of bundledPackages) {
        const installed = path.join(root, destination);
        const source = fs.realpathSync.native(installed);
        if (!inside(root, source)) throw new Error(`Bundled package link escapes SDK source: ${installed} -> ${source}`);
        if (source !== installed) mappings.push({ source, destination });
        queue.push({ source, destination, manifest: manifests.get(destination) ?? readJson(path.join(source, 'package.json')) });
    }
    const warnings = [];
    const skippedOptional = [];
    for (let index = 0; index < queue.length; index++) {
        const owner = queue[index];
        const specs = { ...owner.manifest.peerDependencies, ...owner.manifest.dependencies, ...owner.manifest.optionalDependencies };
        for (const [name, spec] of Object.entries(specs)) {
            const optional = Object.hasOwn(owner.manifest.optionalDependencies || {}, name)
                || (!Object.hasOwn(owner.manifest.dependencies || {}, name) && owner.manifest.peerDependenciesMeta?.[name]?.optional);
            const installed = findPackage(name, owner.source);
            if (!installed) {
                if (optional) { skippedOptional.push(`${owner.manifest.name}: ${name}`); continue; }
                throw new Error(`Missing runtime dependency ${name} required by ${owner.manifest.name}. Prepare dependencies before packing.`);
            }
            const mapping = mappings.filter(item => inside(item.source, installed)).sort((a, b) => b.source.length - a.source.length)[0];
            if (!mapping) throw new Error(`Dependency ${installed} resolves outside SDK source ${root}; install it inside the SDK source first.`);
            const destination = slash(path.join(mapping.destination, path.relative(mapping.source, installed)));
            const source = fs.realpathSync.native(installed);
            if (!inside(root, source)) throw new Error(`Dependency link escapes SDK source: ${installed} -> ${source}`);
            const pkg = readJson(path.join(source, 'package.json'));
            if (semver.validRange(spec) && !semver.satisfies(pkg.version, spec)) {
                warnings.push(`${owner.manifest.name} requires ${name}@${spec}; installed ${pkg.version}`);
            }
            if (nodes.has(destination)) {
                if (nodes.get(destination).source !== source) throw new Error(`Conflicting dependency destination: ${destination}`);
                continue;
            }
            const node = { source, destination, manifest: pkg };
            nodes.set(destination, node);
            if (source !== installed) mappings.push({ source, destination });
            queue.push(node);
        }
    }
    return { nodes: [...nodes.values()], warnings: [...new Set(warnings)].sort(), skippedOptional: [...new Set(skippedOptional)].sort() };
}

function isPrivateConfigName(name) {
    return /^\.(?:npmrc$|env(?:\.|$))/i.test(name);
}

/** Names no SDK or release archive may contain, at any depth: editor and VCS leftovers, and private configuration. */
function isExcludedName(name) {
    return ['.git', '.github', '.idea', '.vscode', '.omc', '.DS_Store'].includes(name) || isPrivateConfigName(name);
}

function excluded(relative, kind, dependency) {
    const parts = relative.split('/');
    if (parts.some(part => part === 'node_modules' || isExcludedName(part))) return true;
    if (kind === 'engine' && ['.gitignore', '.gitmodules'].includes(parts.at(-1))) return true;
    if (dependency) return kind === 'cli' && /\.(?:[cm]?js|d\.[cm]?ts|css)\.map$/i.test(relative);
    if (kind === 'cli' && (parts.includes('__MACOSX') || legacySceneRuntimeFiles.includes(relative))) return true;
    if (kind === 'cli' && isPlatformPath(relative) && !platformRuntimePath(relative, { includeDirectories: true })) return true;
    if (kind === 'cli' && relative.startsWith('static/tools/') && parts[2] !== 'manifest.json' && !hostToolDirs.has(parts[2])) return true;
    if (kind === 'cli' && (parts.includes('test') || parts.includes('tests') || parts.includes('__tests__'))) return true;
    if (kind === 'cli' && relative.startsWith('packages/') && parts.includes('src')) return true;
    if (kind === 'engine' && (
        /^bin\/\.cache\/dev-cli\/(editor|web)\/transform-cache\//.test(relative)
        || /\/(?:\.incremental\.json|partial-import-map\.json)$/.test(relative)
    )) return true;
    return false;
}

async function scanUnit(unit, kind, trimmedTools, filteredTools) {
    const files = [];
    const platformsRoot = path.join(unit.root, 'packages/platforms') + path.sep;
    const linkedRoot = unit.source !== path.join(unit.root, unit.destination);
    let pluginTools;
    const linkedTools = new Map();
    const trimEditor = kind === 'cli' && unit.dependency && isTypeScriptPackage(unit.manifest.name);
    async function walk(source, relative, ancestors) {
        if (trimEditor && isTypeScriptEditorFile(relative)) return;
        const destination = slash(path.join(unit.destination, relative));
        function omit() {
            if (!destination.startsWith('static/tools/')) return;
            const dist = destination.split('/')[2];
            if (hostToolDirs.has(dist)) trimmedTools?.add(dist);
        }
        if (pluginTools && isPlatformCache(destination, pluginTools)) return;
        if (excluded(unit.dependency ? relative : destination, kind, unit.dependency)) return omit();
        const real = await fsp.realpath(source);
        if (!inside(unit.root, real)) throw new Error(`SDK input link escapes source: ${source} -> ${real}`);
        if (!unit.dependency && kind === 'cli' && isPlatformPath(destination) && real !== source) {
            throw new Error('Platform SDK inputs must not include symbolic links: ' + source);
        }
        // Workspace dependencies already have a resolved source at the start of the walk.
        // Check their physical location as well as links encountered further down.
        if (kind === 'cli' && (linkedRoot || real !== source) && real.startsWith(platformsRoot)) {
            const physical = slash(path.relative(unit.root, real));
            const directory = physical.split('/')[2];
            if (!linkedTools.has(directory)) {
                const tools = await localQuickGameTools({ cwd: unit.root, followSymbolicLinks: false }, directory);
                linkedTools.set(directory, tools.get(directory));
            }
            if (isPlatformCache(physical, linkedTools)) {
                throw new Error('SDK input link targets a quick-game cache: ' + destination);
            }
        }
        if (ancestors.has(real)) throw new Error(`Circular link: ${source}`);
        const stat = await fsp.stat(source);
        if (stat.isDirectory()) {
            if (kind === 'cli' && destination === 'packages/platforms') {
                pluginTools = await localQuickGameTools({ cwd: unit.root, followSymbolicLinks: false });
            }
            const next = new Set(ancestors).add(real);
            for (const entry of await fsp.readdir(source)) await walk(path.join(source, entry), relative ? `${relative}/${entry}` : entry, next);
        } else if (stat.isFile()) {
            if (kind === 'cli' && foreignHostTool(destination, process.platform, source)) {
                if (unit.dependency) filteredTools?.push(destination);
                return omit();
            }
            let content;
            if (trimEditor && relative === 'package.json') content = typeScriptRuntimeManifest(unit.manifest);
            else if (kind === 'cli' && isPlatformPath(destination)) content = await platformRuntimeContent(source, destination);
            files.push({ source, path: destination, content, bytes: content?.length ?? stat.size, mode: stat.mode & 0o777, nlink: stat.nlink });
        }
    }
    await walk(unit.source, '', new Set());
    return files;
}

async function mapLimit(items, action, concurrency = 8) {
    let cursor = 0;
    const results = new Array(items.length);
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await action(items[index]);
        }
    }));
    return results;
}

function resolveSdkSource(kind, source) {
    if (!Object.hasOwn(REQUIRED, kind)) throw new Error('kind must be cli or engine');
    const root = fs.realpathSync.native(source);
    assertSdkComplete(root);
    const pkg = readJson(path.join(root, 'package.json'));
    if (!semver.valid(pkg.version)) throw new Error(`Invalid ${kind} version: ${pkg.version}`);
    return { root, pkg };
}

async function prepareSnapshotTools(root, dryRun) {
    const downloader = new ToolDownloader({ projectRoot: root });
    const tools = snapshotTools.filter(tool => fs.existsSync(path.join(downloader.toolsDir, tool.dist)));
    const refresh = [];
    for (const [index, tool] of tools.entries()) {
        const record = downloader.manifest[tool.dist];
        if (!record || !isKnownToolUrl(tool, record.url)) {
            throw new Error('Unexpected tool origin for ' + tool.dist + '. Run npm run download-tools.');
        }
        downloader.checkPaths(path.join(downloader.toolsDir, tool.dist));
        if (dryRun) {
            if (record.url !== tool.url || record.sha256 !== tool.sha256 || !record.installedSha256) refresh.push(tool.dist);
        } else {
            // Only refresh tools already installed for this host. Keep minimal CI snapshots minimal.
            downloader.ensureDir(downloader.tempDir);
            const result = await downloader.processTool(tool, index, tools.length);
            if (!result.success) throw new Error('Unable to prepare ' + tool.dist + ': ' + result.error);
        }
    }
    if (refresh.length) console.warn('Tools requiring verified download before packing: ' + refresh.join(', '));
    if (!dryRun && downloader.manifestDirty) downloader.saveManifest();
    if (!dryRun && tools.length) downloader.cleanupTempDir();
}

/** Packages from the root's node_modules that the plan must carry although they are not runtime dependencies. Missing ones are skipped. */
function withExtraDependencies(root, manifest, names) {
    const extra = names.filter(name => !Object.hasOwn(manifest.dependencies || {}, name) && fs.existsSync(path.join(root, 'node_modules', name, 'package.json')));
    if (!extra.length) return manifest;
    return { ...manifest, optionalDependencies: { ...manifest.optionalDependencies, ...Object.fromEntries(extra.map(name => [name, '*'])) } };
}

// The native simulator gulpfile needs these even though some are development dependencies.
const SIMULATOR_BUILD_DEPENDENCIES = ['gulp', 'del', 'which', 'fs-extra'];

function missingSimulatorDependencies(plan) {
    if (!fs.existsSync(path.join(plan.root, 'native/gulpfile.js'))) return [];
    return SIMULATOR_BUILD_DEPENDENCIES.filter(name => !plan.files.some(file => file.path === `node_modules/${name}/package.json`));
}

// Older SDKs include the simulator but omit its build tools. Add only missing packages to the
// parts plan. Never install into the SDK or replace a package that shipped with it.
async function supplementSimulatorDependencies(plan, source) {
    const root = fs.realpathSync.native(source);
    const pkg = readJson(path.join(root, 'package.json'));
    const missing = missingSimulatorDependencies(plan);
    const specs = Object.fromEntries(missing.map(name => [name, pkg.devDependencies?.[name] ?? pkg.dependencies?.[name] ?? '*']));
    const graph = dependencies(root, { name: pkg.name, dependencies: specs });
    if (graph.warnings.length) throw new Error(graph.warnings.join('\n'));
    const existing = new Map(plan.graph.nodes.map(node => [node.destination, node.manifest]));
    const additions = graph.nodes.filter(node => {
        const installed = existing.get(node.destination);
        if (!installed) return true;
        if (installed.name !== node.manifest.name || installed.version !== node.manifest.version) {
            throw new Error('Simulator dependency differs from the Engine SDK: ' + node.destination);
        }
        return false;
    });
    const files = await mapLimit(additions, node => scanUnit({ ...node, root, dependency: true }, 'engine'));
    plan.files = plan.files.concat(files.flat()).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    plan.graph.nodes.push(...additions);
    console.log('Added simulator build dependencies from the matching source checkout: ' + missing.join(', '));
}

async function planSdk({ kind, source, dryRun = true, extraDependencies = [], preparedRelease = false, includePlatforms = true }) {
    const { root, pkg } = resolveSdkSource(kind, source);
    for (const required of REQUIRED[kind]) {
        const stat = fs.statSync(path.join(root, required), { throwIfNoEntry: false });
        if (!stat?.isFile() || !stat.size) throw new Error(`Missing ${kind} SDK build input: ${required}. Expected a nonempty file.`);
    }
    if (kind === 'cli' && !preparedRelease) await prepareSnapshotTools(root, dryRun);
    const bundledPackages = kind === 'engine' && fs.existsSync(path.join(root, XCODE_TOOL, 'package.json')) ? [XCODE_TOOL] : [];
    const graph = dependencies(root, withExtraDependencies(root, pkg, extraDependencies), bundledPackages);
    const units = (kind === 'cli' ? CLI_ROOTS : ENGINE_ROOTS)
        .filter(relative => relative !== 'packages/platforms' || (includePlatforms && !usesPlatformReleaseLock()))
        .filter(relative => fs.existsSync(path.join(root, relative)))
        .map(relative => ({ source: path.join(root, relative), destination: relative, dependency: false, root }));
    for (const node of graph.nodes) units.push({ ...node, dependency: true, root });
    const trimmed = new Set();
    const filteredTools = [];
    const scans = await mapLimit(units, unit => scanUnit(unit, kind, trimmed, filteredTools));
    const files = new Map();
    for (const entry of scans.flat()) {
        if (files.has(entry.path)) throw new Error(`Duplicate SDK file: ${entry.path}`);
        files.set(entry.path, entry);
    }
    if (kind === 'cli') {
        const toolManifest = files.get('static/tools/manifest.json');
        if (toolManifest) {
            const records = readJson(toolManifest.source);
            const included = new Set([...files.keys()].filter(file => file.startsWith('static/tools/')));
            const filtered = await filterToolManifest(root, process.platform, included, records, { trimmed, dryRun });
            toolManifest.content = Buffer.from(JSON.stringify(filtered, null, 2));
            toolManifest.bytes = toolManifest.content.length;
        }
        const content = Buffer.from(portableCcDeclarations);
        const proxies = ['packages/cc-module/cc.d.ts'];
        if (files.has('node_modules/cc/package.json')) proxies.push('node_modules/cc/cc.d.ts');
        for (const file of proxies) {
            files.set(file, { path: file, content, bytes: content.length, mode: 0o644 });
        }
    }
    // Source-only build commands must never run when a prepared SDK is installed.
    const artifactPackage = { ...pkg, private: true };
    delete artifactPackage.scripts;
    delete artifactPackage.devDependencies;
    delete artifactPackage.workspaces;
    delete artifactPackage.files;
    const packageBytes = Buffer.from(`${JSON.stringify(artifactPackage, null, 2)}\n`);
    files.set('package.json', { path: 'package.json', content: packageBytes, bytes: packageBytes.length, mode: 0o644 });
    const sorted = [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (kind === 'cli' && sorted.some(entry => entry.path.startsWith('packages/engine/'))) throw new Error('CLI SDK unexpectedly contains Engine SDK');
    return { kind, root, version: pkg.version, files: sorted, graph, filteredTools };
}

async function fileHash(filename) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
    return hash.digest('hex');
}

function canonicalDestination(destination) {
    const absolute = path.resolve(destination);
    if (fs.existsSync(absolute)) return fs.realpathSync.native(absolute);
    return path.join(canonicalDestination(path.dirname(absolute)), path.basename(absolute));
}

function requireBuildArtifact(source, relative) {
    const stat = fs.statSync(path.join(source, relative), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error(`Missing Engine SDK build artifact: ${relative} in ${source}`);
}

async function buildEngineSimulator(source, run = runCommand, env = process.env) {
    const options = { cwd: path.join(__dirname, '..'), shell: false, env };
    for (const script of ['build-simulator-runtime.js', 'build-simulator.js']) {
        await run(process.execPath, [path.join(__dirname, script), '--enginePath', source], options);
    }
}

async function prepareEngineSdk({ source, pkg, skipSimulator, compiledInThisRun, manifestCliRoot, run = runCommand }) {
    if (!pkg.scripts?.['build:min'] || fs.existsSync(path.join(source, 'engine-sdk.json'))) {
        throw new Error(`Engine SDK build requires an installed Engine source checkout with build:min: ${source}. Use --skip-build for a prepared snapshot.`);
    }
    const simulator = !skipSimulator && Object.hasOwn(platformArtifacts, process.platform) ? platformArtifacts[process.platform] : undefined;
    if (simulator && process.platform === 'win32' && process.arch !== 'x64') {
        throw new Error('The Windows simulator build targets x64. Use an x64 build environment or --skip-simulator.');
    }
    // Ignored bin/ outputs can survive a Git checkout, even when HEAD is clean.
    const needsCompiler = !compiledInThisRun;
    const buildDirectories = ['bin/dev/cc-min', 'pal'];
    if (needsCompiler) buildDirectories.push('bin/.declarations', 'bin/.cache/dev-cli', 'bin/.cache/logs', 'bin/.editor');
    if (simulator) buildDirectories.push('native/simulator', 'bin/simulator', 'bin/native-preview');
    for (const relative of buildDirectories) {
        if (!inside(source, canonicalDestination(path.join(source, relative)))) throw new Error(`Engine SDK build directory escapes source: ${relative}`);
    }
    if (simulator) validateNativeInputs(source);
    const cliRoot = path.join(__dirname, '..');
    const env = { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=8192' };
    const nodeOptions = { cwd: cliRoot, shell: false, env };
    if (needsCompiler) {
        await run('npm', ['run', 'build:declaration'], { cwd: source, env });
        for (const name of ['web-adapter.js', 'engine-adapter.js']) requireBuildArtifact(source, `bin/adapter/nodejs/${name}`);
        await run(process.execPath, ['--max-old-space-size=8192', path.join(__dirname, 'compiler-engine.js'), '--force', '--engine-path', source], nodeOptions);
    }
    // The manifest depends only on dev-cli output, which also exists when the caller compiled it in this run.
    // The extractor lives in a compiled CLI (dist/); a caller without one names the prepared CLI to use.
    await run(process.execPath, [path.join(__dirname, 'build-component-manifest.js'),
        ...(manifestCliRoot ? ['--cli-root', path.resolve(manifestCliRoot)] : []), '--engine-path', source], nodeOptions);
    await run('npm', ['run', 'build:min'], { cwd: source, env });
    if (simulator) await buildEngineSimulator(source, run, env);
    validateEngineOutputs(source, pkg.version, skipSimulator, undefined, true);
}

const simulatorDirectories = [['bin/simulator', 'runtime'], ['native/simulator/Release', 'native']];

function checkSimulatorCommit(artifact, expected, relative) {
    if (expected && artifact.commitId !== expected) {
        throw new Error(`Simulator commit mismatch in ${relative}: expected ${expected}, found ${artifact.commitId || '(missing)'}. Rebuild the simulator without skip flags.`);
    }
}

function validateNativeInputs(source, requireListed = () => {}) {
    function requireNative(relative) {
        requireListed(relative);
        requireBuildArtifact(source, relative);
    }
    requireNative('native/external/CMakeLists.txt');
    if (process.platform === 'darwin') {
        requireNative(`${XCODE_TOOL}/package.json`);
        requireNative(`${XCODE_TOOL}/index.js`);
        const externalCmake = fs.readFileSync(path.join(source, 'native/external/CMakeLists.txt'), 'utf8');
        if (/^\s*include\s*\([^\r\n)]*\/ios-xcframework\/CMakeLists\.txt\s*\)/mi.test(externalCmake)) {
            requireNative('native/external/ios-xcframework/CMakeLists.txt');
        }
    }
}

function validateEngineOutputs(source, version, skipSimulator = false, manifest, requireBuiltinManifest = false) {
    const listed = manifest && new Set(manifest.files.map(entry => entry.path));
    function requireListed(relative) {
        if (listed && !listed.has(relative)) throw new Error('Missing Engine SDK manifest entry: ' + relative);
    }
    for (const relative of ['package.json', ...REQUIRED.engine]) {
        requireListed(relative);
        requireBuildArtifact(source, relative);
    }
    const ccMin = path.join(source, 'bin/dev/cc-min');
    if (!fs.existsSync(ccMin) || !fs.readdirSync(ccMin, { withFileTypes: true }).some(entry =>
        entry.isFile() && entry.name.endsWith('.js') && (!listed || listed.has('bin/dev/cc-min/' + entry.name))
        && fs.statSync(path.join(ccMin, entry.name)).size > 0)) {
        throw new Error('Missing Engine SDK build output: ' + ccMin + '/*.js');
    }
    // Engine SDKs packed before this capability existed stay valid; the CLI then extracts into its user cache.
    if (requireBuiltinManifest || manifest?.capabilities?.includes(BUILTIN_MANIFEST_CAPABILITY)) {
        requireListed(BUILTIN_MANIFEST);
        requireBuildArtifact(source, BUILTIN_MANIFEST);
    }
    const simulator = platformArtifacts[process.platform];
    if (skipSimulator || !simulator) return;
    validateNativeInputs(source, requireListed);
    for (const relative of ['bin/native-preview/base.js', 'bin/simulator/import-map.json', 'bin/simulator/system.bundle.js', 'bin/simulator/polyfills.bundle.js', `native/simulator/Release/${simulator.entry}`]) {
        requireBuildArtifact(source, relative);
        requireListed(relative);
    }
    if (process.platform === 'darwin') {
        const entry = path.join(source, 'native/simulator/Release', simulator.entry);
        try { fs.accessSync(entry, fs.constants.X_OK); }
        catch { throw new Error('Engine simulator is not executable: ' + entry); }
    }
    for (const [directory, kind] of simulatorDirectories) {
        const relative = `${directory}/simulator-artifact.json`;
        requireBuildArtifact(source, relative);
        requireListed(relative);
        const artifact = readJson(path.join(source, relative));
        // Existing, verified SDKs may predate per-simulator commit stamps.
        if (artifact.commitId) checkSimulatorCommit(artifact, manifest?.commitId, relative);
        if (artifact.formatVersion !== 1 || artifact.kind !== kind || artifact.engineVersion !== version || artifact.platform !== process.platform || artifact.arch !== process.arch) {
            throw new Error(`Simulator artifact does not match this Engine SDK: ${relative}`);
        }
    }
}

async function packSdk(options) {
    if (options.kind !== 'cli' || options.dryRun || !usesPlatformReleaseLock()) {
        return packSdkSnapshot(options);
    }
    const stage = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'cocos-sdk-platform-deps-'));
    try {
        return await packSdkSnapshot(options, stage);
    } finally {
        await fsp.rm(stage, { recursive: true, force: true });
    }
}

async function addPlatformDependencies(stage, platforms, files, graph) {
    const manifests = new Map(files.map(entry => [entry.path, entry.content]));
    for (const platform of platforms) {
        await fsp.mkdir(path.join(stage, platform), { recursive: true });
        await fsp.writeFile(path.join(stage, platform, 'package.json'), manifests.get(platform + 'package.json'));
    }
    await installPlatformDependencies(stage, platforms);
    await collectPlatformDependencies(stage, platforms, files, graph);
}

async function collectPlatformDependencies(root, platforms, files, graph, manifests) {
    const installed = dependencies(root, {}, platforms, manifests);
    // A local plugin may resolve a hoisted dependency already packaged by the CLI.
    const existing = new Set(graph.nodes.map(node => node.destination));
    const additions = installed.nodes.filter(node => !existing.has(node.destination));
    const scans = await mapLimit(additions, unit => scanUnit({ ...unit, dependency: true, root }, 'cli'));
    files.push(...scans.flat());
    graph.nodes.push(...additions);
    graph.warnings = [...new Set([...graph.warnings, ...installed.warnings])].sort();
    graph.skippedOptional = [...new Set([...graph.skippedOptional, ...installed.skippedOptional])].sort();
}

function assertCliPathLengths(files, maxLength = MAX_CLI_RELATIVE_PATH_LENGTH) {
    const tooLong = files
        .filter(entry => entry.path.length > maxLength)
        .sort((a, b) => b.path.length - a.path.length);
    if (!tooLong.length) return;
    const preview = tooLong.slice(0, 5).map(entry => `  (${entry.path.length}) ${entry.path}`).join('\n');
    throw new Error(`CLI SDK contains ${tooLong.length} path(s) exceeding ${maxLength} chars (Windows MAX_PATH safety limit):\n${preview}`);
}

async function packSdkSnapshot(options, dependencyStage) {
    const { kind, dryRun } = options;
    const { root, pkg } = resolveSdkSource(kind, options.source);
    const output = canonicalDestination(options.output || path.join(__dirname, '..', '.publish', 'sdk', `cocos-${kind}-sdk-${pkg.version}-${process.platform}-${process.arch}`));
    if (inside(output, root)) throw new Error('Output cannot be the source directory or an ancestor of it');
    const reserved = [...(kind === 'cli' ? CLI_ROOTS : ENGINE_ROOTS), 'node_modules'];
    if (reserved.some(relative => inside(path.join(root, relative), output))) throw new Error('Output cannot be inside an SDK input directory');
    if (!dryRun && fs.existsSync(output)) throw new Error(`EEXIST: SDK output already exists: ${output}`);
    const gitSource = !dryRun && kind === 'engine' && fs.existsSync(path.join(root, '.git'));
    const initialCommit = gitSource && readGitCommit(root);
    const dirtyAtStart = gitSource && (!initialCommit || hasGitChanges(root));
    if (!dryRun && kind === 'engine' && options.build) {
        await prepareEngineSdk({ source: root, pkg, skipSimulator: options.skipSimulator,
            compiledInThisRun: options.compiledInThisRun, manifestCliRoot: options.manifestCliRoot, run: options.run });
    }
    const engineManifest = path.join(root, 'engine-sdk.json');
    const previous = kind === 'engine' && fs.existsSync(engineManifest) ? readJson(engineManifest) : undefined;
    if (previous) {
        const { validateManifest, verifySdkFiles } = require('./sdk-matrix');
        validateManifest(previous, { version: pkg.version, revision: previous.revision,
            platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules }, kind);
        await verifySdkFiles(root, previous);
    }
    const extraDependencies = kind === 'engine' && fs.existsSync(path.join(root, 'native/gulpfile.js'))
        ? SIMULATOR_BUILD_DEPENDENCIES : [];
    const plan = await planSdk({ kind, source: root, dryRun: Boolean(dryRun), extraDependencies });
    if (kind === 'engine' && options.build && !dryRun) {
        const missing = missingSimulatorDependencies(plan);
        if (missing.length) throw new Error('Missing simulator build dependencies: ' + missing.join(', ') + '. Run npm run install:engine.');
    }
    if (initialCommit && !dirtyAtStart && !previous) {
        // Git ignores simulator outputs. A clean checkout alone cannot prove their provenance.
        for (const [directory, artifactKind] of simulatorDirectories) {
            const hasOutput = plan.files.some(entry => entry.path.startsWith(directory + '/')
                || (artifactKind === 'runtime' && entry.path.startsWith('bin/native-preview/')));
            if (!hasOutput) continue;
            const relative = directory + '/simulator-artifact.json';
            requireBuildArtifact(root, relative);
            checkSimulatorCommit(readJson(path.join(root, relative)), initialCommit, relative);
        }
    }
    const prepared = kind === 'cli'
        ? await prepareReleaseFiles({ root, files: plan.files, target: 'cli-sdk', dryRun })
        : plan;
    const { files, metadata: extensionMetadata } = prepared;
    if (dependencyStage && extensionMetadata?.installPlatformDependencies?.length) {
        await addPlatformDependencies(dependencyStage, extensionMetadata.installPlatformDependencies, files, plan.graph);
    } else if (kind === 'cli' && !usesPlatformReleaseLock()) {
        // Resolve from the local installation, using the manifest the extension actually ships.
        const platforms = [...prepared.platformManifests.keys()].filter(dir => fs.existsSync(path.join(root, dir, 'package.json')));
        if (platforms.length) await collectPlatformDependencies(root, platforms, files, plan.graph, prepared.platformManifests);
    }
    if (kind === 'cli') files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (kind === 'cli' && prepared.platformManifests.size) {
        let paths;
        for (const [directory, manifest] of prepared.platformManifests) {
            if (!requiredQuickGameTool(manifest, path.basename(directory))) continue;
            paths ??= new Set(files.map(file => file.path));
            assertQuickGameUnzip(directory, file => paths.has(file));
        }
    }
    if (kind === 'cli') assertCliPathLengths(files);
    const summary = { kind: plan.kind, version: plan.version, output, files: files.length, bytes: files.reduce((sum, entry) => sum + entry.bytes, 0), dependencies: plan.graph.nodes.length, dependencyWarnings: plan.graph.warnings,
        ...(extensionMetadata ? { releaseExtension: extensionMetadata } : {}) };
    if (dryRun) return summary;
    await fsp.mkdir(path.dirname(output), { recursive: true });
    await fsp.mkdir(output); // Intentionally refuse existing output; never delete user directories.
    const incomplete = path.join(output, '.sdk-incomplete');
    await fsp.writeFile(incomplete, 'Packing in progress. Do not use this SDK until this marker is removed.\n');
    let copied = 0;
    const manifestFiles = await mapLimit(files, async entry => {
        const destination = path.join(output, entry.path);
        await fsp.mkdir(path.dirname(destination), { recursive: true });
        // Most SDK files are small. Read once instead of reopening every copied file.
        const content = entry.content || (entry.bytes <= 2 * 1024 * 1024 ? await fsp.readFile(entry.source) : undefined);
        let bytes, sha256;
        if (content) {
            await fsp.writeFile(destination, content);
            bytes = content.length;
            sha256 = crypto.createHash('sha256').update(content).digest('hex');
        } else {
            await fsp.copyFile(entry.source, destination);
            bytes = (await fsp.stat(destination)).size;
            sha256 = await fileHash(destination);
        }
        if (process.platform !== 'win32') await fsp.chmod(destination, entry.mode);
        copied++;
        if (copied % 10000 === 0 || copied === files.length) options.onProgress?.({ copied, total: files.length });
        return { path: entry.path, bytes, mode: entry.mode, sha256 };
    });
    const revision = `sha256:${crypto.createHash('sha256').update(JSON.stringify(manifestFiles)).digest('hex')}`;
    if (previous && previous.revision !== revision) {
        throw new Error('Repacked Engine SDK differs from its original manifest. Rebuild from the engine source.');
    }
    const commitId = previous ? previous.commitId : gitSource ? readGitCommit(root) : undefined;
    const sourceDirty = previous?.sourceDirty || (gitSource && (dirtyAtStart || commitId !== initialCommit || hasGitChanges(root)));
    // A clean checkout does not establish the origin of ignored compiler output.
    // Preserve provenance across repacks, never upgrade a snapshot built with --skip-build.
    const buildProvenance = previous ? previous.buildProvenance
        : options.build && commitId && !sourceDirty ? { commitId, revision } : null;
    const capabilities = previous ? previous.capabilities ?? []
        : kind === 'engine' && manifestFiles.some(entry => entry.path === BUILTIN_MANIFEST) ? [BUILTIN_MANIFEST_CAPABILITY] : [];
    const metadata = {
        ...(kind === 'engine' ? { buildProvenance: buildProvenance ?? null } : {}),
        schemaVersion: 1, kind: plan.kind, ...(plan.kind === 'engine' ? { engineVersion: plan.version } : { cliVersion: plan.version }),
        ...(/^[a-f0-9]{40}$/.test(commitId) ? { commitId } : {}),
        ...(sourceDirty ? { sourceDirty: true } : {}),
        revision, capabilities,
        platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules,
        dependencies: plan.graph.nodes.map(node => ({ path: node.destination, name: node.manifest.name, version: node.manifest.version })).sort((a, b) => a.path.localeCompare(b.path)),
        dependencyWarnings: plan.graph.warnings, skippedOptionalDependencies: plan.graph.skippedOptional,
        ...(extensionMetadata ? { releaseExtension: extensionMetadata } : {}),
        files: manifestFiles,
    };
    await fsp.writeFile(path.join(output, `${plan.kind}-sdk.json`), `${JSON.stringify(metadata, null, 2)}\n`);
    await fsp.unlink(incomplete);
    return { ...summary, bytes: manifestFiles.reduce((sum, file) => sum + file.bytes, 0), revision };
}

async function main() {
    const { values } = parseArgs({ options: { kind: { type: 'string' }, source: { type: 'string' }, output: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'skip-build': { type: 'boolean' }, 'skip-simulator': { type: 'boolean' }, help: { type: 'boolean' } } });
    if (values.help) {
        console.log('node workflow/pack-sdk.js --kind cli|engine [--source PATH] [--output NEW_DIRECTORY] [--dry-run] [--skip-build] [--skip-simulator]\nFor Engine SDKs, rebuild declarations, dev-cli, cc-min, and the Windows/macOS simulator before packing. --skip-build and --dry-run use existing inputs only.');
        return;
    }
    const root = path.join(__dirname, '..');
    const source = values.source || (values.kind === 'engine' ? resolveEnginePath(root) : root);
    console.log(JSON.stringify(await packSdk({
        ...values, source, dryRun: values['dry-run'], build: !values['skip-build'], skipSimulator: values['skip-simulator'],
        onProgress: progress => console.error(`[${values.kind}] ${progress.copied}/${progress.total} files`),
    }), null, 2));
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { isPrivateConfigName, isExcludedName, portableCcDeclarations, MAX_CLI_RELATIVE_PATH_LENGTH, assertCliPathLengths, packSdk, planSdk, dependencies, REQUIRED,
    buildEngineSimulator, validateEngineOutputs, simulatorDirectories, SIMULATOR_BUILD_DEPENDENCIES, missingSimulatorDependencies, supplementSimulatorDependencies,
    BUILTIN_MANIFEST, BUILTIN_MANIFEST_CAPABILITY };
