const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { engineStoreRoot, findManagedEngine, readLocalConfig, readManagedEngine, withDirectoryLockSync } = require('./engine-parts');

/** enginePath from config.local.json, relative to the CLI root. Undefined when it is not set. */
function configuredEnginePath(cliRoot) {
    const { file: configPath, config } = readLocalConfig(cliRoot);
    if (!Object.hasOwn(config, 'enginePath')) return undefined;
    if (typeof config.enginePath !== 'string' || !config.enginePath.trim()) throw new Error(`enginePath in ${configPath} must be a non-empty path`);
    return path.resolve(cliRoot, config.enginePath);
}

/** Alias kept for postinstall and other callers introduced with Engine SDK packaging. */
const resolveConfiguredEnginePath = configuredEnginePath;

function assertSdkComplete(root) {
    const marker = path.join(root, '.sdk-incomplete');
    if (fs.lstatSync(marker, { throwIfNoEntry: false })) {
        throw new Error(`Incomplete SDK at ${root}: .sdk-incomplete is present. Finish packing or rebuild the SDK.`);
    }
}

/** Source management always targets the checkout, independent of runtime selections. */
function resolveEnginePath(root, explicitPath) {
    const cliRoot = path.resolve(root);
    if (explicitPath !== undefined) {
        if (typeof explicitPath !== 'string' || !explicitPath.trim()) throw new Error('engine-path must be a non-empty path');
        return path.resolve(explicitPath);
    }
    return configuredEnginePath(cliRoot) ?? path.join(cliRoot, 'packages', 'engine');
}

// PinK and the CLI can read and update these files without starting a project or loading engine code.
// Machine settings stay in ~/.cocos even when the OS has a separate install directory.
const globalEngineConfigPath = () => path.resolve(process.env.COCOS_ENGINE_STORE || path.join(os.homedir(), '.cocos', 'engines'), 'config.json');

function readObject(file, optional = false) {
    let value;
    try {
        value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
        if (optional && error.code === 'ENOENT') return {};
        throw new Error(`Cannot read ${file}: ${error.message}`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected an object in ${file}`);
    return value;
}

function validateVersion(version, field) {
    // Source-management commands also import this module before npm install.
    if (typeof version !== 'string' || !/^\d/.test(version) || version.trim() !== version || !require('semver').valid(version)) {
        throw new Error(`${field} must be an exact semantic version`);
    }
}

function absoluteDirectory(value) {
    return typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value)
        && (process.platform !== 'win32' || path.parse(value).root.length > 1);
}

function validateEngineSdk(sdk, file) {
    if (!sdk || typeof sdk !== 'object' || Array.isArray(sdk)) throw new Error(`engineSdk.selection in ${file} must be an object`);
    if (sdk.type !== 'official' && sdk.type !== 'custom') throw new Error(`engineSdk.selection.type in ${file} must be official or custom`);
    validateVersion(sdk.version, `engineSdk.selection.version in ${file}`);
    if ('path' in sdk) throw new Error(`engineSdk.selection.path in ${file} is not supported. Register paths in engineSdk.customEngines.`);
    if (sdk.type === 'custom' && (typeof sdk.dirName !== 'string' || !sdk.dirName || sdk.dirName.trim() !== sdk.dirName
        || sdk.dirName === '.' || sdk.dirName === '..' || /[\\/:\0]/.test(sdk.dirName))) {
        throw new Error(`engineSdk.selection.dirName in ${file} must be a single directory name`);
    }
    if (sdk.type === 'official' && 'dirName' in sdk) throw new Error(`engineSdk.selection.dirName in ${file} is only valid for custom engines`);
    return sdk;
}

// Never let path.resolve('') turn a missing project path into the caller's working directory.
function resolveProjectRoot(directory) {
    if (typeof directory !== 'string' || !directory.trim()) {
        throw Object.assign(new Error('projectRoot must be a non-empty directory path'), { code: 'ENGINE_CONFIG_INVALID' });
    }
    return path.resolve(directory);
}

function projectFile(directory) {
    const projectRoot = resolveProjectRoot(directory);
    if (!fs.statSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Not a project directory: ${projectRoot}`);
    }
    return path.join(projectRoot, 'package.json');
}

