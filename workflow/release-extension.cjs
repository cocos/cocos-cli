'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { assertEncryptedModules, npmComponentsChannel, npmComponentsDefaults, partnerName } = require('./platform-npm-record.cjs');
const { assertPinkBuildEntries } = require('./pink-build-entries.cjs');
const { foreignHostTool, hostToolArchive, requiredQuickGameTool } = require('./host-tools');
const { isPlatformCache } = require('./release-files');

const cliRoot = resolve(__dirname, '..');

async function readLocalDirectory() {
    try {
        const config = JSON.parse(await fs.readFile(join(cliRoot, 'config.local.json'), 'utf8'));
        return config?.releaseExtensionDir;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}

function git(directory, args) {
    try {
        return execFileSync('git', ['-C', directory, '-c', 'protocol.ext.allow=never', ...args], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 45000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        }).trim();
    } catch (error) {
        // Git URLs and credential helper output can contain release credentials.
        throw new Error(`Could not ${args[0]} the release extension (${error.code || error.status || 'Git error'})`);
    }
}

function validateResult(result) {
    if (!Array.isArray(result?.files)) throw new Error('Release extension must return a file list');
    const paths = new Set();
    for (const file of result.files) {
        if (typeof file?.path !== 'string' || /[\\:\0]/.test(file.path)
            || file.path.split('/').some(part => !part || part === '.' || part === '..')) {
            throw new Error(`Invalid release extension file path: ${file?.path}`);
        }
        const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
        if (paths.has(key)) throw new Error(`Duplicate release extension file path: ${file.path}`);
        paths.add(key);
    }
    return result;
}

function usesPlatformReleaseLock() {
    return Boolean(process.env.COCOS_NPM_URL?.trim());
}

// The SDK ships one platform variant. Legacy CDN roots pointed at the embedded cocos-cli folder.
function sdkPlatformSource(env = process.env, releaseType) {
    const url = env.COCOS_NPM_URL?.trim();
    const standard = /\/npm\/v1\/([^/]+)(?:\/(dev|fat|prod|\{environment\}))?\/?$/;
    const match = url?.match(standard);
    // Only literal path segments supply defaults. A placeholder still identifies a standard two-segment path.
    const urlPartner = match?.[2] && match[1] !== '{partner}' ? match[1] : undefined;
    const urlEnvironment = match?.[2] === '{environment}' ? undefined : match?.[2];
    const partner = releaseType === 'nodejs' ? npmComponentsDefaults.partner
        : env.COCOS_SDK_PLATFORM_PARTNER?.trim() || urlPartner || 'pink';
    const environment = env.COCOS_NPM_COMPONENTS_ENVIRONMENT?.trim() || urlEnvironment || npmComponentsDefaults.environment;
    if (!partnerName.test(partner) || !['dev', 'fat', 'prod'].includes(environment)) {
        throw new Error('Invalid SDK platform partner or environment');
    }
    const downloadBase = url?.replace(standard, `/npm/v1/${partner}/${environment}/`)
        .replaceAll('{partner}', partner).replaceAll('{environment}', environment);
    return { partner, environment, downloadBase };
}

