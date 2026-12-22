'use strict';

const childProcess = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { packCliComponents } = require('./pack-cli-components');
const { packCliEntry } = require('./pack-cli-entry');
const { packEngineParts } = require('./pack-engine-parts');
const releaseFiles = require('./release-files');
const macSign = require('./release-macos-sign.cjs');
const platformNpm = require('./release-platform-npm.cjs');
const { npmComponentsDefaults, npmComponentsChannel, partnerName } = require('./platform-npm-record.cjs');
const platformProtection = require('./republish-platform-npm.cjs');
const { downloadRoot, enginePartsFilename } = require('./sdk-archive-url');
const { mapReleaseItems, publishArchive, zipArchive } = require('./utils');

function cliNpmReleaseId(env = process.env) {
    const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
    if (!runId && !attempt && env.GITHUB_ACTIONS !== 'true') return 'cli-local-' + randomUUID();
    const number = /^[1-9]\d{0,19}$/;
    if (!number.test(runId) || !number.test(attempt)) throw new Error('Expected GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT for the npm platform release');
    return 'cli-' + runId + '-' + attempt;
}

/**
 * Whose platform package the components release carries, and for which environment it is encrypted.
 * A package is encrypted for one partner; a release can carry the packages of several, and an installed CLI takes
 * the one of its client. COCOS_NPM_COMPONENTS_PARTNERS is a comma-separated list, COCOS_NPM_COMPONENTS_ENVIRONMENT one name.
 */
function npmComponentsPartners(env = process.env) {
    const named = (env.COCOS_NPM_COMPONENTS_PARTNERS ?? '').split(',').map(name => name.trim()).filter(Boolean);
    const partners = named.length ? [...new Set(named)] : [npmComponentsDefaults.partner];
    const environment = env.COCOS_NPM_COMPONENTS_ENVIRONMENT?.trim() || npmComponentsDefaults.environment;
    for (const [variable, name] of [...partners.map(partner => ['COCOS_NPM_COMPONENTS_PARTNERS', partner]), ['COCOS_NPM_COMPONENTS_ENVIRONMENT', environment]]) {
        if (!partnerName.test(name)) throw new Error(`Invalid name in ${variable}: ${name}. Use letters, digits and . _ -`);
    }
    if (new Set(partners.map(npmComponentsChannel)).size !== partners.length) {
        throw new Error('COCOS_NPM_COMPONENTS_PARTNERS must name only one partner per login channel');
    }
    return { partners, environment };
}

function resolveNpmComponentsSource({ npmPlatforms, upload = false, notarize = true }, env = process.env, platform = process.platform) {
    if (npmPlatforms === false) return;
    const rebuild = npmPlatforms === true || upload;
    const cdn = env.COCOS_NPM_COMPONENTS_PLATFORM_URL?.trim();
    if (!rebuild && !cdn) return;
    const repository = rebuild ? env.COCOS_PLATFORM_PROTECTION_REPO?.trim() : undefined;
    if (rebuild && !repository) throw new Error('Set COCOS_PLATFORM_PROTECTION_REPO for the npm platform release');
    if (rebuild && !env.DOWNLOAD_BASE_URL?.trim()) throw new Error('Set DOWNLOAD_BASE_URL for the npm platform release');
    const { partners, environment } = npmComponentsPartners(env);
    if (!rebuild && partners.length > 1 && !cdn.includes('{partner}')) {
        throw new Error('COCOS_NPM_COMPONENTS_PLATFORM_URL names the download directory of one partner, and COCOS_NPM_COMPONENTS_PARTNERS names '
            + `${partners.length}. Write {partner} in the address where the name of the partner goes.`);
    }
    // Every partner has a download directory of its own.
    const downloadBaseOf = partner => rebuild
        ? new URL(`npm/v1/${partner}/${environment}/`, downloadRoot(env.DOWNLOAD_BASE_URL)).href
        : downloadRoot(cdn.replaceAll('{partner}', partner), 'COCOS_NPM_COMPONENTS_PLATFORM_URL').href;
    const sources = partners.map(partner => ({ partner, downloadBase: downloadBaseOf(partner) }));
    const identity = platform === 'darwin' ? env.CODESIGN_IDENTITY?.trim() || env.APPLE_DEVELOPER_ID?.trim() : undefined;
    if (platform === 'darwin' && upload && !identity) {
        throw new Error('Set CODESIGN_IDENTITY or APPLE_DEVELOPER_ID before publishing the macOS npm components ZIP');
    }
    if (platform === 'darwin' && upload && (!notarize || !macSign.hasNotarizationCredentials(env))) {
        throw new Error('Publishing macOS npm components requires notarization. Set APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID and enable notarization.');
    }
    return { repository, environment, partners: sources, identity, notarize, upload };
}

/**
 * Stage each platform under its login channel so the installed CLI can select it by client ID.
 */
