'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { cliRequire, compiler } = require('./playtest-modules.cjs');

// An EJS include receives a shallow copy of the parent's data plus the
// optional overrides. Only forward a known engine path if it cannot be replaced.
function forwardsPath(data, key) {
    return !data || (data.type === 'ObjectExpression' && data.properties.every(property =>
        property.type === 'ObjectProperty' && !property.computed &&
        (property.key.name ?? property.key.value) !== key));
}

function includeCalls(source, { parse, babel }, builtin) {
    // Treat the Web hook's path as a parameter so Babel detects assignments,
    // including writes in inline templates. Never execute template code.
    const ast = parse('function render(' + (builtin || '') + ') {\n' + source + '\n}');
    const render = ast.program.body[0];
    const calls = [];
    let trusted = builtin;
    let usesPath = false;
    babel.traverse(ast, {
        FunctionDeclaration({ node, scope }) {
            if (node === render && builtin && !scope.getBinding(builtin)?.constant) trusted = undefined;
        },
        ReferencedIdentifier({ node, parent, scope }) {
            // Escaping locals through an alias or a function can replace the
            // injected path without writing to the binding itself.
            if (node.name === 'locals' && !scope.getBinding('locals') &&
                (parent.type !== 'MemberExpression' || parent.computed || parent.property.name === builtin)) {
                trusted = undefined;
            }
            if (node.name !== 'include') return;
            if (parent.type !== 'CallExpression' || parent.callee !== node) {
                throw new Error('无法核对动态 EJS include，请直接使用相对路径。');
            }
            const [arg, overrides] = parent.arguments;
            if (builtin && arg?.type === 'Identifier' && arg.name === builtin &&
                scope.getBinding(builtin)?.identifier === render.params[0]) {
                usesPath = true;
                return;
            }
            let name;
            if (arg?.type === 'StringLiteral') name = arg.value;
            else if (arg?.type === 'TemplateLiteral' && !arg.expressions.length) name = arg.quasis[0].value.cooked;
            else throw new Error('无法核对动态 EJS include，请使用相对路径字面量。');
            calls.push({ name, overrides });
        },
    });
    if (usesPath && !trusted) throw new Error('无法核对已改写的 EJS 模板路径。');
    return calls.map(({ name, overrides }) => ({ name, builtin: forwardsPath(overrides, builtin) ? trusted : undefined }));
}

// Author previews supply no task name. Standalone proofs retain the actual
// build task's platform, template directory override and task name.
function templateContext(value = {}) {
    const { platform = 'web-mobile', taskName = platform, dirname = platform } = value;
    // taskName is a display label. Only dirname is an explicit directory.
    const validDir = typeof dirname === 'string' && !/[:\0]/.test(dirname) &&
        dirname.split(/[\\/]/).every(part => part && part !== '.' && part !== '..');
    if (!['web-mobile', 'web-desktop'].includes(platform) || !validDir ||
        typeof taskName !== 'string' || !taskName || taskName.includes('\0')) {
        throw new Error('Web 构建模板需要有效的平台和项目内相对目录。');
    }
    return { platform, taskName, dirname };
}

