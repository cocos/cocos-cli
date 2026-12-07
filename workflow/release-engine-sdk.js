const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parseArgs } = require('node:util');
const { Client } = require('basic-ftp');
const semver = require('semver');
const { sdkArchiveRoot } = require('./sdk-archive-url');
const { checkEngineCompatibility, matchEngineVersion, readPolicy } = require('./engine-compatibility');
const { resolveEngineSelection } = require('./engine-path');
const { describeArtifact, validateManifest, verifySdkFiles, materialize } = require('./sdk-matrix');
const { packSdk, validateEngineOutputs } = require('./pack-sdk');
const { hashReleaseZip } = require('./release-info');
const { zipArchive, windowsTar } = require('./utils');

const sourcePolicy = require('./engine-source-policy.json');
const { selectRefs } = require('./sdk-engine-sources');
const commitPattern = /^[a-f0-9]{40}$/;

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
    throw new EngineArtifactUnavailable(`Cannot resolve the engine source ref for ${version}. Specify its full Git SHA with --engine-commit.`);
}

function commitMismatch(version, expected, actual) {
    return new EngineArtifactUnavailable(`Engine SDK ${version}: expected commit ${expected}, found ${actual || '(missing)'}. Rebuild the Engine SDK for ${expected} (Engine tag SDK matrix) before publishing.`);
}

const workflowFile = 'sdk-tag-matrix.yml';
const uploadStep = 'Upload verified Engine SDK ZIP';
const host = () => ({ platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules });
const sameHost = (left, right) => ['platform', 'arch', 'nodeAbi'].every(key => left[key] === right[key]);
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const unavailable = status => status === 404 || status === 410;

class EngineArtifactUnavailable extends Error {
    constructor(message, artifact) {
        super(message);
        this.artifact = artifact;
    }
}

function releaseArtifactName(engine, timestamp, shardId, commitId) {
    if ((commitId !== undefined && !commitPattern.test(commitId)) || !['win32', 'darwin'].includes(engine.platform) || !semver.valid(engine.version)
        || !/^[a-z0-9]+$/.test(engine.arch) || !/^\d+$/.test(engine.nodeAbi)
        || !/^\d{8}$/.test(timestamp) || !/^target-\d+-engine-\d+$/.test(shardId)) {
        throw new Error('Invalid Engine SDK release artifact identity');
    }
    const platform = engine.platform === 'win32' ? 'win' : 'mac';
    return `cocos-engine-sdk-${platform}-${timestamp}-${engine.version}-${engine.arch}-node${engine.nodeAbi}-${shardId}${commitId ? '-' + commitId : ''}.zip`;
}

function rankEngineArtifacts(candidates, policy, platform = host(), includeExpired = false) {
    const eligible = [];
    for (const { run, artifact } of candidates) {
        const match = /^cocos-engine-sdk-(win|mac)-\d{8}-(.+)-([a-z0-9]+)-node(\d+)-target-\d+-engine-\d+(?:-([a-f0-9]{40}))?\.zip$/.exec(artifact.name);
        if (!match || !digestPattern.test(artifact.digest)) continue;
        if (artifact.expired ? !includeExpired : artifact.size_in_bytes !== undefined && artifact.size_in_bytes <= 0) continue;
        const [, system, version, arch, nodeAbi, commitId] = match;
        const identity = { platform: system === 'win' ? 'win32' : 'darwin', arch, nodeAbi };
        const supported = matchEngineVersion(version, policy);
        if (!sameHost(identity, platform) || !supported.supported || supported.experimental) continue;
        eligible.push({
            ...identity, version, commitId, expired: artifact.expired, runId: run.id, artifactId: artifact.id, name: artifact.name, digest: artifact.digest,
            createdAt: artifact.created_at,
        });
    }
    return eligible.sort((a, b) => semver.rcompare(a.version, b.version)
        || Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.artifactId - a.artifactId);
}

function selectEngineArtifact(candidates, policy, platform) {
    return rankEngineArtifacts(candidates, policy, platform)[0];
}

