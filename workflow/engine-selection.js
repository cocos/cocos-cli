'use strict';

// Public entry for editors. It must also work in an unpacked SDK without a CLI process,
// a project lease or an installed default engine.
const fs = require('node:fs');
const path = require('node:path');
const {
    absoluteDirectory, sameInstallation, isDefaultOfficialPath, customPaths, uniqueCustomPaths, readEngineIdentity, updateMachine,
    locateEngine: locate, globalEngineConfigPath, readProjectEngineConfig, writeProjectEngineConfig,
    readGlobalEngineConfig, writeGlobalEngineConfig,
} = require('./engine-path');
const { readManagedEngine } = require('./engine-parts');
const { checkEngineCompatibility } = require('./engine-compatibility');

const cliRoot = path.resolve(__dirname, '..');

function locateEngine(options = {}) {
    return locate(options.cliRoot ?? cliRoot, options);
}

// No imports of dist/, no download and no process-wide engine activation.
// A custom engine must already include the runtime and Web build outputs.
function selectEngine(options = {}) {
    const location = locateEngine(options);
    const selection = readEngineIdentity(location);
    const profile = location.type === 'custom' ? 'web' : 'source';
    const { experimental } = checkEngineCompatibility(selection, options.cliRoot ?? cliRoot, profile);
    return { ...selection, experimental: !!experimental };
}

function registeredPath(settings, directory) {
    if (absoluteDirectory(directory)) {
        const entry = customPaths(settings).find(value => sameInstallation(value, directory));
        if (entry) return entry;
    }
    throw new Error(`Custom engine is not registered: ${directory}`);
}

// Listing also reports broken entries. Never run engine code or install files to check a folder.
function inspectCustomEngine(directory, { cliRoot = path.resolve(__dirname, '..'), version } = {}) {
    const result = { path: directory };
    try {
        if (!absoluteDirectory(directory) || !fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
            return { ...result, status: 'missing', reason: `Engine directory not found: ${directory}` };
        }
        const selection = readEngineIdentity({ path: directory, type: 'custom', version });
        result.version = selection.version;
        checkEngineCompatibility(selection, cliRoot, 'web');
        return { ...result, status: 'ready' };
    } catch (error) {
        return { ...result, status: 'incompatible', reason: error.message };
    }
}

function activeBinding(settings, projectRoot) {
    return (projectRoot && readProjectEngineConfig(projectRoot).engine) || settings.engine;
}

function isSelected(active, directory) {
    return active?.type === 'custom' && absoluteDirectory(active.path) && sameInstallation(active.path, directory);
}

function listCustomEngines({ projectRoot, cliRoot } = {}) {
    const settings = readGlobalEngineConfig();
    const active = activeBinding(settings, projectRoot);
    return customPaths(settings).map(directory => {
        const selected = isSelected(active, directory);
        return { ...inspectCustomEngine(directory, { cliRoot, version: selected ? active.version : undefined }), selected };
    });
}

function addCustomEngine(directory, options) {
    if (!absoluteDirectory(directory) || !fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Select an existing absolute engine directory: ${directory}`);
    }
    updateMachine(settings => {
        // An inactive registration still protects its directory from the official installer.
        if (isDefaultOfficialPath(directory, settings) || readManagedEngine(directory)) {
            throw new Error('Cannot register an official installation as a custom engine: ' + directory);
        }
        settings.customEngines = uniqueCustomPaths([...customPaths(settings), directory]);
    });
    return inspectCustomEngine(path.resolve(directory), options);
}

function activateCustomEngine(directory, { projectRoot, cliRoot, version } = {}) {
    const settings = readGlobalEngineConfig();
    const target = registeredPath(settings, directory);
    const active = activeBinding(settings, projectRoot);
    const expected = isSelected(active, target) ? active.version : version;
    const result = inspectCustomEngine(target, { cliRoot, version: expected });
    if (result.status !== 'ready') throw new Error(result.reason);
    if (version !== undefined && version !== result.version) {
        throw new Error(`Engine version changed: expected ${version}, actual ${result.version}`);
    }
    const engine = { type: 'custom', path: target, version: result.version };
    if (projectRoot) {
        writeProjectEngineConfig(projectRoot, { engine });
    } else {
        updateMachine(current => {
            registeredPath(current, target);
            current.engine = engine;
        });
    }
    return engine;
}

// PinK supplies its native trash operation only after the user confirms file removal.
// Never recursively delete an arbitrary path from a configuration file.
async function removeCustomEngine(directory, { trashItem } = {}) {
    const entry = registeredPath(readGlobalEngineConfig(), directory);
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
        if (isSelected(settings.engine, entry)) delete settings.engine;
    });
}

module.exports = {
    locateEngine, selectEngine, globalEngineConfigPath,
    readProjectEngineConfig, writeProjectEngineConfig, readGlobalEngineConfig, writeGlobalEngineConfig,
    addCustomEngine, listCustomEngines, inspectCustomEngine, activateCustomEngine, removeCustomEngine,
};
