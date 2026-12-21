'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { readToolProfile } = require('./engine-selection.cjs');
const { installedDependencies } = require('./playtest-inputs.cjs');

// Load the distributor's existing compiler dependencies, never game code,
// Babel configuration or a path read from a playtest receipt. An installed
// client also uses the original project's registration for its temporary copy.
function compiler(project) {
    const here = path.resolve(__dirname, '..');
    const tools = path.basename(path.dirname(here)) === 'game-tools' ? here : readToolProfile(project).agentRoot;
    if (!tools || !path.isAbsolute(tools)) throw new Error('未登记 CLI，请用 cocos agent install 接入工具。');
    const manifest = path.resolve(tools, '../../../package.json');
    const plugin = createRequire(manifest).resolve('@cocos/creator-programming-rollup-plugin-mod-lo');
    const modLo = createRequire(plugin).resolve('@cocos/creator-programming-mod-lo');
    const load = createRequire(modLo);
    const { parse } = load('@babel/parser');
    const { traverseFast } = createRequire(load.resolve('@babel/core'))('@babel/types');
    return { parse, traverseFast, load, modLo };
}

function dependencies(file, source, { parse, traverseFast }) {
    const plugins = ['decorators-legacy', 'importAssertions'];
    if (/\.[cm]?tsx?$/i.test(file)) plugins.push('typescript');
    if (/\.[jt]sx$/i.test(file)) plugins.push('jsx');
    const ast = parse(source, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, plugins });
    const edges = [];
    function add(node, type = 'esm') {
        if (node?.type === 'StringLiteral') edges.push([node.value, type]);
        else if (node?.type === 'TemplateLiteral' && !node.expressions.length) edges.push([node.quasis[0].value.cooked, type]);
        else throw new Error('动态模块路径无法核对，请使用字面量或显式列举可加载的模块。');
    }
    traverseFast(ast, node => {
        switch (node.type) {
        case 'ImportDeclaration':
        case 'ExportNamedDeclaration':
        case 'ExportAllDeclaration':
            if (!node.source || node.importKind === 'type' || node.exportKind === 'type') break;
            if (node.specifiers?.length && node.specifiers.every(s => s.importKind === 'type' || s.exportKind === 'type')) break;
            add(node.source);
            break;
        case 'ImportExpression':
            add(node.source);
            break;
        case 'CallExpression':
            if (node.callee.type === 'Import') add(node.arguments[0]);
            if (node.callee.type === 'Identifier' && node.callee.name === 'require') add(node.arguments[0], 'commonjs');
            break;
        case 'TSImportEqualsDeclaration':
            if (node.importKind !== 'type' && node.moduleReference.type === 'TSExternalModuleReference') {
                add(node.moduleReference.expression, 'commonjs');
            }
        }
    });
    return edges;
}

function resolver({ load, modLo }, databases, script, map, mapFile) {
    const { ModLo } = load(modLo);
    const { isCjsInteropUrl, getCjsInteropTarget } = load('@cocos/creator-programming-common/lib/cjs');
    const noop = () => {};
    const instance = new ModLo({
        _compressUUID: uuid => uuid, preserveSymlinks: script?.preserveSymlinks ?? false,
        exportsConditions: script?.exportsConditions, logger: { debug: noop, info: noop, warn: noop, error: noop },
    });
    // Match the database prefixes and map base used by the Web script builder.
    const assets = {};
    for (const [name, dir] of databases) assets['db://' + name + '/'] = pathToFileURL(dir + path.sep).href;
    instance.setAssetPrefixes(Object.values(assets));
    const imports = { 'cc/env': 'virtual:/cc/env', 'cc/userland/macro': 'virtual:/cc/userland/macro', ...assets };
    instance.setImportMap({ ...map, imports: { ...imports, ...map?.imports } }, mapFile ? pathToFileURL(mapFile) : new URL('foo:/bar'));
    return (specifier, file, type) => {
        const result = instance.resolve(specifier, pathToFileURL(file), type);
        if (result.isExternal) return;
        const url = isCjsInteropUrl(result.url) ? getCjsInteropTarget(result.url) : result.url;
        if (!['file:', 'db:', 'virtual:', 'data:', 'node:'].includes(url.protocol)) throw new Error('无法核对外部模块 ' + specifier);
        return url;
    };
}

// Linked modules live outside the normal project walk. Keep additional
// reads bounded, including nearest package.json lookups and import cycles.
const workspaceLimit = 4096;
function workspaceReader(digest, edges) {
    let remainingFiles = workspaceLimit;
    let remainingBytes = 64 * 1024 * 1024;
    return (file, optional = false) => {
        const info = fs.statSync(file, { throwIfNoEntry: false });
        if (!info && optional) return;
        if (!info?.isFile() || !/\.(?:[cm]?[jt]sx?|json)$/i.test(file)) throw new Error('无法核对工作区模块：' + file);
        remainingBytes -= info.size;
        if (--remainingFiles < 0 || info.size > 8 * 1024 * 1024 || remainingBytes < 0) {
            throw new Error('工作区依赖超出核对上限（4096 个文件、单个 8 MiB、总计 64 MiB）。');
        }
        // A copy plan needs reachability only. JSON has no outgoing edges.
        const json = file.endsWith('.json');
        if (json && !digest) return '';
        const bytes = fs.readFileSync(file);
        if (digest) edges.add(JSON.stringify(['workspace', fs.realpathSync.native(file),
            createHash('sha256').update(bytes).digest('hex')]));
        return json ? '' : bytes.toString('utf8');
    };
}

