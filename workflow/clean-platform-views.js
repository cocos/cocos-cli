const fs = require('node:fs');
const path = require('node:path');

// These legacy bundles are no longer declared by the built-in platform manifests.
function cleanPlatformViews(root = path.resolve(__dirname, '..')) {
    const platforms = ['android', 'google-play', 'harmonyos-next'];
    const files = ['build-config', 'build-config-host'].flatMap(name =>
        ['.js', '.js.map', '.d.ts', '.d.ts.map'].map(extension => name + extension));
    for (const platform of platforms) {
        for (const relative of [
            `src/core/builder/platforms/${platform}/dist/view`,
            `dist/core/builder/platforms/${platform}/dist/view`,
            `dist/core/builder/platforms/${platform}/src/view`,
        ]) {
            const directory = path.resolve(root, relative);
            for (const file of files) {
                fs.rmSync(path.join(directory, file), { force: true });
            }
        }
    }
}

if (require.main === module) cleanPlatformViews();
module.exports = { cleanPlatformViews };
