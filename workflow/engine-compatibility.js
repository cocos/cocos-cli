const fs = require('node:fs');
const path = require('node:path');
const semver = require('semver');

// The Engine SDK packaging contract is independent of any CLI's compatibility policy.
const webLoader = 'bin/.cache/dev-cli/web/loader.js';
const ENGINE_SDK_FILES = [
    'cc.config.json', 'cocos/core/platform/macro.ts', 'editor/engine-features/render-config.json',
    'bin/.cache/dev-cli/editor/loader.js', webLoader, 'bin/.editor/web-adapter.js', 'bin/.editor/engine-adapter.js',
    'bin/.declarations/cc.d.ts', 'bin/.declarations/cc.editor.d.ts',
];
const runtimeFiles = ENGINE_SDK_FILES.filter(file => file !== webLoader);

function readPolicy(root) {
    const file = path.join(root, 'engine-compatibility.json');
    const policy = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (policy?.schemaVersion !== 1 || typeof policy.stable !== 'string' || !semver.validRange(policy.stable) || !Array.isArray(policy.prereleases)) throw new Error(`Invalid compatibility policy: ${file}`);
    for (const rule of policy.prereleases) {
        const core = semver.parse(rule?.core);
        if (!core || core.prerelease.length || core.build.length || core.version !== rule.core || typeof rule.tag !== 'string' || !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(rule.tag)
            || !Number.isSafeInteger(rule.min) || rule.min < 0 || typeof rule.experimental !== 'boolean'
            || (rule.max !== undefined && (!Number.isSafeInteger(rule.max) || rule.max < rule.min))) throw new Error(`Invalid prerelease rule in ${file}`);
    }
    for (const profile of ['source', 'runtime', 'web']) {
        const files = policy.requiredFiles?.[profile];
        if (!Array.isArray(files) || !files.length || files.some(value => typeof value !== 'string' || !value || path.isAbsolute(value) || value.split(/[\\/]/).includes('..'))) throw new Error(`Invalid ${profile} file contract in ${file}`);
    }
    return policy;
}

function describePolicy(policy) {
    return `${policy.stable}; ${policy.prereleases.map(rule => `${rule.core}-${rule.tag}.N (N >= ${rule.min}${rule.max === undefined ? '' : `, N <= ${rule.max}`})`).join('; ')}`;
}

/** Shared by runtime and the SDK matrix. Never globally enable includePrerelease. */
function matchEngineVersion(version, policy) {
    const parsed = typeof version === 'string' && /^\d/.test(version) && version.trim() === version ? semver.parse(version) : null;
    if (!parsed) return { supported: false, reason: 'Invalid SemVer' };
    if (!parsed.prerelease.length) return { supported: semver.satisfies(parsed, policy.stable), experimental: false, reason: 'Outside stable range' };
    const [tag, sequence] = parsed.prerelease;
    const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    const rule = parsed.prerelease.length === 2 && Number.isSafeInteger(sequence) && policy.prereleases.find(rule => rule.core === core && rule.tag === tag && sequence >= rule.min && (rule.max === undefined || sequence <= rule.max));
    return { supported: !!rule, experimental: !!rule?.experimental, reason: 'Undeclared prerelease series or sequence' };
}

function failure(selection, policy, reason, code = 'ENGINE_INCOMPATIBLE', file) {
    return Object.assign(new Error(`[Engine compatibility] ${reason}. Engine: ${selection.version} at ${selection.path}. Supported: ${describePolicy(policy)}. Use a compatible, complete Engine SDK or update the CLI.`),
        { code, path: selection.path, ...(file ? { file } : {}) });
}

function checkEngineCompatibility(selection, root, profile = 'source') {
    let policy;
    try {
        policy = readPolicy(root);
    } catch (error) {
        throw Object.assign(error, { code: 'CLI_POLICY_INVALID' });
    }
    const match = matchEngineVersion(selection.version, policy);
    if (!match.supported) throw failure(selection, policy, match.reason,
        semver.valid(selection.version) ? 'ENGINE_INCOMPATIBLE' : 'ENGINE_METADATA_INVALID');
    if (!['source', 'runtime', 'web'].includes(profile)) throw failure(selection, policy, `Unknown validation profile ${profile}`);
    const profiles = profile === 'source' ? ['source'] : profile === 'runtime' ? ['source', 'runtime'] : ['source', 'runtime', 'web'];
    checkEngineFiles(selection, profiles.flatMap(name => policy.requiredFiles[name]), profile,
        (reason, code, file) => failure(selection, policy, reason, code, file));
    return match;
}

function checkEngineInstallation(selection, managed) {
    const fail = (reason, code, file) => Object.assign(new Error(`${reason} at ${selection.path}`), { code, file });
    const { version } = selection;
    if (!/^\d/.test(version) || version.trim() !== version || !semver.valid(version)) {
        throw fail('Invalid package.json.version', 'ENGINE_METADATA_INVALID', 'package.json');
    }
    // Managed installs acquire the browser engine on demand.
    checkEngineFiles(selection, managed ? runtimeFiles : ENGINE_SDK_FILES, managed ? 'runtime' : 'SDK', fail);
}

function checkEngineFiles(selection, files, profile, fail) {
    for (const file of files) {
        try {
            if (!fs.statSync(path.join(selection.path, file)).isFile()) throw new Error('not a file');
        } catch (error) {
            if (error.code === 'EACCES' || error.code === 'EPERM') throw fail(`Cannot read ${file}`, 'ENGINE_PATH_UNREADABLE', file);
            throw fail(`Missing required ${profile} file: ${file}`, 'ENGINE_BUILD_INCOMPLETE', file);
        }
    }
    for (const file of ['cc.config.json', 'editor/engine-features/render-config.json']) {
        try {
            const config = JSON.parse(fs.readFileSync(path.join(selection.path, file), 'utf8'));
            if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected an object');
        } catch (error) {
            if (error.code === 'EACCES' || error.code === 'EPERM') throw fail(`Cannot read ${file}`, 'ENGINE_PATH_UNREADABLE', file);
            throw fail(`Invalid required configuration: ${file}`, 'ENGINE_METADATA_INVALID', file);
        }
    }
}

function assertRuntimeInterfaces(engine, selection, root) {
    const policy = readPolicy(root);
    for (const key of ['game.init', 'physics.selector.switchTo', 'Node', 'Component']) {
        const value = key.split('.').reduce((value, part) => value?.[part], engine);
        if (typeof value !== 'function') throw failure(selection, policy, `Missing required interface cc.${key}`);
    }
    if (!engine.Layers || typeof engine.Layers.Enum !== 'object' || !engine.Layers.Enum) throw failure(selection, policy, 'Missing required interface cc.Layers.Enum');
}

function queryOptionalSortingLayers(engine) {
    return typeof engine.SortingLayers?.getBuiltinLayers === 'function' ? engine.SortingLayers.getBuiltinLayers() : [];
}

module.exports = { ENGINE_SDK_FILES, checkEngineInstallation, readPolicy, describePolicy, matchEngineVersion, checkEngineCompatibility, assertRuntimeInterfaces, queryOptionalSortingLayers, compatibilityError: failure };
