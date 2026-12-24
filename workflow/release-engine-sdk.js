const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { Client } = require('basic-ftp');
const semver = require('semver');
const { sdkArchiveRoot } = require('./sdk-archive-url');
const { checkEngineCompatibility, readPolicy } = require('./engine-compatibility');
const { resolveEngineSelection } = require('./engine-path');
const { describeArtifact, validateManifest, verifySdkFiles, SdkFileReadError, materialize } = require('./sdk-matrix');
const { packSdk, validateEngineOutputs, isPrivateConfigName } = require('./pack-sdk');
const { hashReleaseZip } = require('./release-info');
const { zipArchive, publishArchive, windowsTar, readGitCommit, hasGitChanges, runCommand } = require('./utils');
const UpdateRepo = require('./update-repo');

const sourcePolicy = require('./engine-source-policy.json');
const { selectRefs } = require('./sdk-engine-sources');
const commitPattern = /^[a-f0-9]{40}$/;
// Git for Windows can put GNU tar ahead of the ZIP-capable Windows tar.
const archiveTar = process.platform === 'win32' ? windowsTar : 'tar';

function readEngineRefs(repository) {
    return execFileSync('git', ['ls-remote', '--heads', '--tags', repository], {
        encoding: 'utf8', timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
}

function expectedEngineCommit(root, version, pinnedCommit, repository = sourcePolicy.repository) {
    if (pinnedCommit !== undefined) {
        if (!commitPattern.test(pinnedCommit)) throw new Error('Expected a full 40-character Engine Git commit SHA');
        return pinnedCommit;
    }
    const refs = readEngineRefs(repository);
    const policy = readPolicy(root);
    const names = new Set(refs.trim().split(/\r?\n/).map(line => line.split('\t')[1]));
    const tag = [version, 'v' + version].find(name => names.has('refs/tags/' + name));
    if (tag) return selectRefs(refs, [policy], sourcePolicy, tag)[0].commit;
    const baseline = selectRefs(refs, [policy], sourcePolicy).find(entry => entry.baseline);
    if (baseline && semver.eq(version.split('-')[0], sourcePolicy.baseline.untilStableTag)) return baseline.commit;
    throw new Error(`Cannot resolve the engine source ref for ${version}. Specify its full Git SHA with --engine-commit.`);
}

function commitMismatch(version, expected, actual) {
    return new Error(`Engine SDK ${version}: expected commit ${expected}, found ${actual || '(missing)'}. Rebuild the Engine SDK for ${expected} before publishing.`);
}

const host = () => ({ platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules });
const sameHost = (left, right) => ['platform', 'arch', 'nodeAbi'].every(key => left[key] === right[key]);
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const unavailable = status => status === 404 || status === 410;

class EngineArtifactUnavailable extends Error {}

function releaseArtifactName(engine, timestamp, shardId, commitId) {
    if ((commitId !== undefined && !commitPattern.test(commitId)) || !['win32', 'darwin'].includes(engine.platform) || !semver.valid(engine.version)
        || !/^[a-z0-9]+$/.test(engine.arch) || !/^\d+$/.test(engine.nodeAbi)
        || !/^\d{8}$/.test(timestamp) || !/^target-\d+-engine-\d+$/.test(shardId)) {
        throw new Error('Invalid Engine SDK release artifact identity');
    }
    const platform = engine.platform === 'win32' ? 'win' : 'mac';
    return `cocos-engine-sdk-${platform}-${timestamp}-${engine.version}-${engine.arch}-node${engine.nodeAbi}-${shardId}${commitId ? '-' + commitId : ''}.zip`;
}

function engineRecordName({ version, commitId, platform, arch, nodeAbi }) {
    if (!semver.valid(version) || !commitPattern.test(commitId) || !/^[a-z0-9]+$/.test(platform)
        || !/^[a-z0-9]+$/.test(arch) || !/^\d+$/.test(nodeAbi)) throw new Error('Invalid Engine SDK CDN identity');
    return `cocos-engine-sdk-${version}-${platform}-${arch}-node${nodeAbi}-${commitId}.json`;
}

function sourceIdentity(source, publishing) {
    const commitId = readGitCommit(source);
    if (!commitId || hasGitChanges(source)) {
        if (publishing) throw new Error('Publishing an Engine SDK requires a clean Engine Git checkout with a commit: ' + source);
        return undefined;
    }
    return { ...host(), version: JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).version, commitId };
}

function verifyPinnedExternal(root, source, expectedCommit) {
    const target = path.join(source, 'native/external');
    const config = path.join(source, 'native/external-config.json');
    const { from } = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^\uFEFF/, ''));
    if (from?.type !== 'github' || !from.owner || !from.name || !from.checkout) {
        throw new Error('Missing native external repository or tag in ' + config);
    }
    const updater = new UpdateRepo({ rootDir: root });
    const reason = updater.checkUpdate({ target, repo: `https://github.com/${from.owner}/${from.name}.git` });
    if (reason) throw new Error('Cannot verify pinned Engine native/external. ' + reason);
    // update:repos keeps local tags intact when an upstream tag moves.
    const tracked = 'refs/cocos/repo-tags/' + from.checkout;
    const local = 'refs/tags/' + from.checkout;
    const refs = updater.git(['for-each-ref', '--format=%(refname)', tracked, local], target).split(/\r?\n/);
    const selected = refs.includes(tracked) ? tracked : local;
    const head = updater.git(['rev-parse', '--verify', 'HEAD'], target);
    if (!refs.includes(selected) || updater.git(['rev-parse', '--verify', selected + '^{commit}'], target) !== head) {
        throw new Error(`Engine npm parts require native/external at ${from.checkout}: ${target}`);
    }
    if (expectedCommit && head !== expectedCommit) {
        throw new Error(`Engine native/external changed during release: expected ${expectedCommit}, found ${head}`);
    }
    return head;
}

