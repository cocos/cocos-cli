const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { readPolicy } = require('./engine-compatibility');
const { sdkArchiveUrl, cliIconUrl } = require('./sdk-archive-url');

const suffixes = { win32: 'win', darwin: 'mac' };
const digest = /^sha256:[a-f0-9]{64}$/i;
const environments = ['DEV', 'FAT', 'RELEASE'];

function readInfo(dir, kind, platform) {
    const file = path.join(dir, `${kind}-info-${suffixes[platform]}.json`);
    const info = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (info.platform !== platform) throw new Error(`Expected platform ${platform} in ${file}`);
    return info;
}

function requireFields(info, fields) {
    for (const field of fields) {
        if (typeof info[field] !== 'string' || !info[field].trim()) throw new Error(`Missing field: ${field}`);
    }
}

function checkUrl(value, field, protocols = ['http:', 'https:', 'ftp:', 'ftps:']) {
    if (!URL.canParse(value) || !protocols.includes(new URL(value).protocol)) {
        throw new Error(`Invalid download address for ${field}`);
    }
}

function validatePair(engine, cli) {
    if (engine && cli && (cli.recommended_engine_version !== engine.engineVersion || cli.arch !== engine.arch)) {
        throw new Error('CLI and Engine release metadata disagree on engine version or architecture');
    }
}

function prepareRequests(options) {
    const dir = options['release-dir'];
    const platform = options.platform ?? process.platform;
    const only = options.only ?? 'all';
    if (!dir) throw new Error('Specify --release-dir <release directory>');
    if (!Object.hasOwn(suffixes, platform)) throw new Error('Expected --platform win32 or darwin');
    if (!['all', 'engine', 'cli', 'compatibility'].includes(only)) throw new Error('Expected --only engine, cli, compatibility or all');

    const requests = [];
    const downloadBase = process.env.DOWNLOAD_BASE_URL;
    if (only === 'all' || only === 'engine') {
        const engine = readInfo(dir, 'engine', platform);
        engine.url = options['engine-url'] ?? engine.url;
        const receiptPath = path.join(dir, 'engine-sdk-selection.json');
        if (fs.existsSync(receiptPath)) {
            const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
            if (receipt?.zipSha256 !== `sha256:${engine.sha256}`) throw new Error('Engine ZIP hash differs from the selection record');
            // Older receipts only recorded the archive name and digest.
            for (const field of ['version', 'commitId', 'revision', 'platform', 'arch', 'nodeAbi']) {
                const value = field === 'version' ? engine.engineVersion : engine[field];
                if (Object.hasOwn(receipt, field) && receipt[field] !== value) {
                    throw new Error('Engine ' + field + ' differs from the selection record');
                }
            }
            if (!engine.url && downloadBase) engine.url = sdkArchiveUrl(downloadBase, 'engine', receipt.artifactName);
        }
        requireFields(engine, ['engineVersion', 'arch', 'nodeAbi', 'commitId', 'revision', 'sha256']);
        if (!/^[a-f0-9]{40}$/i.test(engine.commitId)) throw new Error('Expected a full Git SHA in commitId');
        if (!digest.test(engine.revision) || !/^[a-f0-9]{64}$/i.test(engine.sha256)) throw new Error('Invalid Engine revision or ZIP sha256');
        checkUrl(engine.url, 'url (--engine-url)');
        requests.push({ method: 'POST', route: '/v1/engine-sdk-artifacts', body: engine });
    }
    if (only !== 'engine') {
        const { releaseType, ...cli } = readInfo(dir, 'cli', platform);
        requireFields(cli, ['version']);
        if (only === 'all' || only === 'cli') {
            if (releaseType !== 'electron') {
                throw new Error('PinK CLI registration requires releaseType "electron". Use the Electron release directory or --only engine.');
            }
            cli.download_url = options['cli-url'] ?? cli.download_url;
            if (!cli.download_url) {
                const name = path.basename(path.resolve(dir));
                cli.download_url = sdkArchiveUrl(downloadBase, releaseType, name + '.zip');
            }
            cli.icon = options.icon ?? (cli.icon || cliIconUrl(downloadBase));
            requireFields(cli, ['arch', 'name', 'pink_version', 'vscode_version_range', 'recommended_engine_version']);
            if (!digest.test(cli.hash)) throw new Error('Expected a sha256-prefixed CLI ZIP hash');
            checkUrl(cli.download_url, 'download_url (--cli-url)');
            if (cli.icon) checkUrl(cli.icon, 'icon', ['http:', 'https:']);
            requests.push({ method: 'POST', route: '/v1/cli-releases', body: cli });
        }
        if (only === 'all' || only === 'compatibility') {
            const { schemaVersion, stable, prereleases } = readPolicy(dir);
            requests.push({
                method: 'PUT',
                route: `/v1/cli-releases/${encodeURIComponent(cli.version)}/engine-compatibility`,
                body: { schemaVersion, stable, prereleases },
            });
        }
    }
    if (only === 'all') validatePair(requests[0].body, requests[1].body);
    return requests;
}

