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
const { checkEngineCompatibility, matchEngineVersion, readPolicy } = require('./engine-compatibility');
const { resolveEngineSelection } = require('./engine-path');
const { describeArtifact, validateManifest } = require('./sdk-matrix');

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

function releaseArtifactName(engine, timestamp, shardId) {
    if (!['win32', 'darwin'].includes(engine.platform) || !semver.valid(engine.version)
        || !/^[a-z0-9]+$/.test(engine.arch) || !/^\d+$/.test(engine.nodeAbi)
        || !/^\d{8}$/.test(timestamp) || !/^target-\d+-engine-\d+$/.test(shardId)) {
        throw new Error('Invalid Engine SDK release artifact identity');
    }
    const platform = engine.platform === 'win32' ? 'win' : 'mac';
    return `cocos-engine-sdk-${platform}-${timestamp}-${engine.version}-${engine.arch}-node${engine.nodeAbi}-${shardId}.zip`;
}

function selectEngineArtifact(candidates, policy, platform = host()) {
    const eligible = [];
    for (const { run, artifact } of candidates) {
        const match = /^cocos-engine-sdk-(win|mac)-\d{8}-(.+)-([a-z0-9]+)-node(\d+)-target-\d+-engine-\d+\.zip$/.exec(artifact.name);
        if (!match || artifact.expired || (artifact.size_in_bytes !== undefined && artifact.size_in_bytes <= 0) || !digestPattern.test(artifact.digest)) continue;
        const [, system, version, arch, nodeAbi] = match;
        const identity = { platform: system === 'win' ? 'win32' : 'darwin', arch, nodeAbi };
        const supported = matchEngineVersion(version, policy);
        if (!sameHost(identity, platform) || !supported.supported || supported.experimental) continue;
        eligible.push({
            ...identity, version, runId: run.id, artifactId: artifact.id, name: artifact.name, digest: artifact.digest,
            createdAt: artifact.created_at,
        });
    }
    return eligible.sort((a, b) => semver.rcompare(a.version, b.version)
        || Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.artifactId - a.artifactId)[0];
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

async function findEngineArtifact({ artifactId, policy, platform = host(), ...options }) {
    if (artifactId !== undefined && !/^[1-9]\d*$/.test(artifactId)) throw new Error('Invalid Engine SDK artifact ID');
    const { json, list, approvedJobs, successfulRuns } = actionsApi(options);
    let candidates;
    if (artifactId) {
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
            if (selectEngineArtifact(matches, policy, platform) && (await approvedJobs(run)).length) candidates.push(...matches);
        }
    }
    const selected = selectEngineArtifact(candidates, policy, platform);
    if (!selected) {
        const message = `No compatible Engine SDK artifact for ${platform.platform}/${platform.arch}/Node ABI ${platform.nodeAbi}`;
        if (artifactId) throw new Error(`${message} with ID ${artifactId}`);
        throw new EngineArtifactUnavailable(`${message}. Run Engine tag SDK matrix on ${options.branch} with cli_ref empty.`);
    }
    return selected;
}

async function downloadFromMirror(root, name, destination, fetcher) {
    const url = new URL(root);
    if (!['ftp:', 'ftps:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('ENGINE_SDK_FTP_ROOT must be an FTP, FTPS or HTTPS directory URL for anonymous downloads');
    }
    if (!/^[\w.+-]+\.zip$/.test(name)) throw new Error('Invalid Engine SDK ZIP name for mirror download');
    if (url.protocol === 'https:') {
        url.pathname = url.pathname.replace(/\/+$/, '') + '/';
        const file = new URL(encodeURIComponent(name), url);
        const response = await fetcher(file, { signal: AbortSignal.timeout(15 * 60_000) });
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
        await client.downloadTo(destination, path.posix.join(directory, name));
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

async function findArchivedEngineArtifact({ artifactId, policy, ...options }) {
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
                if (selected) return selected;
                if (matched.length) throw new Error(`Engine SDK artifact ${artifactId} is incompatible with this CLI or host`);
            } else candidates.push(...entries);
        }
    }
    const selected = selectEngineArtifact(candidates, policy);
    if (!selected) throw new Error('No compatible Engine SDK artifact in the retained logs of approved GitHub Actions runs');
    return selected;
}

