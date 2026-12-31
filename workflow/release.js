const fs = require('fs-extra');
const path = require('path');
const os = require('node:os');
const { execFileSync } = require('child_process');
const { convertPathToPattern } = require('globby');
const { Command } = require('commander');
const gulp = require('gulp');
const { runCommand, runTscCommand, mapReleaseItems, npmPackConcurrency, npmUploadConcurrency,
    resolveReleaseZipLevel, zipArchive, publishArchive } = require('./utils');
const { materializeAssetDbWorkspace } = require('./materialize-asset-db-workspace');
const { collectReleaseFiles, copyReleaseFile, refreshSignedToolDigests, removeForeignDependencyTools, removePrivateReleaseFiles,
    withTemporaryCcDeclaration, installPlatformDependencies, pruneTypeScriptEditorFiles, toolManifestPath } = require('./release-files');
const { sourceIdentity, prepareReleaseSource, verifyPinnedExternal, downloadEngineSdk, inspectReleaseEngine, verifyEnginePayload, validateReleaseEngine, prepareReleaseEngineArchive,
    publishEngineArchive, stageReleaseEngine, expectedEngineCommit, commitMismatch } = require('./release-engine-sdk');
const { sdkArchiveUrl, enginePartsFilename } = require('./sdk-archive-url');
const { resolveEnginePath } = require('./engine-path');
const { hashReleaseZip, writeReleaseInfo, publishNpmReceipt } = require('./release-info');
const { mainReleaseVersion, stampReleaseVersion } = require('./release-version');
const { prepareBuiltReleases, validateManagementEnvironment, sendRequests } = require('./upload-release-info');
const { uploadReleaseArchives, validateFtpEnvironment, checkEngineRebuild } = require('./release-ftp');
const { finishNpmLayout, npmLayoutName, npmRegistryUrls } = require('./npm-release-layout');
const { buildEngineSimulator, portableCcDeclarations, validateEngineOutputs } = require('./pack-sdk');
const { assertEnginePartsSource, planVerifiedSdkParts } = require('./pack-engine-parts');
const { prepareReleaseFiles, usesPlatformReleaseLock } = require('./release-extension.cjs');
const { assertQuickGameUnzip, requiredQuickGameTool } = require('./host-tools');
const { assertPinkBuildEntries } = require('./pink-build-entries.cjs');
const { packReleaseCliComponents, packReleaseEngineParts, resolveNpmComponentsSource } = require('./release-cli-components');
const { findNativeBinaries, signBinaryFile, signArchivesAndNotarize } = require('./release-macos-sign.cjs');

// Global context to share state between tasks
const context = {
    rootDir: path.resolve(__dirname, '..'),
    publishDir: '.publish',
    version: '',
    ignorePatterns: [],
    toolManifest: undefined,
    configs: [],
    args: {}
};

