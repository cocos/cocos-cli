'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { packCliComponents } = require('./pack-cli-components');
const { packCliEntry } = require('./pack-cli-entry');
const { publishArchive, zipArchive } = require('./utils');

async function packReleaseCliComponents(releases) {
    const source = releases.nodejs?.zipFile ? releases.nodejs : releases.electron;
    if (!source?.zipFile) return;

    const output = path.dirname(source.releaseDir);
    const archive = path.join(output, path.basename(source.releaseDir) + '-npm-components.zip');
    const staging = await fs.mkdtemp(path.join(output, '.cli-components-'));
    try {
        const registry = path.join(staging, 'registry');
        const options = { source: source.releaseDir, output: registry };
        // Each release ZIP includes portable components and the variants for its own build host.
        const components = await packCliComponents({ ...options, profile: 'pink', publishAny: true });
        const entry = await packCliEntry(options);
        if (entry.revision !== components.revision) {
            throw new Error('The CLI npm entry and components were packed from different revisions');
        }

        const stagedZip = path.join(staging, path.basename(archive));
        // The component .tgz files are already compressed.
        await zipArchive(registry, stagedZip, { includeRoot: false, compressionLevel: 0 });
        await publishArchive(stagedZip, archive);
    } finally {
        await fs.rm(staging, { recursive: true, force: true });
    }
    return archive;
}

module.exports = { packReleaseCliComponents };
