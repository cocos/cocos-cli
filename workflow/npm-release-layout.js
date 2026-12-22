'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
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
    await fs.writeFile(path.join(releaseDir, layoutRecord), JSON.stringify({ name, host, files }, null, 2) + '\n', { flag: 'wx' });
    return { root, name, files };
}

async function readNpmLayout(releaseDir) {
    const content = await fs.readFile(path.join(releaseDir, layoutRecord), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (content === undefined) return;
    const { host, name, files } = JSON.parse(content);
    assert.equal(host, process.platform + '-' + process.arch, 'Use the original build host for npm layout upload');
    assert(/^(?:mac|win)-\d{14}-[\w.+-]+$/.test(name), 'Invalid npm layout name');
    const root = path.join(releaseDir, host);
    assert.deepEqual(await describeLayout(root), files, 'Npm layout contents changed since release');
    return { root, name, files };
}

module.exports = { npmLayoutName, finishNpmLayout, readNpmLayout };