function isInside(parent, child) {
    const relative = path.relative(parent, child);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/**
 * Parse command-line arguments
 */
function parseArgs(cb) {
    const program = new Command();

    program
        .name('release')
        .description('Cocos CLI release tool')
        .version('1.0.0')
        .option('--nodejs', 'Create Node.js release package')
        .option('--electron', 'Create Electron release package')
        .option('--zip', 'Create ZIP archive')
        .option('--zip-level <level>', 'Release ZIP compression level (0-9, defaults to 5 on Windows and 9 elsewhere)')
        .option('--npm-platforms', 'Publish platform packages for the CLI components ZIP even without --upload')
        .option('--no-npm-platforms', 'Skip the CLI components ZIP')
        .option('--engine-parts', 'Require the engine parts ZIP even for a local SDK build')
        .option('--no-engine-parts', 'Skip the engine parts ZIP')
        .option('--upload', 'Create ZIP archives and upload to FTP server')
        .option('--publish-dir <dir>', 'Specify release directory (defaults to .publish)')
        .option('--publish-name <name>', 'Custom name for the release artifact')
        .option('--engine-sdk <path>', 'Use an extracted Engine SDK for building and testing the CLI')
        .option('--engine-commit <sha>', 'Expected full source commit for a precompiled Engine SDK')
        .option('--engine-sdk-receipt <path>', 'Use the selection record from the Engine SDK downloader')
        .option('--skip-notarization', 'Skip notarization process');

    // Without the npm separator, even --no-upload can arrive as an empty environment
    // variable and leave argv looking like an intentional full release.
    for (const { long } of program.options) {
        if (long === '--version') continue;
        const key = 'npm_config_' + long.slice(2).replaceAll('-', '_');
        if (Object.hasOwn(process.env, key)) {
            return cb(new Error(`npm consumed a release option (${key}). Use npm run release -- --nodejs --zip or npm run release -- --electron --zip to package without uploading.`));
        }
    }

    program
        .option('-f, --gulpfile <file>')
        .option('--cwd <dir>')
        .option('--silent')
        .option('--color')
        .option('--no-color')
        .allowExcessArguments(false);

    // Only Gulp's task name and launcher options may accompany an implicit full release.
    const args = process.argv.slice(2);
    if (args[0] === 'release') args.shift();
    program.parse(args, { from: 'user' });
    const options = program.opts();
    for (const key of ['gulpfile', 'cwd', 'silent', 'color']) delete options[key];
    if (process.env.npm_config_dry_run === 'true') {
        return cb(new Error('Release does not support --dry-run'));
    }
    if (options.publishName !== undefined && !!options.nodejs === !!options.electron) {
        return cb(new Error('--publish-name requires exactly one target: --nodejs or --electron'));
    }
    // Gulp changes cwd to the gulpfile directory before parsing these arguments.
    for (const key of ['engineSdk', 'engineSdkReceipt']) {
        if (options[key]) options[key] = path.resolve(process.env.INIT_CWD || context.rootDir, options[key]);
    }
    context.args = options;
    context.publishDir = options.publishDir || '.publish';

    if (Object.keys(options).length === 0) {
        console.log('No arguments specified; enabling default mode: build all targets + ZIP packaging + FTP upload');
        context.configs = [
            { type: 'nodejs', zip: true, upload: true, notarize: true },
            { type: 'electron', zip: true, upload: true, notarize: true }
        ];
    } else {
        // Determine release types
        const types = [];
        if (options.nodejs) types.push('nodejs');
        if (options.electron) types.push('electron');

        if (types.length === 0) {
            console.error('Please specify a release type: --nodejs or --electron');
            process.exit(1);
        }

        context.configs = types.map(type => ({
            type: type,
            zip: !!options.zip,
            upload: !!options.upload,
            notarize: !options.skipNotarization,
        }));
    }

    // Convert publish directory to an absolute path
    context.publishDir = path.isAbsolute(context.publishDir)
        ? context.publishDir
        : path.resolve(context.rootDir, context.publishDir);


    cb();
}

/**
 * Get project version
 */
async function getProjectVersion() {
    const packageJsonPath = path.join(context.rootDir, 'package.json');
    const packageJson = await fs.readJson(packageJsonPath);
    context.mainVersion = mainReleaseVersion(context.rootDir);
    context.version = context.mainVersion ?? packageJson.version;
    storeReleaseDirName.nodejs = '';
    storeReleaseDirName.electron = '';
    console.log(`Project Version: ${context.version}`);
}

const storeReleaseDirName = {
    nodejs: '',
    electron: ''
};
/**
 * Generate release directory name
 */
function generateReleaseDirectoryName(type, version) {
    // Use custom publish name if provided
    if (context.args.publishName) {
        return context.args.publishName;
    }

    if (storeReleaseDirName[type]) {
        return storeReleaseDirName[type];
    }


    const platformSuffix = process.platform === 'darwin' ? 'mac' : 'win';

    // Generate timestamp (format: YYMMDDHHmmss)
    const now = new Date();
    const timestamp = now.getFullYear().toString().slice(-2) +
                     (now.getMonth() + 1).toString().padStart(2, '0') +
                     now.getDate().toString().padStart(2, '0') +
                     now.getHours().toString().padStart(2, '0') +
                     now.getMinutes().toString().padStart(2, '0') +
                     now.getSeconds().toString().padStart(2, '0');

    if (type === 'nodejs') {
        storeReleaseDirName[type] = `cocos-cli-${platformSuffix}-${timestamp}-${version}`;
    } else if (type === 'electron') {
        storeReleaseDirName[type] = `cocos-sdk-${platformSuffix}-${timestamp}-${version}`;
    } else {
        throw new Error(`Unknown release type: ${type}`);
    }

    return storeReleaseDirName[type];
}

function releaseDirectory(type) {
    const name = generateReleaseDirectoryName(type, context.version);
    if (name === '.' || name === '..' || path.basename(name) !== name || /[\x00-\x1f\\/]/.test(name)) {
        throw new Error('Publish name must be a directory name');
    }
    return path.join(context.publishDir, name);
}

function checkReleaseOutput(file) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error('Release output already exists: ' + file);
}

function checkNpmOutput(zipFile, upload) {
    checkReleaseOutput(zipFile);
    if (upload) checkReleaseOutput(zipFile.replace(/\.zip$/, '.json'));
}

async function recordNpmArchive(type, { releaseDir, zipFile }, layoutSha256) {
    const { sha256: zipSha256 } = await hashReleaseZip(zipFile);
    await fs.writeJson(path.join(releaseDir, type + '.json'), {
        zipFilename: path.basename(zipFile), zipSha256, layoutSha256,
    }, { spaces: 2, flag: 'wx' });
    console.log(type === 'npm-components' ? 'CLI npm components ZIP:' : 'Engine npm parts ZIP:', zipFile);
    return { type, zipFile, zipSha256 };
}

/**
 * Read ignore patterns
 */
