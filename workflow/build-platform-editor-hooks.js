const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

// Source entries are compiled by tsc. Only the bundled editor entries need esbuild.
const base = path.join(__dirname, '../src/core/builder/platforms');
for (const name of fs.readdirSync(base).sort()) {
    const root = path.join(base, name);
    const file = path.join(root, 'package.json');
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const entry of manifest.contributes?.pinkBuildPlatforms || []) {
        if (!entry.editorHooks?.startsWith('./dist/view/')) continue;
        esbuild.buildSync({
            entryPoints: [path.join(root, entry.editorHooks.replace('./dist/view/', './src/view/').replace(/\.js$/, '.ts'))],
            outfile: path.join(root, entry.editorHooks),
            bundle: true,
            format: 'cjs',
            platform: 'node',
            target: 'node18',
            external: ['vscode', 'pink'],
        });
        console.log(`[build-platform-editor-hooks] ${name}`);
    }
}
