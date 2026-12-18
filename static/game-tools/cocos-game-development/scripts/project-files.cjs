'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { projectConfigSection } = require('./engine-selection.cjs');
const { collectModules } = require('./playtest-modules.cjs');

// Keep the gate, managed replay and its disposable build copy on the same set of project inputs.
const baseFiles = [
    'assets', 'settings', 'build-templates', 'package.json', 'tsconfig.json', 'profiles', 'extensions',
    'preview-template', 'project.json', 'cocos.config.json', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'node_modules/.package-lock.json', 'engine-mangle-config.json',
];

function readConfig(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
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

// Both the shadow and the proof use the same local module closure.
function configuredInputs(root, files, digest, databases, project) {
    const config = section => projectConfigSection(root, section, { local: true }).value;
    const extra = new Set();
    function include(file, prefix = false) {
        const name = path.relative(root, file);
        const first = name.split(path.sep)[0];
        if (!name || !contains(root, file) || /^(?:temp|build|library|\.git|\.cocos-agent)$/i.test(first)) {
            throw new Error(`无法隔离试玩输入，请将引用移入项目资源目录：${file}`);
        }
        const info = fs.statSync(file, { throwIfNoEntry: false });
        if (!info) return false;
        if (extra.has(name)) return true;
        if (!info.isFile() && !(prefix && info.isDirectory())) {
            throw new Error(`试玩输入需指向普通文件或映射前缀目录：${name}`);
        }
        // Project dependencies have their own scanner and shadow link.
        if (first === 'node_modules') return false;
        if (files.some(parent => contains(path.join(root, parent), file))) return true;
        if (info.isDirectory()) {
            checkMount(root, file);
            checkContents(file);
        } else if (!contains(root, fs.realpathSync.native(file))) {
            throw new Error(`试玩输入需指向项目内的普通文件：${name}`);
        }
        extra.add(name);
        return true;
    }

    function input(value) {
        if (typeof value !== 'string' || !value || value === 'project://') return;
        if (value.startsWith('project://')) {
            const file = path.join(root, value.slice('project://'.length).replaceAll('\\', '/'));
            include(file);
            return file;
        }
        // An absolute path is still absolute in the shadow. Never copy it.
        if (!path.isAbsolute(value)) throw new Error(`请使用 project:// 或绝对路径指定试玩输入：${value}`);
        const info = fs.statSync(value, { throwIfNoEntry: false });
        if (!info) return;
        if (!info.isFile()) throw new Error(`试玩输入需指向普通文件：${value}`);
        digest?.update(`literal\0${value}\0`).update(fileHash(value));
        return value;
    }

    const splash = config('engine')?.splashScreen;
    for (const layer of [splash?.logo, splash?.background]) {
        if (layer?.type === 'custom') input(layer.image);
    }
    const script = config('script');
    const mapFile = input(script?.importMap);
    const map = mapFile && readConfig(mapFile);
    const entries = new Set();
    if (map) {
        const base = pathToFileURL(mapFile);
        for (const group of [map.imports, ...Object.values(map.scopes ?? {})]) {
            for (const [key, address] of Object.entries(group ?? {})) {
                if (typeof address !== 'string') continue;
                const url = new URL(address, base);
                if (['db:', 'data:', 'virtual:'].includes(url.protocol)) continue;
                if (url.protocol !== 'file:') throw new Error(`无法核对脚本映射，请改用项目内的本地文件：${address}`);
                const file = path.resolve(fileURLToPath(url));
                if (include(file, key.endsWith('/') && address.endsWith('/'))) entries.add(file);
            }
        }
    }
    try {
        collectModules({ root, project, databases, script, map, mapFile, entries, include, readConfig });
    } catch (error) {
        error.code = 'PLAYTEST_MODULE_INPUT';
        throw error;
    }
    for (const name of [...extra].sort((a, b) => a.length - b.length)) {
        if (!files.some(parent => contains(path.join(root, parent), path.join(root, name)))) files.push(name);
    }
}

function projectFiles(root, digest, project = root) {
    root = fs.realpathSync.native(root);
    const extensions = path.join(root, 'extensions');
    const databases = new Map([['assets', path.join(root, 'assets')]]);
    const mounts = [];
    // Match project mount discovery in src/core/assets/asset-config.ts without loading extension code.
    for (const dir of fs.existsSync(extensions) ? fs.readdirSync(extensions, { withFileTypes: true }) : []) {
        if (!dir.isDirectory()) continue;
        const extension = path.join(extensions, dir.name);
        const pkg = readConfig(path.join(extension, 'package.json'));
        const mount = pkg?.contributions?.['asset-db']?.mount;
        if (pkg?.name === 'localization-editor' || !mount?.path || typeof mount.path !== 'string') continue;
        const database = mount.name || (typeof pkg.name === 'string' && pkg.name) || dir.name;
        if (databases.has(database)) continue;
        const target = path.join(extension, mount.path);
        if (!fs.existsSync(target)) continue;
        if (mount.enable) {
            const settings = path.join(root, 'settings/v2/packages');
            const file = path.join(settings, database + '.json');
            if (!contains(settings, file)) throw new Error(`扩展挂载开关路径无效：${database}`);
            if (readConfig(file)?.[mount.enable] !== true) continue;
        }
        const name = checkMount(root, target);
        databases.set(database, target);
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
    configuredInputs(root, files, digest, databases, project);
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
function projectSnapshot(root, { followDirectories = false, project = root } = {}) {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const realRoot = fs.realpathSync.native(root);
    const parents = new Set([realRoot]);
    function visit(file) {
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!info) return;
        const link = info.isSymbolicLink();
        const followed = link ? fs.statSync(file) : info;
        // A linked source can resolve a different ancestor's node_modules.
        if (link && (followed.isDirectory() || /\.[cm]?[jt]sx?$/i.test(file))) {
            const target = fs.realpathSync.native(file);
            if (!contains(realRoot, target)) throw new Error(`请将试玩源码移入项目，无法核对外部链接的依赖：${path.relative(root, file)}`);
            if (followDirectories) hash.update(`link\0${path.relative(realRoot, target)}\0`);
        }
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
    const files = projectFiles(root, hash, project);
    for (const name of files) visit(path.join(root, name));
    return { files, source: hash.digest('hex') };
}

function sourceFingerprint(root, options) {
    return projectSnapshot(root, options).source;
}

module.exports = { projectFiles, projectSnapshot, fileHash, sourceFingerprint };