async function stageNpmPlatforms(root, staging, { repository, downloadBase, partners, environment, identity, notarize, upload }) {
    const npmReleaseId = repository ? cliNpmReleaseId() : undefined;
    const platforms = path.join(staging, 'packages', 'platforms');
    const locks = [];
    const loaders = [];
    for (const source of partners ?? [{ partner: npmComponentsDefaults.partner, downloadBase }]) {
        const { partner } = source;
        const release = { npmReleaseId, downloadBase: source.downloadBase, partner, environment };
        const releaseLockSha256 = repository ? await platformProtection.republishPlatformNpm(root, repository, release) : '';
        const prepared = await platformNpm.preparePlatformNpmFiles({ files: [], releaseLockSha256, npmComponents: true, ...release });
        const channel = npmComponentsChannel(partner);
        const staged = file => file.replace(/^(packages\/platforms\/[^/]+)/, '$1@' + channel);

        await mapReleaseItems(prepared.files, 8, async file => {
            const destination = path.join(staging, staged(file.path));
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.writeFile(destination, file.content, { mode: file.mode, flag: 'wx' });
        });
        await releaseFiles.installPlatformDependencies(staging, prepared.metadata.installPlatformDependencies.map(staged));
        if (identity) {
            for (const { name } of prepared.metadata.protectedPlatforms) loaders.push(name + '@' + channel);
        }
        locks.push([partner, prepared.metadata.platformReleaseLockSha256]);
    }
    if (process.platform === 'darwin' || identity) {
        const binaries = await macSign.findNativeBinaries(platforms);
        const found = new Set(binaries);
        for (const directory of loaders) {
            const loader = path.resolve(platforms, directory, 'loader', process.platform + '-' + process.arch, 'platform-loader.node');
            if (!found.has(loader)) throw new Error('No Mach-O loader found in the macOS npm package ' + directory);
        }
        // npm archives produced on Windows lose executable bits, even on signed tools.
        for (const file of binaries) {
            const stat = await fs.lstat(file);
            if (stat.isFile()) await fs.chmod(file, (stat.mode & 0o777) | 0o111);
        }
        if (identity) {
            await signPlatformBinaries(platforms, binaries, identity);
            if (notarize) await macSign.notarizeNativeBinaries(platforms, binaries, { required: upload });
        } else {
            console.log('No signing identity configured; skipping signing for the local npm components ZIP');
        }
    }
    // The revision covers the platform release of every partner: a new release of any of them is a new revision.
    const platformLockSha256 = locks.length === 1 ? locks[0][1]
        : createHash('sha256').update(locks.map(lock => lock.join('=')).sort().join('\n')).digest('hex');
    return { platforms, platformLockSha256 };
}

function hasDeveloperSignature(file) {
    const verification = childProcess.spawnSync('codesign', ['--verify', '--strict', file]);
    if (verification.status !== 0) return false;
    const details = childProcess.spawnSync('codesign', ['--display', '--verbose=4', file], { encoding: 'utf8' });
    return details.status === 0 && /^Authority=Developer ID Application:/m.test(details.stderr);
}

async function signPlatformBinaries(plugin, binaries, identity) {
    for (const file of binaries) {
        // Keep a vendor's valid signature on bundled tools. Always sign the Node loaders here.
        if (path.extname(file) !== '.node' && hasDeveloperSignature(file)) continue;
        await macSign.signBinaryFile(file, identity, { rootDir: plugin });
        if (!hasDeveloperSignature(file)) {
            throw new Error('Expected a valid Developer ID Application signature on ' + path.relative(plugin, file));
        }
    }
}

async function packReleaseCliComponents(source, { platformSource, root, outputs } = {}) {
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
        // Register ownership before staging cleanup can fail.
        outputs?.push(archive);
    } finally {
        await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
    return { releaseDir: source.releaseDir, zipFile: archive };
}

async function packReleaseEngineParts({ root, source, sdkParts, releaseDir, outputs }) {
    const output = path.dirname(releaseDir);
    const staging = await fs.mkdtemp(path.join(output, '.engine-parts-'));
    try {
        const registry = path.join(staging, 'registry');
        // Each ZIP starts with an empty registry and must be installable on its own.
        const { engineVersion } = await packEngineParts({ root, source, sdkParts, output: registry, publishAny: true, standalone: true });
        const filename = enginePartsFilename(path.basename(releaseDir), engineVersion);
        const zipFile = path.join(output, filename);
        const staged = await zipArchive(registry, path.join(staging, filename), { includeRoot: false, compressionLevel: 0 });
        await publishArchive(staged, zipFile);
        outputs?.push(zipFile);
        return { releaseDir, zipFile };
    } finally {
        await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
}

module.exports = { cliNpmReleaseId, npmComponentsPartners, resolveNpmComponentsSource, packReleaseCliComponents, packReleaseEngineParts };
