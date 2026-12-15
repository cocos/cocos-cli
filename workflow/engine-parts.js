/**
 * How an engine is cut into parts, and which parts an engine directory already has.
 * Read-only apart from the directory lock at the end: downloading lives in src/core/engine/parts.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const STATE_DIR = '.engine-parts';
const NAME = /^[a-z][a-z0-9-]*$/;
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const isNames = value => Array.isArray(value) && value.every(name => typeof name === 'string' && NAME.test(name));
const isRelative = value => typeof value === 'string' && !!value && !path.isAbsolute(value) && !/^[a-zA-Z]:/.test(value)
    && value.split(/[\\/]/).every(segment => segment && segment !== '.' && segment !== '..');
const isExtension = value => typeof value === 'string' && /^\.[^\\/]+$/.test(value);

/**
 * engine-parts.json: parts own path prefixes of the engine directory; a file belongs to the longest matching prefix.
 * A part with `extensions` takes only the files with those endings under its paths, ahead of a part that owns the same prefix.
 */
function readEngineParts(root) {
    const file = path.join(root, 'engine-parts.json');
    const catalog = readJson(file);
    const fail = reason => new Error(`Invalid engine parts catalog ${file}: ${reason}`);
    if (catalog?.schemaVersion !== 1 || !catalog.parts || typeof catalog.parts !== 'object' || Array.isArray(catalog.parts)) throw fail('expected schemaVersion 1 and parts');
    const owners = new Map();
    for (const [name, part] of Object.entries(catalog.parts)) {
        if (!NAME.test(name)) throw fail(`bad part name ${name}`);
        if (!part || !isNames(part.deps) || !Array.isArray(part.paths) || !part.paths.length || !part.paths.every(isRelative)) throw fail(`part ${name} needs deps and relative paths`);
        if (part.host !== undefined && typeof part.host !== 'boolean') throw fail(`part ${name}: host must be a boolean`);
        if (part.extensions !== undefined && !(Array.isArray(part.extensions) && part.extensions.length && part.extensions.every(isExtension))) throw fail(`part ${name}: extensions must list file endings such as ".map"`);
        for (const prefix of part.paths) {
            const normalized = prefix.split(/[\\/]/).join('/');
            const claims = owners.get(normalized) ?? [];
            const other = claims.find(claim => part.extensions ? claim.extensions?.some(ending => part.extensions.includes(ending)) : !claim.extensions);
            if (other) throw fail(`${normalized} belongs to both ${other.name} and ${name}`);
            owners.set(normalized, [...claims, { name, extensions: part.extensions }]);
        }
    }
    const known = names => isNames(names) && names.every(name => Object.hasOwn(catalog.parts, name));
    for (const [name, part] of Object.entries(catalog.parts)) if (!known(part.deps)) throw fail(`part ${name} depends on an unknown part`);
    if (!known(catalog.base) || !catalog.base.length) throw fail('base must list known parts');
    if (!known(catalog.defaultPlatform)) throw fail('defaultPlatform must list known parts');
    if (!catalog.platforms || typeof catalog.platforms !== 'object' || !Object.values(catalog.platforms).every(known)) throw fail('platforms must map to known parts');
    Object.defineProperty(catalog, 'owners', { value: owners });
    resolvePartOrder(catalog, Object.keys(catalog.parts)); // rejects dependency cycles
    return catalog;
}

/** Part owning one engine-relative file, or undefined when no part claims it. */
function partOf(catalog, relative) {
    const segments = relative.split(/[\\/]/);
    for (let length = segments.length; length > 0; length--) {
        const claims = catalog.owners.get(segments.slice(0, length).join('/'));
        const owner = claims?.find(claim => claim.extensions?.some(ending => relative.endsWith(ending))) ?? claims?.find(claim => !claim.extensions);
        if (owner) return owner.name;
    }
    return undefined;
}

/** The named parts and everything they depend on, dependencies first. */
function resolvePartOrder(catalog, names) {
    const order = [];
    const visiting = new Set();
    const visit = name => {
        if (order.includes(name)) return;
        if (!Object.hasOwn(catalog.parts, name)) throw new Error(`Unknown engine part: ${name}`);
        if (visiting.has(name)) throw new Error(`Engine parts depend on each other in a cycle: ${[...visiting, name].join(' -> ')}`);
        visiting.add(name);
        catalog.parts[name].deps.forEach(visit);
        visiting.delete(name);
        order.push(name);
    };
    names.forEach(visit);
    return order;
}

/** Parts a build for this target platform reads. Platforms from plugins build from source like Web. */
function platformParts(catalog, platform) {
    return Object.hasOwn(catalog.platforms, platform) ? catalog.platforms[platform] : catalog.defaultPlatform;
}

