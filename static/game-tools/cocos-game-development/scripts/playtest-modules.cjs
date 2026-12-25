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
function cliRequire(project) {
    const here = path.resolve(__dirname, '..');
    const tools = path.basename(path.dirname(here)) === 'game-tools' ? here : readToolProfile(project).agentRoot;
    if (!tools || !path.isAbsolute(tools)) throw new Error('未登记 CLI，请用 cocos agent install 接入工具。');
    const manifest = path.resolve(tools, '../../../package.json');
    return createRequire(manifest);
}

function compiler(project) {
    const cli = cliRequire(project);
    const plugin = cli.resolve('@cocos/creator-programming-rollup-plugin-mod-lo');
    const modLo = createRequire(plugin).resolve('@cocos/creator-programming-mod-lo');
    const load = createRequire(modLo);
    const { parse } = load('@babel/parser');
    return { parse, babel: load('@babel/core'), load, modLo, cli };
}

function dependencies(from, source, { parse, load, babel }) {
    const file = from.pathname;
    const ts = from.protocol === 'file:' && /\.[cm]?tsx?$/i.test(file);
    const plugins = ['decorators-legacy', 'importAssertions'];
    if (ts) plugins.push('typescript');
    if (/\.[jt]sx$/i.test(file)) plugins.push('jsx');
    let ast = parse(source, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, plugins });
    // Let the same preset as ModLo erase type-only uses, including ordinary
    // imports. Never run project Babel plugins or read a project's source map.
    // Components importing only the external "cc" API need no transform.
    const requires = /\brequire\b|\\u/.test(source);
    if (ts && (requires || ast.program.body.some(node => node.source && node.source.value !== 'cc'))) {
        ast = babel.transformFromAstSync(ast, source, {
            ast: true, code: false, cloneInputAst: false, configFile: false, babelrc: false,
            inputSourceMap: false, browserslistConfigFile: false,
            presets: [[load('@cocos/creator-programming-babel-preset-cc').default,
                { allowDeclareFields: true, useDefineForClassFields: true }]],
        }).ast;
    }
    // ModLo's CommonJS wrapper generates imports for every single literal
    // require, even if shadowed. ESM has no such wrapper.
    let cjs;
    function wrappedRequire(node) {
        if (from.protocol !== 'file:' || node.arguments.length !== 1 || node.arguments[0].type !== 'StringLiteral') return false;
        cjs ??= file.endsWith('.cjs') || (file.endsWith('.js') && load('./resolver/esm-resolve').readPackageScope(from).type !== 'module');
        return cjs;
    }
    const edges = [];
    function add(node, type) {
        if (node?.type === 'StringLiteral') edges.push([node.value, type]);
        else if (node?.type === 'TemplateLiteral' && !node.expressions.length) edges.push([node.quasis[0].value.cooked, type]);
        else throw new Error('动态模块路径无法核对，请使用字面量或显式列举可加载的模块。');
    }
    babel.traverse(ast, {
        noScope: !requires,
        'ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration|ImportExpression'({ node }) {
            if (node.source) add(node.source);
        },
        CallExpression({ node, scope }) {
            if (node.callee.type === 'Import') add(node.arguments[0]);
            if (node.callee.type === 'Identifier' && node.callee.name === 'require'
                && (!scope.getBinding('require') || wrappedRequire(node))) {
                add(node.arguments[0], 'commonjs');
            }
        },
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
    return (specifier, from, type) => {
        // For import/export (including dynamic import inside CommonJS),
        // let ModLo infer the importer's type just as the Rollup plugin does.
        const result = instance.resolve(specifier, from, type);
        if (result.isExternal) return;
        const url = isCjsInteropUrl(result.url) ? getCjsInteropTarget(result.url) : result.url;
        if (!['file:', 'db:', 'virtual:', 'data:', 'node:'].includes(url.protocol)) throw new Error('无法核对外部模块 ' + specifier);
        return url;
    };
}

// Follow only reachable package code. An ordinary installed module can
// lead to another package or to a link outside the metadata scan.
const dependencyLimit = 4096;
function dependencyReader(root, digest, edges) {
    const installed = installedDependencies(root);
    let remainingFiles = dependencyLimit;
    let remainingBytes = 64 * 1024 * 1024;
    return (file, optional = false) => {
        const info = fs.statSync(file, { throwIfNoEntry: false });
        if (!info && optional) return;
        if (!info?.isFile() || !/\.(?:[cm]?[jt]sx?|json)$/i.test(file)) throw new Error('无法核对工作区模块：' + file);
        const real = fs.realpathSync.native(file);
        const tracked = installed(real);
        // JSON has no outgoing imports. Skip installed JSON entirely, and
        // check external JSON against the same budget in both trees.
        const json = file.endsWith('.json');
        if (json && tracked) return '';
        remainingBytes -= info.size;
        if (--remainingFiles < 0 || info.size > 8 * 1024 * 1024 || remainingBytes < 0) {
            throw new Error('工作区依赖超出核对上限（4096 个文件、单个 8 MiB、总计 64 MiB）。');
        }
        if (json && !digest) return '';
        const bytes = fs.readFileSync(file);
        if (digest && !tracked) edges.add(JSON.stringify(['workspace', real, createHash('sha256').update(bytes).digest('hex')]));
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
    const packages = new Map();
    const inline = new Map();
    let remainingInlineBytes = 64 * 1024 * 1024;
    // ModLo treats data:text/javascript as an ESM source with its own
    // importer URL. Traverse its edges too. A file: URL still pointing to the
    // original game in the disposable tree must fail the include() check.
    const dataPrefix = 'data:text/javascript,';
    function enqueueInline(url) {
        if (inline.has(url.href)) return inline.get(url.href);
        remainingInlineBytes -= url.href.length;
        if (!url.href.startsWith(dataPrefix) || url.href.length > 8 * 1024 * 1024 ||
            inline.size >= dependencyLimit || remainingInlineBytes < 0) {
            throw new Error('无法核对内联脚本依赖，请使用项目内的本地模块。');
        }
        const identity = 'data:' + createHash('sha256').update(url.href).digest('hex');
        inline.set(url.href, identity);
        queue.add(url.href);
        return identity;
    }
    let parser, resolve, readDependency;
    for (const file of queue) {
        const data = inline.get(file);
        try {
            const packageId = packages.get(file);
            if (packageId) readDependency ??= dependencyReader(root, digest, edges);
            const importer = data ?? packageId ?? path.relative(root, file);
            // ModLo uses the nearest package.json for .js type and self-exports.
            for (let dir = path.dirname(file); !data && !manifests.has(dir); dir = path.dirname(dir)) {
                manifests.add(dir);
                const manifest = path.join(dir, 'package.json');
                if (packageId ? readDependency(manifest, true) !== undefined : include(manifest)) break;
            }
            if (!data && !packageId && file.endsWith('.json')) continue;
            const source = data ? decodeURIComponent(file.slice(dataPrefix.length))
                : packageId ? readDependency(file) : fs.readFileSync(file, 'utf8');
            // No syntax matching here. Only skip parsing if no dependency
            // keyword can be present. Babel handles comments and strings.
            if (!/\b(?:import|from|require)\b|\\u/.test(source)) continue;
            parser ??= compiler(project);
            const from = data ? new URL(file) : pathToFileURL(file);
            for (const [id, type] of dependencies(from, source, parser)) {
                // Let ModLo resolve the actual target in each tree. Two trees
                // can have the same files but select different scoped aliases.
                if (id === 'cc') continue; // External in the Web builder.
                resolve ??= resolver(parser, databases, script, map, mapFile);
                const url = resolve(id, from, type);
                let selected = url?.href;
                if (url?.protocol === 'data:') selected = enqueueInline(url);
                if (url?.protocol === 'file:') {
                    const target = fileURLToPath(url);
                    const bare = !/^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[a-z][a-z\d+.-]*:)/i.test(id);
                    if (include(target, { packageDependency: bare || !!packageId })) {
                        selected = ['local', path.relative(root, target), url.search, url.hash];
                    } else {
                        const real = fs.realpathSync.native(target);
                        const alias = script?.preserveSymlinks && path.relative(root, target);
                        const identity = alias ? [real, alias.startsWith('node_modules' + path.sep) ? alias : target] : real;
                        selected = ['package', identity, url.search, url.hash];
                        packages.set(target, identity);
                        if (packages.size > dependencyLimit) throw new Error('工作区依赖超出核对上限');
                    }
                    queue.add(target);
                }
                if (digest) edges.add(JSON.stringify([importer, type, id, selected]));
            }
        } catch (error) {
            const name = data ? 'data:' : path.relative(root, file);
            throw new Error('无法核对脚本依赖 ' + name + '：' + error.message.slice(0, 360));
        }
    }
    for (const edge of [...edges].sort()) digest.update('module\0' + edge + '\0');
}

module.exports = { cliRequire, collectModules, compiler };