async function validateReleaseEngine(root, sdkPath, selected) {
    const selection = resolveEngineSelection(root, { explicitPath: sdkPath });
    const engine = await describeArtifact(selection.path, 'engine');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(engine.location, 'engine-sdk.json'), 'utf8'));
    validateManifest(manifest, engine, 'engine');
    if (selection.version !== engine.version || !sameHost(engine, host())) {
        throw new Error(`Engine SDK identity or Node host mismatch: ${engine.location}`);
    }
    if (selected && (selected.version !== engine.version || !sameHost(engine, selected))) {
        throw new Error('Downloaded Engine SDK manifest does not match the selected artifact');
    }
    checkEngineCompatibility(selection, root, 'web');
    return { version: engine.version, platform: engine.platform, arch: engine.arch, nodeAbi: engine.nodeAbi, revision: engine.revision,
        ...(/^[a-f0-9]{40}$/.test(manifest.commitId) ? { commitId: manifest.commitId } : {}) };
}

async function downloadGithubZip(selected, archive, options) {
    const { download } = actionsApi(options);
    const response = await download(`/artifacts/${selected.artifactId}/zip`, AbortSignal.timeout(15 * 60_000));
    if (!response) throw new EngineArtifactUnavailable(`GitHub Engine SDK ZIP ${selected.artifactId} is unavailable`, selected);
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(archive, { flags: 'wx' }));
}

async function downloadEngineSdk({ root, repo, apiUrl, token, branch, artifactId, ftpRoot, tempDir = os.tmpdir(), fetcher = fetch, mirrorDownload = downloadFromMirror }) {
    const options = { repo, apiUrl, token, branch, artifactId, policy: readPolicy(root), fetcher };
    const workspace = await fs.promises.mkdtemp(path.join(tempDir, 'cocos-engine-sdk-'));
    const archive = path.join(workspace, 'engine.zip');
    const sdkPath = path.join(workspace, 'engine');
    let selected;
    let downloadSource = 'github';
    try {
        selected = await findEngineArtifact(options);
        await downloadGithubZip(selected, archive, options);
    } catch (error) {
        if (!ftpRoot || !(error instanceof EngineArtifactUnavailable)) throw error;
        selected = error.artifact ?? await findArchivedEngineArtifact(options);
        downloadSource = await mirrorDownload(ftpRoot, selected.name, archive, fetcher);
    }
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
    if (`sha256:${hash.digest('hex')}` !== selected.digest) throw new Error('Engine SDK ZIP SHA-256 mismatch');
    await fs.promises.mkdir(sdkPath);
    // Git for Windows can put GNU tar ahead of the ZIP-capable Windows tar.
    const tar = process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
    execFileSync(tar, ['-xf', archive, '-C', sdkPath], { stdio: 'inherit' });
    await fs.promises.unlink(archive);
    const metadata = await validateReleaseEngine(root, sdkPath, selected);
    const receipt = { ...metadata, repository: repo, runId: selected.runId, artifactId: selected.artifactId,
        artifactName: selected.name, zipSha256: selected.digest, downloadSource };
    const receiptPath = path.join(workspace, 'engine-sdk-selection.json');
    await fs.promises.writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    return { sdkPath, receiptPath, receipt };
}

async function main() {
    const { values } = parseArgs({ options: { 'artifact-id': { type: 'string' } } });
    const { sdkPath, receiptPath, receipt } = await downloadEngineSdk({
        root: path.resolve(__dirname, '..'), repo: process.env.GITHUB_REPOSITORY,
        apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com', token: process.env.GH_TOKEN,
        branch: process.env.ENGINE_SDK_DEFAULT_BRANCH, artifactId: values['artifact-id'] || undefined,
        tempDir: process.env.RUNNER_TEMP, ftpRoot: process.env.ENGINE_SDK_FTP_ROOT,
    });
    console.log(`Selected ${receipt.artifactName} from Actions run ${receipt.runId}, artifact ${receipt.artifactId} (downloaded from ${receipt.downloadSource})`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `path=${sdkPath}\nreceipt=${receiptPath}\n`);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { releaseArtifactName, selectEngineArtifact, findEngineArtifact, validateReleaseEngine, downloadEngineSdk };