async function prepareReleaseSource({ root, source, pinnedCommit, publishing, run = runCommand }) {
    const managed = path.relative(source, path.join(root, 'packages/engine')) === '';
    // Updating to repo.json's default ref would replace an explicitly selected Engine checkout.
    if (managed && !pinnedCommit) {
        await run('npm', ['run', 'update:repos', '--', '--verify-engine-external'], { cwd: root });
    }
    const identity = sourceIdentity(source, publishing);
    if (pinnedCommit && identity?.commitId !== pinnedCommit) {
        throw new Error(`Engine npm parts require a clean source checkout at ${pinnedCommit}: ${source}`);
    }
    return identity;
}

async function downloadFromMirror(root, name, destination, fetcher) {
    const url = new URL(root);
    if (!['ftps:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Invalid Engine SDK archive directory URL');
    }
    if (!/^[\w.+-]+\.(zip|json|tgz)$/.test(name)) throw new Error('Invalid archive name for mirror download');
    if (url.protocol === 'https:') {
        url.pathname = url.pathname.replace(/\/+$/, '') + '/';
        let file = new URL(encodeURIComponent(name), url);
        const signal = AbortSignal.timeout(15 * 60_000);
        let response;
        for (let redirects = 0; ; redirects++) {
            response = await fetcher(file, { signal, redirect: 'manual' });
            if (![301, 302, 303, 307, 308].includes(response.status)) break;
            const location = response.headers.get('location');
            await response.body?.cancel();
            if (!location || redirects >= 5) throw new Error('Invalid Engine SDK archive redirect for ' + name);
            file = new URL(location, file);
            if (file.protocol !== 'https:' || file.username || file.password) {
                throw new Error('Engine SDK archive redirect must use HTTPS without credentials');
            }
        }
        if (unavailable(response.status)) throw new EngineArtifactUnavailable(`Engine SDK archive is unavailable (${response.status}) for ${name}`);
        if (!response.ok || !response.body) throw new Error(`HTTPS Engine SDK download failed (${response.status}) for ${name}`);
        if (response.url && new URL(response.url).protocol !== 'https:') throw new Error('Engine SDK archive redirect must use HTTPS');
        await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destination, { flags: 'wx' }));
        return 'https';
    }
    const directory = decodeURIComponent(url.pathname);
    if (/[\r\n\0]/.test(directory)) throw new Error('Invalid Engine SDK FTP root directory');
    const client = new Client(30_000);
    try {
        await client.access({ host: url.hostname, port: Number(url.port || 21), secure: true,
            secureOptions: { rejectUnauthorized: true } });
        try {
            await client.downloadTo(destination, path.posix.join(directory, name));
        } catch (error) {
            if (error.code === 550 && !(await client.list(directory)).some(entry => entry.name === name)) {
                throw new EngineArtifactUnavailable(`Engine SDK archive is unavailable for ${name}`);
            }
            throw error;
        }
        return 'ftp';
    } finally {
        client.close();
    }
}