function eligibleRun(run, branch) {
    return run.path?.split('@')[0] === `.github/workflows/${workflowFile}` && run.head_branch === branch
        && run.event === 'workflow_dispatch' && run.status === 'completed' && run.conclusion === 'success';
}

function actionsApi({ repo, apiUrl, token, branch, fetcher = fetch }) {
    if (!token || !branch || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GitHub repository, default branch and Actions read token are required');
    const api = `${apiUrl.replace(/\/+$/, '')}/repos/${repo}/actions`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };
    async function json(resource, allowMissing = false) {
        const response = await fetcher(api + resource, { headers, signal: AbortSignal.timeout(30_000) });
        if (allowMissing && unavailable(response.status)) return undefined;
        if (!response.ok) throw new Error(`GitHub Actions request failed (${response.status}) for ${resource}`);
        return response.json();
    }
    async function list(resource, field) {
        const entries = [];
        const delimiter = resource.includes('?') ? '&' : '?';
        for (let page = 1; ; page++) {
            const batch = (await json(`${resource}${delimiter}per_page=100&page=${page}`))[field];
            entries.push(...batch);
            if (batch.length < 100) return entries;
        }
    }
    async function approvedJobs(run) {
        if (!eligibleRun(run, branch)) return [];
        const jobs = await list(`/runs/${run.id}/jobs`, 'jobs');
        const approved = jobs.some(job => job.name === 'Engine SDK compatibility gate' && job.conclusion === 'success'
            && job.steps.some(step => step.name === 'Approve Engine SDK artifacts for CLI publishing' && step.conclusion === 'success'));
        return approved ? jobs : [];
    }
    async function successfulRuns() {
        const query = new URLSearchParams({ branch, status: 'success', event: 'workflow_dispatch' });
        return (await list(`/workflows/${workflowFile}/runs?${query}`, 'workflow_runs')).filter(run => eligibleRun(run, branch));
    }
    async function download(resource, signal, apiVersion) {
        const requestHeaders = apiVersion ? { ...headers, 'X-GitHub-Api-Version': apiVersion } : headers;
        const redirect = await fetcher(api + resource, { headers: requestHeaders, redirect: 'manual', signal });
        if (unavailable(redirect.status)) return undefined;
        const location = redirect.headers.get('location');
        if (redirect.status !== 302 || !location || new URL(location).protocol !== 'https:') {
            throw new Error(`GitHub Actions request did not redirect to HTTPS storage (${redirect.status}) for ${resource}`);
        }
        const response = await fetcher(location, { redirect: 'error', signal });
        if (unavailable(response.status)) return undefined;
        if (!response.ok || !response.body) throw new Error(`GitHub Actions download failed (${response.status}) for ${resource}`);
        return response;
    }
    return { json, list, approvedJobs, successfulRuns, download };
}

async function findEngineArtifacts({ artifactId, runId, policy, platform = host(), includeExpired = false, ...options }) {
    if (artifactId !== undefined && !/^[1-9]\d*$/.test(artifactId)) throw new Error('Invalid Engine SDK artifact ID');
    const { json, list, approvedJobs, successfulRuns } = actionsApi(options);
    let candidates;
    if (runId) {
        if (artifactId || !/^[1-9]\d*$/.test(runId)) throw new Error('Expected a matrix run ID without an artifact ID');
        const run = await json(`/runs/${runId}`);
        if (!(await approvedJobs(run)).length) throw new Error(`Engine SDK matrix run ${runId} did not pass the release gate`);
        candidates = (await list(`/runs/${runId}/artifacts`, 'artifacts')).map(artifact => ({ run, artifact }));
    } else if (artifactId) {
        const artifact = await json(`/artifacts/${artifactId}`, true);
        if (!artifact) throw new EngineArtifactUnavailable(`GitHub Engine SDK artifact ${artifactId} is unavailable`);
        const run = await json(`/runs/${artifact.workflow_run.id}`);
        if (!(await approvedJobs(run)).length) throw new Error(`Engine SDK artifact ${artifactId} does not come from an approved run`);
        if (artifact.expired) {
            const expired = { ...artifact, expired: false, size_in_bytes: undefined };
            const selected = selectEngineArtifact([{ run, artifact: expired }], policy, platform);
            throw new EngineArtifactUnavailable(`GitHub Engine SDK artifact ${artifactId} has expired`, selected);
        }
        candidates = [{ run, artifact }];
    } else {
        candidates = [];
        for (const run of await successfulRuns()) {
            const artifacts = await list(`/runs/${run.id}/artifacts`, 'artifacts');
            const matches = artifacts.map(artifact => ({ run, artifact }));
            if (rankEngineArtifacts(matches, policy, platform, includeExpired).length && (await approvedJobs(run)).length) candidates.push(...matches);
        }
    }
    const selected = rankEngineArtifacts(candidates, policy, platform, includeExpired);
    if (!selected.length) {
        const message = `No compatible Engine SDK artifact for ${platform.platform}/${platform.arch}/Node ABI ${platform.nodeAbi}`;
        if (artifactId) throw new Error(`${message} with ID ${artifactId}`);
        throw new EngineArtifactUnavailable(`${message}. Run Engine tag SDK matrix on ${options.branch} with cli_ref empty.`);
    }
    return selected;
}