function platformEntryPath(entry) {
    return typeof entry === 'string' ? entry.replaceAll('\\', '/').replace(/^\.\//, '') : undefined;
}

async function prepareReleaseFiles(options) {
    const source = sdkPlatformSource(process.env, options.releaseType);
    const pinkSdk = source.partner === 'pink' && (options.target === 'cli-sdk' || options.releaseType === 'electron');
    const prepared = await selectReleaseFiles(options, source);
    // Release extensions may replace the local plugin tree with downloaded files.
    const host = process.platform + '-' + process.arch;
    const platformFiles = new Map();
    const platformManifests = new Map();
    const excluded = new Set();
    const archives = [];
    const requiredTools = new Map();
    const pluginTools = new Map();
    const manifests = [];
    // release.js copies from the checkout. Only pack-sdk.js follows an extension's source override.
    function sourceOf(file) {
        return options.target === 'cli-sdk' && file.source ? file.source : join(options.root, file.path);
    }
    async function readJson(file) {
        const bytes = file.content ?? await fs.readFile(sourceOf(file));
        return JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''));
    }
    // A downloaded manifest can replace the local one and appear after its files.
    for (const file of prepared.files) {
        const match = /^packages\/platforms\/([^/]+)\/package\.json$/i.exec(file.path);
        if (!match) continue;
        const manifest = await readJson(file);
        manifests.push({ file, manifest, name: match[1] });
        const tool = requiredQuickGameTool(manifest, match[1]);
        if (tool) pluginTools.set(match[1], tool);
    }
    for (const file of prepared.files) {
        if (!file.path.startsWith('packages/platforms/')) continue;
        const source = sourceOf(file);
        if (isPlatformCache(file.path, pluginTools) || foreignHostTool(file.path, process.platform, source, file.content)) {
            excluded.add(file);
            continue;
        }
        if (/\.zip$/i.test(file.path)) archives.push({ file, source });
        platformFiles.set(file.path, file);
    }
    // Local checkouts and release extensions can also supply plugins. Validate the final SDK inputs.
    for (const { file, manifest, name } of manifests) {
        const prefix = file.path.slice(0, -'package.json'.length);
        platformManifests.set(prefix.slice(0, -1), manifest);
        assertPinkBuildEntries(manifest, name, entry => platformFiles.has(prefix + entry));
        const tool = pluginTools.get(name);
        if (tool) {
            if (!platformFiles.has(tool.path)) throw new Error('Missing platform tool ZIP: ' + tool.path);
            requiredTools.set(tool.path, tool);
            // Older OPPO checkouts put the runtime unzipper in devDependencies.
            // The SDK dependency graph and the shipped manifest must agree.
            if (tool.legacy && !manifest.dependencies?.['v-unzip'] && manifest.devDependencies?.['v-unzip']) {
                manifest.dependencies = { ...manifest.dependencies, 'v-unzip': manifest.devDependencies['v-unzip'] };
                delete manifest.devDependencies['v-unzip'];
                const content = Buffer.from(JSON.stringify(manifest, null, 4) + '\n');
                Object.assign(file, { content, bytes: content.length });
            }
        }
        const key = manifest.cocosPlatformKey;
        if (Object.hasOwn(manifest, 'cocosPlatformKey') && (!key || typeof key.releaseId !== 'string' || !key.releaseId.trim() ||
            key.channelCode !== npmComponentsChannel(source.partner) || key.environment !== source.environment ||
            typeof key.platformCode !== 'string' || !key.platformCode.trim() || key.platformCode !== manifest.contributes?.builder?.platform)) {
            throw new Error('Invalid server-managed platform key for SDK: ' + name);
        }
        const targets = manifest.cocosPlatformTargets;
        // Single-target plugins can use the protected loader without declaring a target list.
        const { builder, pinkBuilder, pinkBuildPlatforms, pinkBuildPlugins } = manifest.contributes ?? {};
        if (!key && targets === undefined && !builder?.config && !builder?.hooks && !platformFiles.has(prefix + 'loader/loader.cjs')) {
            // A PinK-only contribution can run even when the CLI has no builder entry to scan.
            if (pinkBuilder?.customExtensionHost || pinkBuilder?.customView || pinkBuildPlatforms?.length || pinkBuildPlugins?.length) {
                throw new Error('SDK platform requires a server-managed key: ' + name);
            }
            continue;
        }
        if (targets !== undefined && (!Array.isArray(targets) || !targets.includes(host))) {
            throw new Error(`Platform plugin ${name} does not support ${host}`);
        }
        const required = [`loader/${host}/platform-loader.node`, 'loader/loader.cjs', 'loader/modules.json',
            builder?.config, builder?.hooks, pinkBuilder?.customExtensionHost, pinkBuilder?.customView];
        for (const entry of required) {
            const relative = platformEntryPath(entry);
            if (!relative) continue;
            const path = prefix + relative;
            if (!platformFiles.has(path)) {
                const kind = relative.startsWith('loader/') ? 'loader' : 'entry';
                throw new Error(`Missing platform ${kind}: ${path}`);
            }
        }
        const ids = await readJson(platformFiles.get(prefix + 'loader/modules.json'));
        assertEncryptedModules(ids, platformFiles, name, prefix);
        if (!key) throw new Error('SDK platform requires a server-managed key: ' + name);
        // The host is a property of the final artifact, not of the CDN partner.
        if (pinkSdk || Object.hasOwn(manifest, 'cocosPlatformAuth')) {
            if (pinkSdk) manifest.cocosPlatformAuth = 'pink';
            else delete manifest.cocosPlatformAuth;
            const content = Buffer.from(JSON.stringify(manifest, null, 4) + '\n');
            Object.assign(file, { content, bytes: content.length });
        }
    }
    for (const { file, source } of archives) {
        const content = await hostToolArchive(file.path, source, file.content, process.platform, requiredTools.get(file.path));
        if (content) Object.assign(file, { content, bytes: content.length });
    }
    const files = excluded.size ? prepared.files.filter(file => !excluded.has(file)) : prepared.files;
    return { ...prepared, files, platformManifests };
}

