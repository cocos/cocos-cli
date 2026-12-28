#!/usr/bin/env node
const path = require('node:path');
const { resolveEngineDir } = require('./build-simulator');
const { simulatorRuntimeReady } = require('./simulator-artifact');

function engineDirFromArgs(argv = process.argv.slice(2)) {
    const index = argv.indexOf('--engine-path');
    if (index !== -1 && argv[index + 1]) return path.resolve(argv[index + 1]);
    return resolveEngineDir();
}

if (require.main === module) {
    if (!simulatorRuntimeReady(engineDirFromArgs())) {
        console.error('Cached simulator runtime artifacts are incomplete.');
        process.exitCode = 1;
    }
}

module.exports = { simulatorRuntimeReady };