function engineSettings(config, file) {
    const value = config.engineSdk;
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Expected engineSdk to be an object in ${file}`);
    }
    return value;
}

/** Only the selection belongs to the CLI. Other engineSdk fields are host metadata. */
function readProjectEngineConfig(projectRoot) {
    const file = projectFile(projectRoot);
    const { selection } = engineSettings(readObject(file, true), file);
    return selection === undefined ? {} : { selection: validateEngineSdk(selection, file) };
}

function readGlobalEngineConfig() {
    const file = globalEngineConfigPath();
    return engineSettings(readObject(file, true), file);
}

function officialStore(config) {
    if (config.officialLocation === undefined) return engineStoreRoot();
    if (!absoluteDirectory(config.officialLocation)) {
        throw new Error(`engineSdk.officialLocation in ${globalEngineConfigPath()} must be an absolute directory`);
    }
    return path.join(config.officialLocation, 'engines');
}

// Replace only the requested fields, keeping unrelated package and machine settings.
function saveConfig(file, config) {
    const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode;
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode });
        fs.renameSync(temp, file);
    } finally {
        fs.rmSync(temp, { force: true });
    }
}

// Keep the synchronous editor API. Hold the lock across the entire read/modify/rename,
// including CLI Project.updateInfo. The critical section never waits for the event loop.
function updateConfig(file, change, optional = false) {
    return withDirectoryLockSync(file + '.cocos-lock', () => {
        const config = readObject(file, optional);
        change(config, file);
        saveConfig(file, config);
        return config;
    });
}

function updateProjectPackage(projectRoot, change) {
    return updateConfig(fs.realpathSync(projectFile(projectRoot)), change);
}

function setSelection(target, engine, file) {
    if (engine === null) {
        delete target.selection;
        return;
    }
    validateEngineSdk(engine, file);
    target.selection = { type: engine.type, version: engine.version };
    if (engine.type === 'custom') target.selection.dirName = engine.dirName;
}

/** Patch the selection only, preserving every other field in the latest package. */
function writeProjectEngineConfig(projectRoot, changes) {
    if (!Object.hasOwn(changes, 'selection')) return;
    updateProjectPackage(projectRoot, (pkg, file) => {
        const settings = engineSettings(pkg, file);
        setSelection(settings, changes.selection, file);
        if (Object.keys(settings).length) pkg.engineSdk = settings;
        else delete pkg.engineSdk;
    });
}

function updateMachine(change) {
    const file = globalEngineConfigPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    updateConfig(file, config => {
        const settings = engineSettings(config, file);
        change(settings, file);
        config.engineSdk = settings;
    }, true);
}

/** Only replace requested fields. Registering an engine does not activate it. */
function writeGlobalEngineConfig(changes) {
    updateMachine((settings, file) => {
        if (Object.hasOwn(changes, 'selection')) setSelection(settings, changes.selection, file);
        if (Object.hasOwn(changes, 'officialLocation')) {
            if (changes.officialLocation === null) delete settings.officialLocation;
            else {
                officialStore(changes);
                settings.officialLocation = changes.officialLocation;
            }
        }
        if (Object.hasOwn(changes, 'customEngines')) {
            settings.customEngines = uniqueCustomPaths(customPaths(changes));
        }
    });
}

// A legacy path cannot identify an official vs custom installation. Never silently
// change an unmigrated project to the global engine, including in read-only commands.
function checkLegacyEngineSettings(projectRoot) {
    for (const name of ['settings/cocos.config.json', 'cocos.config.json']) {
        const file = path.join(projectRoot, name);
        const { engineSdk } = readObject(file, true);
        if (engineSdk === undefined) continue;
        if (!engineSdk || typeof engineSdk !== 'object' || Array.isArray(engineSdk)) {
            throw new Error(`engineSdk in ${file} must be an object. Fix the legacy setting or migrate it to package.json.`);
        }
        if (engineSdk.path === undefined && engineSdk.version === undefined) continue;
        throw new Error(`Migrate engineSdk from ${file} to package.json (engineSdk.selection) before selecting an engine. `
            + 'Set type and version, plus dirName for registered custom engines, or use --engine-path for this run.');
    }
}

// Resolve aliases of the installation root even when the last directories
// don't exist yet. The installer must not create them for a custom engine.
function installationPath(directory) {
    let parent = directory;
    while (!fs.existsSync(parent)) {
        const next = path.dirname(parent);
        if (next === parent) return directory;
        parent = next;
    }
    return path.join(fs.realpathSync.native(parent), path.relative(parent, directory));
}

function samePath(left, right) {
    return !path.relative(left, right);
}

function sameInstallation(left, right) {
    return samePath(left, right) || !path.relative(installationPath(left), installationPath(right));
}

function customPackageVersion(directory) {
    try { return readObject(path.join(directory, 'package.json')).version; }
    catch { return undefined; } // Broken registrations remain visible in the panel.
}

function registeredDirectories(machine, sdk) {
    return customPaths(machine).filter(dir => path.basename(dir) === sdk.dirName);
}

// Startup keeps a unique match for missing-path diagnostics. The panel also checks its version.
function customCandidates(machine, sdk, { exact = false } = {}) {
    const named = registeredDirectories(machine, sdk);
    if (!exact && named.length <= 1) return named;
    return named.filter(dir => customPackageVersion(dir) === sdk.version);
}

function sdkDirectory(machine, sdk, candidatesFor = customCandidates) {
    if (sdk.type === 'official') return path.join(officialStore(machine), sdk.version);
    const candidates = candidatesFor(machine, sdk);
    if (candidates.length !== 1) {
        const reason = candidates.length ? 'Multiple registered custom engines match' : 'No registered custom engine matches';
        throw Object.assign(new Error(`${reason} ${sdk.dirName} @ ${sdk.version} in ${globalEngineConfigPath()}. Check engineSdk.customEngines.`),
            { code: candidates.length ? 'ENGINE_SELECTION_AMBIGUOUS' : 'ENGINE_NOT_REGISTERED' });
    }
    return path.resolve(candidates[0]);
}

function customPaths(config) {
    const paths = config.customEngines;
    if (paths === undefined) return [];
    if (!Array.isArray(paths) || !paths.every(absoluteDirectory)) {
        throw new Error(`customEngines in ${globalEngineConfigPath()} must contain absolute directory paths`);
    }
    return paths;
}

function uniqueCustomPaths(paths) {
    const result = [];
    for (const directory of paths) {
        if (result.some(entry => sameInstallation(entry, directory))) {
            throw Object.assign(new Error(`Custom engine already exists: ${directory}`), { code: 'EEXIST' });
        }
        const normalized = path.resolve(directory);
        const dirName = path.basename(normalized);
        const repeatedName = result.some(entry => path.basename(entry) === dirName);
        result.push(normalized);
        // Resolution uses package.json even when other build metadata is broken.
        if (repeatedName) {
            const version = customPackageVersion(normalized);
            if (typeof version === 'string') sdkDirectory({ customEngines: result }, { type: 'custom', dirName, version });
        }
    }
    return result;
}

function isDefaultOfficialPath(selected, machine, matches = sameInstallation) {
    return machine.selection?.type === 'official' && typeof machine.selection.version === 'string'
        && matches(selected, sdkDirectory(machine, machine.selection));
}

function isCustomPath(selected, config = readGlobalEngineConfig(), matches = sameInstallation) {
    return customPaths(config).some(entry => matches(selected, entry));
}

function withConfigErrors(resolve) {
    try {
        return resolve();
    } catch (error) {
        error.code ??= 'ENGINE_CONFIG_INVALID';
        throw error;
    }
}

// The runtime may inspect directory aliases and installed versions. The editor's
// configuration-only query must give the same answer before and after installation.
function configuredTarget(project, machine, { configOnly = false } = {}) {
    const sdk = project ?? (machine.selection === undefined ? undefined : validateEngineSdk(machine.selection, globalEngineConfigPath()));
    if (!sdk) return undefined;
    const selected = sdkDirectory(machine, sdk, configOnly ? registeredDirectories : customCandidates);
    const matches = configOnly ? samePath : sameInstallation;
    const conflict = sdk.type === 'official' ? isCustomPath(selected, machine, matches)
        : isDefaultOfficialPath(selected, machine, matches);
    if (conflict) {
        throw new Error(`The official and custom engines resolve to the same directory: ${selected}. `
            + 'Change officialLocation or select a different custom engine path.');
    }
    return { source: project ? 'project' : 'global', type: sdk.type, version: sdk.version, path: selected };
}

/** Resolve just the two portable bindings. PinK owns all unconfigured defaults. */
function resolveConfiguredEngine({ projectRoot } = {}) {
    return withConfigErrors(() => {
        const project = projectRoot === undefined ? undefined : readProjectEngineConfig(projectRoot).selection;
        const machine = readGlobalEngineConfig();
        // Invalid directory settings are configuration errors even without a default selection.
        officialStore(machine);
        customPaths(machine);
        return configuredTarget(project, machine, { configOnly: true });
    });
}

/** Select a directory without loading the engine. An explicit path overrides both bindings. */
function locateEngine(root, options) {
    return withConfigErrors(() => locateConfiguredEngine(root, options));
}

function locateConfiguredEngine(root, { explicitPath, projectRoot, projectConfig } = {}) {
    if (explicitPath !== undefined) {
        const selected = resolveEnginePath(root, explicitPath);
        let config = {};
        try { config = readGlobalEngineConfig(); } catch { /* An explicit path can bypass broken global settings. */ }
        const type = isCustomPath(selected, config) ? 'custom' : undefined;
        return { path: selected, source: 'explicit', configured: true, type };
    }
    // Older game tools pass a settings snapshot, sometimes with a type field.
    // A project on disk always takes its binding from package.json.
    const project = projectRoot !== undefined ? readProjectEngineConfig(projectRoot).selection
        : projectConfig === undefined ? undefined : validateEngineSdk(projectConfig, 'project configuration');
    if (projectRoot !== undefined && !project) checkLegacyEngineSettings(projectRoot);
    const machine = readGlobalEngineConfig();
    const target = configuredTarget(project, machine);
    if (target) return { ...target, configured: true };
    const cliRoot = path.resolve(root);
    const configured = configuredEnginePath(cliRoot);
    if (configured) return { path: configured, source: 'default', configured: true, type: isCustomPath(configured, machine) ? 'custom' : undefined };
    const store = officialStore(machine);
    const bundled = path.join(cliRoot, 'packages', 'engine');
    const selected = fs.existsSync(path.join(bundled, 'package.json')) ? bundled : findManagedEngine(cliRoot, { store }) ?? bundled;
    return { path: selected, source: 'default', configured: false, store, type: isCustomPath(selected, machine) ? 'custom' : undefined };
}

function resolveRuntimeEnginePath(root, explicitPath, version) {
    const projectConfig = version === undefined ? undefined : { type: 'official', version };
    return locateEngine(root, { explicitPath, projectConfig }).path;
}

/** Resolve one SDK identity without loading engine code or writing project files. */
function resolveEngineSelection(root, options = {}) {
    return readEngineIdentity(locateEngine(root, options));
}

function readEngineIdentity(location) {
    return readEngineInstallation(location).selection;
}

function readEngineInstallation({ path: located, source, type, version: expected }) {
    let selected = located;
    let code = 'ENGINE_PATH_INVALID';
    const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
    try {
        if (!absoluteDirectory(selected)) throw new Error('Engine path must be an absolute directory');
        const directory = fs.statSync(selected, { throwIfNoEntry: false });
        if (!directory) {
            code = 'ENGINE_PATH_MISSING';
            throw new Error('Engine directory not found');
        }
        if (!directory.isDirectory()) throw new Error('Engine path is not a directory');
        selected = fs.realpathSync(selected);
        code = 'ENGINE_BUILD_INCOMPLETE';
        assertSdkComplete(selected);
        code = 'ENGINE_METADATA_INVALID';
        const pkg = read(path.join(selected, 'package.json'));
        if (typeof pkg?.version !== 'string' || !pkg.version.trim()) throw new Error('package.json.version is missing');
        const metadataPath = path.join(selected, 'engine-sdk.json');
        const metadata = fs.statSync(metadataPath, { throwIfNoEntry: false }) ? read(metadataPath) : undefined;
        if (metadata !== undefined && (!metadata || metadata.schemaVersion !== 1 || (metadata.kind !== undefined && metadata.kind !== 'engine')
            || typeof metadata.revision !== 'string' || !metadata.revision.trim()
            || (metadata.capabilities !== undefined && (!Array.isArray(metadata.capabilities) || metadata.capabilities.some(value => typeof value !== 'string'))))) {
            throw new Error('Invalid engine-sdk.json: expected schemaVersion 1 and revision');
        }
        if (metadata && metadata.engineVersion !== pkg.version) {
            code = 'ENGINE_VERSION_MISMATCH';
            throw new Error('engine-sdk.json.engineVersion differs from package.json.version');
        }
        // An engine assembled from downloaded parts records the revision of the engine they were cut from.
        const managed = readManagedEngine(selected);
        // Later pack requests infer ownership from this marker alone. A copied marker
        // must never authorize downloading official files over a custom engine.
        if (type === 'custom' && managed) {
            code = 'ENGINE_TYPE_MISMATCH';
            throw new Error('A custom engine contains .engine-parts/engine.json. Use a complete custom engine without installer state');
        }
        code = 'ENGINE_VERSION_MISMATCH';
        if (managed && managed.engineVersion !== pkg.version) throw new Error('Downloaded engine parts belong to a different engine version than package.json.version');
        const revision = metadata?.revision ?? managed?.revision;
        if (expected !== undefined && pkg.version !== expected) throw new Error(`engineSdk.selection.version requires ${expected}; actual ${pkg.version}`);
        return { selection: { path: selected, version: pkg.version, revision, source }, managed: !!managed };
    } catch (error) {
        if (error.code === 'EACCES' || error.code === 'EPERM') code = 'ENGINE_PATH_UNREADABLE';
        throw Object.assign(new Error(`Cannot use Engine SDK at ${selected}: ${error.message}. Configure a valid engine path; no fallback was attempted.`),
            { code, path: selected });
    }
}

module.exports = {
    assertSdkComplete, resolveConfiguredEnginePath, resolveEnginePath, resolveRuntimeEnginePath, resolveEngineSelection, locateEngine, resolveConfiguredEngine,
    absoluteDirectory, sameInstallation, customPaths, uniqueCustomPaths, customCandidates, sdkDirectory, setSelection, readEngineIdentity, readEngineInstallation, updateMachine, isCustomPath, isDefaultOfficialPath,
    globalEngineConfigPath, officialStore, resolveProjectRoot, updateProjectPackage, readProjectEngineConfig, writeProjectEngineConfig, readGlobalEngineConfig, writeGlobalEngineConfig,
};
