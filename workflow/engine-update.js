'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const semver = require('semver');
const { locateEngine } = require('./engine-path');
const { readManagedEngine, engineRegistry } = require('./engine-parts');

function engineUpdateMessage(current, available) {
    return `Engine ${current} is in use. The engine registry default is ${available}.`;
}

// The notice is optional. A slow registry must not hold up a report or keep a finished command alive.
const REGISTRY_TIMEOUT_MS = 3000;

async function readRegistryIndex(registry) {
    let index;
    if (/^https?:\/\//i.test(registry)) {
        const location = new URL('index.json', registry.endsWith('/') ? registry : `${registry}/`).href;
        const response = await fetch(location, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        index = await response.json();
    } else {
        const base = /^file:\/\//i.test(registry) ? fileURLToPath(registry) : path.resolve(registry);
        index = JSON.parse(await fs.promises.readFile(path.join(base, 'index.json'), 'utf8'));
    }
    if (index?.schemaVersion !== 1 || typeof index.default !== 'string' || !index.default.trim()
        || !index.engines || typeof index.engines !== 'object') {
        throw new Error(`Engine registry ${registry} has an invalid index.json`);
    }
    // The installer cannot download a default engine that the index does not list.
    const entry = Object.hasOwn(index.engines, index.default) ? index.engines[index.default] : undefined;
    if (!entry || typeof entry.index !== 'string' || !entry.index) {
        throw new Error(`Engine registry ${registry} does not list its default engine ${index.default}`);
    }
    return index;
}

/**
 * The installed default engine stays in use when the registry default moves ahead.
 * Returns that newer default when the current selection is an unpinned downloaded engine.
 * A registry that cannot be read does not fail the command that is only reporting the engine in use.
 */
async function newerDefaultEngine(root, { engine, projectRoot, projectConfig, explicitPath, defaultRegistry } = {}) {
    if (!engine?.version || engine.source !== 'default' || explicitPath) return null;
    let located;
    try { located = locateEngine(root, { projectRoot, projectConfig, explicitPath }); }
    catch { return null; }
    if (located.configured || (typeof projectConfig?.version === 'string' && projectConfig.version.trim())) return null;
    let managed;
    try { managed = readManagedEngine(engine.path); }
    catch { return null; }
    if (!managed) return null;
    let registry;
    try { registry = engineRegistry(root) ?? managed.registry ?? defaultRegistry; }
    catch { return null; }
    if (!registry) return null;
    try {
        const index = await readRegistryIndex(registry);
        if (!semver.valid(engine.version) || !semver.valid(index.default) || !semver.gt(index.default, engine.version)) return null;
        return { current: engine.version, available: index.default, registry };
    } catch {
        return null;
    }
}

module.exports = { newerDefaultEngine, engineUpdateMessage };
