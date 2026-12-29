'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { readToolProfile, realPath, toolProfile } = require('./engine-selection.cjs');

const RECORD = '.cocos-agent/agent-release.json';
const PACKAGE = 'cocos-game-development';
const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const sha = data => createHash('sha256').update(data).digest('hex');
const toolFile = name => !name.endsWith('.py') && !/^(?:test[_.-]|.+\.test\.)/.test(path.basename(name));

function releaseFiles(source, include) {
    if (!lstat(source)?.isDirectory()) throw new Error(`分发目录无效：${source}`);
    const files = new Map();
    function walk(dir, prefix = '') {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === '__pycache__' || entry.name === '.DS_Store') continue;
            const filename = path.join(dir, entry.name);
            const relative = `${prefix}${entry.name}`;
            if (entry.isDirectory()) {
                walk(filename, `${relative}/`);
            } else if (!entry.isFile()) {
                throw new Error(`分发包内含非常规文件：${filename}`);
            } else if (include(relative)) {
                files.set(relative, { data: fs.readFileSync(filename), mode: fs.statSync(filename).mode & 0o777 });
            }
        }
    }
    walk(source);
    return files;
}

// Read only distribution data on startup. A source checkout may move forward
// without changing package.json. Ignore tests and Git line-ending conversions.
function release(root) {
    const cli = path.resolve(root, '../../..');
    const manifest = path.join(cli, 'package.json');
    const version = lstat(manifest)?.isFile() ? JSON.parse(fs.readFileSync(manifest, 'utf8')).version : 'local';
    if (typeof version !== 'string' || !/^[a-zA-Z0-9.+-]{1,64}$/.test(version)) throw new Error('CLI 版本无效');
    const files = [];
    function collect(folder, source, include) {
        for (const [name, { data }] of releaseFiles(source, include)) {
            files.push([folder + '/' + name, sha(isUtf8(data) ? data.toString('utf8').replaceAll('\r\n', '\n') : data)]);
        }
    }
    collect('docs', path.join(cli, 'static/game-agent', PACKAGE), name => name.endsWith('.md'));
    for (const name of ['scripts', 'hooks', 'examples', 'web-playtest']) collect(name, path.join(root, name), toolFile);
    for (const name of ['install.cjs', 'setup.cjs', 'legacy-web.cjs']) {
        const file = path.join(root, name);
        if (!lstat(file)?.isFile()) throw new Error('Agent 分发包不完整');
        files.push([name, sha(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'))]);
    }
    return { version, digest: sha(JSON.stringify(files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))) };
}

// A CLI check can onboard a project from the preceding Node installer, even
// though that project's own startup script predates the version check.
function unversioned(project) {
    const hashes = [];
    function receipt(name) {
        const file = path.join(project, '.cocos-agent', name + '-install.json');
        const info = lstat(file);
        if (!info) return;
        if (!info.isFile() || info.size > 1048576) throw new Error('安装清单无效：' + name);
        const bytes = fs.readFileSync(file);
        hashes.push(sha(bytes));
        return JSON.parse(bytes.toString('utf8'));
    }
    const tools = receipt('tools');
    if (tools?.format !== 1 || tools.skill !== PACKAGE || tools.layout !== 'tools/' + PACKAGE
        || !tools.files?.['scripts/engine-update.cjs']) return;
    const docs = receipt('skill');
    if (docs?.format !== 1 || docs.skill !== PACKAGE) return;
    const pinkDocs = docs.layout === 'docs/game-agent/' + PACKAGE;
    if (!pinkDocs && docs.layout !== '.agents/skills/' + PACKAGE) return;
    const web = Boolean(receipt('web'));
    return { pinkDocs, web, version: 'legacy', digest: sha(JSON.stringify(hashes)), hash: null };
}

function installed(project, allowLegacy = false) {
    const file = path.join(project, RECORD);
    if (realPath(file) !== file) throw new Error('Agent 安装记录含路径链接');
    const info = lstat(file);
    if (!info) return allowLegacy ? unversioned(project) : null;
    if (!info.isFile() || info.size > 4096) throw new Error('保留无法识别的 Agent 安装记录');
    const bytes = fs.readFileSync(file);
    const data = JSON.parse(bytes.toString('utf8'));
    if (data?.format !== 1 || typeof data.web !== 'boolean' || typeof data.pinkDocs !== 'boolean'
        || (data.hosts !== undefined && (!Array.isArray(data.hosts) || !data.hosts.length
            || data.hosts.some(host => !['pink', 'codex', 'claude'].includes(host))))
        || typeof data.version !== 'string' || !/^[a-zA-Z0-9.+-]{1,64}$/.test(data.version)
        || typeof data.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.digest)) throw new Error('保留无法识别的 Agent 安装记录');
    return { ...data, hash: sha(bytes) };
}

// Only infer a parent for an installed game. A nested package, checkout or
// partial installation owns its own scope, even if it has no turn database.
function playtestProject(cwd = process.cwd()) {
    const start = fs.realpathSync.native(cwd);
    for (let dir = start; ; dir = path.dirname(dir)) {
        const manifest = lstat(path.join(dir, 'package.json'));
        const state = lstat(path.join(dir, '.cocos-agent'));
        if (state) {
            if (dir !== start && state.isDirectory() && manifest?.isFile() && installed(dir)) return dir;
            return start;
        }
        if (manifest || path.dirname(dir) === dir || ['.git', 'project.json', 'cocos.config.json'].some(
            name => lstat(path.join(dir, name)))) return start;
    }
}

// Keep the compiler location outside the game and any portable launcher.
function registerDistribution(base, project, write = base.writeFile) {
    const root = base.HERE;
    const profile = toolProfile(project);
    const old = base.fileHash(profile);
    const saved = readToolProfile(project);
    if (saved.agentRoot !== root) write(profile, base.jsonBytes({ ...saved, agentRoot: root }), 0o600, old);
}

// The accepted distribution is independent of per-file ownership. A retained
// local edit must neither become a shipped file nor trigger the next prompt.
function record(base, project, previous, { version, digest }, { pinkDocs, web, hosts }, write) {
    registerDistribution(base, project, write);
    const data = base.jsonBytes({ format: 1, version, digest, pinkDocs, web, ...(hosts && { hosts }) });
    const hash = sha(data);
    if (previous?.hash !== hash) {
        write(base.checkedPath(project, RECORD), data, 0o644, previous?.hash ?? null);
    }
    return hash;
}

module.exports = { installed, playtestProject, record, registerDistribution, release, releaseFiles, toolFile };