async function readIgnorePatterns() {
    const vscodeignorePath = path.join(context.rootDir, '.vscodeignore');

    console.log('Reading .vscodeignore file...');
    let ignorePatterns = [];
    if (await fs.pathExists(vscodeignorePath)) {
        const ignoreContent = await fs.readFile(vscodeignorePath, 'utf8');
        ignorePatterns = ignoreContent
            .split('\n')
            .map(line => line.trim())
            .filter(line => line && !line.startsWith('#'));
    }

    // Append default ignore patterns
    ignorePatterns.push('.publish/**');

    console.log('Ignore patterns:', ignorePatterns);
    context.ignorePatterns = ignorePatterns;
}

/**
 * Scan project files to copy
 */
async function scanProjectFiles(upload) {
    console.log(`Scanning project files and ${process.platform} tools...`);
    const ignore = [...context.ignorePatterns];
    const publishRelative = path.relative(context.rootDir, context.publishDir);
    if (publishRelative && isInside(context.rootDir, context.publishDir)) {
        ignore.push(`${convertPathToPattern(publishRelative)}/**`);
    }
    const sources = new Set([context.engine?.path, context.partsSource ?? resolveEnginePath(context.rootDir)]);
    for (const source of sources) {
        if (source && isInside(context.rootDir, source)) {
            ignore.push(`${convertPathToPattern(path.relative(context.rootDir, source))}/**`);
        }
    }
    const { files, toolManifest } = await collectReleaseFiles(context.rootDir, ignore, process.platform, {
        receiptPath: context.args.engineSdkReceipt,
        artifactName: context.engineArchive?.receipt.artifactName,
        requireTools: true,
        includePlatforms: !usesPlatformReleaseLock(),
    });
    context.toolManifest = toolManifest;
    const preparedByType = new Map();
    // The two targets may need different archives and publisher checkouts share a lock.
    for (const config of context.configs) {
        const prepared = await prepareReleaseFiles({
            root: context.rootDir, files: files.map(file => ({ path: file })), target: 'release',
            releaseType: config.type, publishPlatformNpm: upload && config.upload,
        });
        preparedByType.set(config.type, prepared);
        console.log(`Found ${prepared.files.length} files for ${config.type}`);
    }
    return preparedByType;
}

/**
 * Build the simulator in the same source checkout used by setup:dev.
 */
async function buildSimulatorArtifacts() {
    if ((context.engine && !context.partsSource) || process.env.SKIP_SIMULATOR_BUILD === '1') {
        console.log('Skipping simulator build in release');
        return;
    }

    await buildEngineSimulator(context.partsSource ?? resolveEnginePath(context.rootDir));
}

/**
 * Update Repos
 */
async function updateRepos(packParts) {
    context.partsSource = undefined;
    context.sdkParts = undefined;
    context.externalCommit = undefined;
    const root = context.rootDir;
    const publishing = context.configs.some(config => config.zip && config.upload);
    if (!context.engine) {
        const source = resolveEnginePath(root);
        if (packParts) assertEnginePartsSource(source);
        context.source = await prepareReleaseSource({ root, source, publishing });
        const archive = await downloadEngineSdk({ root, identity: context.source, fallbackOnInvalid: true,
            beforeRebuild: publishing ? checkEngineRebuild : undefined });
        if (!archive) {
            if (packParts) context.partsSource = source;
            return;
        }
        console.log('Using verified CDN Engine SDK: ' + archive.receipt.artifactName);
        context.engineArchive = { ...archive, reused: true };
        context.engine = { path: source, snapshot: archive.snapshot, receipt: archive.receipt };
    }
    if (!packParts) return;

    const { snapshot, receipt } = context.engine;
    const matchingSource = async () => {
        const source = resolveEnginePath(root);
        assertEnginePartsSource(source);
        context.source ??= await prepareReleaseSource({ root, source, pinnedCommit: receipt.commitId, publishing });
        if (context.source?.commitId !== receipt.commitId || context.source?.version !== receipt.version) {
            throw new Error(`Engine npm parts require a clean source checkout of ${receipt.version} at ${receipt.commitId}: ${source}`);
        }
        return source;
    };
    try {
        context.sdkParts = await planVerifiedSdkParts({ root, snapshot, receipt, dependencySource: matchingSource });
        console.log('Using verified Engine SDK for engine npm parts');
    } catch (error) {
        // A matching checkout alone does not mean an offline SDK build can install or compile the engine.
        if (context.args.engineSdk && !publishing && !context.args.engineParts) {
            console.warn('Skipping engine npm parts for this local SDK build: ' + error.message);
            return;
        }
        console.warn('Cannot reuse Engine SDK for engine npm parts: ' + error.message);
        context.partsSource = await matchingSource();
        console.log('Building engine npm parts from source');
    }
}

/**
 * Install Dependencies
 */
