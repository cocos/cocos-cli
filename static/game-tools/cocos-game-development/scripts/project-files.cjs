'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Keep the gate, managed replay and its disposable build copy on the same set of project inputs.
const baseFiles = [
    'assets', 'settings', 'build-templates', 'package.json', 'tsconfig.json', 'profiles', 'extensions',
    'preview-template', 'project.json', 'cocos.config.json', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'node_modules/.package-lock.json',
];

function readConfig(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
        if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
        throw error;
    }
}

function contains(parent, child) {
    const relative = path.relative(parent, child);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// Extra asset roots must never pull in the working copy itself, state, or files outside the project.
function checkMount(root, target) {
    const name = path.relative(root, target);
    const parts = name.split(path.sep);
    if (!name || !contains(root, target) || /^(?:node_modules|\.cocos-agent|\.git)$/i.test(parts[0]) ||
        (parts[0].toLowerCase() === 'temp' && (!parts[1] || parts[1].toLowerCase() === 'game-agent-web'))) {
        throw new Error(`无法在试玩副本中隔离扩展挂载目录：${name || '.'}`);
    }
    let current = root;
    for (const part of parts) {
        current = path.join(current, part);
        if (!fs.lstatSync(current).isDirectory()) throw new Error(`扩展挂载需要工程内的实际目录，不能使用链接：${name}`);
    }
    return name;
}

function checkContents(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) checkContents(file);
        else if (!entry.isFile()) throw new Error(`扩展挂载不能包含链接或特殊文件：${file}`);
    }
}

function projectFiles(root, digest) {
    const extensions = path.join(root, 'extensions');
    if (!fs.existsSync(extensions)) return baseFiles;
    const registered = new Set();
    const mounts = [];
    // Match project mount discovery in src/core/assets/asset-config.ts without loading extension code.
    for (const dir of fs.readdirSync(extensions, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const extension = path.join(extensions, dir.name);
        const pkg = readConfig(path.join(extension, 'package.json'));
        const mount = pkg?.contributions?.['asset-db']?.mount;
        if (pkg?.name === 'localization-editor' || !mount?.path || typeof mount.path !== 'string') continue;
        const database = mount.name || (typeof pkg.name === 'string' && pkg.name) || dir.name;
        if (registered.has(database)) continue;
        const target = path.join(extension, mount.path);
        if (!fs.existsSync(target)) continue;
        if (mount.enable) {
            const settings = path.join(root, 'settings/v2/packages');
            const file = path.join(settings, database + '.json');
            if (!contains(settings, file)) throw new Error(`扩展挂载开关路径无效：${database}`);
            if (readConfig(file)?.[mount.enable] !== true) continue;
        }
        const name = checkMount(root, target);
        registered.add(database);
        // Record the effective database mapping even for an empty directory.
        digest?.update('mount\0' + JSON.stringify([database, name]) + '\0');
        mounts.push(name);
    }
    const files = [...baseFiles];
    for (const name of mounts.sort((a, b) => a.length - b.length)) {
        const target = path.join(root, name);
        if (files.some(parent => contains(path.join(root, parent), target))) continue;
        checkContents(target);
        files.push(name);
    }
    return files;
}

function fileHash(file, chunk = Buffer.allocUnsafe(1024 * 1024)) {
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
        for (let bytes; (bytes = fs.readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, bytes));
    } finally { fs.closeSync(fd); }
    return hash.digest();
}

function compareNames(left, right) {
    const a = Array.from(process.platform === 'win32' ? left.toLowerCase() : left);
    const b = Array.from(process.platform === 'win32' ? right.toLowerCase() : right);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const difference = a[i].codePointAt(0) - b[i].codePointAt(0);
        if (difference) return difference;
    }
    return a.length - b.length;
}

// This digest describes the files copied to the shadow project. Dependencies
// and SDK contents are checked separately and never added to the copy list.
function sourceFingerprint(root, { followDirectories = false } = {}) {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const parents = new Set([fs.realpathSync.native(root)]);
    function visit(file) {
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!info) return;
        const link = info.isSymbolicLink();
        const followed = link ? fs.statSync(file) : info;
        if (followed.isDirectory()) {
            if (link && !followDirectories) throw new Error(`请在当前工程内配置实际构建目录，暂不支持目录链接：${path.relative(root, file)}`);
            const real = followDirectories && fs.realpathSync.native(file);
            if (real && parents.has(real)) throw new Error(`游戏目录链接循环：${path.relative(root, file)}`);
            if (real) parents.add(real);
            for (const name of fs.readdirSync(file).sort(compareNames)) {
                if (name !== '.git') visit(path.join(file, name));
            }
            if (real) parents.delete(real);
        } else if (followed.isFile() && path.basename(file) !== '.DS_Store') {
            hash.update(`${path.relative(root, file)}\0`).update(fileHash(file, chunk));
        }
    }
    for (const name of projectFiles(root, hash)) visit(path.join(root, name));
    return hash.digest('hex');
}

module.exports = { projectFiles, fileHash, sourceFingerprint };
