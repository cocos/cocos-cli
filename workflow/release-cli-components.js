'use strict';

const childProcess = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { packCliComponents } = require('./pack-cli-components');
const { packCliEntry } = require('./pack-cli-entry');
const { packEngineParts } = require('./pack-engine-parts');
const { installPlatformDependencies } = require('./release-files');
const macSign = require('./release-macos-sign.cjs');
const platformNpm = require('./release-platform-npm.cjs');
const platformProtection = require('./republish-platform-npm.cjs');
const { downloadRoot, enginePartsFilename } = require('./sdk-archive-url');
const { publishArchive, zipArchive } = require('./utils');

function cliNpmReleaseId(env = process.env) {
    const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
    if (!runId && !attempt && env.GITHUB_ACTIONS !== 'true') return 'cli-local-' + randomUUID();
    const number = /^[1-9]\d{0,19}$/;
    if (!number.test(runId) || !number.test(attempt)) throw new Error('Expected GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT for the npm platform release');
    return 'cli-' + runId + '-' + attempt;
}

function resolveNpmComponentsSource({ npmPlatforms, upload = false, notarize = true }, env = process.env, platform = process.platform) {
    if (npmPlatforms === false) return;
    const rebuild = npmPlatforms === true || upload;
    const cdn = env.COCOS_NPM_COMPONENTS_PLATFORM_URL?.trim();
    if (!rebuild && !cdn) return;
    const repository = rebuild ? env.COCOS_PLATFORM_PROTECTION_REPO?.trim() : undefined;
    if (rebuild && !repository) throw new Error('Set COCOS_PLATFORM_PROTECTION_REPO for the npm platform release');
    if (rebuild && !env.DOWNLOAD_BASE_URL?.trim()) throw new Error('Set DOWNLOAD_BASE_URL for the npm platform release');
    const downloadBase = rebuild
        ? new URL('npm/v1/opengame/dev/', downloadRoot(env.DOWNLOAD_BASE_URL)).href
        : downloadRoot(cdn, 'COCOS_NPM_COMPONENTS_PLATFORM_URL').href;
    const identity = platform === 'darwin' ? env.CODESIGN_IDENTITY?.trim() || env.APPLE_DEVELOPER_ID?.trim() : undefined;
    if (platform === 'darwin' && upload && !identity) {
        throw new Error('Set CODESIGN_IDENTITY or APPLE_DEVELOPER_ID before publishing the macOS npm components ZIP');
    }
    if (platform === 'darwin' && upload && (!notarize || !macSign.hasNotarizationCredentials(env))) {
        throw new Error('Publishing macOS npm components requires notarization. Set APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID and enable notarization.');
    }
    return { repository, downloadBase, identity, notarize, upload };
}

async function stageNpmPlatforms(root, staging, { repository, downloadBase, identity, notarize, upload }) {
    const npmReleaseId = repository ? cliNpmReleaseId() : undefined;
    const releaseLockSha256 = repository
        ? await platformProtection.republishPlatformNpm(root, repository, { npmReleaseId, downloadBase })
        : '';
    const prepared = await platformNpm.preparePlatformNpmFiles({
        files: [], downloadBase, releaseLockSha256, npmReleaseId, npmComponents: true,
    });

    for (const file of prepared.files) {
        const destination = path.join(staging, file.path);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, file.content, { mode: file.mode, flag: 'wx' });
    }
    await installPlatformDependencies(staging, prepared.metadata.installPlatformDependencies);
    const platforms = path.join(staging, 'packages', 'platforms');
    if (identity) {
        const plugin = path.join(platforms, 'sudv2');
        const loader = path.join(plugin, 'loader', 'darwin-' + process.arch, 'platform-loader.node');
        const binaries = (await macSign.findNativeBinaries(plugin)).filter(file => path.extname(file) === '.node');
        if (!binaries.includes(loader)) throw new Error('No Mach-O loader found in the macOS sudv2 npm package');
        for (const file of binaries) {
            await macSign.signBinaryFile(file, identity, { rootDir: plugin });
            const verification = childProcess.spawnSync('codesign', ['--verify', '--strict', file]);
            const details = childProcess.spawnSync('codesign', ['--display', '--verbose=4', file], { encoding: 'utf8' });
            if (verification.status !== 0 || details.status !== 0 || !/^Authority=Developer ID Application:/m.test(details.stderr)) {
                throw new Error('Expected a valid Developer ID Application signature on ' + path.relative(plugin, file));
            }
        }
        if (notarize) await macSign.notarizeNativeBinaries(plugin, binaries, { required: upload });
    } else if (process.platform === 'darwin') {
        console.log('No signing identity configured; skipping signing for the local npm components ZIP');
    }
    return { platforms, platformLockSha256: prepared.metadata.platformReleaseLockSha256 };
}

async function packReleaseCliComponents(releases, { platformSource, root } = {}) {
    const source = releases.nodejs?.zipFile ? releases.nodejs : releases.electron;
    if (!source?.zipFile || !platformSource) return;

    const output = path.dirname(source.releaseDir);
    const archive = path.join(output, path.basename(source.releaseDir) + '-npm-components.zip');
    const staging = await fs.mkdtemp(path.join(output, '.cli-components-'));
    try {
        const registry = path.join(staging, 'registry');
        const platformRelease = await stageNpmPlatforms(root, staging, platformSource);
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

async function packReleaseEngineParts({ root, source, releaseDir }) {
    const output = path.dirname(releaseDir);
    const staging = await fs.mkdtemp(path.join(output, '.engine-parts-'));
    try {
        const registry = path.join(staging, 'registry');
        // Each ZIP starts with an empty registry and must be installable on its own.
        const { engineVersion } = await packEngineParts({ root, source, output: registry, publishAny: true, standalone: true });
        const filename = enginePartsFilename(path.basename(releaseDir), engineVersion);
        const zipFile = path.join(output, filename);
        const staged = await zipArchive(registry, path.join(staging, filename), { includeRoot: false, compressionLevel: 0 });
        await publishArchive(staged, zipFile);
        return { releaseDir, zipFile };
    } finally {
        await fs.rm(staging, { recursive: true, force: true });
    }
}

module.exports = { cliNpmReleaseId, resolveNpmComponentsSource, packReleaseCliComponents, packReleaseEngineParts };
