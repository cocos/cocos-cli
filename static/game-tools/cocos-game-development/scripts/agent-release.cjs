'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { readToolProfile, realPath, toolProfile } = require('./engine-selection.cjs');

const RECORD = '.cocos-agent/agent-release.json';
const MAX_RECEIPT_BYTES = 4096;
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

function markdownFiles(root, sceneFormat) {
    const files = releaseFiles(root, name => name.endsWith('.md') && (!sceneFormat || !name.startsWith('variants/')));
    if (sceneFormat === 'text') {
        const overlay = releaseFiles(path.join(root, 'variants/text'), name => name.endsWith('.md'));
        for (const [name, file] of overlay) files.set(name, file);
    }
    if (sceneFormat && !files.has('SKILL.md')) throw new Error(`分发包缺少 SKILL.md：${root}`);
    return files;
}

function older(before, after) {
    const version = value => /^(\d+\.\d+\.\d+)(?:-([^+]+))?/.exec(value);
    const a = version(before);
    const b = version(after);
    if (!a || !b) return false;
    const compare = (x, y) => x.localeCompare(y, 'en', { numeric: true });
    const main = compare(a[1], b[1]);
    return main ? main > 0 : Boolean(b[2] && (!a[2] || compare(a[2], b[2]) > 0));
}

function releaseVersion(root) {
    const manifest = path.resolve(root, '../../../package.json');
    const version = lstat(manifest)?.isFile() ? JSON.parse(fs.readFileSync(manifest, 'utf8')).version : 'local';
    if (typeof version !== 'string' || !/^[a-zA-Z0-9.+-]{1,64}$/.test(version)) throw new Error('CLI 版本无效');
    return version;
}

// Read only distribution data on startup. A source checkout may move forward
// without changing package.json. Ignore tests and Git line-ending conversions.
function release(root, sceneFormat) {
    const cli = path.resolve(root, '../../..');
    const version = releaseVersion(root);
    const files = [];
    function collect(folder, payload) {
        for (const [name, { data }] of payload) {
            files.push([folder + '/' + name, sha(isUtf8(data) ? data.toString('utf8').replaceAll('\r\n', '\n') : data)]);
        }
    }
    collect('docs', markdownFiles(path.join(cli, 'static/game-agent', PACKAGE), sceneFormat));
    for (const name of ['scripts', 'hooks', 'examples', 'web-playtest']) collect(name, releaseFiles(path.join(root, name), toolFile));
    for (const name of ['install.cjs', 'setup.cjs', 'legacy-web.cjs']) {
        const file = path.join(root, name);
        if (!lstat(file)?.isFile()) throw new Error('Agent 分发包不完整');
        files.push([name, sha(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'))]);
    }
    return { version, digest: sha(JSON.stringify(files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))) };
}

function receiptSceneFormat({ sceneFormat = 'json' }) {
    if (sceneFormat !== 'json' && sceneFormat !== 'text') throw new Error('安装记录中的 sceneFormat 无效');
    return sceneFormat;
}

function receiptHosts({ hosts }) {
    if (hosts !== undefined && (!Array.isArray(hosts) || !hosts.length || new Set(hosts).size !== hosts.length
        || hosts.some(host => !['pink', 'codex', 'claude'].includes(host)))) {
        throw new Error('保留无法识别的 Agent 安装记录：hosts');
    }
    return hosts;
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
    // Keep host opt-in alongside the installed tools, just as the skill receipt
    // owns the format. Losing the release record must not enable new hooks.
    return { pinkDocs, web, hosts: receiptHosts(tools), sceneFormat: receiptSceneFormat(docs),
        version: 'legacy', digest: sha(JSON.stringify(hashes)), hash: null };
}

function conflictPath(entry) {
    return typeof entry === 'string' ? entry : entry?.file;
}

function conflictNames(entries) {
    return [...new Set((entries || []).map(conflictPath).filter(Boolean))];
}

function dedupeConflicts(entries) {
    const map = new Map();
    for (const entry of entries || []) {
        const key = conflictPath(entry);
        if (key && !map.has(key)) map.set(key, entry);
    }
    return [...map.values()];
}

function validConflict(entry) {
    if (typeof entry === 'string') return /^[a-zA-Z0-9_./-]+\.md$/.test(entry);
    return Boolean(entry && typeof entry === 'object'
        && typeof entry.file === 'string' && /^[a-zA-Z0-9_./-]+\.md$/.test(entry.file)
        && (entry.hash === null || (typeof entry.hash === 'string' && /^[a-f0-9]{64}$/.test(entry.hash)))
        && (entry.format === 'json' || entry.format === 'text'));
}

function parseReceiptBytes(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_RECEIPT_BYTES) {
        throw new Error('保留无法识别的 Agent 安装记录');
    }
    const data = JSON.parse(bytes.toString('utf8'));
    if (data?.format !== 1 || typeof data.web !== 'boolean' || typeof data.pinkDocs !== 'boolean'
        || typeof data.version !== 'string' || !/^[a-zA-Z0-9.+-]{1,64}$/.test(data.version)
        || (data.formatConflicts !== undefined && (!Array.isArray(data.formatConflicts)
            || data.formatConflicts.some(entry => !validConflict(entry))))
        || (data.preservedGuides !== undefined && (!Array.isArray(data.preservedGuides)
            || data.preservedGuides.some(entry => !validConflict(entry))))
        || typeof data.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.digest)) {
        throw new Error('保留无法识别的 Agent 安装记录');
    }
    receiptHosts(data);
    const sceneFormat = receiptSceneFormat(data);
    const derived = (data.preservedGuides || [])
        .filter(entry => typeof entry === 'object' && entry.format !== sceneFormat)
        .map(entry => entry.file);
    const mergedConflicts = data.formatConflicts || derived.length
        ? dedupeConflicts([...(data.formatConflicts || []), ...derived])
        : undefined;
    return {
        ...data,
        sceneFormat,
        ...(mergedConflicts?.length ? { formatConflicts: mergedConflicts } : {}),
        hash: sha(bytes),
    };
}

