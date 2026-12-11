const fs = require('node:fs');
const path = require('node:path');
const { buildNls } = require('../src/core/builder/platforms/native-common/build-nls');

if (require.main === module) {
    const base = path.join(__dirname, '../src/core/builder/platforms');
    for (const name of fs.readdirSync(base).sort()) {
        const root = path.join(base, name);
        if (fs.existsSync(path.join(root, 'package.json'))) buildNls(root);
    }
}

module.exports = { buildNls };
