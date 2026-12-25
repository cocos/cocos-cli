'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { mergeSection, projectConfigSection, realPath } = require('./engine-selection.cjs');
const { collectModules } = require('./playtest-modules.cjs');
const { collectTemplates } = require('./playtest-templates.cjs');

// Keep the gate, managed replay and its disposable build copy on the same set of project inputs.
const baseFiles = [
    'assets', 'settings', 'package.json', 'tsconfig.json', 'profiles', 'extensions',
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

// A file: key can silently stop matching after a copy, even when every
// possible target was copied. Preserve URL escaping, prefixes and suffixes.
function portableMap(root, file, map) {
    const rootURL = pathToFileURL(root + path.sep).href;
    const base = pathToFileURL(file);
    const up = path.relative(path.dirname(file), root).split(path.sep).join('/') || '.';
    let changed = false;
    function rebase(value) {
        if (typeof value !== 'string' || !/^(?:file:|\/)/i.test(value)) return value;
        const url = new URL(value, base);
        if (!url.href.startsWith(rootURL)) return value;
        if (!contains(root, file)) throw new Error('含项目内绝对引用的脚本映射表需放在项目内');
        changed = true;
        return up + '/' + url.href.slice(rootURL.length);
    }
    function entries(group, transform) {
        const result = Object.create(null);
        for (const [key, value] of Object.entries(group)) {
            const name = rebase(key);
            if (Object.hasOwn(result, name)) throw new Error('试玩副本中的脚本映射键冲突：' + name);
            result[name] = transform(value);
        }
        return result;
    }
    const imports = group => entries(group, rebase);
    const copy = { ...map };
    if (map.imports) copy.imports = imports(map.imports);
    if (map.scopes) copy.scopes = entries(map.scopes, imports);
    return changed ? copy : undefined;
}

// The managed builder supplies only output and scene options. Match
// PluginManager.getOptionsByPlatform for inherited Web inputs before reuse.
const buildPlatform = 'web-mobile';
function managedWebOptions(project) {
    // ConfigurationManager migrates both Web keys from the legacy root to
    // local scope. Read them separately like BaseConfiguration.get(key):
    // null at the requested key inherits, null inside its object replaces.
    const layers = {};
    projectConfigSection(project, 'builder', {
        local: true,
        onSection(name, data) { layers[path.dirname(name)] = data.builder; },
    });
    const local = mergeSection(layers['.'] ?? {}, layers.profiles ?? {});
    const option = read => {
        const base = read(layers.settings);
        const override = read(local);
        return override == null ? base : mergeSection(base, override);
    };
    return { ...option(builder => builder?.common), ...option(builder => builder?.platforms?.[buildPlatform]) };
}

// Both the shadow and the proof use the same local module closure.
function configuredInputs(root, files, digest, databases, project, rewrites, templates) {
    const config = section => projectConfigSection(root, section, { local: true }).value;
    const extra = new Set();
    const prefixes = new Set();
    function include(file, { prefix = false, packageDependency = false } = {}) {
        const name = path.relative(root, file);
        const first = name.split(path.sep)[0];
        // A package and its imports can live outside either tree. Verify
        // them in place. Direct relative imports still require isolation.
        if (packageDependency && !contains(root, file)) return false;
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
            prefixes.add(name);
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

    for (const splash of [config('engine')?.splashScreen, managedWebOptions(root).splashScreen]) {
        for (const layer of [splash?.logo, splash?.background]) {
            if (layer?.type === 'custom') input(layer.image);
        }
    }
    let owner;
    const { value: script } = projectConfigSection(root, 'script', {
        local: true,
        onSection(name, data) {
            if (Object.hasOwn(data.script ?? {}, 'importMap')) owner = { name, data };
        },
    });
    const location = script?.importMap;
    const absolute = typeof location === 'string' && path.isAbsolute(location);
    // Canonicalize a project root alias for staging only. ModLo matches
    // scopes against the configured URL, including its original spelling.
    let local;
    if (absolute) {
        local = contains(root, location) ? path.resolve(location)
            : path.join(realPath(path.dirname(location)), path.basename(location));
    }
    let mapFile;
    if (local && contains(root, local)) {
        const name = path.relative(root, local);
        if (!include(local)) throw new Error('无法在试玩副本中隔离脚本映射表：' + name);
        mapFile = local;
        // Only change the effective setting, in the copy. Never edit the original.
        const data = owner.data;
        const importMap = 'project://' + name.split(path.sep).join('/');
        rewrites.set(owner.name, JSON.stringify({ ...data, script: { ...data.script, importMap } }));
    } else {
        mapFile = input(location);
    }
    const map = mapFile && readConfig(mapFile);
    const entries = new Set();
    if (map) {
        const portable = portableMap(root, mapFile, map);
        if (portable) rewrites.set(path.relative(root, mapFile), JSON.stringify(portable));
        const base = pathToFileURL(mapFile);
        for (const group of [map.imports, ...Object.values(map.scopes ?? {})]) {
            for (const [key, address] of Object.entries(group ?? {})) {
                if (typeof address !== 'string') continue;
                const url = new URL(address, base);
                if (['db:', 'data:', 'virtual:'].includes(url.protocol)) continue;
                if (url.protocol !== 'file:') throw new Error(`无法核对脚本映射，请改用项目内的本地文件：${address}`);
                const file = path.resolve(fileURLToPath(url));
                if (include(file, { prefix: key.endsWith('/') && address.endsWith('/') })) entries.add(file);
            }
        }
    }
    try {
        collectTemplates(root, project, include, templates, digest);
        collectModules({ root, project, databases, script, map, mapFile: absolute ? location : mapFile, entries, include, digest });
    } catch (error) {
        error.code = 'PLAYTEST_MODULE_INPUT';
        throw error;
    }
    // A template directory can contain thousands of files. Only mapped
    // directories can cover another extra input. Do not compare every pair.
    for (const name of [...extra].sort(compareNames)) {
        let parent = path.dirname(name);
        while (parent !== '.' && !prefixes.has(parent)) parent = path.dirname(parent);
        if (parent === '.') files.push(name);
    }
}

function projectPlan(root, digest, project = root, templates) {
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
    const rewrites = new Map();
    configuredInputs(root, files, digest, databases, project, rewrites, templates);
    return { files, rewrites };
}

function projectFiles(root, digest, project, templates) {
    return projectPlan(root, digest, project, templates).files;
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
function projectSnapshot(root, { followDirectories = false, project = root, templates } = {}) {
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
            const name = path.relative(root, file);
            // Hash the exact staged bytes, but resolve imports against this
            // tree's own unmodified configuration before comparing the graphs.
            const bytes = rewrites.get(name);
            hash.update(`${name}\0`).update(bytes === undefined ? fileHash(file, chunk) : createHash('sha256').update(bytes).digest());
        }
    }
    const { files, rewrites } = projectPlan(root, hash, project, templates);
    for (const name of files) visit(path.join(root, name));
    return { files, rewrites, source: hash.digest('hex') };
}

function sourceFingerprint(root, options) {
    return projectSnapshot(root, options).source;
}

module.exports = { buildPlatform, managedWebOptions, projectFiles, projectPlan, projectSnapshot, fileHash, sourceFingerprint };
