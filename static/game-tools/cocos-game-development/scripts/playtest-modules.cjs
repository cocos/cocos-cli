'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { readToolProfile } = require('./engine-selection.cjs');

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
    const imports = {};
    for (const [name, dir] of databases) imports['db://' + name + '/'] = pathToFileURL(dir + path.sep).href;
    instance.setAssetPrefixes(Object.values(imports));
    instance.setImportMap({ ...map, imports: { ...imports, ...map?.imports } }, mapFile ? pathToFileURL(mapFile) : new URL('foo:/bar'));
    return (specifier, file, type) => {
        const result = instance.resolve(specifier, pathToFileURL(file), type);
        if (result.isExternal) return;
        const url = isCjsInteropUrl(result.url) ? getCjsInteropTarget(result.url) : result.url;
        if (url.protocol === 'file:') return fileURLToPath(url);
        if (!['db:', 'virtual:', 'data:'].includes(url.protocol)) throw new Error('无法核对外部模块 ' + specifier);
    };
}

// Scan authored entry points once. A Set also acts as a work queue for
// re-exports, cycles and dependencies outside the standard project folders.
function collectModules({ root, project, databases, script, map, mapFile, entries, include, readConfig }) {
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

    const mappings = [map?.imports, ...Object.values(map?.scopes ?? {})].flatMap(group => Object.keys(group ?? {}));
    let parser, resolve;
    // The nearest package.json controls .js module type and package
    // self-references. Only ModLo interprets exports and their conditions.
    const scopes = new Map();
    function packageScope(dir) {
        if (scopes.has(dir)) return scopes.get(dir);
        const manifest = path.join(dir, 'package.json');
        const pkg = include(manifest) ? readConfig(manifest) : null;
        const name = pkg ? (pkg.exports && pkg.name) : dir !== root && packageScope(path.dirname(dir));
        scopes.set(dir, name);
        return name;
    }
    for (const file of queue) {
        try {
            const self = packageScope(path.dirname(file));
            if (file.endsWith('.json')) continue;
            const source = fs.readFileSync(file, 'utf8');
            // No syntax matching here. Only skip parsing if no dependency
            // keyword can be present. Babel handles comments and strings.
            if (!/\b(?:import|from|require)\b|\\u/.test(source)) continue;
            parser ??= compiler(project);
            for (const [id, type] of dependencies(file, source, parser)) {
                // SDK externals and bare packages are tracked by the toolchain
                // and node_modules scanner. Mapped bare names use ModLo.
                const mapped = type === 'esm' && ((self && (self === id || id.startsWith(self + '/')))
                    || mappings.some(key => id === key || (key.endsWith('/') && id.startsWith(key))));
                if (!mapped && !/^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[a-z]+:)/i.test(id)) continue;
                if (/^(?:db|virtual|node|data):/.test(id) && !mapped) continue;
                resolve ??= resolver(parser, databases, script, map, mapFile);
                const target = resolve(id, file, type);
                if (target && include(target)) queue.add(target);
            }
        } catch (error) {
            throw new Error('无法核对脚本依赖 ' + path.relative(root, file) + '：' + error.message.slice(0, 360));
        }
    }
}

module.exports = { collectModules };