async function verifyEnginePayload(engine, manifest, { requireClean = false, strict = false, allowLegacyProvenance = false } = {}) {
    validateManifest(manifest, engine, 'engine');
    if (requireClean && manifest.sourceDirty) {
        throw new Error('Engine SDK contains uncommitted changes or was built across commits. Repack from a clean Engine Git checkout before publishing.');
    }
    // Older SDKs may list private files with valid hashes. Reject them before reusing the archive.
    for (const entry of manifest.files) {
        if (entry.path.split('/').some(isPrivateConfigName)) {
            throw new Error('Private configuration in Engine SDK: ' + entry.path);
        }
    }
    validateEngineOutputs(engine.location, engine.version, false, manifest);
    // A registered CDN archive or a local-only release may predate the provenance field.
    // An explicit null is produced by newer packers for a build without provenance.
    const legacy = allowLegacyProvenance && !Object.hasOwn(manifest, 'buildProvenance');
    const matchingProvenance = manifest.buildProvenance?.commitId === manifest.commitId
        && manifest.buildProvenance?.revision === manifest.revision;
    if (requireClean && (!commitPattern.test(manifest.commitId) || (!legacy && !matchingProvenance))) {
        throw new Error('Engine SDK has no matching build provenance. Run npm run pack:engine-sdk without --skip-build to rebuild it.');
    }
    await verifySdkFiles(engine.location, manifest, { strict });
}

async function inspectReleaseEngine(root, sdkPath, selected) {
    const selection = resolveEngineSelection(root, { explicitPath: sdkPath });
    const engine = await describeArtifact(selection.path, 'engine');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(engine.location, 'engine-sdk.json'), 'utf8'));
    if (selection.version !== engine.version || !sameHost(engine, host())) {
        throw new Error(`Engine SDK identity or Node host mismatch: ${engine.location}`);
    }
    if (selected && (selected.version !== engine.version || !sameHost(engine, selected)
        || (selected.revision && selected.revision !== engine.revision) || (selected.commitId && selected.commitId !== manifest.commitId))) {
        throw new Error('Downloaded Engine SDK manifest does not match the selected artifact');
    }
    checkEngineCompatibility(selection, root, 'web');
    const identity = { version: engine.version, platform: engine.platform, arch: engine.arch, nodeAbi: engine.nodeAbi, revision: engine.revision,
        ...(commitPattern.test(manifest.commitId) ? { commitId: manifest.commitId } : {}) };
    return { engine, manifest, identity };
}

async function validateReleaseEngine(root, sdkPath, selected, options) {
    const { engine, manifest, identity } = await inspectReleaseEngine(root, sdkPath, selected);
    await verifyEnginePayload(engine, manifest, options);
    return identity;
}

function hashedArchiveName(engine, sha256) {
    return `cocos-engine-sdk-${engine.version}-${engine.platform}-${engine.arch}-node${engine.nodeAbi}-${sha256}.zip`;
}

// Keep local I/O separate from parsing and digest checks, which can invalidate an archive.
async function readSdkFile(file, read) {
    try {
        return await read(file);
    } catch (error) {
        throw new SdkFileReadError(path.basename(file), error);
    }
}

async function removeFailedWorkspace(workspace, error) {
    try {
        await fs.promises.rm(workspace, { recursive: true, force: true });
    } catch (cleanupError) {
        // On Windows the file that failed to open may still be locked during cleanup.
        console.warn(`Cannot remove Engine SDK workspace ${workspace}: ${cleanupError.message}`);
        throw error;
    }
}