function installed(project, allowLegacy = false) {
    const file = path.join(project, RECORD);
    if (realPath(file) !== file) throw new Error('Agent 安装记录含路径链接');
    const info = lstat(file);
    if (!info) return allowLegacy ? unversioned(project) : null;
    if (!info.isFile() || info.size > MAX_RECEIPT_BYTES) throw new Error('保留无法识别的 Agent 安装记录');
    return parseReceiptBytes(fs.readFileSync(file));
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
function record(base, project, previous, { version, digest }, {
    pinkDocs, web, hosts = previous?.hosts, sceneFormat, formatConflicts, preservedGuides,
}, write) {
    registerDistribution(base, project, write);
    const preserved = dedupeConflicts([
        ...(preservedGuides || []),
        ...(formatConflicts || []).filter(entry => entry && typeof entry === 'object'),
    ]);
    const preservedFiles = new Set(preserved.map(conflictPath));
    const conflicts = [...new Set([
        ...preserved.filter(entry => typeof entry === 'object' && entry.format !== sceneFormat).map(entry => entry.file),
        ...(formatConflicts || []).filter(entry => typeof entry === 'string' && !preservedFiles.has(entry)),
    ])];
    const payload = {
        format: 1, version, digest, pinkDocs, web, hosts, sceneFormat,
        formatConflicts: conflicts.length ? conflicts : undefined,
        preservedGuides: preserved.length ? preserved : undefined,
    };
    let data = base.jsonBytes(payload);
    if (data.length > MAX_RECEIPT_BYTES) data = Buffer.from(`${JSON.stringify(payload)}\n`);
    if (data.length > MAX_RECEIPT_BYTES) {
        throw new Error(`Agent 安装记录超过 ${MAX_RECEIPT_BYTES} 字节上限，请先核对并清理保留的定制指南后重试。`);
    }
    parseReceiptBytes(data);
    const hash = sha(data);
    if (previous?.hash !== hash) {
        write(base.checkedPath(project, RECORD), data, 0o644, previous?.hash ?? null);
    }
    return hash;
}

function isPlaytestGuide(file) {
    return file === '.cocos-agent/web-playtest.md' || (typeof file === 'string' && file.endsWith('/references/web-playtest.md'));
}

function inspectPlaytestGuideFormat(filePath, targetFormat) {
    try {
        const info = fs.statSync(filePath);
        if (!info.isFile() || info.size > 512 * 1024) return 'unknown';
        const text = fs.readFileSync(filePath, 'utf8');
        let hasText = false;
        let hasJson = false;
        let hasOther = false;
        const classifyPath = value => {
            if (typeof value !== 'string') return;
            const ext = path.extname(value).toLowerCase();
            if (ext === '.tscene') hasText = true;
            else if (ext === '.scene') hasJson = true;
            else if (ext) hasOther = true;
        };
        const inspectObject = value => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return;
            if (typeof value.scene === 'string') classifyPath(value.scene);
            if (Array.isArray(value.extraScenes)) {
                for (const item of value.extraScenes) classifyPath(item);
            }
        };
        const fenceRe = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
        for (const match of text.matchAll(fenceRe)) {
            if (!/^\s*(?:jsonc?\b.*)?$/i.test(match[2])) continue;
            const raw = match[3]
                .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, token => token[0] === '"' ? token : ' ')
                .trim();
            if (!raw.startsWith('{')) continue;
            try {
                inspectObject(JSON.parse(raw));
            } catch {
                // JSONC trailing commas or placeholders: classify quoted scene paths only.
                for (const token of raw.matchAll(/"((?:[^"\\\r\n]|\\.)*\.t?scene)"/gi)) {
                    classifyPath(token[1]);
                }
            }
        }
        if (hasOther) return 'incompatible';
        if (targetFormat === 'text') {
            if (hasJson) return 'incompatible';
            if (hasText) return 'compatible';
            return 'unknown';
        }
        if (targetFormat === 'json') {
            if (hasText) return 'incompatible';
            if (hasJson) return 'compatible';
            return 'unknown';
        }
        return 'unknown';
    } catch {
        return 'unknown';
    }
}

function playtestGuideMatchesFormat(filePath, targetFormat) {
    return inspectPlaytestGuideFormat(filePath, targetFormat) !== 'incompatible';
}

function resolvePlaytestGuideOriginFormat({ filePath, sceneFormat, previousFormat, priorGuide, matchesPrior }) {
    const status = inspectPlaytestGuideFormat(filePath, sceneFormat);
    if (status === 'compatible') return sceneFormat;
    if (status === 'incompatible') {
        const oppositeFormat = sceneFormat === 'text' ? 'json' : 'text';
        return priorGuide?.format && priorGuide.format !== sceneFormat ? priorGuide.format : oppositeFormat;
    }
    return matchesPrior ? (priorGuide?.format ?? previousFormat) : previousFormat;
}

module.exports = { MAX_RECEIPT_BYTES, conflictNames, conflictPath, inspectPlaytestGuideFormat, installed, isPlaytestGuide, markdownFiles, older, parseReceiptBytes, playtestGuideMatchesFormat, playtestProject, receiptHosts, receiptSceneFormat, record, registerDistribution, release, releaseFiles, releaseVersion, resolvePlaytestGuideOriginFormat, toolFile };