async function installDeps() {
    if (!context.args.dependenciesInstalled) {
        await runCommand('npm', ['install'], { cwd: context.rootDir, env: { ...process.env, COCOS_SKIP_POSTINSTALL_PREPARE: 'true' } });
    }
    // A developer's minimal test setup must not produce a partial release.
    const env = { ...process.env, COCOS_RELEASE_TOOLS: 'true', COCOS_STRICT_TOOL_DOWNLOADS: 'true', MINIMAL_DOWNLOAD_TOOLS: 'false' };
    if (context.engine) {
        // Recompile the engine only when the verified snapshot cannot supply the parts.
        if (context.partsSource) {
            await runCommand('npm', ['run', 'install:engine'], { cwd: context.rootDir });
            await runCommand(process.execPath, ['--max-old-space-size=8192', path.join(__dirname, 'compiler-engine.js'),
                '--force', '--engine-path', context.partsSource], { cwd: context.rootDir, shell: false });
            await runCommand('npm', ['run', 'build:min'], { cwd: context.partsSource });
        } else {
            const compilerDir = path.join(context.rootDir, 'packages', 'engine-compiler');
            await fs.remove(path.join(compilerDir, 'dist'));
            runTscCommand(compilerDir);
        }
        await withTemporaryCcDeclaration(context.rootDir, () => runCommand(process.execPath, [
            path.join(__dirname, 'setup-dev.js'), '--skip-engine', '--engine-path', context.engine.snapshot,
        ], { cwd: context.rootDir, env, shell: false }));
        if (context.partsSource) {
            await runCommand(process.execPath, [
                path.join(__dirname, 'build-component-manifest.js'), '--engine-path', context.partsSource,
            ], { cwd: context.rootDir, shell: false });
        }
    } else {
        await runCommand('npm', ['run', 'install:engine'], { cwd: context.rootDir });
        await runCommand('npm', ['run', 'setup:dev', '--', '--force'], { cwd: context.rootDir, env });
    }
}

async function prepareLocalSnapshot(source, identity) {
    context.snapshotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-local-engine-'));
    const snapshot = path.join(context.snapshotDir, 'engine');
    await stageReleaseEngine({ source, receipt: identity, destination: snapshot });
    const receipt = await validateReleaseEngine(context.rootDir, snapshot, identity);
    context.engine = { path: source, snapshot, receipt };
}

async function selectPreparedEngine() {
    context.engine = undefined;
    context.engineArchive = undefined;
    context.source = undefined;
    context.snapshotDir = undefined;
    if (!context.args.engineSdk) {
        if (context.args.engineCommit) throw new Error('--engine-commit requires --engine-sdk');
        if (context.args.engineSdkReceipt) throw new Error('--engine-sdk-receipt requires --engine-sdk');
        return;
    }
    const sdk = await fs.realpath(context.args.engineSdk);
    if (path.relative(context.rootDir, sdk) === '') throw new Error('The Engine SDK must be a separate directory from the CLI workspace');
    const publishing = context.configs.some(config => config.upload);
    const receiptPath = context.args.engineSdkReceipt;
    const selection = receiptPath ? await fs.readJson(receiptPath) : undefined;
    const { engine, manifest, identity } = await inspectReleaseEngine(context.rootDir, sdk);
    const expected = expectedEngineCommit(context.rootDir, identity.version, context.args.engineCommit);
    if (identity.commitId !== expected) throw commitMismatch(identity.version, expected, identity.commitId);
    if (receiptPath && Object.entries(identity).some(([key, value]) => selection?.[key] !== value)) {
        throw new Error('Release Engine SDK no longer matches the downloaded artifact');
    }
    const verifyPreparedPayload = () => verifyEnginePayload(engine, manifest, { requireClean: publishing });
    if (selection) {
        context.engineArchive = await prepareReleaseEngineArchive({
            root: context.rootDir, receiptPath, receipt: selection, localOnly: !publishing, verifyPreparedPayload,
        });
        context.engine = { path: sdk, snapshot: context.engineArchive.snapshot, receipt: selection };
    } else {
        // Ignore local extras. Only files in the manifest will reach the published SDK.
        await verifyPreparedPayload();
        await prepareLocalSnapshot(sdk, identity);
    }
    console.log(`Using prepared Engine SDK ${identity.version}, ${identity.revision}`);
}

/**
 * Clean Publish Directory
 */
async function clean() {
    console.log(`Using publish directory: ${context.publishDir}`);
    await fs.ensureDir(context.publishDir);
}

/**
 * Sign and notarize native binaries (macOS only)
 */
