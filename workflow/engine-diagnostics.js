const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveEngineSelection, locateEngine } = require('./engine-path');
const { readPolicy, describePolicy, checkEngineCompatibility } = require('./engine-compatibility');
const { readEngineParts, readManagedEngine, readInstalledPart, engineRegistry } = require('./engine-parts');

/**
 * Where the first engine is downloaded from: the environment and local configuration first, then the default the CLI entry
 * was published with (cli-entry.json).
 */
function resolveRegistry(root, defaultRegistry) {
    return engineRegistry(root) ?? defaultRegistry;
}

/** Which parts an engine assembled from downloads has. Undefined for an engine directory that is used as a whole. */
function describeParts(root, enginePath, defaultRegistry) {
    const managed = readManagedEngine(enginePath);
    if (!managed) return undefined;
    const names = Object.keys(readEngineParts(root).parts);
    const installed = names.filter(name => readInstalledPart(enginePath, name));
    // More parts of an installed engine come from where it was installed from, unless the environment or local configuration
    // names a registry; the entry's default is only the last resort. Same order as the installer (src/core/engine/parts).
    return { registry: engineRegistry(root) ?? managed.registry ?? defaultRegistry ?? null, installed, notInstalled: names.filter(name => !installed.includes(name)) };
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
function engineIdentity(selection) {
    return { path: selection.path, version: selection.version, revision: selection.revision ?? null, source: selection.source };
}
function cliIdentity(root) {
    return { version: readJson(path.join(root, 'package.json')).version, path: path.resolve(root) };
}

/**
 * Nobody named an engine directory, the project did not pin a version, and the default directory is not there yet.
 * A fresh CLI is in this state until a project is opened. A named path that is missing is a different failure.
 */
function defaultEnginePending(root, options = {}) {
    try {
        const located = locateEngine(root, options);
        // 写了 version 就不是“还没装默认引擎”。空字符串、null、false、0 都是无效设置，打开工程时会失败。
        const pinned = options.projectConfig != null && Object.prototype.hasOwnProperty.call(options.projectConfig, 'version');
        if (located.configured || pinned) return false;
        return !fs.existsSync(located.path);
    } catch {
        return false;
    }
}

function projectEngineSettings(projectRoot) {
    if (!projectRoot) return undefined;
    if (!fs.statSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Not a project directory: ${projectRoot}`);
    }
    const settings = path.join(projectRoot, 'settings/cocos.config.json');
    const legacy = path.join(projectRoot, 'cocos.config.json');
    const file = fs.existsSync(settings) ? settings : fs.existsSync(legacy) ? legacy : undefined;
    if (!file) return undefined;
    const config = readJson(file);
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Expected configuration object in ${file}`);
    return config.engineSdk;
}

/** defaultRegistry is the engine registry the CLI entry carries; callers that know it pass it so reports match what a download would use. */
function diagnose(root, { projectRoot, explicitPath, defaultRegistry } = {}) {
    const report = {
        schemaVersion: 1, ok: false, cli: cliIdentity(root),
        environment: { node: process.version, platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
        project: projectRoot ? path.resolve(projectRoot) : null,
        engine: null, enginePending: false, engineUpdate: null, compatibility: null, runtimeInterfaces: 'not-tested',
        parts: null, partsError: null, lastInitialization: null, warnings: [], errors: [],
    };
    try {
        const policy = readPolicy(root);
        report.compatibility = { supported: describePolicy(policy), profile: 'web', passed: false };
        const projectConfig = projectEngineSettings(report.project);
        const request = { explicitPath, projectRoot: report.project, projectConfig };
        report.enginePending = defaultEnginePending(root, request);
        const selection = resolveEngineSelection(root, request);
        report.engine = engineIdentity(selection);
        // The engine built for the browser is a part of its own; a downloaded engine has it only once preview or scene was used.
        // A failed inspection must not turn into "a complete engine": keep the error where callers can tell it from the engine's own.
        try { report.parts = describeParts(root, selection.path, defaultRegistry) ?? null; }
        catch (error) { report.parts = null; report.partsError = error.message; }
        if (report.parts && !report.parts.installed.includes('browser-engine')) report.compatibility.profile = 'runtime';
        const match = checkEngineCompatibility(selection, root, report.compatibility.profile);
        report.compatibility.passed = true;
        if (report.partsError) throw new Error(`Cannot inspect the engine parts of ${selection.path}: ${report.partsError}`);
        if (match.experimental) report.warnings.push('Experimental successor engine; full compatibility is not guaranteed.');
        if (!selection.revision) report.warnings.push('Engine revision is unrecorded; the version alone does not identify source changes.');
        report.ok = true;
    } catch (error) {
        let registry;
        try { registry = !report.engine && resolveRegistry(root, defaultRegistry); }
        catch { /* the registry setting is reported where it is used */ }
        if (registry) report.warnings.push(`No engine is installed yet. It is downloaded from ${registry} when a project is first opened.`);
        // The default engine is downloaded when a project is first opened. Checking the CLI before that is not a failure.
        // Other errors from the same check stay failures.
        if (report.enginePending && registry && /Cannot use Engine SDK/.test(error.message)) report.ok = true;
        else report.errors.push(error.message);
    }
    if (report.project) {
        const file = path.join(report.project, 'temp/engine-sdk.json');
        try {
            if (fs.existsSync(file)) {
                const record = readJson(file);
                if (record?.schemaVersion !== 1 || record.status !== 'initialized' || typeof record.engine?.path !== 'string'
                    || typeof record.engine?.version !== 'string') throw new Error('Invalid initialization record');
                report.lastInitialization = { ...record, engine: engineIdentity(record.engine) };
                if (report.engine && ['path', 'version', 'revision'].some(key => (record.engine[key] ?? null) !== report.engine[key])) {
                    report.warnings.push('The last initialized engine differs from the currently selected engine.');
                }
            }
        } catch (error) { report.warnings.push(`Cannot read ${file}: ${error.message}`); }
    }
    return report;
}

/** Record the selected SDK after successful runtime initialization. */
function recordInitialization(root, projectRoot, selection) {
    const record = {
        schemaVersion: 1, status: 'initialized', initializedAt: new Date().toISOString(),
        cli: cliIdentity(root), engine: engineIdentity(selection),
    };
    const file = path.join(path.resolve(projectRoot), 'temp/engine-sdk.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
        fs.renameSync(temporary, file);
    } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    return record;
}

module.exports = { diagnose, recordInitialization, projectEngineSettings, defaultEnginePending };