async function findEngineArtifact(options) {
    return (await findEngineArtifacts(options))[0];
}

async function downloadFromMirror(root, name, destination, fetcher) {
    const url = new URL(root);
    if (!['ftp:', 'ftps:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Invalid Engine SDK archive directory URL');
    }
    if (!/^[\w.+-]+\.zip$/.test(name)) throw new Error('Invalid Engine SDK ZIP name for mirror download');
    if (url.protocol === 'https:') {
        url.pathname = url.pathname.replace(/\/+$/, '') + '/';
        const file = new URL(encodeURIComponent(name), url);
        const response = await fetcher(file, { signal: AbortSignal.timeout(15 * 60_000) });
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
        await client.access({ host: url.hostname, port: Number(url.port || 21), secure: url.protocol === 'ftps:' });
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

function parseArtifactUploadLog(log, run) {
    const candidates = [];
    let digest;
    for (const line of log.split(/\r?\n/)) {
        const timestamp = /^\d{4}-\d\d-\d\dT[\d:.]+Z /.exec(line)?.[0];
        const message = line.slice(timestamp?.length ?? 0).trim();
        const sha = /^SHA256 digest of uploaded artifact is ([a-f0-9]{64})$/.exec(message);
        if (sha) digest = `sha256:${sha[1]}`;
        const artifact = /^Artifact ([\w.+-]+\.zip) successfully finalized\. Artifact ID ([1-9]\d*)$/.exec(message);
        if (!artifact) continue;
        const id = Number(artifact[2]);
        if (digest && Number.isSafeInteger(id)) {
            candidates.push({ run, artifact: { id, name: artifact[1], digest, created_at: timestamp?.trim() ?? run.created_at } });
        }
        digest = undefined;
    }
    return candidates;
}

async function findArchivedEngineArtifacts({ artifactId, policy, ...options }) {
    const { approvedJobs, successfulRuns, download } = actionsApi(options);
    const candidates = [];
    for (const run of await successfulRuns()) {
        for (const job of await approvedJobs(run)) {
            const step = job.steps.find(item => item.name === uploadStep && item.conclusion === 'success');
            if (job.conclusion !== 'success' || !step) continue;
            const log = await download(`/jobs/${job.id}/steps/${step.number}/logs`, AbortSignal.timeout(30_000), '2026-03-10');
            if (!log) continue;
            const entries = parseArtifactUploadLog(await log.text(), run);
            if (artifactId) {
                const matched = entries.filter(entry => String(entry.artifact.id) === artifactId);
                const selected = selectEngineArtifact(matched, policy);
                if (selected) return [selected];
                if (matched.length) throw new Error(`Engine SDK artifact ${artifactId} is incompatible with this CLI or host`);
            } else candidates.push(...entries);
        }
    }
    return rankEngineArtifacts(candidates, policy);
}

async function validateReleaseEngine(root, sdkPath, selected) {
    const selection = resolveEngineSelection(root, { explicitPath: sdkPath });
    const engine = await describeArtifact(selection.path, 'engine');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(engine.location, 'engine-sdk.json'), 'utf8'));
    validateManifest(manifest, engine, 'engine');
    if (selection.version !== engine.version || !sameHost(engine, host())) {
        throw new Error(`Engine SDK identity or Node host mismatch: ${engine.location}`);
    }
    if (selected && (selected.version !== engine.version || !sameHost(engine, selected)
        || (selected.revision && selected.revision !== engine.revision) || (selected.commitId && selected.commitId !== manifest.commitId))) {
        throw new Error('Downloaded Engine SDK manifest does not match the selected artifact');
    }
    checkEngineCompatibility(selection, root, 'web');
    try {
        validateEngineOutputs(engine.location, engine.version);
    } catch (error) {
        if (!selected?.name) throw error;
        throw new EngineArtifactUnavailable('Incomplete Engine SDK ' + selected.name + ': ' + error.message, selected);
    }
    await verifySdkFiles(engine.location, manifest);
    return { version: engine.version, platform: engine.platform, arch: engine.arch, nodeAbi: engine.nodeAbi, revision: engine.revision,
        ...(/^[a-f0-9]{40}$/.test(manifest.commitId) ? { commitId: manifest.commitId } : {}) };
}

