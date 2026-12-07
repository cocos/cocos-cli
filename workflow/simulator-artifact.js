const fs = require('fs-extra');
const path = require('path');

const { readGitCommit, hasGitChanges } = require('./utils');

function simulatorSourceCommit(engineDir) {
    const commitId = readGitCommit(engineDir);
    return commitId && !hasGitChanges(engineDir) ? commitId : undefined;
}

async function writeArtifactManifest(directory, engineDir, kind, initialCommit) {
    const engine = await fs.readJSON(path.join(engineDir, 'package.json'));
    await fs.outputJSON(path.join(directory, 'simulator-artifact.json'), {
        formatVersion: 1, kind, engineVersion: engine.version,
        ...(initialCommit && initialCommit === simulatorSourceCommit(engineDir) ? { commitId: initialCommit } : {}),
        platform: process.platform, arch: process.arch, builtAt: new Date().toISOString(),
    }, { spaces: 2 });
}
module.exports = { simulatorSourceCommit, writeArtifactManifest };
