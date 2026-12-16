const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { runCommand } = require('./utils');

function verifyEntrypoints(directory, manifest) {
    const builder = manifest.contributes.builder;
    const pinkBuilder = manifest.contributes.pinkBuilder || {};
    const entries = {
        'builder.config': builder.config,
        'builder.hooks': builder.hooks,
        'pinkBuilder.customView': pinkBuilder.customView,
        'pinkBuilder.customExtensionHost': pinkBuilder.customExtensionHost,
    };
    if (!builder.config) throw new Error('Missing contributes.builder.config');
    for (const [name, entry] of Object.entries(entries)) {
        if (entry === undefined) continue;
        if (typeof entry !== 'string' || !entry.trim()) throw new Error(`Invalid ${name}`);
        try {
            const resolved = require.resolve(path.resolve(directory, entry));
            if (!fs.statSync(resolved).isFile()) throw new Error('Entrypoint is not a file');
        } catch (error) {
            throw new Error(`Missing platform entrypoint ${name}: ${entry}`, { cause: error });
        }
    }
}

async function buildPlatformPlugins({ root = path.resolve(__dirname, '..'), platforms = [], run = runCommand } = {}) {
    const platformsDir = path.join(root, 'packages', 'platforms');
    const plugins = fs.existsSync(platformsDir) ? fs.readdirSync(platformsDir).sort().flatMap(name => {
        const directory = path.join(platformsDir, name);
        const packageFile = path.join(directory, 'package.json');
        if (!fs.existsSync(packageFile)) return [];
        const manifest = JSON.parse(fs.readFileSync(packageFile, 'utf8').replace(/^\uFEFF/, ''));
        return manifest.contributes?.builder ? [{ name, directory, manifest }] : [];
    }) : [];

    for (const name of platforms) {
        if (!plugins.some(plugin => plugin.name === name)) throw new Error(`Platform plugin not found: ${name}`);
    }
    for (const { name, directory, manifest } of plugins) {
        if (platforms.length && !platforms.includes(name)) continue;
        try {
            if (fs.existsSync(path.join(directory, 'src'))) {
                if (typeof manifest.scripts?.build !== 'string' || !manifest.scripts.build.trim()) {
                    throw new Error('Source plugin must define an npm build script');
                }
                const install = ['package-lock.json', 'npm-shrinkwrap.json'].some(file => fs.existsSync(path.join(directory, file))) ? 'ci' : 'install';
                console.log(`[build-platform-plugins] ${name}: install build dependencies and build`);
                await run('npm', [install, '--include=dev', '--no-audit', '--no-fund'], { cwd: directory });
                await run('npm', ['run', 'build'], { cwd: directory });
            } else {
                console.log(`[build-platform-plugins] ${name}: validate prepared plugin`);
            }
            verifyEntrypoints(directory, manifest);
        } catch (error) {
            throw new Error(`Platform plugin ${name} failed: ${error.message}`, { cause: error });
        }
    }
}

if (require.main === module) {
    const { values } = parseArgs({ options: { platform: { type: 'string', multiple: true } } });
    buildPlatformPlugins({ platforms: values.platform })
        .catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { buildPlatformPlugins };