async function signAndNotarizeNativeBinaries(extensionDir, config) {
    if (process.platform !== 'darwin') {
        console.log('Not macOS; skipping signing and notarization');
        return;
    }

    console.log('Starting native binary signing and notarization...');

    const identity = process.env.CODESIGN_IDENTITY || process.env.APPLE_DEVELOPER_ID;
    if (!identity) {
        console.log('No signing identity configured; skipping signing');
        return;
    }

    const archives = [];
    const binaryFiles = await findNativeBinaries(extensionDir, { archives });
    if (!binaryFiles.length && !archives.length) {
        console.log('No native binaries found; skipping signing');
        return;
    }
    console.log(`Found ${binaryFiles.length} Mach-O binaries / bundles to sign`);

    // Ensure executable permissions on regular binary files (skip bundle directories)
    const isWindows = process.platform === 'win32';
    if (!isWindows) {
        console.log('Setting executable permissions on binary files...');
        for (const binaryFile of binaryFiles) {
            try {
                const stat = await fs.lstat(binaryFile);
                if (stat.isFile()) {
                    await fs.chmod(binaryFile, stat.mode | 0o111);
                }
            } catch (error) {
                console.warn(`Failed to set permissions: ${path.relative(extensionDir, binaryFile)}`);
            }
        }
    }

    // Sign binaries deepest-first with Hardened Runtime and secure timestamp
    for (const binaryFile of binaryFiles) {
        await signBinaryFile(binaryFile, identity, { rootDir: extensionDir });
    }

    await signArchivesAndNotarize(extensionDir, binaryFiles, archives, identity, { notarize: config.notarize });
    await refreshSignedToolDigests(extensionDir, binaryFiles);
}

/**
 * Set execute permission for CLI binary
 */
async function setCliExecutablePermissions(extensionDir) {
    if (process.platform === 'win32') return;

    // dist/entry/cli.js is what the `cocos` command of package.json points at; dist/cli.js is the full CLI it loads.
    for (const cliJsPath of [path.join(extensionDir, 'dist', 'entry', 'cli.js'), path.join(extensionDir, 'dist', 'cli.js')]) {
        if (!await fs.pathExists(cliJsPath)) continue;
        try {
            console.log(`Setting CLI executable permissions: ${path.relative(extensionDir, cliJsPath)}`);
            await fs.chmod(cliJsPath, (await fs.stat(cliJsPath)).mode | 0o111);
        } catch (error) {
            console.warn(`Failed to set CLI permissions: ${error.message}`);
        }
    }
}

async function prepareEngineArchive() {
    if (!context.engineArchive && context.configs.some(config => config.zip && config.upload)) {
        context.engineArchive = await prepareReleaseEngineArchive({
            root: context.rootDir, source: context.engine?.snapshot ?? resolveEnginePath(context.rootDir),
            receipt: context.engine?.receipt, publishDir: context.publishDir,
            keepSnapshot: context.configs.some(config => config.type === 'electron' && config.zip),
            deferPublish: true,
        });
    } else if (!context.engine && context.configs.some(config => config.type === 'electron' && config.zip)) {
        // Electron ships without an embedded engine. Validate the pairing before writing its ZIP.
        await prepareLocalSnapshot(resolveEnginePath(context.rootDir));
    }
}

async function timeReleaseStep(target, label, run) {
    const started = performance.now();
    try {
        return await run();
    } finally {
        const seconds = ((performance.now() - started) / 1000).toFixed(2);
        console.log(`[release:${target}] ${label} ${seconds}s`);
    }
}

