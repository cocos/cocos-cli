'use strict';

const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { packCliComponents } = require('./pack-cli-components');
const { packCliEntry } = require('./pack-cli-entry');
const { installPlatformDependencies } = require('./release-files');
const { findNativeBinaries, signBinaryFile } = require('./release-macos-sign.cjs');
const platformNpm = require('./release-platform-npm.cjs');
const platformProtection = require('./republish-platform-npm.cjs');
const { downloadRoot } = require('./sdk-archive-url');
const { publishArchive, zipArchive } = require('./utils');

function cliNpmReleaseId(env = process.env) {
    const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
    if (!runId && !attempt && env.GITHUB_ACTIONS !== 'true') return 'cli-local-' + randomUUID();
    const number = /^[1-9]\d{0,19}$/;
    if (!number.test(runId) || !number.test(attempt)) throw new Error('Expected GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT for the npm platform release');
    return 'cli-' + runId + '-' + attempt;
}

async function stageNpmPlatforms(root, staging) {
    const repository = process.env.COCOS_PLATFORM_PROTECTION_REPO?.trim();
    if (!repository) throw new Error('Set COCOS_PLATFORM_PROTECTION_REPO for the npm platform release');
    const downloadBase = new URL('npm/v1/opengame/dev/', downloadRoot(process.env.DOWNLOAD_BASE_URL, 'DOWNLOAD_BASE_URL')).href;
    const identity = process.env.CODESIGN_IDENTITY || process.env.APPLE_DEVELOPER_ID;
    if (process.platform === 'darwin' && !identity) throw new Error('Set CODESIGN_IDENTITY or APPLE_DEVELOPER_ID to sign the macOS npm platform loader');

    const npmReleaseId = cliNpmReleaseId();
    const releaseLockSha256 = await platformProtection.republishPlatformNpm(root, repository, { npmReleaseId, downloadBase });
    const prepared = await platformNpm.preparePlatformNpmFiles({ files: [], downloadBase, releaseLockSha256, npmReleaseId });
    for (const file of prepared.files) {
        const destination = path.join(staging, file.path);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, file.content, { mode: file.mode, flag: 'wx' });
    }
    await installPlatformDependencies(staging, prepared.metadata.installPlatformDependencies);
    const platforms = path.join(staging, 'packages', 'platforms');
    if (process.platform === 'darwin') {
        const plugin = path.join(platforms, 'sudv2');
        const loader = path.join(plugin, 'loader', 'darwin-' + process.arch, 'platform-loader.node');
        const binaries = (await findNativeBinaries(plugin)).filter(file => path.extname(file) === '.node');
        if (!binaries.includes(loader)) throw new Error('No Mach-O loader found in the macOS sudv2 npm package');
        for (const file of binaries) {
            await signBinaryFile(file, identity, { rootDir: plugin });
            const verification = spawnSync('codesign', ['--verify', '--strict', file]);
            const details = spawnSync('codesign', ['--display', '--verbose=4', file], { encoding: 'utf8' });
            if (verification.status !== 0 || details.status !== 0 || !/^Authority=Developer ID Application:/m.test(details.stderr)) {
                throw new Error('Expected a valid Developer ID Application signature on ' + path.relative(plugin, file));
            }
        }
    }
    return { platforms, platformLockSha256: releaseLockSha256 };
}

async function packReleaseCliComponents(releases, { npmPlatforms = false, root } = {}) {
    const source = releases.nodejs?.zipFile ? releases.nodejs : releases.electron;
    if (!source?.zipFile) return;

    const output = path.dirname(source.releaseDir);
    const archive = path.join(output, path.basename(source.releaseDir) + '-npm-components.zip');
    const staging = await fs.mkdtemp(path.join(output, '.cli-components-'));
    try {
        const registry = path.join(staging, 'registry');
        const platformRelease = npmPlatforms ? await stageNpmPlatforms(root, staging) : undefined;
        const options = { source: source.releaseDir, output: registry, preparedRelease: true, ...platformRelease };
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
    return { releaseDir: source.releaseDir, zipFile: archive };
}

module.exports = { cliNpmReleaseId, packReleaseCliComponents };
