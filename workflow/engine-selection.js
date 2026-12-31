'use strict';

// Public entry for editors. It must also work in an unpacked SDK without a CLI process,
// a project lease or an installed default engine.
const fs = require('node:fs');
const path = require('node:path');
const {
    absoluteDirectory, sameInstallation, isDefaultOfficialPath, customPaths, uniqueCustomPaths, customCandidates, sdkDirectory, setSelection, readEngineIdentity, readEngineInstallation, updateMachine,
    locateEngine: locate, globalEngineConfigPath, readProjectEngineConfig, writeProjectEngineConfig,
    readGlobalEngineConfig, writeGlobalEngineConfig,
} = require('./engine-path');
const { readManagedEngine } = require('./engine-parts');
const { checkEngineCompatibility } = require('./engine-compatibility');

const defaultCliRoot = path.resolve(__dirname, '..');

function locateEngine(options = {}) {
    return locate(options.cliRoot ?? defaultCliRoot, options);
}

// No imports of dist/, no download and no process-wide engine activation.
// A custom engine must already include the runtime and Web build outputs.
function selectEngine(options = {}) {
    const location = locateEngine(options);
    const selection = readEngineIdentity(location);
    const profile = location.type === 'custom' ? 'web' : 'source';
    const { experimental } = checkEngineCompatibility(selection, options.cliRoot ?? defaultCliRoot, profile);
    return { ...selection, experimental: !!experimental };
}

function registeredPath(settings, directory) {
    if (absoluteDirectory(directory)) {
        const entry = customPaths(settings).find(value => sameInstallation(value, directory));
        if (entry) return entry;
    }
    throw Object.assign(new Error(`Custom engine is not registered: ${directory}`), { code: 'ENGINE_NOT_REGISTERED', path: directory });
}

// Check either kind of installation in isolation, without reading project or machine bindings.
function validateEngineDirectory(directory, { cliRoot = defaultCliRoot, type, version } = {}) {
    const result = { path: directory };
    try {
        const { selection, managed } = readEngineInstallation({ path: directory, type, version });
        result.version = selection.version;
        // The official installer acquires the Web part lazily. Other installations must be complete.
        const profile = managed ? 'runtime' : 'web';
        checkEngineCompatibility(selection, cliRoot, profile);
        return { ...result, status: 'ready' };
    } catch (error) {
        const code = error.code ?? 'ENGINE_METADATA_INVALID';
        const status = code === 'ENGINE_PATH_MISSING' ? 'missing' : 'incompatible';
        return { ...result, status, code, reason: error.message, ...(error.file ? { file: error.file } : {}) };
    }
}

function inspectCustomEngine(directory, options) {
    return validateEngineDirectory(directory, { ...options, type: 'custom' });
}

function activeBinding(settings, projectRoot) {
    return (projectRoot && readProjectEngineConfig(projectRoot).selection) || settings.selection;
}

function selectedPath(settings, active) {
    if (active?.type !== 'custom') return undefined;
    const candidates = customCandidates(settings, active);
    return candidates.length === 1 ? candidates[0] : undefined;
}

function listCustomEngines({ projectRoot, cliRoot } = {}) {
    const settings = readGlobalEngineConfig();
    const active = activeBinding(settings, projectRoot);
    const current = selectedPath(settings, active);
    const entries = customPaths(settings).map(directory => {
        const selected = directory === current;
        return { ...inspectCustomEngine(directory, { cliRoot, version: selected ? active.version : undefined }), selected };
    });
    for (const entry of entries) {
        if (entry.status !== 'ready') continue;
        const dirName = path.basename(entry.path);
        if (customCandidates(settings, { dirName, version: entry.version }).length > 1) {
            entry.status = 'incompatible';
            entry.code = 'ENGINE_SELECTION_AMBIGUOUS';
            entry.reason = `Multiple registered custom engines match ${dirName} @ ${entry.version}`;
        }
    }
    return entries;
}