const hostKey = () => `${process.platform}-${process.arch}`;
/** Which artifact of a part fits this machine: parts with machine-specific files have one per OS and CPU. */
const artifactKey = (catalog, name) => catalog.parts[name].host ? hostKey() : 'any';

/** Set only for directories cocos-cli assembled from parts. Any other engine directory is taken as complete. */
function readManagedEngine(enginePath) {
    const file = path.join(enginePath, STATE_DIR, 'engine.json');
    if (!fs.existsSync(file)) return undefined;
    const state = readJson(file);
    if (state?.schemaVersion !== 1 || typeof state.engineVersion !== 'string' || typeof state.revision !== 'string' || !state.revision) throw new Error(`Invalid engine state: ${file}`);
    return state;
}

function readInstalledPart(enginePath, name) {
    const file = path.join(enginePath, STATE_DIR, 'parts', `${name}.json`);
    return fs.existsSync(file) ? readJson(file) : undefined;
}

/**
 * A part counts as installed when its marker exists and, for a part with machine-specific files,
 * records the artifact of this machine: switching between Rosetta and native Node, or moving the engine
 * directory to another OS or CPU, leaves a marker for the wrong build, which is installed again.
 */
function partIsInstalled(catalog, enginePath, name) {
    const state = readInstalledPart(enginePath, name);
    if (!state) return false;
    return !catalog.parts[name].host || state.artifact === artifactKey(catalog, name);
}

/** Parts still to install, dependencies first. Empty for an engine directory cocos-cli does not manage. */
function missingParts(catalog, enginePath, names) {
    if (!readManagedEngine(enginePath)) return [];
    return resolvePartOrder(catalog, names).filter(name => !partIsInstalled(catalog, enginePath, name));
}

function readLocalConfig(root) {
    const file = path.join(path.resolve(root), 'config.local.json');
    if (!fs.existsSync(file)) return { file, config: {} };
    let config;
    try { config = readJson(file); }
    catch (error) { throw new Error(`Cannot read CLI local configuration ${file}: ${error.message}`); }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Expected an object in ${file}`);
    return { file, config };
}

/** Where downloaded engines live. */
function engineStoreRoot(env = process.env) {
    return path.resolve(env.COCOS_ENGINE_STORE || path.join(os.homedir(), '.cocos', 'engines'));
}

const isUrl = value => /^[a-z][a-z0-9+.-]*:\/\//i.test(value);

/** A registry location that means the same from any working directory: URLs stay as they are, directories become absolute. */
function normalizeRegistry(value, base = process.cwd()) {
    return isUrl(value) ? value : path.resolve(base, value);
}

/** Where parts are downloaded from: an http(s) URL, a file URL or a directory. Undefined when none is configured. */
function engineRegistry(root, env = process.env) {
    if (env.COCOS_ENGINE_REGISTRY) return normalizeRegistry(env.COCOS_ENGINE_REGISTRY);
    const { file, config } = readLocalConfig(root);
    if (!Object.hasOwn(config, 'engineRegistry')) return undefined;
    if (typeof config.engineRegistry !== 'string' || !config.engineRegistry.trim()) throw new Error(`engineRegistry in ${file} must be a URL or a directory`);
    const value = config.engineRegistry.trim();
    return normalizeRegistry(value, root);
}

/** A downloaded engine with its base parts in place: the requested version, otherwise the newest one this CLI supports. */
function findManagedEngine(root, { version, env = process.env } = {}) {
    const store = engineStoreRoot(env);
    if (!fs.existsSync(store) || !fs.existsSync(path.join(root, 'engine-parts.json'))) return undefined;
    // Loaded here, not at the top: engine-path.js requires this file and must load before the CLI's dependencies are installed.
    const semver = require('semver');
    const { readPolicy, matchEngineVersion } = require('./engine-compatibility');
    const catalog = readEngineParts(root);
    const policy = readPolicy(root);
    const usable = fs.readdirSync(store).filter(name => {
        if (version !== undefined ? name !== version : !matchEngineVersion(name, policy).supported) return false;
        try {
            const enginePath = path.join(store, name);
            return readManagedEngine(enginePath)?.engineVersion === name && !missingParts(catalog, enginePath, catalog.base).length;
        } catch { return false; }
    });
    if (!usable.length) return undefined;
    return path.join(store, usable.sort(semver.rcompare)[0]);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function isAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** Names one lock directory instance: a lock removed and created again is a different instance. */
const lockInstance = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}`;

/** Who holds the lock. Undefined while it is not written yet, or when the file is empty, cut short or not JSON. */
async function readLockOwner(lock) {
    try {
        const owner = JSON.parse(await fsp.readFile(path.join(lock, 'owner.json'), 'utf8'));
        return Number.isInteger(owner?.pid) && typeof owner.host === 'string' ? owner : undefined;
    } catch { return undefined; }
}

/** Marker left by a reclaim that died mid-flight; waiters may clear it after this long. */
const RECLAIM_STALE_MS = 30_000;

/**
 * Remove an abandoned lock, but only the instance the caller inspected (`seen`, from lockInstance).
 * Reclaimers take an exclusive marker first so a paused rename cannot move a lock another waiter
 * has already taken (and so acquisition and reclaim stay mutually exclusive).
 */
async function reclaimLock(lock, seen) {
    const marker = `${lock}.reclaim`;
    try {
        await fsp.mkdir(marker);
    } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
        if (error.code === 'EEXIST') {
            const stat = await fsp.stat(marker).catch(() => undefined);
            if (stat && Date.now() - stat.mtimeMs > RECLAIM_STALE_MS) await fsp.rm(marker, { recursive: true, force: true });
        }
        return false;
    }
    try {
        const current = await fsp.stat(lock).catch(() => undefined);
        if (!current || lockInstance(current) !== seen) return false;
        await fsp.rm(lock, { recursive: true, force: true });
        return true;
    } finally {
        await fsp.rm(marker, { recursive: true, force: true });
    }
}

