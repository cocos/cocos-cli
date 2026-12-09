'use strict';

const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { createInterface } = require('node:readline');
const { runCommand } = require('./utils');

function git(directory, args) {
    try {
        return execFileSync('git', ['-C', directory, '-c', 'protocol.ext.allow=never', ...args], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 120000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        }).trim();
    } catch (error) {
        throw new Error('Platform protection git ' + args[0] + ' failed (' + (error.code || error.status) + ')');
    }
}

function repositoryIdentity(url) {
    const github = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+)\/?$/i.exec(url);
    return github ? github[1].replace(/\.git$/i, '').toLowerCase() : url;
}

async function checkoutMain(parent, directory, repository) {
    const entry = await fs.lstat(directory).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (!entry) {
        git(parent, ['clone', '--single-branch', '--branch', 'main', '--', repository, directory]);
        return;
    }
    if (!entry.isDirectory() || !await fs.lstat(join(directory, '.git')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    })) {
        throw new Error('Expected a Git checkout at ' + directory);
    }
    const remotes = git(directory, ['remote']).split(/\r?\n/).filter(Boolean);
    const identity = repositoryIdentity(repository);
    if (!remotes.some(remote => repositoryIdentity(git(directory, ['remote', 'get-url', '--', remote])) === identity)) {
        throw new Error('No remote in the platform protection checkout matches COCOS_PLATFORM_PROTECTION_REPO');
    }
    if (git(directory, ['status', '--porcelain', '--untracked-files=normal'])) {
        throw new Error('The platform protection checkout has local changes: ' + directory);
    }
    git(directory, ['fetch', '--no-tags', '--', repository, 'refs/heads/main']);
    const commit = git(directory, ['rev-parse', '--verify', 'FETCH_HEAD']);
    if (git(directory, ['branch', '--list', 'main'])) {
        if (git(directory, ['rev-list', '--count', commit + '..refs/heads/main']) !== '0') {
            throw new Error('Local platform protection main has commits outside the configured remote main: ' + directory);
        }
        git(directory, ['switch', 'main']);
        git(directory, ['merge', '--ff-only', commit]);
    } else {
        git(directory, ['switch', '--create', 'main', commit]);
    }
    if (git(directory, ['rev-parse', 'HEAD']) !== commit) throw new Error('Platform protection checkout does not match remote main');
}

async function runPublisher(directory) {
    const manifest = JSON.parse(await fs.readFile(join(directory, 'package.json'), 'utf8'));
    if (manifest.name !== 'cocos-platform-protection' || !manifest.scripts?.release) {
        throw new Error('The configured checkout does not provide the cocos-platform-protection release script');
    }
    const npm = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath]
        : process.platform === 'win32' ? ['cmd.exe', '/d', '/c', 'npm.cmd'] : ['npm'];
    const [executable, ...prefix] = npm;
    await runCommand(executable, [...prefix, 'ci', '--omit=dev', '--ignore-scripts'], { cwd: directory, shell: false });

    const env = { ...process.env };
    delete env.GITHUB_STEP_SUMMARY;
    const child = spawn(executable, [...prefix, 'run', 'release'], {
        cwd: directory, env, stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true,
    });
    let lockSha256;
    const downloadBase = process.env.COCOS_NPM_URL?.trim();
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
        console.log(downloadBase ? line.replaceAll(downloadBase, '[platform CDN]') : line);
        const match = /^COCOS_PLATFORM_RELEASE_LOCK_SHA256=([a-f0-9]{64})$/.exec(line);
        if (match) lockSha256 = match[1];
    });
    await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error('Platform protection npm run release failed (' + (signal || code) + ')'));
        });
    });
    if (!lockSha256) throw new Error('Platform protection did not report the published lock SHA-256');
    return lockSha256;
}

async function republishPlatformNpm(root, repository) {
    const parent = dirname(await fs.realpath(root));
    const directory = join(parent, 'cocos-platform-protection');
    const lock = join(parent, '.cocos-platform-protection-release.lock');
    try {
        await fs.mkdir(lock);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw new Error('A platform protection release already holds ' + lock);
    }
    try {
        await checkoutMain(parent, directory, repository);
        return await runPublisher(directory);
    } finally {
        await fs.rmdir(lock);
    }
}

module.exports = { republishPlatformNpm };
