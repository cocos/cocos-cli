#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function git(args, cwd, exec = execFileSync) {
    return exec('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function remoteTagCommit(repo, tag, exec = execFileSync) {
    const output = exec('git', ['ls-remote', repo, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const peeled = lines.find(line => line.endsWith(`refs/tags/${tag}^{}`));
    const direct = lines.find(line => line.endsWith(`refs/tags/${tag}`));
    const match = peeled || direct;
    return match ? match.split(/\s+/)[0] : undefined;
}

function inspectEngineSource({ root = path.resolve(__dirname, '..'), exec = execFileSync } = {}) {
    const repo = JSON.parse(fs.readFileSync(path.join(root, 'repo.json'), 'utf8').replace(/^\uFEFF/, ''));
    const engine = path.resolve(root, repo.engine.dist);
    const external = path.resolve(root, repo.external.dist);
    if (!fs.existsSync(path.join(engine, 'package.json')) || !fs.existsSync(path.join(engine, '.git'))) {
        return { ready: false, reason: 'Cached engine source is incomplete.' };
    }
    if (!fs.existsSync(path.join(engine, 'node_modules'))) {
        return { ready: false, reason: 'Cached engine dependencies are missing.' };
    }
    if (!fs.existsSync(path.join(external, '.git')) || !fs.existsSync(path.join(external, 'emscripten', 'external-wasm.d.ts'))) {
        return { ready: false, reason: 'Cached native external dependencies are incomplete.' };
    }
    try {
        const engineHead = git(['rev-parse', 'HEAD'], engine, exec);
        const externalHead = git(['rev-parse', 'HEAD'], external, exec);
        const engineRemote = remoteTagCommit(repo.engine.repo, repo.engine.tag, exec);
        const externalRemote = remoteTagCommit(repo.external.repo, repo.external.tag, exec);
        if (!engineRemote || engineHead !== engineRemote) {
            return { ready: false, reason: 'Engine tag no longer matches the cached checkout.' };
        }
        if (!externalRemote || externalHead !== externalRemote) {
            return { ready: false, reason: 'Native external tag no longer matches the cached checkout.' };
        }
        return { ready: true, reason: 'Cached engine source matches repo.json tags.' };
    } catch (error) {
        return { ready: false, reason: `Unable to verify cached engine tags: ${error.message}` };
    }
}

if (require.main === module) {
    const result = inspectEngineSource();
    console.log(result.reason);
    process.exitCode = result.ready ? 0 : 1;
}

module.exports = { inspectEngineSource, remoteTagCommit };
