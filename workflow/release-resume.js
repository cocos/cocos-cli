'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { Client } = require('basic-ftp');
const { hashReleaseZip, publishNpmReceipt } = require('./release-info');
const { sdkArchiveUrl, enginePartsFilename } = require('./sdk-archive-url');
const engineSdk = require('./release-engine-sdk');
const ftp = require('./release-ftp');
const management = require('./upload-release-info');
const { readNpmLayout, verifyNpmLayout } = require('./npm-release-layout');

const usage = 'npm run release:resume -- <YYMMDDhhmmss> [--electron <timestamp> | --node-only | --electron-only] [--publish-dir <dir>] [--upload]';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function findRelease(dir, prefix, stamp, suffix) {
    if (!/^\d{12}$/.test(stamp)) throw new Error(usage);
    const start = 'cocos-' + prefix + '-' + suffix + '-' + stamp + '-';
    const matches = fs.readdirSync(dir, { withFileTypes: true }).filter(entry =>
        entry.isDirectory() && entry.name.startsWith(start) && fs.existsSync(path.join(dir, entry.name, 'cli-info-' + suffix + '.json')));
    if (matches.length !== 1) {
        throw new Error('Expected one release directory matching ' + start + '* in ' + dir +
            (prefix === 'sdk' ? '. For different timestamps use --electron <timestamp> from the same build.' : ''));
    }
    return path.join(dir, matches[0].name);
}

async function verify(file, expected) {
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular ZIP file: ' + file);
    const { sha256 } = await hashReleaseZip(file);
    assert.equal('sha256:' + sha256, expected, 'SHA-256 mismatch for ' + file);
    console.log('Verified ' + path.basename(file));
    return sha256;
}

async function npmArchives(dir, releaseDir, version, base) {
    const archives = [];
    const receipts = [];
    for (const [type, zipFilename] of [
        ['npm-components', path.basename(releaseDir) + '-npm-components.zip'],
        ['npm-parts', enginePartsFilename(path.basename(releaseDir), version)],
    ]) {
        const record = path.join(releaseDir, type + '.json');
        const zipFile = path.join(dir, zipFilename);
        const file = zipFile.replace(/\.zip$/, '.json');
        // Both npm packages can be disabled. Never upload an unrecorded ZIP.
        if (![record, zipFile, file].some(name => fs.existsSync(name))) continue;
        const info = read(record);
        assert.equal(info.zipFilename, zipFilename, 'Unexpected archive in ' + record);
        const zipSha256 = await verify(zipFile, 'sha256:' + info.zipSha256);
        archives.push({ type, zipFile, zipSha256, layoutSha256: info.layoutSha256 });
        const data = { zipFilename, zipUrl: sdkArchiveUrl(base, type, zipFilename), zipSha256 };
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat) assert(stat.isFile(), 'Expected a regular upload receipt: ' + file);
        if (stat?.size) assert.deepEqual(read(file), data, 'Conflicting upload receipt ' + file);
        else receipts.push({ file, data, placeholder: stat });
    }
    return { archives, receipts };
}

async function completeReceipt({ file, data, placeholder }) {
    if (!placeholder) return publishNpmReceipt(file, data);
    // Older builds reserved an empty file before FTP. Never truncate a concurrent writer's receipt.
    const handle = await fs.promises.open(file, 'r+');
    try {
        const stat = await handle.stat();
        assert(stat.isFile() && stat.size === 0 && stat.nlink === 1
            && stat.dev === placeholder.dev && stat.ino === placeholder.ino, 'Conflicting upload receipt ' + file);
        await handle.writeFile(JSON.stringify(data, null, 2) + '\n');
    } finally {
        await handle.close();
    }
}

