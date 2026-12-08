const fse = require('fs-extra');
const path = require('path');
const utils = require('./utils');
const { parseArgs } = require('node:util');
const { resolveEnginePath } = require('./engine-path');

(async () => {
    utils.logTitle('Compiler engine');

    const { values } = parseArgs({ options: { force: { type: 'boolean' }, 'engine-path': { type: 'string' } } });
    const engine = resolveEnginePath(path.join(__dirname, '..'), values['engine-path']);
    if (!fse.existsSync(path.join(engine, 'package.json'))) throw new Error(`Engine source not found: ${engine}`);

    if (utils.hasDevelopmentEnvironment()) {
        const versionFile = path.join(engine, 'bin', '.cache', 'dev-cli', 'VERSION');
        if (!values.force && fse.existsSync(versionFile) && fse.readFileSync(versionFile, 'utf8').trim() === '4') {
            console.log('[Skip] compiler engine');
            return;
        }

        const sourceDir = path.join(__dirname, '../packages/engine-compiler');
        fse.removeSync(path.join(sourceDir, 'dist'));
        utils.runTscCommand(sourceDir);
        console.log('tsc', sourceDir);
    } else if (fse.existsSync(path.join(engine, 'engine-sdk.json'))) {
        throw new Error(`This is a prepared Engine SDK. Choose an engine source directory to compile: ${engine}`);
    }

    const { compileEngine } = require('../packages/engine-compiler/dist/index');
    await compileEngine(engine);
    await compileEngine(engine, true);
})().catch(error => { console.error(error); process.exitCode = 1; });
