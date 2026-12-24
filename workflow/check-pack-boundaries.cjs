/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, module, process, __dirname, console */
/**
 * 检查 src 下各能力包之间的运行时引用是否符合 src/core/packs/packs.json 声明的依赖方向。
 * 经 importPackModule / requirePackModule 按包名加载的引用不受依赖方向限制，
 * 但包名和模块路径必须对得上；包的 entry、commands、mcp 也必须是这个包自己的模块，engine 必须是 engine-parts.json 里的分包。
 *
 * 已知的越界引用记在 workflow/pack-boundaries.baseline.json 里：
 * - 出现基线之外的越界引用：失败；
 * - 基线里的引用已经消除但没有从基线删除：失败（基线只能变小）。
 *
 * 用法：
 *   node workflow/check-pack-boundaries.cjs            检查
 *   node workflow/check-pack-boundaries.cjs --update   按当前源码重写基线
 *   node workflow/check-pack-boundaries.cjs --report   打印包间引用矩阵
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.cjs', '.mjs'];
const TEST_PATTERN = /(^|\/)(test|tests|__tests__)\/|\.(spec|test)\.[cm]?[jt]sx?$/;

function listSources(root, dir = 'src') {
    const files = [];
    const walk = (relative) => {
        for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
            const child = `${relative}/${entry.name}`;
            if (entry.isDirectory()) {
                // 平台目录下的 dist 是构建产物，不是源码
                if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(child);
            } else if (SOURCE_EXTENSIONS.includes(path.extname(entry.name)) && !entry.name.endsWith('.d.ts') && !TEST_PATTERN.test(child)) {
                files.push(child);
            }
        }
    };
    walk(dir);
    return files.sort();
}

/** 路径最长的声明胜出，这样 platforms/android 归 builder-android，其余 core/builder 归 builder-common。 */
function createPackResolver(packs) {
    const rules = [];
    for (const [name, pack] of Object.entries(packs)) {
        for (const prefix of pack.paths) rules.push({ name, prefix });
    }
    rules.sort((a, b) => b.prefix.length - a.prefix.length);
    return (file) => rules.find(rule => (rule.prefix.endsWith('/') ? file.startsWith(rule.prefix) : file === rule.prefix))?.name;
}

function allowedDependencies(packs) {
    const closure = {};
    const visit = (name, seen) => {
        if (closure[name]) return closure[name];
        if (seen.has(name)) throw new Error(`Pack dependency cycle through "${name}"`);
        seen.add(name);
        const result = new Set();
        for (const dep of packs[name].deps) {
            if (!packs[dep]) throw new Error(`Pack "${name}" depends on unknown pack "${dep}"`);
            result.add(dep);
            for (const transitive of visit(dep, seen)) result.add(transitive);
        }
        seen.delete(name);
        return closure[name] = result;
    };
    for (const name of Object.keys(packs)) visit(name, new Set());
    return closure;
}

const PACK_LOADERS = ['importPackModule', 'requirePackModule'];
/** 加载函数自己的实现，参数是变量 */
const PACK_LOADER_SOURCE = 'src/core/packs/index.ts';

function resolveImport(root, from, specifier) {
    if (!specifier.startsWith('.')) return undefined;
    return resolveModule(root, path.posix.join(path.posix.dirname(from), specifier));
}

function resolveModule(root, base) {
    const stripped = base.replace(/\.[cm]?js$/, '');
    const candidates = [base];
    for (const stem of [base, stripped]) {
        for (const extension of [...SOURCE_EXTENSIONS, '.d.ts', '.json']) candidates.push(stem + extension);
    }
    for (const extension of [...SOURCE_EXTENSIONS, '.d.ts']) candidates.push(`${base}/index${extension}`);
    return candidates.find((candidate) => {
        try { return fs.statSync(path.join(root, candidate)).isFile(); } catch { return false; }
    });
}

/**
 * 返回文件里所有相对路径引用。type 为 true 表示只在类型层面引用，编译后不存在。
 * 传入 packReferences 时，把按包名加载的调用收集进去。
 */