async function downloadGithubZip(selected, archive, options) {
    const { download } = actionsApi(options);
    const response = await download(`/artifacts/${selected.artifactId}/zip`, AbortSignal.timeout(15 * 60_000));
    if (!response) throw new EngineArtifactUnavailable(`GitHub Engine SDK ZIP ${selected.artifactId} is unavailable`, selected);
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(archive, { flags: 'wx' }));
}

async function downloadEngineSdk({ root, repo, apiUrl, token, branch, artifactId, runId, engineVersion, engineCommit, downloadBase = process.env.DOWNLOAD_BASE_URL, tempDir = os.tmpdir(), fetcher = fetch, mirrorDownload = downloadFromMirror }) {
    const options = { repo, apiUrl, token, branch, artifactId, runId, policy: readPolicy(root), fetcher };
    let candidates;
    let archivedOnly = false;
    try {
        candidates = await findEngineArtifacts({ ...options, includeExpired: Boolean(downloadBase) });
    } catch (error) {
        if (runId || !downloadBase || !(error instanceof EngineArtifactUnavailable)) throw error;
        candidates = error.artifact ? [error.artifact] : await findArchivedEngineArtifacts(options);
        archivedOnly = true;
    }
    if (!candidates.length) throw new EngineArtifactUnavailable('No compatible Engine SDK artifact in the retained logs of approved GitHub Actions runs');
    let version = engineVersion || candidates[0].version;
    let expected;
    const visited = new Set();
    let mismatch;
    let missing;
    for (;;) {
        try {
            expected ??= expectedEngineCommit(root, version, engineCommit);
        } catch (error) {
            if (archivedOnly || artifactId || runId || engineVersion || !downloadBase || !(error instanceof EngineArtifactUnavailable)) throw error;
            // A retired baseline can still be listed after a newer release was archived.
            missing = error;
        }
        for (const selected of candidates) {
            if (!expected) break;
            if (selected.version !== version || visited.has(selected.artifactId)) continue;
            visited.add(selected.artifactId);
            if (selected.commitId && selected.commitId !== expected) {
                mismatch ??= commitMismatch(version, expected, selected.commitId);
                continue;
            }
            const workspace = await fs.promises.mkdtemp(path.join(tempDir, 'cocos-engine-sdk-'));
            let keep = false;
            try {
                const result = await readSelectedSdk({ root, selected, workspace, options, archivedOnly: archivedOnly || selected.expired, downloadBase, mirrorDownload });
                keep = result.receipt.commitId === expected;
                if (keep) return result;
                mismatch ??= commitMismatch(version, expected, result.receipt.commitId);
            } catch (error) {
                if (artifactId || !(error instanceof EngineArtifactUnavailable)) throw error;
                missing = error;
            } finally {
                if (!keep) await fs.promises.rm(workspace, { recursive: true, force: true });
            }
        }
        if (archivedOnly || artifactId || runId || !downloadBase) {
            const error = mismatch ?? missing ?? new EngineArtifactUnavailable(`Matrix run ${runId} did not produce Engine SDK ${version} for ${expected}`);
            if (expected) error.target = { version, commit: expected };
            throw error;
        }
        candidates = await findArchivedEngineArtifacts(options);
        // Retained logs can include a newer version whose Actions artifact has expired.
        if (!engineVersion && candidates.length && semver.gt(candidates[0].version, version)) {
            version = candidates[0].version;
            expected = undefined;
            mismatch = undefined;
            missing = undefined;
        } else if (!expected) {
            throw missing;
        }
        archivedOnly = true;
    }
}

