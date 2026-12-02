#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';

/**
 * PinK host-surface contract for a built cocos-cli root (dev tree, release extract, or assembled zip).
 *
 * Mirrors what PinK's cocosHost loads:
 *   dist/lib/<module>/<module>.js for go[] modules
 * plus install-shape checks PinK uses when resolving a local engine:
 *   package.json name === "cocos-cli", packages/engine, in-tree file: deps.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

/** @type {readonly string[]} */
const PINK_HOST_MODULES = Object.freeze([
    'assets',
    'base',
    'configuration',
    'engine',
    'project',
    'scripting',
    'builder',
    'mcp',
    'scene',
    'server',
    'simulator',
    'i18n',
]);

/** Exports PinK invokes by name after loading the gateway modules. */
const REQUIRED_EXPORTS = Object.freeze({
    builder: Object.freeze(['createBuildTask', 'createBuildStageTask']),
    mcp: Object.freeze(['getCurrentToolCallContext', 'registerToolCallFinalizer']),
    scene: Object.freeze(['setCommandProvider', 'BUILTIN_NODE_CREATE_TARGETS']),
    project: Object.freeze(['ensureProjectBackend', 'discoverProjectBackend']),
});

/**
 * @param {string} root
 * @param {string} moduleName
 */
function moduleEntryPath(root, moduleName) {
    return path.join(root, 'dist', 'lib', moduleName, `${moduleName}.js`);
}

/**
 * @param {string} root
 * @param {string} relative
 */
function insideRoot(root, absolute) {
    const base = fs.realpathSync(root);
    let target;
    try {
        target = fs.realpathSync(absolute);
    } catch {
        target = path.resolve(absolute);
    }
    return target === base || target.startsWith(base + path.sep);
}

/**
 * @param {string} root
 * @param {{ load?: boolean, requireEngine?: boolean }} [options]
 */