function targetFor(name, dryRun) {
    const key = `MANAGEMENT_URL_${name}`;
    if (!process.env[key]) throw new Error(`Set ${key} to the management service origin`);
    if (!URL.canParse(process.env[key])) throw new Error(`Invalid URL in ${key}. Include http:// or https:// before the hostname`);
    const base = new URL(process.env[key]);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
        throw new Error(`Expected an HTTP or HTTPS origin for ${key}`);
    }
    const secret = process.env[`SUD_AUTH_CLIENT_SECRET_${name}`] || process.env.SUD_AUTH_CLIENT_SECRET;
    if (!dryRun && !secret) throw new Error(`Set SUD_AUTH_CLIENT_SECRET_${name} or SUD_AUTH_CLIENT_SECRET`);
    return { name, base, secret };
}

function validateManagementEnvironment() {
    for (const name of environments) targetFor(name, false);
}

async function upload({ name, base, secret }, requests) {
    for (const { method, route, body } of requests) {
        console.log(`[${name}] ${method} ${route}`);
        const response = await fetch(new URL(route, base), {
            method,
            headers: { 'content-type': 'application/json', 'sud-auth-client': 'pink', 'sud-auth-client-secret': secret },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: AbortSignal.timeout(30000),
        });
        if (!response.ok) throw new Error(`${method} ${route} failed (HTTP ${response.status})`);
        console.log(`[${name}] ${method} ${route} HTTP ${response.status}`);
    }
}

async function sendRequests(requests, { env, 'dry-run': dryRun } = {}) {
    const names = env ? [env.toUpperCase()] : environments;
    if (!environments.includes(names[0])) throw new Error('Expected --env DEV, FAT or RELEASE');
    const targets = names.map(name => targetFor(name, dryRun));
    if (dryRun) {
        console.log(JSON.stringify({ targets: targets.map(t => ({ name: t.name, origin: t.base.origin })), requests }, null, 2));
        return;
    }
    const results = await Promise.allSettled(targets.map(target => upload(target, requests)));
    const failures = results.flatMap((result, i) => result.status === 'rejected' ? [`[${names[i]}] ${result.reason.message}`] : []);
    if (failures.length) throw new Error(failures.join('\n'));
}

// All targets in one release share the selected Engine and the CLI compatibility policy.
function prepareBuiltReleases(results, engineReceipt) {
    const archives = results.filter(result => result.zipFile && result.zipUrl);
    if (!archives.length) return [];
    const shared = { 'release-dir': archives[0].releaseDir };
    const requests = [];
    if (engineReceipt?.artifactName || engineReceipt?.zipSha256) {
        requests.push(...prepareRequests({ ...shared, only: 'engine' }));
    }
    const pink = archives.find(result => result.type === 'electron');
    if (pink) {
        requests.push(...prepareRequests({ 'release-dir': pink.releaseDir, only: 'cli', 'cli-url': pink.zipUrl }));
        requests.push(...prepareRequests({ 'release-dir': pink.releaseDir, only: 'compatibility' }));
    }
    const engine = requests.find(request => request.route === '/v1/engine-sdk-artifacts')?.body;
    const cli = requests.find(request => request.route === '/v1/cli-releases')?.body;
    if (engine && engineReceipt.zipSha256 !== 'sha256:' + engine.sha256) throw new Error('Engine ZIP hash changed before publishing');
    if (cli && pink.zipSha256 && cli.hash !== 'sha256:' + pink.zipSha256) throw new Error('CLI ZIP hash changed before publishing');
    validatePair(engine, cli);
    return requests;
}

async function publishBuiltReleases(results, engineReceipt) {
    const requests = prepareBuiltReleases(results, engineReceipt);
    if (requests.length) await sendRequests(requests);
}

async function main() {
    const string = { type: 'string' };
    const { values } = parseArgs({ options: {
        'release-dir': string, platform: string, only: string, env: string,
        'engine-url': string, 'cli-url': string, icon: string, 'dry-run': { type: 'boolean' },
    } });
    await sendRequests(prepareRequests(values), values);
}

if (require.main === module) main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

module.exports = { publishBuiltReleases, prepareBuiltReleases, validateManagementEnvironment, sendRequests };