function hashedArchiveName(engine, sha256) {
    return `cocos-engine-sdk-${engine.version}-${engine.platform}-${engine.arch}-node${engine.nodeAbi}-${sha256}.zip`;
}

async function readSelectedSdk({ root, selected, workspace, options, archivedOnly, downloadBase, mirrorDownload }) {
    const archive = path.join(workspace, 'engine.zip');
    const sdkPath = path.join(workspace, 'engine');
    let downloadSource = 'github';
    if (!archivedOnly) {
        try {
            await downloadGithubZip(selected, archive, options);
        } catch (error) {
            if (!downloadBase || !(error instanceof EngineArtifactUnavailable)) throw error;
            archivedOnly = true;
        }
    }
    let artifactName = selected.name;
    if (archivedOnly) {
        const mirror = sdkArchiveRoot(downloadBase, 'engine').href;
        try {
            downloadSource = await mirrorDownload(mirror, artifactName, archive, options.fetcher);
        } catch (error) {
            if (!(error instanceof EngineArtifactUnavailable)) throw error;
            artifactName = hashedArchiveName(selected, selected.digest.slice('sha256:'.length));
            await fs.promises.rm(archive, { force: true });
            downloadSource = await mirrorDownload(mirror, artifactName, archive, options.fetcher);
        }
    }
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
    if (`sha256:${hash.digest('hex')}` !== selected.digest) throw new Error('Engine SDK ZIP SHA-256 mismatch');
    await fs.promises.mkdir(sdkPath);
    extractEngineArchive(archive, sdkPath);
    const metadata = await validateReleaseEngine(root, sdkPath, selected);
    await fs.promises.rename(archive, path.join(workspace, artifactName));
    const receipt = { ...metadata, repository: options.repo, runId: selected.runId, artifactId: selected.artifactId,
        artifactName, zipSha256: selected.digest, downloadSource,
        ...(artifactName !== selected.name ? { githubArtifactName: selected.name } : {}) };
    const receiptPath = path.join(workspace, 'engine-sdk-selection.json');
    await fs.promises.writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    return { sdkPath, receiptPath, receipt };
}

function extractEngineArchive(archive, destination) {
    // Git for Windows can put GNU tar ahead of the ZIP-capable Windows tar.
    const tar = process.platform === 'win32' ? windowsTar : 'tar';
    execFileSync(tar, ['-xf', archive, '-C', destination], { stdio: 'inherit' });
}

async function stageReleaseEngine({ source, receipt, archive, destination }) {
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
        // The release preparation has already built the simulator.
        await packSdk({ kind: 'engine', source, output: destination, build: true, skipSimulator: true });
    }
}

