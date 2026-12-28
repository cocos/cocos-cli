#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const required = [
    'node_modules/jest/package.json',
    'node_modules/ts-jest/package.json',
    'node_modules/typescript/package.json',
    'node_modules/tsx/package.json',
    'packages/asset-db/node_modules/fs-extra/package.json',
    'packages/asset-db/node_modules/universalify/package.json',
];

function cliDepsReady(base = root) {
    return required.every(file => fs.existsSync(path.join(base, file)));
}

if (require.main === module) {
    if (!cliDepsReady()) {
        console.error('Cached CLI dependencies are incomplete.');
        process.exitCode = 1;
    }
}

module.exports = { cliDepsReady };