async function resume(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
        electron: { type: 'string' }, 'publish-dir': { type: 'string' },
        'node-only': { type: 'boolean' }, 'electron-only': { type: 'boolean' },
        upload: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) return console.log(usage + '\nPreview by default. --upload publishes to DEV, FAT and RELEASE.');
    if (positionals.length !== 1 || [values['node-only'], values['electron-only'], values.electron !== undefined].filter(Boolean).length > 1) {
        throw new Error(usage);
    }
    const suffix = { win32: 'win', darwin: 'mac' }[process.platform];
    if (!suffix) throw new Error('Run on the original Windows or macOS build host');
    const base = process.env.DOWNLOAD_BASE_URL;
    if (!base) throw new Error('Set DOWNLOAD_BASE_URL to the original release download root');
    if (values.upload) {
        if (process.env.npm_config_dry_run === 'true') throw new Error('Remove --upload to preview');
        ftp.validateFtpEnvironment();
        management.validateManagementEnvironment();
    }

    const dir = path.resolve(values['publish-dir'] ?? '.publish');
    const targets = [];
    if (!values['electron-only']) targets.push(['nodejs', findRelease(dir, 'cli', positionals[0], suffix)]);
    if (!values['node-only']) targets.push(['electron', findRelease(dir, 'sdk', values.electron ?? positionals[0], suffix)]);
    // release.js writes npm records next to the Node.js metadata, or Electron for an Electron-only build.
    const primary = targets[0][1];
    const receipt = read(path.join(primary, 'engine-sdk-selection.json'));
    assert.match(receipt.artifactName, /^[\w.+-]+\.zip$/i);
    const engine = read(path.join(primary, 'engine-info-' + suffix + '.json'));
    assert.equal(engine.url, sdkArchiveUrl(base, 'engine', receipt.artifactName), 'Engine download URL mismatch');
    const releases = [];
    const version = read(path.join(primary, 'cli-info-' + suffix + '.json')).version;
    for (const [type, releaseDir] of targets) {
        const info = read(path.join(releaseDir, 'cli-info-' + suffix + '.json'));
        assert.equal(info.version, version, 'CLI version mismatch');
        assert.equal(info.releaseType, type);
        assert.equal(info.platform, process.platform);
        assert.equal(info.arch, engine.arch);
        assert.equal(info.recommended_engine_version, receipt.version);
        if (releaseDir !== primary) {
            assert.deepEqual(read(path.join(releaseDir, 'engine-sdk-selection.json')), receipt, 'Engine selection mismatch');
            assert.deepEqual(read(path.join(releaseDir, 'engine-info-' + suffix + '.json')), engine, 'Engine metadata mismatch');
            if (['npm-components.json', 'npm-parts.json'].some(name => fs.existsSync(path.join(releaseDir, name)))) {
                throw new Error('Electron has its own npm records. Select targets from the same release.');
            }
        }
        const zipFile = releaseDir + '.zip';
        const zipUrl = sdkArchiveUrl(base, type, path.basename(zipFile));
        assert.equal(info.download_url, zipUrl, 'CLI download URL mismatch');
        releases.push({ type, releaseDir, zipFile, zipUrl, zipSha256: await verify(zipFile, info.hash) });
    }
    const requests = management.prepareBuiltReleases(releases, receipt);
    const { archives, receipts } = await npmArchives(dir, primary, receipt.version, base);
    const layout = await readNpmLayout(primary);
    await verifyNpmLayout(layout, { releaseDir: primary, version, base, archives });
    const archive = receipt.downloadSource === 'cdn'
        ? { receipt, reused: true }
        : await engineSdk.prepareReleaseEngineArchive({ archiveDir: dir, receipt });
    try {
        console.log(archive.reused ? 'Reusing CDN Engine SDK' : 'Verified Engine SDK', receipt.artifactName);
        console.log('Management targets: DEV, FAT, RELEASE');
        for (const request of requests) console.log(request.method, request.route);
        if (!values.upload) return console.log('Preview only. Add --upload to publish.');
        await ftp.uploadReleaseArchives(archive, [...releases, ...archives], process.env, new Client(300_000), layout);
        for (const receipt of receipts) await completeReceipt(receipt);
        await management.sendRequests(requests);
        const node = releases.find(target => target.type === 'nodejs');
        if (node) await ftp.publishWindowsCliManifest(node);
    } finally {
        if (archive.workspace) await fs.promises.rm(archive.workspace, { recursive: true, force: true });
    }
}

if (require.main === module) resume(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

module.exports = { resume };
