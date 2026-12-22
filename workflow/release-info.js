const fs = require('fs-extra');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { publishArchive, readGitCommit } = require('./utils');
const { sdkArchiveUrl, cliIconUrl } = require('./sdk-archive-url');

async function hashReleaseZip(zipFile) {
    const md5 = createHash('md5');
    const sha256 = createHash('sha256');
    for await (const chunk of fs.createReadStream(zipFile)) {
        md5.update(chunk);
        sha256.update(chunk);
    }
    return { md5: md5.digest('hex'), sha256: sha256.digest('hex') };
}

async function writeReleaseInfo(releaseDir, { type, enginePath, receipt, zipSha256, downloadBase = process.env.DOWNLOAD_BASE_URL }) {
    const cli = await fs.readJson(path.join(releaseDir, 'package.json'));
    const host = { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules };
    const suffix = { win32: 'win', darwin: 'mac' }[host.platform] ?? host.platform;
    const engine = receipt ?? {
        ...host,
        version: (await fs.readJson(path.join(enginePath, 'package.json'))).version,
        commitId: readGitCommit(enginePath),
    };
    await fs.writeJson(path.join(releaseDir, `engine-info-${suffix}.json`), {
        engineVersion: engine.version,
        commitId: engine.commitId ?? '',
        revision: engine.revision ?? '',
        platform: engine.platform,
        arch: engine.arch,
        nodeAbi: engine.nodeAbi,
        url: sdkArchiveUrl(downloadBase, 'engine', receipt?.artifactName),
        sha256: /^sha256:[a-f0-9]{64}$/.test(engine.zipSha256) ? engine.zipSha256.slice(7) : '',
    }, { spaces: 2 });
    await fs.writeJson(path.join(releaseDir, `cli-info-${suffix}.json`), {
        version: cli.version,
        releaseType: type,
        platform: host.platform,
        arch: host.arch,
        download_url: sdkArchiveUrl(downloadBase, type, zipSha256 && path.basename(releaseDir) + '.zip'),
        name: cli.displayName ?? cli.name,
        description: cli.description ?? '',
        icon: cliIconUrl(downloadBase),
        author: typeof cli.author === 'string' ? cli.author : cli.author?.name ?? '',
        pink_version: cli.engines?.pink ?? '',
        vscode_version_range: cli.engines?.vscode ?? '',
        hash: zipSha256 ? `sha256:${zipSha256}` : '',
        recommended_engine_version: engine.version,
    }, { spaces: 2 });
}

// Keep the final receipt absent until FTP succeeds and the JSON is complete.
async function publishNpmReceipt(file, data) {
    const staging = await fs.mkdtemp(path.join(path.dirname(file), '.npm-receipt-'));
    try {
        const staged = path.join(staging, 'receipt.json');
        await fs.writeJson(staged, data, { spaces: 2, flag: 'wx', mode: 0o600 });
        await publishArchive(staged, file);
    } finally {
        await fs.remove(staging);
    }
}

module.exports = { hashReleaseZip, writeReleaseInfo, publishNpmReceipt };
