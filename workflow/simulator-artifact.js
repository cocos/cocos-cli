const fs = require('fs-extra');
const path = require('path');

const { readGitCommit, hasGitChanges } = require('./utils');

function simulatorSourceCommit(engineDir) {
    const commitId = readGitCommit(engineDir);
    return commitId && !hasGitChanges(engineDir) ? commitId : undefined;
}

async function beginSimulatorBuild(directory, engineDir) {
    // A failed or interrupted rebuild must not certify partial output with an old marker.
    await fs.rm(path.join(directory, 'simulator-artifact.json'), { force: true });
    return simulatorSourceCommit(engineDir);
}

async function writeArtifactManifest(directory, engineDir, kind, initialCommit) {
    const engine = await fs.readJSON(path.join(engineDir, 'package.json'));
    await fs.outputJSON(path.join(directory, 'simulator-artifact.json'), {
        formatVersion: 1, kind, engineVersion: engine.version,
        ...(initialCommit && initialCommit === simulatorSourceCommit(engineDir) ? { commitId: initialCommit } : {}),
        platform: process.platform, arch: process.arch, builtAt: new Date().toISOString(),
    }, { spaces: 2 });
}

function simulatorRuntimeReady(engineDir) {
    const staticDir = path.join(engineDir, 'bin', 'simulator');
    const previewDir = path.join(engineDir, 'bin', 'native-preview');
    const required = [
        path.join(staticDir, 'simulator-artifact.json'),
        path.join(staticDir, 'import-map.json'),
        path.join(staticDir, 'system.bundle.js'),
        path.join(staticDir, 'polyfills.bundle.js'),
        previewDir,
    ];
    if (!required.every(file => fs.existsSync(file))) return false;
    let manifest;
    try { manifest = fs.readJSONSync(path.join(staticDir, 'simulator-artifact.json')); } catch { return false; }
    if (manifest.kind !== 'runtime' || manifest.platform !== process.platform || manifest.arch !== process.arch) return false;
    let engine;
    try { engine = fs.readJSONSync(path.join(engineDir, 'package.json')); } catch { return false; }
    if (manifest.engineVersion !== engine.version) return false;
    const commitId = simulatorSourceCommit(engineDir);
    if (commitId && manifest.commitId !== commitId) return false;
    try {
        return fs.readdirSync(previewDir).some(name => name.endsWith('.js'));
    } catch {
        return false;
    }
}

module.exports = { beginSimulatorBuild, simulatorSourceCommit, writeArtifactManifest, simulatorRuntimeReady };