function checkPinkHostContract(root, options = {}) {
    const load = options.load !== false;
    const requireEngine = options.requireEngine !== false;
    const errors = [];
    const warnings = [];
    /** @type {Record<string, unknown>} */
    const details = {
        root,
        modules: {},
        fileDependencies: [],
    };

    const packageJsonPath = path.join(root, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
        errors.push('missing package.json');
        return { ok: false, errors, warnings, details };
    }

    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    } catch (error) {
        errors.push(`invalid package.json: ${error instanceof Error ? error.message : error}`);
        return { ok: false, errors, warnings, details };
    }

    details.name = pkg.name;
    details.version = pkg.version;
    details.enginesPink = pkg.engines?.pink;

    if (pkg.name !== 'cocos-cli') {
        errors.push(`package.json name must be "cocos-cli" (got ${JSON.stringify(pkg.name)})`);
    }
    if (!pkg.engines?.pink) {
        warnings.push('package.json engines.pink is missing (PinK extension compatibility checks it)');
    }

    const mainRelative = pkg.main || 'dist/index.js';
    const mainPath = path.join(root, mainRelative);
    details.main = mainRelative;
    if (!fs.existsSync(mainPath)) {
        errors.push(`missing package main: ${mainRelative}`);
    }

    const enginePkg = path.join(root, 'packages', 'engine', 'package.json');
    details.enginePackage = path.relative(root, enginePkg);
    if (fs.existsSync(enginePkg)) {
        try {
            details.engineVersion = JSON.parse(fs.readFileSync(enginePkg, 'utf8')).version;
        } catch (error) {
            errors.push(`packages/engine/package.json is invalid: ${error instanceof Error ? error.message : error}`);
        }
    } else if (requireEngine) {
        errors.push('missing packages/engine/package.json (PinK reads engine version from this path)');
    } else {
        warnings.push('packages/engine/package.json is absent');
    }

    const dependencyGroups = [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies];
    for (const group of dependencyGroups) {
        if (!group || typeof group !== 'object') continue;
        for (const [name, spec] of Object.entries(group)) {
            if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
            const target = path.resolve(root, spec.slice('file:'.length));
            const record = { name, spec, target: path.relative(root, target) };
            details.fileDependencies.push(record);
            if (!insideRoot(root, target)) {
                errors.push(`file: dependency ${name} resolves outside the CLI root: ${spec}`);
                continue;
            }
            if (!fs.existsSync(path.join(target, 'package.json'))) {
                errors.push(`file: dependency ${name} is missing package.json at ${record.target}`);
            }
        }
    }

    const sceneHostExport = pkg.exports?.['./scene-editor/host'];
    if (sceneHostExport) {
        const entry = typeof sceneHostExport === 'string'
            ? sceneHostExport
            : sceneHostExport.default || sceneHostExport.require || sceneHostExport.import;
        if (typeof entry === 'string') {
            details.sceneEditorHost = entry;
            if (!fs.existsSync(path.join(root, entry))) {
                errors.push(`exports["./scene-editor/host"] points to missing file: ${entry}`);
            }
        } else {
            warnings.push('exports["./scene-editor/host"] has no resolvable default entry');
        }
    } else {
        warnings.push('package.json exports["./scene-editor/host"] is missing');
    }

    const contextJs = path.join(root, 'dist', 'core', 'scene', 'runtime', 'context.js');
    const hostApi = path.join(root, 'dist', 'bundle', 'host-api.js');
    details.sceneRuntimeContext = fs.existsSync(contextJs);
    details.hostApiBundle = fs.existsSync(hostApi);
    if (!details.sceneRuntimeContext && !details.hostApiBundle) {
        warnings.push('neither dist/core/scene/runtime/context.js nor dist/bundle/host-api.js is present (PinK host-api fallback)');
    }

    let loader = null;
    if (load) {
        try {
            loader = createRequire(packageJsonPath);
        } catch (error) {
            errors.push(`cannot create require() from package.json: ${error instanceof Error ? error.message : error}`);
        }
    }

    for (const moduleName of PINK_HOST_MODULES) {
        const entry = moduleEntryPath(root, moduleName);
        /** @type {{ path: string, exists: boolean, load?: string, exports?: string[] }} */
        const info = {
            path: path.relative(root, entry),
            exists: fs.existsSync(entry),
        };
        details.modules[moduleName] = info;
        if (!info.exists) {
            errors.push(`missing PinK host module: ${info.path}`);
            continue;
        }
        if (!loader) continue;
        try {
            const absolute = fs.realpathSync(entry);
            // Prefer require for CJS dist; clear only this entry so re-runs stay isolated.
            delete loader.cache[absolute];
            const exported = loader(absolute);
            const keys = exported && typeof exported === 'object' ? Object.keys(exported) : [];
            info.load = 'ok';
            info.exports = keys.slice(0, 20);
            if (keys.length === 0 && typeof exported !== 'function') {
                errors.push(`PinK host module ${moduleName} loaded but exported no members`);
            }
            const required = REQUIRED_EXPORTS[moduleName];
            if (required) {
                for (const name of required) {
                    const value = exported?.[name];
                    const ok = name === 'BUILTIN_NODE_CREATE_TARGETS'
                        ? value != null && typeof value === 'object'
                        : typeof value === 'function';
                    if (!ok) {
                        errors.push(`PinK host module ${moduleName} is missing export ${name}`);
                    }
                }
            }
        } catch (error) {
            info.load = 'error';
            errors.push(`failed to load PinK host module ${moduleName}: ${error instanceof Error ? error.message : error}`);
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        warnings,
        details,
    };
}

module.exports = {
    PINK_HOST_MODULES,
    REQUIRED_EXPORTS,
    moduleEntryPath,
    checkPinkHostContract,
};

if (require.main === module) {
    const args = process.argv.slice(2);
    let root = path.resolve(__dirname, '..');
    let load = true;
    let requireEngine = true;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--no-load') load = false;
        else if (arg === '--allow-missing-engine') requireEngine = false;
        else if (arg === '--json') {/* always json */}
        else if (!arg.startsWith('-')) root = path.resolve(arg);
        else {
            console.error(`Unknown argument: ${arg}`);
            process.exit(2);
        }
    }
    const result = checkPinkHostContract(root, { load, requireEngine });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1);
}
