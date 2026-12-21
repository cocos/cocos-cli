'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { compiler } = require('./playtest-modules.cjs');

// Use the CLI's EJS tokenizer and path rules without rendering or executing
// project templates during a fingerprint, hook or copy. Legacy directives
// normally read files inside generateSource, before we can check the path.
function includes(source, { ejs, parse, babel }) {
    const template = new ejs.Template(source, { compileDebug: false, legacyInclude: false });
    const tokens = template.parseTemplateText();
    for (let i = 1; i < tokens.length; ++i) {
        if (!['<%', '<%-', '<%_'].includes(tokens[i - 1])) continue;
        const legacy = /^\s*include\s+(\S+)/.exec(tokens[i]);
        if (legacy) tokens[i] = 'include(' + JSON.stringify(legacy[1]) + ')';
    }
    template.parseTemplateText = () => tokens;
    template.generateSource();
    const ast = parse(template.source, { allowReturnOutsideFunction: true });
    const names = [];
    babel.traverse(ast, {
        ReferencedIdentifier({ node, parent, scope }) {
            if (node.name !== 'include') return;
            if (parent.type !== 'CallExpression' || parent.callee !== node) {
                throw new Error('无法核对动态 EJS include，请直接使用相对路径。');
            }
            const arg = parent.arguments[0];
            // Web hooks and the application launcher supply these paths.
            // scanBuildInputs covers the CLI and compile engine.
            if (arg?.type === 'Identifier' && ['cocosTemplate', 'versionCheckTemplate'].includes(arg.name)
                && !scope.getBinding(arg.name)) return;
            if (arg?.type === 'StringLiteral') names.push(arg.value);
            else if (arg?.type === 'TemplateLiteral' && !arg.expressions.length) names.push(arg.quasis[0].value.cooked);
            else throw new Error('无法核对动态 EJS include，请使用相对路径字面量。');
        },
    });
    return names;
}

function collectTemplates(root, project, include) {
    const folder = path.join(root, 'build-templates');
    if (!fs.existsSync(folder)) return;
    const queue = new Set();
    // BuildTemplate considers task, platform and common directories. A Web
    // task can have a custom name. Follow partials only from entry templates.
    for (const dir of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
        for (const name of ['index.ejs', 'index.js.ejs', 'application.ejs']) {
            const file = path.join(folder, dir.name, name);
            if (fs.existsSync(file)) queue.add(file);
        }
    }
    let parser;
    let remaining = 16 * 1024 * 1024;
    for (const file of queue) {
        try {
            const info = fs.lstatSync(file);
            if (!info.isFile() || fs.realpathSync.native(file) !== file || !include(file)) {
                throw new Error('EJS 模板需要项目内的普通文件。');
            }
            if (queue.size > 4096 || (remaining -= info.size) < 0) throw new Error('EJS 依赖超出核对上限。');
            const source = fs.readFileSync(file, 'utf8');
            if (!source.includes('<%')) continue;
            if (!parser) {
                const { cli, parse, babel } = compiler(project);
                parser = { ejs: cli('ejs'), parse, babel };
            }
            for (const name of includes(source, parser)) {
                if (!name || path.isAbsolute(name)) throw new Error('EJS include 必须使用工程内的相对路径。');
                const target = parser.ejs.resolveInclude(name, file);
                if (!include(target)) throw new Error('找不到可隔离的 EJS 文件：' + name);
                queue.add(target);
            }
        } catch (error) {
            throw new Error('无法核对构建模板 ' + path.relative(root, file) + '：' + error.message.slice(0, 360));
        }
    }
}

module.exports = { collectTemplates };