function addCustomEngine(directory, options) {
    const result = inspectCustomEngine(directory, options);
    if (['ENGINE_PATH_MISSING', 'ENGINE_PATH_INVALID', 'ENGINE_PATH_UNREADABLE'].includes(result.code)) {
        throw Object.assign(new Error(result.reason), result);
    }
    updateMachine(settings => {
        // An inactive registration still protects its directory from the official installer.
        if (isDefaultOfficialPath(directory, settings) || readManagedEngine(directory)) {
            throw Object.assign(new Error('Cannot register an official installation as a custom engine: ' + directory),
                { code: 'ENGINE_TYPE_MISMATCH', path: directory });
        }
        settings.customEngines = uniqueCustomPaths([...customPaths(settings), directory]);
        // Registering a second indistinguishable engine would break an existing binding.
        if (result.version) sdkDirectory(settings, { type: 'custom', dirName: path.basename(directory), version: result.version });
    });
    return { ...result, path: path.resolve(directory) };
}

function activateCustomEngine(directory, { projectRoot, cliRoot, version } = {}) {
    const settings = readGlobalEngineConfig();
    const target = registeredPath(settings, directory);
    const active = activeBinding(settings, projectRoot);
    const expected = selectedPath(settings, active) === target ? active.version : version;
    const result = inspectCustomEngine(target, { cliRoot, version: expected });
    if (result.status !== 'ready') throw Object.assign(new Error(result.reason), result);
    if (version !== undefined && version !== result.version) {
        throw Object.assign(new Error(`Engine version changed: expected ${version}, actual ${result.version}`), { code: 'ENGINE_VERSION_MISMATCH', path: target });
    }
    const selection = { type: 'custom', dirName: path.basename(target), version: result.version };
    if (projectRoot) {
        sdkDirectory(settings, selection);
        writeProjectEngineConfig(projectRoot, { selection });
    } else {
        updateMachine((current, file) => {
            registeredPath(current, target);
            sdkDirectory(current, selection);
            setSelection(current, selection, file);
        });
    }
    return selection;
}

// PinK supplies its native trash operation only after the user confirms file removal.
// Never recursively delete an arbitrary path from a configuration file.
async function removeCustomEngine(directory, { trashItem } = {}) {
    const original = readGlobalEngineConfig();
    const entry = registeredPath(original, directory);
    const active = selectedPath(original, original.selection) === entry ? original.selection : undefined;
    if (trashItem !== undefined) {
        if (typeof trashItem !== 'function' || path.relative(directory, entry) || !fs.lstatSync(entry).isDirectory()
            || !fs.existsSync(path.join(entry, 'cc.config.json')) || !fs.existsSync(path.join(entry, 'package.json'))
            || readManagedEngine(entry)) {
            throw new Error(`Cannot move this directory to trash. Remove the record only: ${entry}`);
        }
        await trashItem(entry);
    }
    updateMachine(settings => {
        const paths = customPaths(settings);
        settings.customEngines = paths.filter(value => value !== entry);
        if (active && settings.selection?.type === 'custom' && settings.selection.dirName === active.dirName
            && settings.selection.version === active.version) delete settings.selection;
    });
}

// Only bind immutable paths. Re-read settings and installation state on every call.
function createEngineSelector({ cliRoot = defaultCliRoot, projectRoot } = {}) {
    const root = path.resolve(cliRoot);
    const context = { cliRoot: root, projectRoot: projectRoot === undefined ? undefined : path.resolve(projectRoot) };
    return {
        locateEngine: options => locateEngine({ ...options, ...context }),
        selectEngine: options => selectEngine({ ...options, ...context }),
        validateEngineDirectory: (directory, options) => validateEngineDirectory(directory, { ...options, cliRoot: root }),
        inspectCustomEngine: (directory, options) => inspectCustomEngine(directory, { ...options, cliRoot: root }),
        addCustomEngine: (directory, options) => addCustomEngine(directory, { ...options, cliRoot: root }),
        listCustomEngines: () => listCustomEngines(context),
        activateCustomEngine: (directory, options) => activateCustomEngine(directory, { ...options, ...context }),
        removeCustomEngine,
    };
}

module.exports = {
    createEngineSelector, validateEngineDirectory,
    locateEngine, selectEngine, globalEngineConfigPath,
    readProjectEngineConfig, writeProjectEngineConfig, readGlobalEngineConfig, writeGlobalEngineConfig,
    addCustomEngine, listCustomEngines, inspectCustomEngine, activateCustomEngine, removeCustomEngine,
};