/**
 * Run `action` while holding a lock directory, so that one process at a time works on what it guards.
 * A lock whose owner process is gone (same host), or that nobody managed to write an owner into for `graceMs`, is taken over.
 */
async function withDirectoryLock(lock, action, { timeoutMs = 60 * 60 * 1000, graceMs = 10_000, pollMs = 250, onWait, timeoutMessage } = {}) {
    const deadline = Date.now() + timeoutMs;
    const token = crypto.randomUUID();
    let announced = false;
    let unreadable;
    let mine;
    await fsp.mkdir(path.dirname(lock), { recursive: true });
    for (;;) {
        try {
            await fsp.mkdir(lock);
            mine = await fsp.stat(lock).catch(() => undefined);
            break;
        } catch (error) {
            if (error.code !== 'EEXIST' && error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
            // Windows may refuse mkdir briefly after another process deleted the directory.
            if (error.code !== 'EEXIST' && !(await fsp.stat(lock).catch(() => undefined))) {
                if (Date.now() > deadline) throw error;
                await sleep(pollMs);
                continue;
            }
        }
        const stat = await fsp.stat(lock).catch(() => undefined);
        if (!stat) continue;
        const seen = lockInstance(stat);
        const owner = await readLockOwner(lock);
        // The owner is not readable for a moment after the lock is created, and for good when its process died right then.
        if (owner) unreadable = undefined; else if (unreadable?.instance !== seen) unreadable = { instance: seen, since: Date.now() };
        const abandoned = owner ? owner.host === os.hostname() && !isAlive(owner.pid) : Date.now() - unreadable.since > graceMs;
        if (abandoned && await reclaimLock(lock, seen)) continue;
        if (Date.now() > deadline) throw new Error(timeoutMessage?.(owner) ?? `Timed out waiting for the lock ${lock}${owner ? ` held by pid ${owner.pid}` : ''}`);
        if (!announced) { onWait?.(owner); announced = true; }
        await sleep(pollMs);
    }
    try {
        // Written whole under a temporary name, so a waiter never reads half an owner.
        const ownerFile = path.join(lock, 'owner.json');
        await fsp.writeFile(`${ownerFile}.tmp`, JSON.stringify({ pid: process.pid, host: os.hostname(), since: Date.now(), token }));
        await fsp.rename(`${ownerFile}.tmp`, ownerFile);
        return await action();
    } finally {
        // Release only a lock that is still ours: it may have been taken over while this process was stalled.
        const owner = await readLockOwner(lock);
        const stat = owner ? undefined : await fsp.stat(lock).catch(() => undefined);
        if (owner ? owner.token === token : stat && mine && stat.dev === mine.dev && stat.ino === mine.ino) await fsp.rm(lock, { recursive: true, force: true });
    }
}

module.exports = {
    STATE_DIR, readEngineParts, partOf, resolvePartOrder, platformParts, hostKey, artifactKey,
    readManagedEngine, readInstalledPart, partIsInstalled, missingParts, readLocalConfig, engineStoreRoot, normalizeRegistry, engineRegistry, findManagedEngine,
    lockInstance, reclaimLock, withDirectoryLock,
};
