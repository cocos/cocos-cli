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
const { threadId } = require('node:worker_threads');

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

/**
 * How engine-parts.json cuts the engine. A version in a registry records it, and so does an engine installed from one:
 * archives cut one way do not hold the files another cut expects of them. Read from the parsed file, so line endings and spacing do not change it.
 */
const catalogDigest = catalog => `sha256:${crypto.createHash('sha256').update(JSON.stringify({ base: catalog.base, parts: catalog.parts })).digest('hex')}`;

const hostKey = () => `${process.platform}-${process.arch}`;
/** Which artifact of a part fits this machine: parts with machine-specific files have one per OS and CPU. */
const artifactKey = (catalog, name) => catalog.parts[name].host ? hostKey() : 'any';

/** Set only for directories cocos-cli assembled from parts. Any other engine directory is taken as complete. */
function readManagedEngine(enginePath) {
    const file = path.join(enginePath, STATE_DIR, 'engine.json');
    if (!fs.existsSync(file)) return undefined;
    const state = readJson(file);
    const validIdentity = state?.standalone === true ? state.revision === undefined : typeof state?.revision === 'string' && state.revision;
    if (state?.schemaVersion !== 1 || typeof state.engineVersion !== 'string' || !validIdentity) throw new Error(`Invalid engine state: ${file}`);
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
    if (env.COCOS_ENGINE_STORE) return path.resolve(env.COCOS_ENGINE_STORE);
    switch (os.platform()) {
        case 'darwin':
            return path.join(os.homedir(), 'Library', 'Application Support', 'cocos-default', 'engines');
        case 'win32': {
            const roaming = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
            return path.resolve(roaming, 'cocos-default', 'engines');
        }
        default:
            return path.join(os.homedir(), '.cocos', 'engines');
    }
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
function findManagedEngine(root, { version, env = process.env, store = engineStoreRoot(env) } = {}) {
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

/*
 * The directory lock.
 *
 * A held lock is the directory `lock` with one file in it, named after a token only its owner has. Each step that
 * changes who holds the lock is a single file system operation that names exactly what it means to change:
 *
 *  - Taking the lock renames a directory prepared next to it, with the owner file already inside, to `lock`.
 *    A held lock is never empty, and a directory cannot be renamed over a non-empty one, so this fails while somebody holds it.
 *  - Giving the lock up, or taking over an abandoned one, deletes the owner file by its name, then the directory with rmdir,
 *    which removes a directory only when it is empty.
 *
 * So a process that looked at the lock and was then stalled for any length of time cannot remove a lock taken since:
 * that lock holds a file with another name, and the stalled process deletes nothing but the name it saw.
 */

/** What refuses a rename over an existing lock: ENOTEMPTY and EEXIST on POSIX, EPERM, EACCES and EBUSY on Windows. */
const LOCK_TAKEN = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
/** What Windows answers when a directory that is being deleted is listed, or a file somebody else is deleting is deleted: it is gone a moment later. */
const LOCK_LEAVING = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** How long an owner file may refuse to be deleted before that is an error. */
const OWNER_FILE_LEAVING_MS = 2000;
/** How long the lock may stay out of reach while none is there (Windows, around the deletion of a directory) before it is an error. */
const REFUSED_WITHOUT_LOCK_MS = 10_000;

/**
 * The locks this thread holds right now, by token. Shared through globalThis by every copy of this file loaded into the process.
 * An owner file that names this process and thread but none of these tokens was left by an earlier process with the same number:
 * a container that is started again gives its first process the same pid every time.
 */
const heldLocks = globalThis[Symbol.for('cocos-cli.engine-parts.held-locks')] ??= new Set();

/** The owner's process has ended. Only a process on this machine can be checked. */
function ownerIsGone(owner) {
    if (owner.host !== os.hostname()) return false;
    if (!isAlive(owner.pid)) return true;
    return owner.pid === process.pid && owner.thread === threadId && !heldLocks.has(owner.token);
}

function lockOwner(token) {
    return JSON.stringify({ pid: process.pid, thread: threadId, host: os.hostname(), since: Date.now(), token });
}

function removeEmptyLockSync(lock) {
    try { fs.rmdirSync(lock); } catch (error) {
        if (error.code !== 'ENOENT' && !LOCK_TAKEN.has(error.code)) throw error;
    }
}

function recoverDirectoryLockSync(lock) {
    try {
        const names = fs.readdirSync(lock);
        if (names.length === 1 && names[0].endsWith('.json')) {
            const file = path.join(lock, names[0]);
            const owner = readJson(file);
            if (!Number.isInteger(owner?.pid) || names[0] !== `${owner.token}.json` || !ownerIsGone(owner)) return;
            fs.unlinkSync(file);
        }
        removeEmptyLockSync(lock);
    } catch (error) {
        // Another waiter may have removed the old owner or taken the lock.
        if (error.code !== 'ENOENT' && !LOCK_LEAVING.has(error.code)) throw error;
    }
}

// Editor configuration writes are synchronous. A timer cannot renew their lease,
// so use the same owner files as withDirectoryLock, even during a long pause.
function withDirectoryLockSync(lock, action) {
    const token = crypto.randomUUID();
    const name = `${token}.json`;
    const candidate = `${lock}.${token}`;
    const deadline = Date.now() + 5000;
    let waitBuffer;
    let acquired = false;
    fs.mkdirSync(candidate);
    heldLocks.add(token);
    try {
        fs.writeFileSync(path.join(candidate, name), lockOwner(token));
        while (!acquired) {
            try {
                fs.renameSync(candidate, lock);
                acquired = true;
            } catch (error) {
                if (!LOCK_TAKEN.has(error.code)) throw error;
                if (Date.now() >= deadline) {
                    throw Object.assign(new Error(`Configuration locked: ${lock}`, { cause: error }), { code: 'ELOCKED' });
                }
                recoverDirectoryLockSync(lock);
                waitBuffer ??= new Int32Array(new SharedArrayBuffer(4));
                Atomics.wait(waitBuffer, 0, 0, 10);
            }
        }
        return action();
    } finally {
        heldLocks.delete(token);
        if (acquired) {
            fs.rmSync(path.join(lock, name), { force: true, recursive: true, maxRetries: 5, retryDelay: 20 });
            removeEmptyLockSync(lock);
        } else {
            fs.rmSync(candidate, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    }
}

const removeCandidate = candidate => fsp.rm(candidate, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });

/**
 * Put this process's lock in place. Returns true, or the error that refused it because the name is taken.
 * By default the lock is prepared under a name of its own: a directory that could not be removed after a refused attempt
 * (it goes to `leftovers`) is not in the way of the next one.
 */
async function takeLock(lock, token, leftovers, preserveEmpty) {
    // A legacy publisher holds an empty directory. Only mkdir is exclusive in that case:
    // POSIX rename can replace an empty directory, even if we just checked for it.
    const candidate = preserveEmpty ? lock : `${lock}.${crypto.randomUUID()}`;
    try {
        await fsp.mkdir(candidate);
    } catch (error) {
        if (preserveEmpty && LOCK_TAKEN.has(error.code)) return error;
        throw error;
    }
    try {
        await fsp.writeFile(path.join(candidate, `${token}.json`), lockOwner(token));
        if (!preserveEmpty) await fsp.rename(candidate, lock);
        return true;
    } catch (error) {
        if (preserveEmpty) {
            await fsp.unlink(path.join(lock, `${token}.json`)).catch(() => undefined);
            await fsp.rmdir(lock).catch(() => undefined);
            throw error;
        }
        await removeCandidate(candidate).catch(() => leftovers.push(candidate));
        if (!LOCK_TAKEN.has(error.code)) throw error;
        return error;
    }
}

/**
 * The files in the lock directory, each with the owner it names: `{ pid, host, since, token, file }`.
 * `owner` is undefined for a file that is empty, cut short or not an owner. Undefined when there is no lock directory.
 */
async function readLockOwners(lock) {
    let names;
    try { names = await fsp.readdir(lock); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    const entries = [];
    for (const name of names) {
        const file = path.join(lock, name);
        let owner;
        try {
            const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
            if (Number.isInteger(parsed?.pid) && typeof parsed.host === 'string') owner = { ...parsed, file };
        } catch (error) {
            if (error.code === 'ENOENT') continue; // released while we were reading
        }
        entries.push({ name, owner });
    }
    return entries;
}

/** rmdir removes only an empty directory, so a lock somebody has taken in the meantime stays. */
async function removeEmptyLock(lock) {
    for (let attempt = 0; attempt < 5; attempt++) {
        try { await fsp.rmdir(lock); return; } catch (error) {
            if (error.code === 'ENOENT') return;
            const names = await fsp.readdir(lock).catch(() => undefined);
            if (!names || names.length) return;
            await sleep(20); // Windows keeps a directory for a moment after the last file in it was deleted
        }
    }
}

/**
 * Delete one owner file of a lock. When several waiters take over an abandoned lock at once, on Windows the file stays for
 * a moment after the first of them deleted it (other waiters still have it open to read it), and until it is gone every
 * operation on it fails with EPERM, EACCES or EBUSY. The maxRetries of fs.rm do not cover the lstat it starts with, so the
 * retry is here. A file that still answers like that after OWNER_FILE_LEAVING_MS is reported as the error it is.
 */
async function removeOwnerFile(file) {
    const deadline = Date.now() + OWNER_FILE_LEAVING_MS;
    for (;;) {
        try { await fsp.rm(file, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); return; } catch (error) {
            if (!LOCK_LEAVING.has(error.code) || Date.now() > deadline) throw error;
            await sleep(20);
        }
    }
}

/** End the hold of exactly the owners named: delete their files, then the directory if that left it empty. */
async function dropLockOwners(lock, names) {
    for (const name of names) await removeOwnerFile(path.join(lock, name));
    await removeEmptyLock(lock);
}

// When an empty directory may belong to a legacy publisher, only the process that
// removed the unique owner file can remove that directory. Never retry a lost race.
async function dropExclusiveOwner(lock, name) {
    try {
        await fsp.unlink(path.join(lock, name));
    } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    await fsp.rmdir(lock);
}

/**
 * What to delete by hand when a lock is not taken over although its owner may be gone: the owner started on another machine,
 * whose processes cannot be checked from here, or its process number is in use on this one, possibly by another program by now.
 */
function lockRecoveryHint(owner) {
    if (!owner) return '';
    if (owner.host !== os.hostname()) return ` It was started on ${owner.host}, which cannot be checked from this machine. If it is no longer running, delete ${owner.file} and try again.`;
    return ` Process ${owner.pid} is running on this machine. If it is not the one that took the lock (a process number is used again after a restart), delete ${owner.file} and try again.`;
}

/**
 * Run `action` while holding a lock directory, so that one process at a time works on what it guards.
 * A lock is taken over when its owner's process is gone (same machine), or when what is in it has not been a readable owner for `graceMs`.
 * A lock held from another machine is never taken over: nothing here can tell a publisher that died from one that is slow.
 * Nor is one whose process number belongs to another running program by now; the timeout message names the file to delete for both.
 */
async function withDirectoryLock(lock, action, options) {
    const token = crypto.randomUUID();
    const leftovers = [];
    heldLocks.add(token);
    try {
        return await runLocked(lock, token, leftovers, action, options);
    } finally {
        heldLocks.delete(token);
        for (const candidate of leftovers) await removeCandidate(candidate).catch(() => undefined);
    }
}

async function runLocked(lock, token, leftovers, action, {
    timeoutMs = 60 * 60 * 1000, graceMs = 10_000, pollMs = 250, onWait, timeoutMessage, preserveEmpty = false,
} = {}) {
    const deadline = Date.now() + timeoutMs;
    const unreadableSince = new Map();
    let announced = false;
    let refusedSince;
    await fsp.mkdir(path.dirname(lock), { recursive: true });
    for (;;) {
        const refused = await takeLock(lock, token, leftovers, preserveEmpty);
        if (refused === true) break;
        let entries;
        let unlisted;
        try { entries = await readLockOwners(lock); } catch (error) {
            if (!LOCK_LEAVING.has(error.code)) throw error;
            unlisted = error;
        }
        const owner = entries?.find(entry => entry.owner)?.owner;
        const expired = () => Date.now() > deadline;
        const timeout = () => new Error(timeoutMessage?.(owner) ?? `Timed out waiting for the lock ${lock}${owner ? ` held by pid ${owner.pid}` : ''}.${lockRecoveryHint(owner)}`);
        if (!entries) {
            // No lock is there, or it is on its way out: its holder left just now. Anything else keeps failing, and is reported.
            refusedSince ??= Date.now();
            if (expired() || Date.now() - refusedSince > REFUSED_WITHOUT_LOCK_MS) throw unlisted ?? refused;
            await sleep(Math.min(pollMs, 20));
            continue;
        }
        refusedSince = undefined;
        if (!entries.length) {
            // Older publishers can hold an empty directory for the entire release.
            if (!preserveEmpty) await removeEmptyLock(lock);
            if (expired()) throw timeout();
            await sleep(Math.min(pollMs, 20));
            continue;
        }
        const now = Date.now();
        for (const name of [...unreadableSince.keys()]) if (!entries.some(entry => entry.name === name)) unreadableSince.delete(name);
        const abandoned = entries.every(entry => {
            // A file that reads as an owner now was not unreadable all along: the grace period is for a file that stays unreadable.
            // Otherwise two chance failures far apart (another program had the file open for a moment) count as one long one,
            // and the lock of a live owner is removed.
            if (entry.owner) { unreadableSince.delete(entry.name); return ownerIsGone(entry.owner); }
            if (!unreadableSince.has(entry.name)) unreadableSince.set(entry.name, now);
            return now - unreadableSince.get(entry.name) > graceMs;
        });
        if (abandoned) {
            if (preserveEmpty) {
                if (entries.length !== 1) throw timeout();
                await dropExclusiveOwner(lock, entries[0].name);
            } else {
                await dropLockOwners(lock, entries.map(entry => entry.name));
            }
            continue;
        }
        if (expired()) throw timeout();
        if (!announced) { onWait?.(owner); announced = true; }
        await sleep(pollMs);
    }
    // Only this process's own file: a lock that was taken over while this process was stalled belongs to somebody else now.
    const release = () => preserveEmpty ? dropExclusiveOwner(lock, `${token}.json`) : dropLockOwners(lock, [`${token}.json`]);
    let result;
    try {
        result = await action();
    } catch (error) {
        await release().catch(() => undefined);
        throw error;
    }
    // What was asked for is done. A lock that would not go away is reported; it does not turn finished work into a failure.
    await release().catch(error => console.error(`Could not release the lock ${lock}: ${error.message}. It ends with this process; delete ${path.join(lock, `${token}.json`)} if others keep waiting for it.`));
    return result;
}

module.exports = {
    STATE_DIR, readEngineParts, catalogDigest, partOf, resolvePartOrder, platformParts, hostKey, artifactKey,
    readManagedEngine, readInstalledPart, partIsInstalled, missingParts, readLocalConfig, engineStoreRoot, normalizeRegistry, engineRegistry, findManagedEngine,
    readLockOwners, dropLockOwners, lockRecoveryHint, withDirectoryLock, withDirectoryLockSync,
};
