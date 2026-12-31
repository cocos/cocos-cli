'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { sceneName } = require('./playtest-plan.cjs');
const { batches } = require('./playtest-budget.cjs');
const sha = value => createHash('sha256').update(value).digest('hex');

function buildEnvironment(node, sdk) {
    const env = { ...process.env };
    // The per-run scratch paths are assigned after the cache lookup.
    for (const key of Object.keys(env)) {
        if (['TMPDIR', 'TMP', 'TEMP'].includes(process.platform === 'win32' ? key.toUpperCase() : key)) delete env[key];
    }
    const pathVariable = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    // Both the CLI and Stop launch this Node. Normalize the environment passed
    // to the build itself, preserving the first occurrence of every search path.
    const search = [path.dirname(node), path.join(sdk, 'node_modules/.bin'), ...(env[pathVariable]?.split(path.delimiter) ?? [])];
    env[pathVariable] = [...new Set(search)].join(path.delimiter);
    if (process.platform !== 'win32') {
        // The build starts a Node process directly, independent of the shell
        // that dispatched the author command or the Stop event.
        env._ = node;
        delete env.SHLVL;
    }
    return env;
}

function toolKey({ engineKey, node, playwright, chrome }) {
    return sha(JSON.stringify([engineKey, node, playwright, chrome]));
}

// Compare the same inputs before assigning a Goal to a project host. Keep
// the original receipt encoding and never put environment values in the queue.
function executionInputs(tools, env = buildEnvironment(tools.node, tools.sdk)) {
    return [toolKey(tools), Object.keys(env).sort().map(key => [key, env[key]])];
}

function executionKey(tools) {
    return sha(JSON.stringify(executionInputs(tools)));
}

// The client and Goal must agree on every input, including the actual build
// environment. Only its digest leaves the process. Capture it before assigning
// scratch paths and apply the final SDK snapshot after a cold build.
function receiptKeyFor({ source, planDigest, pin, tools, env }) {
    const context = sha(JSON.stringify([source, planDigest, pin, ...executionInputs(tools, env)]));
    return inputs => inputs?.reusable ? sha(context + inputs.digest) : undefined;
}

function matchesLaunchScenes(plan, report, uuid) {
    const launches = report.launchScenes;
    if (!uuid || report.scene !== plan.scene || !Array.isArray(launches)) return false;
    let count = 0;
    for (const { pageCount } of batches(plan)) count += pageCount;
    const name = sceneName(plan.scene);
    return count > 0 && launches.length === count && launches.every(scene => scene?.uuid === uuid && scene.name === name);
}

module.exports = { buildEnvironment, executionKey, receiptKeyFor, toolKey, matchesLaunchScenes };
