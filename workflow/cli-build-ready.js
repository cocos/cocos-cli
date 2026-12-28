#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const required = [
    'dist/cli.js',
    'dist/index.js',
    'dist/entry/cli.js',
    'dist/entry/commands.json',
    'dist/cocos.config.schema.json',
    'dist/scene-runtime/manifest.json',
    'packages/asset-db/dist/index.js',
    'src/core/builder/platforms/web-mobile/dist/view/build-config.js',
];

function cliBuildReady(base = root) {
    return required.every(file => fs.existsSync(path.join(base, file)) && fs.statSync(path.join(base, file)).size > 0);
}

if (require.main === module) {
    if (!cliBuildReady()) {
        console.error('Cached CLI build outputs are incomplete.');
        process.exitCode = 1;
    }
}

module.exports = { cliBuildReady };
