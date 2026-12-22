'use strict';

const childProcess = require('node:child_process');

// One process per registry gives CLI and Engine separate event loops and zlib pools.
// Only write inside the parent's staging directory. Publication and cleanup stay with the parent.
function packNpmRegistry(kind, options) {
    return new Promise((resolve, reject) => {
        const child = childProcess.fork(__filename, [kind], {
            execArgv: [], windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
            // A verified SDK plan contains a Map of parts and generated file Buffers.
            serialization: 'advanced',
        });
        let result, failure;
        child.once('message', message => { result = message; });
        child.once('error', error => { failure = error; });
        // A message alone is not enough: wait until the child has released its files.
        child.once('close', (code, signal) => {
            const cause = failure ?? result?.error;
            if (cause || code !== 0 || !result?.ok) {
                const reason = cause?.message ?? (signal || (code ? 'exit code ' + code : 'no result'));
                reject(new Error(`Failed to pack ${kind} npm registry: ${reason}`, { cause }));
            } else {
                resolve(result);
            }
        });
        function sent(error) {
            if (!error) return;
            failure = error;
            child.kill();
        }
        try {
            child.send(options, sent);
        } catch (error) {
            // Serialization can fail synchronously, leaving the child waiting for a job.
            sent(error);
        }
    });
}

async function build(kind, options) {
    if (kind === 'engine') {
        const { packEngineParts } = require('./pack-engine-parts');
        const { engineVersion } = await packEngineParts({ ...options, publishAny: true, standalone: true });
        return { engineVersion };
    }
    if (kind !== 'cli') throw new Error('Unknown npm registry: ' + kind);
    const { packCliComponents } = require('./pack-cli-components');
    const { packCliEntry } = require('./pack-cli-entry');
    const { registryUrls, ...source } = options;
    const components = await packCliComponents({ ...source, profile: 'pink', publishAny: true });
    const entry = await packCliEntry({ ...source, ...registryUrls });
    if (entry.revision !== components.revision) {
        throw new Error('The CLI npm entry and components were packed from different revisions');
    }
}

if (require.main === module) {
    const kind = process.argv[2];
    // Stop if the release process disappears while we are still writing staging files.
    const abort = () => process.exit(1);
    process.once('disconnect', abort);
    process.once('message', async options => {
        let reply;
        try {
            console.log(`[release:npm] Packing ${kind} registry (pid ${process.pid})`);
            reply = { ok: true, ...await build(kind, options) };
        } catch (error) {
            process.exitCode = 1;
            reply = { error };
        }
        process.removeListener('disconnect', abort);
        process.send(reply);
    });
}

module.exports = { packNpmRegistry };
