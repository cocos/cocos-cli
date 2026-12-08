const fs = require('node:fs');
const path = require('node:path');
const utils = require('./utils');
const { resolveEnginePath } = require('./engine-path');

async function ensureNativeExternal(engine, run) {
    const target = path.join(engine, 'native', 'external');
    const declarations = path.join(target, 'emscripten', 'external-wasm.d.ts');
    if (fs.existsSync(declarations)) return;
    if (fs.existsSync(target) && fs.readdirSync(target).length) {
        throw new Error(`Incomplete native external dependencies at ${target}. Restore the matching dependencies before installing.`);
    }

    const config = path.join(engine, 'native', 'external-config.json');
    if (!fs.existsSync(config)) throw new Error(`Native external dependencies are missing at ${target} and ${config} is missing.`);
    const source = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^\uFEFF/, '')).from;
    if (source?.type !== 'github' || typeof source.owner !== 'string' || !/^[\w-]+$/.test(source.owner)
        || typeof source.name !== 'string' || !/^[\w][\w.-]*$/.test(source.name)
        || typeof source.checkout !== 'string' || !source.checkout.trim() || source.checkout.startsWith('-')) {
        throw new Error(`Cannot download native external dependencies from ${config}. Populate ${target} before installing.`);
    }

    const repository = `https://github.com/${source.owner}/${source.name}.git`;
    await run('git', ['clone', '--depth', '1', '--branch', source.checkout, '--', repository, target], {
        cwd: engine, shell: false, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (!fs.existsSync(declarations)) throw new Error(`The downloaded native external dependencies are missing ${declarations}.`);
}

async function installEngine({ root = path.resolve(__dirname, '..'), enginePath, prepareNativeExternal = false, run = utils.runCommand } = {}) {
    const engine = resolveEnginePath(root, enginePath);
    if (!fs.existsSync(path.join(engine, 'package.json'))) throw new Error(`Engine source not found: ${engine}. Configure enginePath or run npm run fetch:engine explicitly.`);
    if (fs.existsSync(path.join(engine, 'engine-sdk.json'))) throw new Error('This is a prepared Engine SDK; use npm run setup:cli without reinstalling its dependencies.');
    if (prepareNativeExternal) await ensureNativeExternal(engine, run);
    // Engine lifecycle scripts build declarations and adapters and need its dev dependencies.
    await run('npm', ['install', '--include=dev'], { cwd: engine });
}
if (require.main === module) installEngine().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { installEngine };