async function selectReleaseFiles({ root, files, target, releaseType, dryRun = false, publishPlatformNpm = true }, source) {
    if (usesPlatformReleaseLock()) {
        const { preparePlatformNpmFiles, StalePlatformNpmError } = require('./release-platform-npm.cjs');
        const repository = process.env.COCOS_PLATFORM_PROTECTION_REPO?.trim();
        // The engine-bundled CLI and the SDK can point at different partner locks.
        const lockVariable = releaseType === 'nodejs' ? 'COCOS_NODE_PLATFORM_RELEASE_LOCK_SHA256' : 'COCOS_PLATFORM_RELEASE_LOCK_SHA256';
        const pinnedLock = process.env[lockVariable]?.trim() || undefined;
        let releaseLockSha256 = pinnedLock;
        let forceRebuild = false;
        for (;;) {
            try {
                return validateResult(await preparePlatformNpmFiles({ files, dryRun, releaseLockSha256, ...source, npmComponents: true, verifyCommits: true }));
            } catch (error) {
                if (!(error instanceof StalePlatformNpmError)) throw error;
                if (pinnedLock) {
                    throw new Error(`The release pinned by ${lockVariable} is stale. Update or clear the pin to continue. ${error.message}`, { cause: error });
                }
                if (dryRun || !repository || !publishPlatformNpm) throw error;
                // Refreshing a stale lock can reuse a package with missing entries.
                // Only that case can escalate to a rebuild, and a rebuild is always final.
                if (forceRebuild || (releaseLockSha256 && !error.forceRebuild)) throw error;
                forceRebuild = Boolean(error.forceRebuild);
                console.warn(error.message);
                console.log(forceRebuild ? 'Rebuilding platform npm packages with a new release ID'
                    : 'Publishing current platform npm packages from the configured protection repository');
                const { republishPlatformNpm } = require('./republish-platform-npm.cjs');
                releaseLockSha256 = await republishPlatformNpm(root, repository, { ...source, forceRebuild });
            }
        }
    }
    const directory = process.env.COCOS_RELEASE_EXTENSION_DIR;
    const repository = process.env.COCOS_RELEASE_EXTENSION_REPO;
    const revision = process.env.COCOS_RELEASE_EXTENSION_REVISION;
    const remote = repository || revision;
    const required = process.env.COCOS_RELEASE_EXTENSION_REQUIRED === '1' || remote;
    if (directory && remote) throw new Error('Choose a local release extension directory or a pinned Git revision');

    let checkout;
    try {
        if (remote) {
            if (!repository || !/^[a-f0-9]{40}$/i.test(revision || '')) {
                throw new Error('Set COCOS_RELEASE_EXTENSION_REPO and a full Git commit SHA in COCOS_RELEASE_EXTENSION_REVISION');
            }
            checkout = await fs.mkdtemp(join(tmpdir(), 'cocos-release-extension-'));
            git(checkout, ['init', '--quiet']);
            git(checkout, ['fetch', '--quiet', '--no-tags', '--depth=1', '--', repository, revision]);
            git(checkout, ['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
            if (git(checkout, ['rev-parse', 'HEAD']) !== revision.toLowerCase()) {
                throw new Error('Release extension checkout does not match the pinned SHA');
            }
        }
        const location = checkout || directory || await readLocalDirectory();
        if (!location) {
            if (required) throw new Error('A release extension is required. Configure COCOS_RELEASE_EXTENSION_DIR or COCOS_RELEASE_EXTENSION_REPO.');
            return { files };
        }
        const entry = resolve(cliRoot, location, 'release-extension.cjs');
        try { await fs.lstat(entry); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (required) throw new Error(`Required release extension entry not found: ${entry}`);
            return { files };
        }
        const prepare = require(entry);
        if (typeof prepare !== 'function') throw new Error(`Invalid release extension entry: ${entry}`);
        return validateResult(await prepare({ root, files, target, dryRun }));
    } finally {
        if (checkout) await fs.rm(checkout, { recursive: true, force: true });
    }
}

module.exports = { prepareReleaseFiles, usesPlatformReleaseLock, sdkPlatformSource };