async function buildRelease(config, outputs, { files, platformManifests, metadata }) {
    const releaseDirName = () => generateReleaseDirectoryName(config.type, context.version);
    const extensionDir = () => releaseDirectory(config.type);
    let zipFilePath = null;
    let zipSha256;
    let engineReceipt = context.engineArchive?.receipt ?? context.engine?.receipt;

    const prepareDir = async () => {
        const dir = extensionDir();
        console.log(`Starting release ${config.type} version ${context.version}...`);
        // A caller-supplied name is not proof that we own the directory or its sibling files.
        if (config.zip) {
            for (const file of [dir + '.zip', dir + '.txt']) {
                checkReleaseOutput(file);
            }
        }
        await fs.mkdir(dir);
        outputs.push(dir);
    };

    const copyFiles = async () => {
        console.log('Copying files into release directory...');
        const dir = extensionDir();
        await mapReleaseItems(files, 8, async ({ path: file, content, mode }) => {
            const srcPath = path.join(context.rootDir, file);
            const destPath = path.join(dir, file);
            await fs.ensureDir(path.dirname(destPath));
            if (file === toolManifestPath) {
                await fs.writeJson(destPath, context.toolManifest, { spaces: 2 });
            } else if (content) {
                await fs.writeFile(destPath, content, { mode });
            } else {
                await copyReleaseFile(srcPath, destPath, file);
            }
        });
        if (context.mainVersion) await stampReleaseVersion(dir, context.mainVersion);
        await fs.writeFile(path.join(dir, 'packages/cc-module/cc.d.ts'), portableCcDeclarations);
        console.log(`Successfully copied ${files.length} files`);
    };

    const installProd = async () => {
        const dir = extensionDir();
        await runCommand('npm', ['install', '--production'], {
            cwd: dir, env: { ...process.env, COCOS_SKIP_POSTINSTALL_PREPARE: 'true' },
        });
        await installPlatformDependencies(dir, usesPlatformReleaseLock() ? metadata.installPlatformDependencies : []);
    };

    const materializeWorkspaces = async () => {
        await materializeAssetDbWorkspace(extensionDir());
    };

    const rebuild = async () => {
        // PinK supplies its complete native packages to hosted CLI processes.
        if (config.type === 'nodejs') {
            await runCommand('npm', ['run', 'rebuild:node-gyp'], { cwd: extensionDir() });
        }
        await removeForeignDependencyTools(extensionDir());
        await pruneTypeScriptEditorFiles(extensionDir());
    };

    const bundleEngine = async () => {
        if (config.type !== 'nodejs') return;
        const destination = path.join(extensionDir(), 'packages/engine');
        await stageReleaseEngine({
            source: context.engine?.snapshot ?? resolveEnginePath(context.rootDir), receipt: context.engine?.receipt,
            archive: context.engineArchive, destination,
        });
        const bundled = await validateReleaseEngine(context.rootDir, destination, engineReceipt, { strict: true });
        engineReceipt ??= bundled;
    };

    const test = async () => {
        if (config.type === 'electron') {
            if (!config.zip) return;
            const snapshot = context.engineArchive?.snapshot ?? context.engine?.snapshot;
            // Validate packaged engine selection without loading Electron-hosted native dependencies.
            execFileSync(process.execPath, [path.join(__dirname, 'test/electron-engine-selection.cjs'),
                extensionDir(), snapshot, engineReceipt.version, engineReceipt.revision], {
                cwd: extensionDir(), stdio: 'inherit', timeout: 60000, env: { ...process.env, NODE_PATH: '' },
            });
            return;
        }
        const dir = extensionDir();
        // Exercise the default packages/engine path while keeping the SDK pristine for the ZIP.
        const bundled = path.join(dir, 'packages/engine');
        const workspace = await fs.mkdtemp(path.join(dir, '.e2e-'));
        const original = path.join(workspace, 'engine');
        await fs.rename(bundled, original);
        try {
            await fs.promises.cp(original, bundled, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
            await runCommand('npm', ['run', 'test:e2e'], {
                cwd: context.rootDir, env: { ...process.env, E2E_CLI_PATH: path.join(dir, 'dist', 'cli.js') },
            });
        } finally {
            await fs.remove(bundled);
            await fs.rename(original, bundled);
            await fs.rmdir(workspace);
            await fs.remove(path.join(dir, 'temp/engine-sdk'));
        }
    };

    const sign = async () => {
        await signAndNotarizeNativeBinaries(extensionDir(), config);
    };

    const setPerms = async () => {
        await setCliExecutablePermissions(extensionDir());
    };

    const writeSelection = async () => {
        if (engineReceipt) await fs.writeJson(path.join(extensionDir(), 'engine-sdk-selection.json'), engineReceipt, { spaces: 2 });
    };

    const pack = async () => {
        await removePrivateReleaseFiles(extensionDir());
        // Installation, rebuilds and signing can change the files after the initial scan.
        for (const directory of platformManifests.keys()) {
            const root = path.join(extensionDir(), directory);
            const manifest = await fs.readJson(path.join(root, 'package.json'));
            if (requiredQuickGameTool(manifest, path.basename(directory))) {
                assertQuickGameUnzip(directory, file => fs.statSync(path.join(extensionDir(), file), { throwIfNoEntry: false })?.isFile());
            }
            assertPinkBuildEntries(manifest, directory, file => fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile());
        }
        if (config.zip) {
            console.log('Creating ZIP archive...');
            const dir = extensionDir();
            const name = releaseDirName();
            const zipName = `${name}.zip`;
            zipFilePath = path.join(path.dirname(dir), zipName);

            const preserveSymlinks = process.platform !== 'win32';
            const staging = await fs.mkdtemp(path.join(context.publishDir, '.cli-zip-'));
            try {
                const staged = await timeReleaseStep(config.type, `zip (level ${context.zipLevel})`, () => zipArchive(dir, path.join(staging, zipName), {
                    compressionLevel: context.zipLevel,
                    format: 'zip',
                    exclude: ['*.DS_Store', '*.Thumbs.db'],
                    preserveSymlinks,
                    timeout: 1800000
                }));
                const { md5, sha256 } = await timeReleaseStep(config.type, 'hashReleaseZip', () => hashReleaseZip(staged));
                const md5File = `${name}.txt`;
                const stagedMd5 = path.join(staging, md5File);
                await fs.writeFile(stagedMd5, md5, { flag: 'wx' });
                await publishArchive(staged, zipFilePath);
                outputs.push(zipFilePath);
                const md5FilePath = path.join(path.dirname(dir), md5File);
                await publishArchive(stagedMd5, md5FilePath);
                outputs.push(md5FilePath);
                zipSha256 = sha256;
                console.log(`ZIP file: ${zipFilePath}`);
                console.log(`MD5: ${md5}`);
            } finally {
                await fs.remove(staging);
            }
        }
    };

    const writeInfo = async () => {
        await writeReleaseInfo(extensionDir(), {
            enginePath: context.engine?.snapshot ?? resolveEnginePath(context.rootDir),
            receipt: engineReceipt,
            type: config.type, zipSha256,
        });
    };

    for (const step of [prepareDir, copyFiles, installProd, materializeWorkspaces, rebuild, bundleEngine,
        test, writeSelection, sign, setPerms, pack, writeInfo]) {
        await timeReleaseStep(config.type, step.name, step);
    }
    return { type: config.type, releaseDir: extensionDir(), zipFile: zipFilePath, zipSha256, zipUrl: null };
}

async function buildReleaseTargets(outputs, preparedByType) {
    // All targets share the same Engine snapshot, including while another target fails.
    const builds = await Promise.allSettled(context.configs.map(config => buildRelease(config, outputs, preparedByType.get(config.type))));
    const errors = builds.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('\n'));
    return Object.fromEntries(builds.map(({ value }) => [value.type, value]));
}

