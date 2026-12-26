'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { sdkComponentManagerPath } = require('./engine-selection.cjs');

const usage = 'node check-effect.cjs <cocos-cli-root> <engine-root> <file.effect> [project-chunks-dir]';

function registerChunks(compiler, root, builtin = false) {
    function visit(directory) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                visit(file);
            } else if (entry.isFile() && entry.name.endsWith('.chunk')) {
                const key = path.relative(root, file).split(path.sep).join('/').slice(0, -'.chunk'.length);
                const content = fs.readFileSync(file, 'utf8');
                if (builtin) compiler.addChunk(path.basename(file, '.chunk'), content);
                compiler.addChunk(key, content);
            }
        }
    }
    visit(root);
}

function resolveCompiler(cliRequire) {
    try {
        return cliRequire.resolve('./src/core/assets/effect-compiler');
    } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        return cliRequire.resolve('./dist/core/assets/effect-compiler');
    }
}

async function compileEffect(cli, engine, file, projectChunks) {
    const source = fs.readFileSync(file, 'utf8');
    const manager = sdkComponentManagerPath(cli);
    if (manager) await require(manager).ensurePack('asset-pipeline');
    const cliRequire = createRequire(path.join(cli, 'package.json'));
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-check-effect-'));
    try {
        globalThis.EditorExtends = cliRequire('./dist/core/engine/editor-extends');
        await cliRequire('cc/preload').default({
            engineRoot: engine,
            engineDev: path.join(engine, 'bin', '.cache', 'dev-cli'),
            writablePath: temp,
            requiredModules: ['cc/editor/offline-mappings'],
        });
        const compiler = cliRequire(resolveCompiler(cliRequire));
        compiler.options.throwOnError = true;
        compiler.options.throwOnWarning = true;
        compiler.options.skipParserTest = true;
        registerChunks(compiler, path.join(engine, 'editor', 'assets', 'chunks'), true);
        if (projectChunks) registerChunks(compiler, projectChunks);
        // The importer can resolve an include relative to the owning effect. Preserve its
        // spelling so "./chunks/vs" is distinct from a local CCProgram named "vs".
        compiler.options.chunkSearchFn = (names) => {
            for (const name of names) {
                const chunk = path.resolve(path.dirname(file), name + '.chunk');
                if (fs.statSync(chunk, { throwIfNoEntry: false })?.isFile()) {
                    return { name, content: fs.readFileSync(chunk, 'utf8') };
                }
            }
            return {};
        };

        const effect = compiler.buildEffect(path.basename(file, '.effect'), source);
        if (!effect?.shaders.length) throw new Error('Effect produced no shader programs.');
        return effect;
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

async function check(args) {
    if (args.length === 1 && args[0] === '--help') return console.log(usage);
    if (args.length < 3 || args.length > 4) throw new Error(usage);
    const [cli, engine, file, projectChunks] = args.map((arg) => path.resolve(arg));
    const effect = await compileEffect(cli, engine, file, projectChunks);
    const techniques = effect.techniques.map((technique) => ({
        name: technique.name,
        passes: technique.passes.map((pass) => ({
            program: pass.program,
            properties: Object.keys(pass.properties || {}),
        })),
    }));
    const programs = effect.shaders.map((shader) => ({
        name: shader.name,
        sources: Object.fromEntries(['glsl1', 'glsl3', 'glsl4']
            .filter((version) => shader[version])
            .map((version) => [version, Object.keys(shader[version])
                .filter((stage) => shader[version][stage]?.length > 0)])),
    }));
    console.log(JSON.stringify({ file, techniques, programs, dependencies: effect.dependencies }, null, 2));
}

if (require.main === module) {
    check(process.argv.slice(2)).catch((error) => {
        console.error(error.message || String(error));
        process.exitCode = 1;
    });
}
module.exports = { compileEffect };
