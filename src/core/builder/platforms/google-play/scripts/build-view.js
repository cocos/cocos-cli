const { rmSync } = require('node:fs');
const ps = require('path');
const esbuild = require('esbuild');

const watch = process.argv.includes('--watch');

const hostOptions = {
    entryPoints: [ps.join(__dirname, '../src/view/build-config-host.ts')],
    outfile: ps.join(__dirname, '../dist/view/build-config-host.js'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    external: ['vscode', 'sharp', 'pink'],
    logLevel: 'info',
};

(async function buildView() {
    try {
        // Incremental builds may still have the old browser bundle in the copied assets.
        rmSync(ps.join(__dirname, '../dist/view/build-config.js'), { force: true });
        if (watch) {
            const ctx = await esbuild.context(hostOptions);
            await ctx.rebuild();
            await ctx.watch();
            console.log('[google-play build-view] watching the editor hook for changes...');
        } else {
            console.time('Bundle Google Play Editor Hook');
            await esbuild.build(hostOptions);
            console.timeEnd('Bundle Google Play Editor Hook');
            process.exit(0);
        }
    } catch (error) {
        console.error(error);
        process.exit(1);
    }
}());