function collectImports(root, file, packReferences) {
    const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const imports = [];
    const add = (node, specifier, type) => {
        const target = resolveImport(root, file, specifier);
        if (!target) return;
        imports.push({
            from: file,
            to: target,
            type: type || target.endsWith('.d.ts'),
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        });
    };
    const visit = (node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const clause = node.importClause;
            const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : undefined;
            const typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!named?.length && named.every(element => element.isTypeOnly)));
            add(node, node.moduleSpecifier.text, typeOnly);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
            add(node, node.moduleSpecifier.text, node.isTypeOnly);
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
            add(node, node.moduleReference.expression.text, node.isTypeOnly);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
            add(node, node.argument.literal.text, true);
        } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && PACK_LOADERS.includes(node.expression.text)) {
            if (packReferences && file !== PACK_LOADER_SOURCE) {
                const [pack, module] = node.arguments.map(argument => ts.isStringLiteralLike(argument) ? argument.text : undefined);
                packReferences.push({ from: file, pack, module, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
            }
        } else if (ts.isCallExpression(node) && node.arguments.length && ts.isStringLiteralLike(node.arguments[0])) {
            const callee = node.expression;
            const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
            const isResolve = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'require' && callee.name.text === 'resolve';
            if (callee.kind === ts.SyntaxKind.ImportKeyword || isRequire || isResolve) add(node, node.arguments[0].text, false);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return imports;
}

function analyze(root, config) {
    const packOf = createPackResolver(config.packs);
    const allowed = allowedDependencies(config.packs);
    const files = listSources(root);
    const unmapped = files.filter(file => !packOf(file));
    const violations = [];
    const matrix = {};
    const packReferences = [];
    for (const file of files) {
        const fromPack = packOf(file);
        if (!fromPack) continue;
        for (const edge of collectImports(root, file, packReferences)) {
            if (!edge.to.startsWith('src/') || edge.type) continue;
            const toPack = packOf(edge.to);
            if (!toPack) {
                if (!unmapped.includes(edge.to)) unmapped.push(edge.to);
                continue;
            }
            if (toPack === fromPack) continue;
            const key = `${fromPack} -> ${toPack}`;
            const isAllowed = allowed[fromPack].has(toPack);
            matrix[key] ??= { count: 0, allowed: isAllowed };
            matrix[key].count++;
            if (!isAllowed) violations.push({ ...edge, fromPack, toPack });
        }
    }
    // 按包名加载的模块不经过类型检查，这里核对包名和路径
    const invalid = [];
    const checkModule = (where, pack, module) => {
        if (!config.packs[pack]) return invalid.push(`${where}: unknown pack "${pack}"`);
        const target = resolveModule(root, `src/${module}`);
        if (!target) return invalid.push(`${where}: module "${module}" does not exist`);
        if (packOf(target) !== pack) invalid.push(`${where}: module "${module}" belongs to pack "${packOf(target)}", not "${pack}"`);
    };
    for (const [name, pack] of Object.entries(config.packs)) {
        if (pack.entry) checkModule(`entry of pack "${name}"`, name, pack.entry);
        for (const kind of ['commands', 'mcp']) {
            for (const module of pack[kind] ?? []) checkModule(`${kind} of pack "${name}"`, name, module);
        }
    }
    // 包声明的引擎分包必须是 engine-parts.json 里有的
    const enginePartsFile = path.join(root, 'engine-parts.json');
    const engineParts = fs.existsSync(enginePartsFile) ? Object.keys(JSON.parse(fs.readFileSync(enginePartsFile, 'utf8')).parts ?? {}) : [];
    for (const [name, pack] of Object.entries(config.packs)) {
        for (const part of pack.engine ?? []) {
            if (!engineParts.includes(part)) invalid.push(`engine of pack "${name}": engine-parts.json has no part "${part}"`);
        }
    }
    for (const reference of packReferences) {
        const where = `${reference.from}:${reference.line}`;
        if (reference.pack === undefined || reference.module === undefined) invalid.push(`${where}: pack name and module path must be string literals`);
        else checkModule(where, reference.pack, reference.module);
    }
    return { files: files.length, unmapped, violations, matrix, invalid, packReferences };
}

/** 基线按「包 -> 包」分组，组内是去重后的「源文件 -> 目标文件」，不带行号，避免无关改动让基线抖动。 */
function toBaseline(violations) {
    const groups = {};
    for (const violation of violations) {
        const key = `${violation.fromPack} -> ${violation.toPack}`;
        (groups[key] ??= new Set()).add(`${violation.from} -> ${violation.to}`);
    }
    return Object.fromEntries(Object.keys(groups).sort().map(key => [key, [...groups[key]].sort()]));
}

function compareWithBaseline(current, baseline) {
    const flatten = (groups) => new Set(Object.entries(groups).flatMap(([key, edges]) => edges.map(edge => `${key}: ${edge}`)));
    const now = flatten(current);
    const known = flatten(baseline);
    return {
        added: [...now].filter(edge => !known.has(edge)).sort(),
        resolved: [...known].filter(edge => !now.has(edge)).sort(),
    };
}

function main(argv) {
    const root = path.resolve(__dirname, '..');
    const config = JSON.parse(fs.readFileSync(path.join(root, 'src/core/packs/packs.json'), 'utf8'));
    const baselineFile = path.join(__dirname, 'pack-boundaries.baseline.json');
    const result = analyze(root, config);
    const current = toBaseline(result.violations);
    const total = Object.values(current).reduce((sum, edges) => sum + edges.length, 0);

    if (argv.includes('--report')) {
        for (const key of Object.keys(result.matrix).sort()) {
            const { count, allowed } = result.matrix[key];
            console.log(`${allowed ? '  ' : '✗ '}${key.padEnd(48)} ${count}`);
        }
        console.log(`Modules loaded by pack name: ${result.packReferences.length}`);
    }
    if (result.unmapped.length) {
        console.error(`Files not assigned to any pack in src/core/packs/packs.json:\n  ${result.unmapped.join('\n  ')}`);
        return 1;
    }
    if (result.invalid.length) {
        console.error(`Pack modules loaded by name that do not match src/core/packs/packs.json:\n  ${result.invalid.join('\n  ')}`);
        return 1;
    }
    if (argv.includes('--update')) {
        fs.writeFileSync(baselineFile, JSON.stringify(current, null, 4) + '\n');
        console.log(`Pack boundary baseline updated: ${total} known violations in ${Object.keys(current).length} pack pairs.`);
        return 0;
    }
    const baseline = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : {};
    const { added, resolved } = compareWithBaseline(current, baseline);
    if (added.length) console.error(`New cross-pack references that the declared pack dependencies do not allow:\n  ${added.join('\n  ')}`);
    if (resolved.length) console.error(`Baseline entries that no longer exist; run "npm run check:packs -- --update" to drop them:\n  ${resolved.join('\n  ')}`);
    if (added.length || resolved.length) return 1;
    console.log(`Pack boundaries passed: ${result.files} files, no new violations (${total} known violations remain in the baseline).`);
    return 0;
}

module.exports = { allowedDependencies, analyze, collectImports, compareWithBaseline, createPackResolver, listSources, toBaseline };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
