const fs = require('node:fs');
const path = require('node:path');
const { findManagedEngine, readManagedEngine } = require('./engine-parts');

/**
 * The engine shipped inside the CLI (the repo.json destination). Only runtime selection goes on to the engine a CLI
 * installed without one has downloaded; source management commands (fetch:engine, install:engine, ...) keep targeting the checkout.
 */
function defaultEnginePath(cliRoot, version, { useStore = false } = {}) {
    const bundled = path.join(cliRoot, 'packages', 'engine');
    if (!useStore || fs.existsSync(path.join(bundled, 'package.json'))) return bundled;
    return findManagedEngine(cliRoot, { version }) ?? bundled;
}

/** enginePath from config.local.json, relative to the CLI root. Undefined when it is not set. */
function configuredEnginePath(cliRoot) {
    const configPath = path.join(cliRoot, 'config.local.json');
    if (!fs.existsSync(configPath)) return undefined;
    let config;
    try { config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')); }
    catch (error) { throw new Error(`Cannot read CLI local configuration ${configPath}: ${error.message}`); }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Expected an object in ${configPath}`);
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

function resolveEnginePathWith(root, explicitPath, version, options) {
    const cliRoot = path.resolve(root);
    if (explicitPath !== undefined) {
        if (typeof explicitPath !== 'string' || !explicitPath.trim()) throw new Error('engine-path must be a non-empty path');
        return path.resolve(explicitPath);
    }
    return configuredEnginePath(cliRoot) ?? defaultEnginePath(cliRoot, version, options);
}

/** Engine source of this checkout for build and maintenance tooling: enginePath, else the repo.json destination. */
function resolveEnginePath(root, explicitPath, version) {
    return resolveEnginePathWith(root, explicitPath, version, { useStore: false });
}

/** The engine the CLI runs with: like resolveEnginePath, but a CLI without a bundled engine uses the downloaded one. */
function resolveRuntimeEnginePath(root, explicitPath, version) {
    return resolveEnginePathWith(root, explicitPath, version, { useStore: true });
}

/**
 * Which directory is asked for, and by whom. Does not look inside it.
 * `configured` is false when nobody named a directory: the engine is then the CLI's own or a downloaded one.
 */
function locateEngine(root, { explicitPath, projectRoot, projectConfig = {} } = {}) {
    if (!projectConfig || typeof projectConfig !== 'object' || Array.isArray(projectConfig)) throw new Error('engineSdk must be an object');
    if (explicitPath !== undefined) return { path: resolveEnginePath(root, explicitPath), source: 'explicit', configured: true };
    if (Object.hasOwn(projectConfig, 'path')) {
        if (typeof projectConfig.path !== 'string' || !projectConfig.path.trim()) throw new Error('engineSdk.path must be a non-empty path');
        if (!projectRoot) throw new Error('Project root is required for engineSdk.path');
        return { path: path.resolve(projectRoot, projectConfig.path), source: 'project', configured: true };
    }
    const cliRoot = path.resolve(root);
    const configured = configuredEnginePath(cliRoot);
    if (configured) return { path: configured, source: 'default', configured: true };
    const version = typeof projectConfig.version === 'string' && projectConfig.version.trim() ? projectConfig.version : undefined;
    return { path: defaultEnginePath(cliRoot, version, { useStore: true }), source: 'default', configured: false };
}

/** Resolve one SDK identity without loading engine code or writing project files. */
function resolveEngineSelection(root, options = {}) {
    const { projectConfig = {} } = options;
    const { path: located, source } = locateEngine(root, options);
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
        if (managed && managed.engineVersion !== pkg.version) throw new Error('Downloaded engine parts belong to a different engine version than package.json.version');
        const revision = metadata?.revision ?? managed?.revision;
        // Project settings only pin path/version after Engine SDK packaging; revision stays an SDK identity field.
        if (Object.hasOwn(projectConfig, 'version')) {
            const expected = projectConfig.version;
            if (typeof expected !== 'string' || !expected.trim()) throw new Error('engineSdk.version must be a non-empty version string');
            if (pkg.version !== expected) throw new Error(`engineSdk.version requires ${expected}; actual ${pkg.version}`);
        }
        return { path: selected, version: pkg.version, revision, source };
    } catch (error) {
        throw new Error(`Cannot use Engine SDK at ${selected}: ${error.message}. Configure a valid engine path; no fallback was attempted.`);
    }
}

module.exports = { assertSdkComplete, resolveConfiguredEnginePath, resolveEnginePath, resolveRuntimeEnginePath, resolveEngineSelection, locateEngine };