// Scan authored entry points once. A Set also acts as a work queue for
// re-exports, cycles and dependencies outside the standard project folders.
function collectModules({ root, project, databases, script, map, mapFile, entries, include, digest }) {
    const queue = new Set();
    const seen = new Set();
    function seed(file, info = fs.lstatSync(file, { throwIfNoEntry: false })) {
        if (!info) return;
        if (info.isSymbolicLink()) {
            info = fs.statSync(file);
            if (!info.isDirectory() && !/\.[cm]?[jt]sx?$/i.test(file)) return;
            const name = path.relative(root, fs.realpathSync.native(file));
            if (path.isAbsolute(name) || name === '..' || name.startsWith('..' + path.sep)) {
                throw new Error('无法核对外部链接的依赖：' + path.relative(root, file));
            }
        }
        if (!info.isDirectory()) {
            if (info.isFile() && /\.[cm]?[jt]sx?$/i.test(file) && !file.endsWith('.d.ts')) queue.add(file);
            return;
        }
        const real = fs.realpathSync.native(file);
        if (seen.has(real)) return;
        seen.add(real);
        for (const child of fs.readdirSync(file, { withFileTypes: true })) {
            if (child.name !== '.git' && child.name !== 'node_modules') seed(path.join(file, child.name), child);
        }
    }
    for (const dir of databases.values()) seed(dir);
    for (const file of entries) seed(file);

    const edges = new Set();
    const manifests = new Set([root]);
    // Keep the resolver's original path in the queue. A physical file may
    // have several logical import-map scopes when symlinks are preserved.
    const workspace = new Map();
    const readWorkspace = workspaceReader(digest, edges);
    let parser, resolve, installed;
    for (const file of queue) {
        try {
            const workspaceId = workspace.get(file);
            const importer = workspaceId ?? path.relative(root, file);
            // ModLo uses the nearest package.json for .js type and self-exports.
            for (let dir = path.dirname(file); !manifests.has(dir); dir = path.dirname(dir)) {
                manifests.add(dir);
                const manifest = path.join(dir, 'package.json');
                if (workspaceId ? readWorkspace(manifest, true) !== undefined : include(manifest)) break;
            }
            if (!workspaceId && file.endsWith('.json')) continue;
            const source = workspaceId ? readWorkspace(file) : fs.readFileSync(file, 'utf8');
            // No syntax matching here. Only skip parsing if no dependency
            // keyword can be present. Babel handles comments and strings.
            if (!/\b(?:import|from|require)\b|\\u/.test(source)) continue;
            parser ??= compiler(project);
            for (const [id, type] of dependencies(file, source, parser)) {
                // Let ModLo resolve the actual target in each tree. Two trees
                // can have the same files but select different scoped aliases.
                if (id === 'cc') continue; // External in the Web builder.
                resolve ??= resolver(parser, databases, script, map, mapFile);
                const url = resolve(id, file, type);
                let selected = url?.href;
                if (url?.protocol === 'file:') {
                    const target = fileURLToPath(url);
                    const bare = !/^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[a-z][a-z\d+.-]*:)/i.test(id);
                    if (include(target, { packageDependency: bare || !!workspaceId })) {
                        queue.add(target);
                        selected = ['local', path.relative(root, target), url.search, url.hash];
                    } else {
                        const real = fs.realpathSync.native(target);
                        const alias = script?.preserveSymlinks && path.relative(root, target);
                        const identity = alias ? [real, alias.startsWith('node_modules' + path.sep) ? alias : target] : real;
                        selected = ['package', identity, url.search, url.hash];
                        // A linked package can re-export a sibling outside
                        // its own directory. Follow only reachable modules,
                        // without copying or scanning the whole workspace.
                        installed ??= installedDependencies(root);
                        if (!installed(real)) {
                            workspace.set(target, identity);
                            if (workspace.size > workspaceLimit) throw new Error('工作区依赖超出核对上限');
                            queue.add(target);
                        }
                    }
                }
                if (digest) edges.add(JSON.stringify([importer, type, id, selected]));
            }
        } catch (error) {
            throw new Error('无法核对脚本依赖 ' + path.relative(root, file) + '：' + error.message.slice(0, 360));
        }
    }
    for (const edge of [...edges].sort()) digest.update('module\0' + edge + '\0');
}

module.exports = { collectModules };
