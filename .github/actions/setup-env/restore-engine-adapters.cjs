'use strict';

const path = require('node:path');
const { checkEngineCompatibility } = require('../../../workflow/engine-compatibility');

async function restoreEngineAdapters(root) {
    // QuickCompiler normally copies both adapters from this installation into bin/.editor.
    // They are outside the cached dev-cli tree and must match the current engine.
    const engine = path.join(root, 'packages/engine');
    const { EngineCompiler } = require(path.join(root, 'packages/engine-compiler/dist/core/compiler.js'));
    await EngineCompiler.create(engine).updateAdapter();
    const { version } = require(path.join(engine, 'package.json'));
    checkEngineCompatibility({ path: engine, version }, root, 'web');
}

if (require.main === module) {
    restoreEngineAdapters(process.cwd()).catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { restoreEngineAdapters };
