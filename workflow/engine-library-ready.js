#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

function engineLibraryReady(base = root) {
    const library = path.join(base, 'packages/engine/editor/library');
    const required = ['.internal-info.json', '.internal-data.json', '.internal-dependency.json'];
    if (!required.every(file => {
        const target = path.join(library, file);
        return fs.existsSync(target) && fs.statSync(target).size > 0;
    })) return false;
    try {
        return fs.readdirSync(library).some(name => /^[0-9a-f]{2}$/i.test(name));
    } catch {
        return false;
    }
}

if (require.main === module) {
    if (!engineLibraryReady()) {
        console.error('Cached engine library is missing or incomplete.');
        process.exitCode = 1;
    }
}

module.exports = { engineLibraryReady };