async function prepareReleaseEngineArchive({ root = path.resolve(__dirname, '..'), source, receiptPath, receipt, publishDir }) {
    if (receiptPath) {
        if (!/^[\w.+-]+\.zip$/i.test(receipt?.artifactName) || !digestPattern.test(receipt.zipSha256)) {
            throw new Error('Engine SDK receipt must identify the original ZIP filename and SHA-256 for release metadata');
        }
        const original = path.join(path.dirname(path.resolve(receiptPath)), receipt.artifactName);
        const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cocos-release-engine-'));
        try {
            // Keep the exact validated ZIP for bundling and upload, even if the download directory changes.
            const file = path.join(workspace, receipt.artifactName);
            await fs.promises.copyFile(original, file, fs.constants.COPYFILE_FICLONE);
            const { sha256 } = await hashReleaseZip(file);
            if (`sha256:${sha256}` !== receipt.zipSha256) throw new Error(`Engine SDK ZIP SHA-256 mismatch: ${file}`);
            const snapshot = path.join(workspace, 'engine');
            await fs.promises.mkdir(snapshot);
            extractEngineArchive(file, snapshot);
            const identity = await validateReleaseEngine(root, snapshot);
            if (Object.entries(identity).some(([key, value]) => receipt[key] !== value) || identity.commitId !== receipt.commitId) {
                throw new Error('Engine SDK ZIP does not match the release receipt');
            }
            return { file, receipt, snapshot, workspace };
        } catch (error) {
            await fs.promises.rm(workspace, { recursive: true, force: true });
            throw error;
        }
    }

    const stage = await fs.promises.mkdtemp(path.join(publishDir, '.engine-zip-'));
    try {
        const snapshot = path.join(stage, 'engine');
        await stageReleaseEngine({ source, receipt, destination: snapshot });
        const identity = await validateReleaseEngine(root, snapshot, receipt);
        const archive = await zipArchive(snapshot, path.join(stage, 'engine.zip'), { includeRoot: false, exclude: [] });
        const { sha256 } = await hashReleaseZip(archive);
        const artifactName = hashedArchiveName(identity, sha256);
        const file = path.join(publishDir, artifactName);
        await fs.promises.rename(archive, file);
        return { file, receipt: { ...identity, artifactName, zipSha256: `sha256:${sha256}` } };
    } finally {
        await fs.promises.rm(stage, { recursive: true, force: true });
    }
}

async function selectForPublish(options, allowBuild) {
    try {
        return await downloadEngineSdk(options);
    } catch (error) {
        if (!allowBuild || options.artifactId || options.runId || !(error instanceof EngineArtifactUnavailable)) throw error;
        if (error.target) return { build: error.target };
        const policy = readPolicy(options.root);
        const sources = selectRefs(readEngineRefs(sourcePolicy.repository), [policy], sourcePolicy);
        const tagged = sources.filter(entry => entry.version && !matchEngineVersion(entry.version, policy).experimental)
            .sort((a, b) => semver.rcompare(a.version, b.version));
        const target = tagged[0] ?? sources.find(entry => entry.baseline);
        if (!target) throw new Error('No supported Engine source to build for this release');
        return { build: { version: target.version, commit: target.commit } };
    }
}

async function main() {
    const { values } = parseArgs({ options: { 'artifact-id': { type: 'string' }, 'allow-build': { type: 'boolean' } } });
    const result = await selectForPublish({
        root: path.resolve(__dirname, '..'), repo: process.env.GITHUB_REPOSITORY,
        apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com', token: process.env.GH_TOKEN,
        branch: process.env.ENGINE_SDK_DEFAULT_BRANCH, artifactId: values['artifact-id'] || undefined,
        runId: process.env.ENGINE_SDK_BUILD_RUN || undefined, engineCommit: process.env.ENGINE_SDK_EXPECTED_COMMIT || undefined,
        engineVersion: process.env.ENGINE_SDK_EXPECTED_VERSION || undefined,
        tempDir: process.env.RUNNER_TEMP,
    }, values['allow-build']);
    if (result.build) {
        console.log(`No verified SDK for Engine commit ${result.build.commit}. Requesting an Engine tag SDK matrix build.`);
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `build=true\ncommit=${result.build.commit}\nversion=${result.build.version ?? ''}\n`);
        return;
    }
    const { sdkPath, receiptPath, receipt } = result;
    console.log(`Selected ${receipt.artifactName} from Actions run ${receipt.runId}, artifact ${receipt.artifactId} (downloaded from ${receipt.downloadSource})`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `path=${sdkPath}\nreceipt=${receiptPath}\n`);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { expectedEngineCommit, commitMismatch, releaseArtifactName, selectEngineArtifact, findEngineArtifact, validateReleaseEngine, downloadEngineSdk, selectForPublish, prepareReleaseEngineArchive, stageReleaseEngine };
