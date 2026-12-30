const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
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
const globalEngineConfigPath = () => path.join(engineStoreRoot(), 'config.json');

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

function isCustomDirectoryName(name) {
    return typeof name === 'string' && name.length > 0 && name === name.trim() && !(/[\\/:\0]|\.$/).test(name);
}

function validateEngineSdk(sdk, file) {
    if (!sdk || typeof sdk !== 'object' || Array.isArray(sdk)) throw new Error(`engineSdk in ${file} must be an object`);
    if (sdk.type !== 'official' && sdk.type !== 'custom') throw new Error(`engineSdk.type in ${file} must be official or custom`);
    validateVersion(sdk.version, `engineSdk.version in ${file}`);
    if ('path' in sdk) throw new Error(`engineSdk.path is not supported in ${file}. Use --engine-path for a one-off override.`);
    if (sdk.type === 'custom' && !isCustomDirectoryName(sdk.dirName)) {
        throw new Error(`engineSdk.dirName in ${file} must be a single directory name`);
    }
    return sdk;
}

function projectFile(projectRoot) {
    if (!fs.statSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Not a project directory: ${projectRoot}`);
    }
    return path.join(projectRoot, 'package.json');
}

/** Read the two project bindings. A fallback CLI never constrains engine selection. */
function readProjectEngineConfig(projectRoot) {
    const file = projectFile(projectRoot);
    const { engineSdk, fallbackCli } = readObject(file, true);
    const bindings = {};
    if (engineSdk !== undefined) bindings.engineSdk = validateEngineSdk(engineSdk, file);
    if (fallbackCli !== undefined) bindings.fallbackCli = fallbackCli;
    return bindings;
}

function readGlobalEngineConfig() {
    const file = globalEngineConfigPath();
    const { engineSdk } = readObject(file, true);
    if (engineSdk === undefined) return {};
    if (!engineSdk || typeof engineSdk !== 'object' || Array.isArray(engineSdk)) throw new Error(`engineSdk in ${file} must be an object`);
    return engineSdk;
}

function engineDirectory(config, type) {
    const key = type === 'official' ? 'officialLocation' : 'customLocation';
    if (config[key] === undefined) return engineStoreRoot();
    const location = config[key];
    if (typeof location !== 'string' || !path.isAbsolute(location)
        || (process.platform === 'win32' && path.parse(location).root.length === 1)) {
        throw new Error(`engineSdk.${key} in ${globalEngineConfigPath()} must be an absolute directory`);
    }
    return path.join(location, 'engines');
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

/** Patch the project bindings independently. An explicit null clears that binding. */
function writeProjectEngineConfig(projectRoot, changes) {
    updateProjectPackage(projectRoot, (pkg, file) => {
        if (Object.hasOwn(changes, 'engineSdk')) {
            const sdk = changes.engineSdk;
            if (sdk === null) delete pkg.engineSdk;
            else {
                validateEngineSdk(sdk, file);
                pkg.engineSdk = { type: sdk.type, version: sdk.version, ...(sdk.type === 'custom' && { dirName: sdk.dirName }) };
            }
        }
        if (Object.hasOwn(changes, 'fallbackCli')) {
            if (changes.fallbackCli === null) delete pkg.fallbackCli;
            else {
                validateVersion(changes.fallbackCli?.version, 'fallbackCli.version');
                pkg.fallbackCli = { version: changes.fallbackCli.version };
            }
        }
    });
}

function globalSelection(sdk) {
    if (sdk && typeof sdk === 'object' && !Array.isArray(sdk)
        && !['type', 'version', 'dirName', 'path'].some(key => Object.hasOwn(sdk, key))) return undefined;
    return validateEngineSdk(sdk, globalEngineConfigPath());
}

/** Replace the machine's engineSdk, including its optional installation roots. */
function writeGlobalEngineConfig(engineSdk) {
    const file = globalEngineConfigPath();
    globalSelection(engineSdk);
    engineDirectory(engineSdk, 'official');
    engineDirectory(engineSdk, 'custom');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    updateConfig(file, config => { config.engineSdk = engineSdk; }, true);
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
        throw new Error(`Migrate engineSdk from ${file} to package.json before selecting an engine. `
            + 'Set type and version, plus dirName for custom engines, or use --engine-path for this run.');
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

function sameInstallation(left, right) {
    return !path.relative(left, right) || !path.relative(installationPath(left), installationPath(right));
}

function sdkDirectory(machine, sdk) {
    const name = sdk.type === 'custom' ? sdk.dirName : sdk.version;
    return path.join(engineDirectory(machine, sdk.type), name);
}

// Preserve custom directory ownership for one-off overrides as well.
function isConfiguredCustomPath(selected, project) {
    let machine = {};
    let store = engineStoreRoot();
    try {
        machine = readGlobalEngineConfig();
        store = engineDirectory(machine, 'custom');
    } catch { /* An explicit path remains usable with broken global settings. */ }
    return [project, machine].some(sdk => {
        if (sdk?.type !== 'custom' || !isCustomDirectoryName(sdk.dirName)) return false;
        const target = path.join(store, sdk.dirName);
        return sameInstallation(selected, target);
    });
}

/** Select a directory without loading the engine. An explicit path still has to match the project's version. */
function locateEngine(root, { explicitPath, projectRoot, projectConfig } = {}) {
    // Older game tools pass a settings snapshot, sometimes with a type field.
    // A project on disk always takes its binding from package.json.
    const project = projectRoot ? readProjectEngineConfig(projectRoot).engineSdk
        : projectConfig === undefined ? undefined : validateEngineSdk(projectConfig, 'project configuration');
    if (explicitPath !== undefined) {
        const selected = resolveEnginePath(root, explicitPath);
        const type = isConfiguredCustomPath(selected, project) ? 'custom' : undefined;
        return { path: selected, source: 'explicit', configured: true, version: project?.version, type };
    }
    if (projectRoot && !project) checkLegacyEngineSettings(projectRoot);
    const machine = readGlobalEngineConfig();
    const sdk = project || globalSelection(machine);
    if (sdk) {
        const selected = sdkDirectory(machine, sdk);
        // Both stores default to the same root. A version-shaped custom name
        // must not let an official install overwrite a team's engine.
        if (project && machine.type && machine.type !== project.type) {
            let other;
            try {
                other = sdkDirectory(machine, globalSelection(machine));
            } catch { /* An invalid lower-priority default cannot override a project pin. */ }
            if (other && sameInstallation(selected, other)) {
                throw new Error(`The official and custom engines resolve to the same directory: ${selected}. `
                    + 'Use separate officialLocation and customLocation roots or change the custom dirName.');
            }
        }
        return { path: selected, source: project ? 'project' : 'global', configured: true, version: sdk.version, type: sdk.type };
    }
    const cliRoot = path.resolve(root);
    const configured = configuredEnginePath(cliRoot);
    if (configured) return { path: configured, source: 'default', configured: true };
    const store = engineDirectory(machine, 'official');
    const bundled = path.join(cliRoot, 'packages', 'engine');
    const selected = fs.existsSync(path.join(bundled, 'package.json')) ? bundled : findManagedEngine(cliRoot, { store }) ?? bundled;
    return { path: selected, source: 'default', configured: false, store };
}

function resolveRuntimeEnginePath(root, explicitPath, version) {
    const projectConfig = version === undefined ? undefined : { type: 'official', version };
    return locateEngine(root, { explicitPath, projectConfig }).path;
}

/** Resolve one SDK identity without loading engine code or writing project files. */
function resolveEngineSelection(root, options = {}) {
    const { path: located, source, type, version: expected } = locateEngine(root, options);
    let selected = located;
    const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
    try {
        selected = fs.realpathSync(selected);
        assertSdkComplete(selected);
        const pkg = read(path.join(selected, 'package.json'));
        if (typeof pkg.version !== 'string' || !pkg.version.trim()) throw new Error('package.json.version is missing');
        const metadataPath = path.join(selected, 'engine-sdk.json');
        const metadata = fs.existsSync(metadataPath) ? read(metadataPath) : undefined;
        if (fs.existsSync(metadataPath) && (!metadata || metadata.schemaVersion !== 1 || (metadata.kind !== undefined && metadata.kind !== 'engine')
            || typeof metadata.revision !== 'string' || !metadata.revision.trim()
            || (metadata.capabilities !== undefined && (!Array.isArray(metadata.capabilities) || metadata.capabilities.some(value => typeof value !== 'string'))))) {
            throw new Error('Invalid engine-sdk.json: expected schemaVersion 1 and revision');
        }
        if (metadata && metadata.engineVersion !== pkg.version) throw new Error('engine-sdk.json.engineVersion differs from package.json.version');
        // An engine assembled from downloaded parts records the revision of the engine they were cut from.
        const managed = readManagedEngine(selected);
        // Later pack requests infer ownership from this marker alone. A copied marker
        // must never authorize downloading official files over a custom engine.
        if (type === 'custom' && managed) {
            throw new Error('A custom engine contains .engine-parts/engine.json. Use a complete custom engine without installer state');
        }
        if (managed && managed.engineVersion !== pkg.version) throw new Error('Downloaded engine parts belong to a different engine version than package.json.version');
        const revision = metadata?.revision ?? managed?.revision;
        if (expected !== undefined && pkg.version !== expected) throw new Error(`engineSdk.version requires ${expected}; actual ${pkg.version}`);
        return { path: selected, version: pkg.version, revision, source };
    } catch (error) {
        throw new Error(`Cannot use Engine SDK at ${selected}: ${error.message}. Configure a valid engine path; no fallback was attempted.`);
    }
}

module.exports = {
    assertSdkComplete, resolveConfiguredEnginePath, resolveEnginePath, resolveRuntimeEnginePath, resolveEngineSelection, locateEngine,
    globalEngineConfigPath, updateProjectPackage, readProjectEngineConfig, writeProjectEngineConfig, readGlobalEngineConfig, writeGlobalEngineConfig,
};
