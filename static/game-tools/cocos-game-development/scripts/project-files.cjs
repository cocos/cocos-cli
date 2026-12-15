'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');

// Keep the gate, managed replay and its disposable build copy on the same set of project inputs.
const projectFiles = [
    'assets', 'settings', 'build-templates', 'package.json', 'tsconfig.json', 'profiles', 'extensions',
    'preview-template', 'project.json', 'cocos.config.json', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'node_modules/.package-lock.json',
];

function fileHash(file, chunk = Buffer.allocUnsafe(1024 * 1024)) {
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
        for (let bytes; (bytes = fs.readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, bytes));
    } finally { fs.closeSync(fd); }
    return hash.digest();
}

module.exports = { projectFiles, fileHash };
