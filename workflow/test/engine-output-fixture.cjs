const fs = require('node:fs');
const path = require('node:path');
const { platformArtifacts } = require('../build-simulator');

module.exports = function writeEngineOutputs(root, engineVersion) {
    function write(name, data) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, data);
    }
    write('bin/dev/cc-min/min.js', 'minified');
    write('bin/components.builtin.manifest.json', '{}');
    const simulator = platformArtifacts[process.platform];
    if (!simulator) return;
    write('native/external/CMakeLists.txt', 'project(fixture)');
    write('scripts/native-pack-tool/xcode/package.json', JSON.stringify({ name: 'xcode', version: '1.0.0' }));
    write('scripts/native-pack-tool/xcode/index.js', 'module.exports = {};');
    const identity = { formatVersion: 1, engineVersion, platform: process.platform, arch: process.arch };
    write('bin/native-preview/base.js', 'preview');
    write('bin/simulator/import-map.json', '{}');
    write('bin/simulator/system.bundle.js', 'system');
    write('bin/simulator/polyfills.bundle.js', 'polyfills');
    write('bin/simulator/simulator-artifact.json', JSON.stringify({ ...identity, kind: 'runtime' }));
    write('native/simulator/Release/' + simulator.entry, 'executable');
    if (process.platform === 'darwin') fs.chmodSync(path.join(root, 'native/simulator/Release', simulator.entry), 0o755);
    write('native/simulator/Release/simulator-artifact.json', JSON.stringify({ ...identity, kind: 'native' }));
};
