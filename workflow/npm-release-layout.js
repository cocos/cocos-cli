'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { sdkArchiveRoot } = require('./sdk-archive-url');
const { sha256File } = require('./platform-npm-record.cjs');

const layoutRecord = 'npm-layout.json';
const hosts = { darwin: 'mac', win32: 'win' };

function npmLayoutName(releaseName, version, platform = process.platform) {
    const stamp = /^cocos-(?:cli|sdk)-(?:mac|win)-(\d{12})-/.exec(releaseName)?.[1];
    const time = stamp ? '20' + stamp : new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const suffix = version.replace(/^\d+\.\d+\.\d+-/, '');
    const name = hosts[platform] + '-' + time + '-' + suffix;
    assert(hosts[platform] && /^(?:mac|win)-\d{14}-[\w.+-]+$/.test(name), 'Invalid npm layout name: ' + name);
    return name;
}

function npmRegistryUrls(base, name, hasParts) {
    const root = new URL(name + '/', sdkArchiveRoot(base, 'npm-components'));
    if (root.protocol !== 'https:') return;
    return {
        registry: new URL('cli-registry/', root).href,
        engineRegistry: hasParts ? new URL('engine-registry/', root).href : undefined,
    };
}

async function listFiles(root, relative = '') {
    assert((await fs.lstat(root)).isDirectory(), 'Expected a regular npm layout directory: ' + root);
    const entries = await fs.readdir(root, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        assert(/^[\w.+-]+$/.test(entry.name) && !entry.name.startsWith('.'), 'Invalid npm layout file: ' + entry.name);
        const name = relative + entry.name;
        const file = path.join(root, entry.name);
        if (entry.isDirectory()) files.push(...await listFiles(file, name + '/'));
        else {
            assert(entry.isFile(), 'Expected a regular npm layout file: ' + file);
            files.push({ name, sha256: await sha256File(file) });
        }
    }
    return files;
}

async function describeLayout(root) {
    const files = await listFiles(root);
    files.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    const names = new Set(files.map(file => file.name));
    assert(names.has('cli-registry/index.json') || names.has('engine-registry/index.json'), 'Missing npm registry index');
    assert(files.every(file => /^(?:(?:cli|engine)-registry\/.+\.(?:json|tgz)|npm\/[\w.+-]+\.tgz)$/.test(file.name)),
        'Unexpected npm layout contents');
    return files;
}

async function finishNpmLayout(releaseDir, staging, name) {
    const host = process.platform + '-' + process.arch;
    const files = await describeLayout(staging);
    const root = path.join(releaseDir, host);
    // The release directory is owned by this build. Keep the layout with its ZIPs for retention and resume.
    await fs.rename(staging, root);
    const content = JSON.stringify({ name, host, files }, null, 2) + '\n';
    await fs.writeFile(path.join(releaseDir, layoutRecord), content, { flag: 'wx' });
    return { root, name, files, layoutSha256: createHash('sha256').update(content).digest('hex') };
}

async function readNpmLayout(releaseDir) {
    const content = await fs.readFile(path.join(releaseDir, layoutRecord), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (content === undefined) {
        // Older ZIP-only releases have neither a layout record nor a host directory.
        const entries = await fs.readdir(releaseDir);
        assert(!entries.some(entry => /^(win32|darwin)-[\w]+$/.test(entry)), 'Missing ' + layoutRecord);
        return;
    }
    const { host, name, files } = JSON.parse(content);
    assert.equal(host, process.platform + '-' + process.arch, 'Use the original build host for npm layout upload');
    assert(/^(?:mac|win)-\d{14}-[\w.+-]+$/.test(name), 'Invalid npm layout name');
    const root = path.join(releaseDir, host);
    assert.deepEqual(await describeLayout(root), files, 'Npm layout contents changed since release');
    return { root, name, files, layoutSha256: createHash('sha256').update(content).digest('hex') };
}

async function verifyNpmLayout(layout, { releaseDir, version, base, archives }) {
    for (const archive of archives) {
        if (archive.layoutSha256 !== undefined) {
            assert(layout, 'Missing ' + layoutRecord);
            assert.equal(archive.layoutSha256, layout.layoutSha256, 'Npm layout record changed since release');
        }
    }
    if (!layout) return;
    assert.equal(layout.name, npmLayoutName(path.basename(releaseDir), version), 'Unexpected npm layout destination');
    const components = archives.some(item => item.type === 'npm-components');
    const parts = archives.some(item => item.type === 'npm-parts');
    const names = layout.files.map(file => file.name);
    assert.equal(names.includes('cli-registry/index.json'), components, 'CLI registry does not match npm ZIPs');
    assert.equal(names.includes('engine-registry/index.json'), parts, 'Engine registry does not match npm ZIPs');
    const entries = names.filter(name => name.startsWith('npm/'));
    assert.equal(entries.length, components ? 1 : 0, 'Unexpected npm entry count');
    if (!components) return;

    // Read only the embedded marker; never extract the archive during resume.
    const chunks = [];
    let markers = 0;
    await require('tar').t({
        file: path.join(layout.root, entries[0]), strict: true,
        onReadEntry(entry) {
            if (entry.path !== 'package/cli-entry.json') return;
            markers++;
            if (entry.type === 'File' && entry.size <= 65536) entry.on('data', chunk => chunks.push(chunk));
        },
    });
    assert(markers === 1 && chunks.length, 'Invalid npm entry marker');
    const marker = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const expected = npmRegistryUrls(base, layout.name, parts);
    assert.equal(marker.cliVersion, version, 'Npm entry CLI version mismatch');
    assert.equal(marker.registry, expected?.registry, 'Npm entry CLI registry URL mismatch');
    assert.equal(marker.engineRegistry, expected?.engineRegistry, 'Npm entry Engine registry URL mismatch');
}

module.exports = { npmLayoutName, npmRegistryUrls, finishNpmLayout, readNpmLayout, verifyNpmLayout };
