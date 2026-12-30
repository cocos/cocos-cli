'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('fs-extra');
const semver = require('semver');

// Resolve once per release, including shallow checkouts and worktrees. A local
// tracking ref may be stale or absent when a new beta branch is created.
function mainReleaseVersion(root, env = process.env) {
    if (!fs.existsSync(path.join(root, '.git'))) return;
    const git = (...args) => execFileSync('git', args, {
        cwd: root, encoding: 'utf8', timeout: 60000, stdio: 'pipe', env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
    const branch = git('branch', '--show-current');
    if (branch !== 'main' && !(branch === '' && env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF === 'refs/heads/main')) return;

    // A developer's origin can be a fork. Prefer the upstream cocos/cocos-cli remote.
    const upstream = git('remote', '-v').match(/^(\S+)\s+\S*github\.com[:/]cocos\/cocos-cli(?:\.git)?\s+\(fetch\)$/im);
    const remote = upstream?.[1] || git('for-each-ref', '--format=%(upstream:remotename)', 'refs/heads/main') || 'origin';
    let refs;
    try {
        refs = git('ls-remote', '--heads', '--', remote, 'refs/heads/v*-beta.*');
    } catch (error) {
        throw new Error('Cannot determine main release version: failed to query beta branches on ' + remote, { cause: error });
    }
    const versions = [];
    for (const line of refs.split(/\r?\n/)) {
        const version = line.match(/\trefs\/heads\/v(\d+\.\d+\.\d+-beta\.\d+)$/)?.[1];
        if (version && semver.valid(version)) versions.push(version);
    }
    const latest = versions.sort(semver.rcompare)[0];
    if (!latest) throw new Error('Cannot determine main release version: no vX.Y.Z-beta.N branches on ' + remote);
    return semver.inc(latest, 'prerelease');
}

// Apply the same version to both targets before npm install and ZIP creation.
// The CLI entry point, release metadata and npm components read the staged package.
async function stampReleaseVersion(dir, version) {
    const manifest = path.join(dir, 'package.json');
    const pkg = await fs.readJson(manifest);
    pkg.version = version;
    await fs.writeJson(manifest, pkg, { spaces: 4 });

    const lockFile = path.join(dir, 'package-lock.json');
    if (await fs.pathExists(lockFile)) {
        const lock = await fs.readJson(lockFile);
        lock.version = version;
        if (lock.packages?.['']) lock.packages[''].version = version;
        await fs.writeJson(lockFile, lock, { spaces: 4 });
    }
    const sceneFile = path.join(dir, 'dist/browser-runtime/manifest.json');
    if (await fs.pathExists(sceneFile)) {
        const scene = await fs.readJson(sceneFile);
        scene.cliVersion = version;
        await fs.writeJson(sceneFile, scene, { spaces: 2 });
    }
}

module.exports = { mainReleaseVersion, stampReleaseVersion };