async function downloadEngineSdk({ root, identity, downloadBase = process.env.DOWNLOAD_BASE_URL, tempDir = os.tmpdir(), fetcher = fetch,
    fallbackOnInvalid = false, beforeRebuild }) {
    if (!downloadBase || !identity) return undefined;
    const base = sdkArchiveRoot(downloadBase, 'engine').href;
    const record = engineRecordName(identity);
    const workspace = await fs.promises.mkdtemp(path.join(tempDir, 'cocos-release-engine-'));
    let phase = 'record';
    try {
        const metadata = path.join(workspace, record);
        await downloadFromMirror(base, record, metadata, fetcher);
        phase = 'validation';
        const receipt = JSON.parse(await readSdkFile(metadata, fs.promises.readFile));
        if (!receipt || receipt.version !== identity.version || !sameHost(identity, receipt) || receipt.commitId !== identity.commitId
            || !digestPattern.test(receipt.revision) || !digestPattern.test(receipt.zipSha256)
            || !/^[\w.+-]+\.zip$/i.test(receipt.artifactName)) throw new Error('Invalid Engine SDK CDN record: ' + record);
        const file = path.join(workspace, receipt.artifactName);
        phase = 'archive';
        await downloadFromMirror(base, receipt.artifactName, file, fetcher);
        phase = 'validation';
        const archive = await verifyArchive(root, workspace, file, receipt, { allowLegacyProvenance: true });
        archive.receipt.downloadSource = 'cdn';
        return archive;
    } catch (error) {
        await removeFailedWorkspace(workspace, error);
        // Local I/O failures (e.g. ENOSPC creating the extraction directory) cannot be
        // repaired by rebuilding. A missing entry in an extracted archive can be.
        if (error instanceof SdkFileReadError || (error.code !== 'ENOENT' && Object.hasOwn(os.constants.errno, error.code))) throw error;
        if (!(error instanceof EngineArtifactUnavailable) && !(phase === 'validation' && fallbackOnInvalid)) throw error;
        if (phase !== 'record') console.warn('Cannot reuse Engine SDK from CDN: ' + error.message);
        // A cached 404 for either the record or the ZIP can hide an existing release.
        await beforeRebuild?.(identity);
        console.log('Building Engine SDK from source: ' + record);
        return undefined;
    }
}

async function verifyArchive(root, workspace, file, receipt, { allowLegacyProvenance = false, verifyPreparedPayload } = {}) {
    const { sha256 } = await readSdkFile(file, hashReleaseZip);
    if (`sha256:${sha256}` !== receipt.zipSha256) throw new Error(`Engine SDK ZIP SHA-256 mismatch: ${file}`);
    // The extracted SDK and receipt can match even when the ZIP contains a different build.
    // Read only the identity metadata before extracting the SDK payload.
    const manifest = JSON.parse(execFileSync(archiveTar, ['-xOf', file, 'engine-sdk.json'], {
        encoding: 'utf8', maxBuffer: Infinity,
    }));
    if (manifest?.commitId !== receipt.commitId) {
        throw commitMismatch(receipt.version, receipt.commitId, manifest?.commitId);
    }
    if (!manifest || manifest.engineVersion !== receipt.version || manifest.revision !== receipt.revision || !sameHost(manifest, receipt)) {
        throw new Error('Engine SDK ZIP does not match the release receipt');
    }
    await verifyPreparedPayload?.();
    const snapshot = path.join(workspace, 'engine');
    await fs.promises.mkdir(snapshot);
    extractEngineArchive(file, snapshot);
    const identity = await validateReleaseEngine(root, snapshot, undefined, { requireClean: true, strict: true, allowLegacyProvenance });
    if (Object.entries(identity).some(([key, value]) => receipt[key] !== value) || identity.commitId !== receipt.commitId) {
        throw new Error('Engine SDK ZIP does not match the release receipt');
    }
    return { file, receipt: { ...identity, artifactName: receipt.artifactName, zipSha256: receipt.zipSha256 }, snapshot, workspace };
}

function extractEngineArchive(archive, destination) {
    execFileSync(archiveTar, ['-xf', archive, '-C', destination], { stdio: 'inherit' });
}