// BuildTemplate.copyTo overlays directories in reverse precedence. Keep
// only the winning files, including CSS, images and non-entry templates.
// A literal include can bring a hidden file back as a separate dependency.
function collectTemplates(root, project, include, selection, digest) {
    const context = templateContext(selection);
    digest?.update('templates\0' + JSON.stringify(context) + '\0');
    const folder = path.join(root, 'build-templates');
    // BuildTemplate joins the label before checking existence. Even without
    // build-templates, "../assets" would otherwise select the project's assets.
    const task = path.relative(folder, path.join(folder, context.taskName));
    if (!task || path.isAbsolute(task) || task.split(path.sep)[0] === '..') {
        throw new Error('构建任务对应的模板目录必须位于 build-templates 内。');
    }
    if (!fs.existsSync(folder)) return;
    const cli = cliRequire(project);
    // Source-only checkouts can run the Node tests before the first tsc build.
    const modulePath = 'core/base/build-template-paths.js';
    const built = path.join(path.dirname(cli.resolve('./package.json')), 'dist', modulePath);
    const { buildTemplateDirs, findTemplateFile } = cli(fs.existsSync(built) ? built : './src/' + modulePath);
    // findTemplateFile may return a lower-priority file's spelling for the
    // winner (common/Style.css vs web-mobile/style.css). Check links before
    // resolving names, then let the filesystem determine case sensitivity.
    const checkedDirs = new Set();
    function canonical(file, directory = false) {
        const name = path.relative(root, file);
        const parts = name.split(path.sep);
        if (!name || path.isAbsolute(name) || parts[0] === '..') throw new Error('构建模板必须位于工程内：' + file);
        if (!directory) parts.pop();
        let dir = root;
        for (const part of parts) {
            dir = path.join(dir, part);
            if (checkedDirs.has(dir)) continue;
            if (!fs.lstatSync(dir).isDirectory()) throw new Error('构建模板需要实际目录，不能使用链接：' + name);
            checkedDirs.add(dir);
        }
        if (!directory && !fs.lstatSync(file).isFile()) throw new Error('构建模板不能包含链接或特殊文件：' + name);
        return fs.realpathSync.native(file);
    }
    function record(file) {
        const actual = canonical(file);
        if (!include(actual)) throw new Error('无法核对构建模板文件：' + file);
        return actual;
    }

    const candidates = buildTemplateDirs(folder, context.platform, context.taskName, context.dirname);
    const dirs = [...new Set(candidates.map(dir => canonical(dir, true)))];
    const files = new Set();
    function visit(dir, prefix) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            const name = path.join(prefix, entry.name);
            if (entry.isDirectory()) visit(file, name);
            else if (!entry.isFile()) throw new Error('构建模板不能包含链接或特殊文件：' + name);
            else files.add(name);
        }
    }
    for (const dir of dirs) visit(dir, '');
    const version = path.join(folder, 'templates-version.json');
    if (fs.existsSync(version)) record(version);

    const queue = new Map();
    function enqueue(file, builtin) {
        queue.set((builtin || '') + '\0' + file, { file, builtin });
    }
    const entries = new Map([
        ['index.ejs', 'cocosTemplate'], ['index.js.ejs', undefined], ['application.ejs', 'versionCheckTemplate'],
    ]);
    for (const [name, builtin] of entries) {
        const file = findTemplateFile(dirs, name);
        if (file) enqueue(record(file), builtin);
        files.delete(name);
    }
    for (const name of files) {
        const file = findTemplateFile(dirs, name);
        if (!file) throw new Error('找不到构建模板文件：' + name);
        record(file);
    }

    let parser;
    let remaining = 16 * 1024 * 1024;
    let count = 0;
    function resolve(name, from) {
        if (!name || path.isAbsolute(name)) throw new Error('EJS include 必须使用工程内的相对路径。');
        return record(parser.ejs.resolveInclude(name, from));
    }

    // EJS 2 inlines legacy directives at compile time. Their own paths use
    // the containing file, but include() calls inside them still use the
    // rendering file. Expand only syntax, keeping EJS's file loader disabled.
    function syntax(file, depth = 0) {
        const info = fs.lstatSync(file);
        if (!info.isFile()) throw new Error('EJS 模板需要项目内的普通文件。');
        if (++count > 4096 || depth > 64 || (remaining -= info.size) < 0) throw new Error('EJS 依赖超出核对上限。');
        const source = fs.readFileSync(file, 'utf8');
        if (!source.includes('<%')) return '';
        if (!parser) {
            const { parse, babel } = compiler(project);
            parser = { ejs: cli('ejs'), parse, babel };
        }
        const template = new parser.ejs.Template(source, { compileDebug: false, legacyInclude: false });
        const tokens = template.parseTemplateText();
        for (let i = 1; i < tokens.length; ++i) {
            if (!['<%', '<%-', '<%_'].includes(tokens[i - 1])) continue;
            const legacy = /^\s*include\s+(\S+)/.exec(tokens[i]);
            if (legacy) tokens[i] = '(function(){\n' + syntax(resolve(legacy[1], file), depth + 1) + '\n}).call(this)';
        }
        template.parseTemplateText = () => tokens;
        template.generateSource();
        return template.source;
    }
    for (const { file, builtin } of queue.values()) {
        try {
            const source = syntax(file);
            if (!source) continue;
            for (const call of includeCalls(source, parser, builtin)) enqueue(resolve(call.name, file), call.builtin);
        } catch (error) {
            throw new Error('无法核对构建模板 ' + path.relative(root, file) + '：' + error.message.slice(0, 360));
        }
    }
}

module.exports = { collectTemplates, templateContext };