async function uploadArchives() {
    const releases = context.configs.filter(config => config.zip && config.upload).map(config => context.results[config.type]);
    if (!releases.length) return;
    if (context.source && (context.partsSource || context.sdkParts || !context.engineArchive.reused)) {
        if (context.partsSource) verifyPinnedExternal(context.rootDir, context.partsSource, context.externalCommit);
        const source = sourceIdentity(resolveEnginePath(context.rootDir), true);
        if (source.commitId !== context.source.commitId || source.version !== context.source.version
            || context.engineArchive.receipt.commitId !== source.commitId || context.engineArchive.receipt.version !== source.version) {
            throw new Error('Engine source changed during release. Rebuild before publishing.');
        }
    }
    const targets = releases.map(release => ({ ...release,
        zipUrl: sdkArchiveUrl(process.env.DOWNLOAD_BASE_URL, release.type, path.basename(release.zipFile)),
    }));
    // Validate and freeze the registration payloads before the first remote write.
    context.requests = prepareBuiltReleases(targets, context.engineArchive.receipt);
    const npmArchives = [context.results.npmComponents, context.results.npmParts].filter(Boolean);
    const receipts = npmArchives.map(({ type, zipFile, zipSha256 }) => {
        const zipFilename = path.basename(zipFile);
        const zipUrl = sdkArchiveUrl(process.env.DOWNLOAD_BASE_URL, type, zipFilename);
        const file = zipFile.replace(/\.zip$/, '.json');
        checkReleaseOutput(file);
        return { file, type, info: { zipFilename, zipUrl, zipSha256 } };
    });
    await uploadReleaseArchives(context.engineArchive, [...releases, ...npmArchives], undefined, undefined, context.results.npmLayout);
    for (const { file, type, info } of receipts) {
        await publishNpmReceipt(file, info);
        const label = type === 'npm-components' ? 'Uploaded npm components ZIP' : 'Uploaded engine npm parts ZIP';
        console.log(process.env.GITHUB_ACTIONS === 'true' ? label : `${label}: ${info.zipUrl}`);
    }
    for (const target of targets) context.results[target.type] = target;
}

async function publishReleaseMetadata() {
    if (context.requests.length) await sendRequests(context.requests);
}