async function stageReleaseEngine({ source, receipt, archive, destination, run }) {
    if (archive) {
        await fs.promises.mkdir(destination);
        extractEngineArchive(archive.file, destination);
    } else if (receipt) {
        const cache = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cocos-engine-cache-'));
        try {
            await materialize(await describeArtifact(source, 'engine'), 'engine', cache, destination);
        } finally {
            await fs.promises.rm(cache, { recursive: true, force: true });
        }
    } else {
        // install:engine and setup:dev --force already prepared declarations and dev-cli.
        await packSdk({ kind: 'engine', source, output: destination, build: true, compiledInThisRun: true, skipSimulator: true, run });
    }
}

async function prepareReleaseEngineArchive({ root = path.resolve(__dirname, '..'), source, receiptPath, receipt, publishDir,
    archiveDir = receiptPath && path.dirname(path.resolve(receiptPath)),
    keepSnapshot = false, localOnly = false, deferPublish = false, run, verifyPreparedPayload }) {
    if (archiveDir) {
        if (!/^[\w.+-]+\.zip$/i.test(receipt?.artifactName) || !digestPattern.test(receipt.zipSha256)) {
            throw new Error('Engine SDK receipt must identify the original ZIP filename and SHA-256 for release metadata');
        }
        const original = path.join(archiveDir, receipt.artifactName);
        const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cocos-release-engine-'));
        try {
            // Keep the exact validated ZIP for bundling and upload, even if the download directory changes.
            const file = path.join(workspace, receipt.artifactName);
            await fs.promises.copyFile(original, file, fs.constants.COPYFILE_FICLONE);
            return await verifyArchive(root, workspace, file, receipt, { allowLegacyProvenance: localOnly, verifyPreparedPayload });
        } catch (error) {
            await removeFailedWorkspace(workspace, error);
            throw error;
        }
    }

    const stage = await fs.promises.mkdtemp(path.join(publishDir, '.engine-zip-'));
    let retained = false;
    try {
        const snapshot = path.join(stage, 'engine');
        await stageReleaseEngine({ source, receipt, destination: snapshot, run });
        const identity = await validateReleaseEngine(root, snapshot, receipt, { requireClean: true, strict: true });
        const archive = await zipArchive(snapshot, path.join(stage, 'engine.zip'), { includeRoot: false, exclude: [] });
        const { sha256 } = await hashReleaseZip(archive);
        const artifactName = hashedArchiveName(identity, sha256);
        // Electron-only releases do not extract a bundled SDK later. Check the ZIP itself here too.
        await fs.promises.rm(snapshot, { recursive: true });
        await fs.promises.mkdir(snapshot);
        extractEngineArchive(archive, snapshot);
        await validateReleaseEngine(root, snapshot, identity, { requireClean: true, strict: true });
        const prepared = { file: archive, receipt: { ...identity, artifactName, zipSha256: `sha256:${sha256}` } };
        if (deferPublish) {
            if (!keepSnapshot) await fs.promises.rm(snapshot, { recursive: true });
            retained = true;
            return { ...prepared, pendingPublish: true, workspace: stage, ...(keepSnapshot ? { snapshot } : {}) };
        }
        prepared.file = await publishEngineArchive(prepared, publishDir);
        retained = keepSnapshot;
        return { ...prepared, ...(retained ? { workspace: stage, snapshot } : {}) };
    } finally {
        if (!retained) await fs.promises.rm(stage, { recursive: true, force: true });
    }
}

async function publishEngineArchive(archive, publishDir) {
    const file = path.join(publishDir, archive.receipt.artifactName);
    try {
        await publishArchive(archive.file, file);
    } catch (error) {
        // A retry may find the same content-addressed archive in the publish directory.
        if (error.code !== 'EEXIST' || !(await fs.promises.lstat(file)).isFile()
            || `sha256:${(await hashReleaseZip(file)).sha256}` !== archive.receipt.zipSha256) throw error;
    }
    return file;
}

module.exports = { expectedEngineCommit, commitMismatch, releaseArtifactName, inspectReleaseEngine, verifyEnginePayload, validateReleaseEngine, downloadEngineSdk,
    sourceIdentity, prepareReleaseSource, verifyPinnedExternal, engineRecordName, prepareReleaseEngineArchive, publishEngineArchive, stageReleaseEngine, downloadFromMirror };
