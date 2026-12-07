const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const UpdateRepo = require('./update-repo');
const { resolveEnginePath } = require('./engine-path');
const { installEngine } = require('./install-engine');
const { setupDev } = require('./setup-dev');

async function init({ root = path.resolve(__dirname, '..'), checkout = 'hard', protocol, minimalTools = false, run, exec } = {}) {
    const updater = new UpdateRepo({ rootDir: root, update: true, checkout, protocol, exec });
    root = updater.rootDir;
    const enginePath = resolveEnginePath(root);
    const setupOptions = { root, minimalTools, run };
    if (!fs.existsSync(path.join(root, 'repo.json')) || fs.existsSync(path.join(enginePath, 'engine-sdk.json'))) {
        console.log(`Reusing the prepared engine at ${enginePath}.`);
        return setupDev({ ...setupOptions, compileEngine: false });
    }

    const entries = updater.readRepoConfig();
    const engine = entries.find(entry => entry.name === 'engine');
    if (engine && path.relative(engine.target, enginePath) !== '') {
        console.log(`Reusing the custom engine at ${enginePath}. Update its source separately.`);
        return setupDev({ ...setupOptions, compileEngine: false });
    }

    const synchronized = await updater.run({ entries });
    const compileEngine = synchronized.has('engine');
    if (compileEngine) await installEngine({ root, run });
    await setupDev({ ...setupOptions, compileEngine, force: compileEngine });
}

if (require.main === module) {
    (async () => {
        const { values } = parseArgs({ options: { checkout: { type: 'string' }, protocol: { type: 'string' } } });
        await init({ ...values, minimalTools: process.env.MINIMAL_DOWNLOAD_TOOLS === 'true' });
    })().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { init };