async function releaseTask() {
    // Both Gulp and the GitHub Action use this entry point.
    context.requests = [];
    const hasZip = context.configs.some(config => config.zip || config.upload);
    if (hasZip) {
        context.zipLevel = resolveReleaseZipLevel(context.args.zipLevel ?? process.env.COCOS_RELEASE_ZIP_LEVEL);
    } else if (context.args.zipLevel !== undefined) {
        throw new Error('--zip-level requires a ZIP target. Pass --zip or --upload.');
    }
    const upload = context.configs.some(config => config.upload);
    if (upload) {
        validateFtpEnvironment();
        validateManagementEnvironment();
    }
    for (const config of context.configs) {
        if (config.upload) config.zip = true;
    }
    if (!context.configs.some(config => config.zip) && (context.args.engineParts || context.args.npmPlatforms)) {
        const option = context.args.engineParts ? '--engine-parts' : '--npm-platforms';
        throw new Error(`${option} requires a ZIP target. Pass --zip or enable create-zip in Actions.`);
    }
    // Keep local-only ZIPs out of every stage of an uploaded component release.
    const eligible = context.configs.filter(config => config.zip && (!upload || config.upload));
    const zipTarget = eligible.find(config => config.type === 'nodejs') ?? eligible.find(config => config.type === 'electron');
    const platformSource = zipTarget
        ? resolveNpmComponentsSource({ npmPlatforms: context.args.npmPlatforms, upload, notarize: zipTarget.notarize }) : undefined;
    const packParts = Boolean(zipTarget) && context.args.engineParts !== false;
    if (platformSource || packParts) {
        npmPackConcurrency();
        if (upload) npmUploadConcurrency();
    }

    const outputs = [];
    let buildsComplete = false;
    let failure;
    try {
        await selectPreparedEngine();
        await getProjectVersion();
        const releaseDir = zipTarget && releaseDirectory(zipTarget.type);
        if (platformSource) checkNpmOutput(releaseDir + '-npm-components.zip', upload);
        else if (zipTarget) console.log('Skipping npm components ZIP; no separate platform package source was selected');
        if (packParts && context.args.publishName) checkNpmOutput(releaseDir + '-npm-parts.zip', upload);
        await clean();
        await updateRepos(packParts);
        // Only source-built parts consume native/external. Its checkout is ignored by the engine's Git status.
        if (context.partsSource && (context.engine || upload || fs.existsSync(path.join(context.partsSource, 'native/external/.git')))) {
            context.externalCommit = verifyPinnedExternal(context.rootDir, context.partsSource);
        }
        if (context.sdkParts || context.partsSource) {
            const engineVersion = context.engine?.receipt.version ?? context.source?.version ?? (await fs.readJson(path.join(context.partsSource, 'package.json'))).version;
            checkNpmOutput(path.join(context.publishDir, enginePartsFilename(path.basename(releaseDir), engineVersion)), upload);
        }
        await installDeps();
        await buildSimulatorArtifacts();
        if (context.engine && context.partsSource) {
            validateEngineOutputs(context.partsSource, context.source.version, process.env.SKIP_SIMULATOR_BUILD === '1');
        }
        await readIgnorePatterns();
        await timeReleaseStep('shared', 'prepareEngineArchive', prepareEngineArchive);
        const preparedByType = await timeReleaseStep('shared', 'scanProjectFiles', () => scanProjectFiles(upload));
        context.results = await buildReleaseTargets(outputs, preparedByType);
        const hasParts = Boolean(context.sdkParts || context.partsSource);
        if (hasParts || platformSource) {
            const layout = await fs.promises.mkdtemp(path.join(releaseDir, '.npm-layout-'));
            const name = npmLayoutName(path.basename(releaseDir), context.version);
            const registryUrls = upload ? npmRegistryUrls(process.env.DOWNLOAD_BASE_URL, name, hasParts) : undefined;
            const packs = await Promise.allSettled([
                hasParts && timeReleaseStep('shared', 'packReleaseEngineParts', () => packReleaseEngineParts({
                    root: context.rootDir, source: context.partsSource, sdkParts: context.sdkParts, releaseDir, outputs, layout,
                })),
                platformSource && timeReleaseStep('shared', 'packReleaseCliComponents', () =>
                    packReleaseCliComponents(context.results[zipTarget.type], { platformSource, root: context.rootDir, outputs, layout, registryUrls })),
            ]);
            const failures = packs.filter(result => result.status === 'rejected').map(result => result.reason);
            if (failures.length === 1) throw failures[0];
            if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
            const [parts, components] = packs.map(result => result.value);
            context.results.npmLayout = await finishNpmLayout(releaseDir, layout, name);
            const { layoutSha256 } = context.results.npmLayout;
            if (parts) context.results.npmParts = await recordNpmArchive('npm-parts', parts, layoutSha256);
            if (components) context.results.npmComponents = await recordNpmArchive('npm-components', components, layoutSha256);
            console.log('Expanded npm component layout:', context.results.npmLayout.root);
        }
        if (context.engineArchive?.pendingPublish) {
            context.engineArchive.file = await publishEngineArchive(context.engineArchive, context.publishDir);
        }
        // Keep complete local builds for retry if FTP or metadata registration fails.
        buildsComplete = true;
        await uploadArchives();
        await publishReleaseMetadata();
    } catch (error) {
        failure = error;
    }
    const cleanupPaths = [context.snapshotDir, context.engineArchive?.workspace, ...(buildsComplete ? [] : outputs)].filter(Boolean);
    const cleanup = await Promise.allSettled(cleanupPaths.map(file => fs.remove(file)));
    const cleanupErrors = cleanup.flatMap((result, index) => result.status === 'rejected'
        ? [new Error(`Cannot remove ${cleanupPaths[index]}: ${result.reason.message}`, { cause: result.reason })] : []);
    if (cleanupErrors.length) {
        const errors = failure ? [failure, ...cleanupErrors] : cleanupErrors;
        throw new AggregateError(errors, errors.map(error => error.message).join('\n'));
    }
    if (failure) throw failure;
}
gulp.task('release', gulp.series(parseArgs, releaseTask));

async function release({ publishDir, configs, engineSdk, engineSdkReceipt, engineCommit, dependenciesInstalled, npmPlatforms, engineParts }) {
    context.publishDir = path.resolve(context.rootDir, publishDir);
    context.configs = configs.map(config => ({ notarize: true, ...config }));
    context.args = { engineSdk, engineSdkReceipt, engineCommit, dependenciesInstalled, npmPlatforms, engineParts };
    await releaseTask();
    return context.results;
}

module.exports = gulp;
Object.defineProperty(module.exports, 'release', { value: release });
