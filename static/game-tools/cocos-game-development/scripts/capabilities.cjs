#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const { readFileSync, readdirSync } = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseArgs } = require('node:util');
const { STATE_FILE, learningBindings } = require('./engine-state.cjs');
const { environmentCliSdk, inspectionEngineOverride, projectSceneFormat, readToolProfile, realPath, resolveExecutable, statIfPresent } = require('./engine-selection.cjs');
const { discover, gameMetadata, selectLearningBindings } = require('./engine-sources.cjs');

const ROUTES = {
    feature: '核对 modules、dependentModules 和游戏的引擎裁剪选项，构建后在目标平台启动对应场景。',
    module: '沿入口的 export/import、包 exports 或目录内 index 定位实现。引擎模块继续核对 feature，CLI 子路径核对实际安装版本。',
    api: '在游戏组件中按所属模块导入，用游戏 tsconfig 检查签名，在目标平台触发一次最小行为。',
    editor: '在编辑器或 CLI 源码中确认实际包入口和服务绑定，调用后读回结果。涉及资产时保存、重开核对。',
    mcp: '在实际服务发 tools/list 核对名称和 inputSchema，再调用并查询编辑器状态。',
    platform: '核对 builder 的 config 和 hooks，用开发参数构建、检查产物入口，再在目标宿主运行。',
    command: '用实际 CLI 的命令加 --help 核对参数，再在独立游戏工程执行。',
    source: '打开匹配行检查定义和调用方，追到公开导出或工具注册，再在目标环境验证。',
};
const TOPICS = {
    场景: ['Scene', 'scene-open', 'scene-query-current'], 节点: ['Node', 'scene-graph'],
    组件: ['Component', 'Node.addComponent', 'scene-add-component'], 预制体: ['Prefab', 'create-prefab-from-node'],
    动画: ['animation', 'Animation', 'SkeletalAnimation'], 物理: ['physics-framework', 'PhysicsSystem', 'Collider'],
    碰撞: ['Collider', 'Collider2D'], 资源: ['AssetManager', 'asset', 'resources'], 音频: ['AudioSource', 'audio'],
    材质: ['Material', 'MaterialInstance'], 着色器: ['EffectAsset', 'Pass'], shader: ['EffectAsset', 'Pass'],
    自定义管线: ['custom-pipeline', 'PipelineBuilder', 'rendering'], 性能: ['profiler', 'Profiler'],
    图形后端: ['gfx', 'gfx.Device', 'gfx-webgpu'], 粒子: ['ParticleSystem', 'ParticleSystem2D'],
    地形: ['Terrain', 'terrain'], 地图: ['tiled-map', 'TiledMap'], 输入: ['Input', 'input'], 补间: ['Tween', 'tween'],
    微信: ['wechatgame'], 小游戏: ['pal/minigame', 'wechatgame', 'bytedance-mini-game'],
};
const TEXT_TOPICS = {
    ...TOPICS,
    场景: ['tscene-validate', 'Scene'], 节点: ['tscene-validate', 'Node'],
    组件: ['tscene-validate', 'Component', 'Node.addComponent'], 预制体: ['tscene-validate', 'Prefab'],
    后处理: ['BuiltinPipelineSettings', 'tscene-validate'],
};
const TEXT_ALIASES = { scene: '场景', node: '节点', component: '组件', prefab: '预制体', postprocess: '后处理', 'post-process': '后处理' };
// Installed tools run independently of the CLI. Mirror LIVE_SCENE_AUTHORING_TOOLS in src/mcp/project-mode.ts.
const HIDDEN_IN_TEXT = new Set([
    'scene-open', 'scene-close', 'scene-save', 'scene-create', 'scene-reload',
    'scene-serialize-nodes', 'scene-create-nodes-by-serialized-data', 'scene-create-node-by-type',
    'scene-create-node-by-asset', 'scene-delete-node', 'scene-update-node', 'scene-query-node',
    'scene-add-component', 'scene-delete-component', 'scene-query-component', 'scene-set-component-property',
    'create-prefab-from-node', 'apply-prefab-changes', 'revert-prefab', 'unpack-prefab', 'is-prefab-instance',
]);

// The standalone index has no host editor. Keep editor-only queries separate
// from live authoring, just as shouldExposeDecoratorTool does.
const EDITOR_PREVIEW_TOOLS = new Set([
    'scene-query-current', 'scene-query-lod-group-relative-height', 'particle-query-play-info',
    'particle-set-play-speed', 'particle-play', 'particle-pause', 'particle-stop', 'particle-restart',
    'reference-image-query', 'reference-image-add', 'reference-image-delete', 'reference-image-select',
    'reference-image-clear-binding', 'reference-image-set-visible', 'reference-image-refresh', 'reference-image-set-parameters',
]);
const TEXT_EDIT = '直接编辑 .tscene/.tprefab，再运行 tscene-validate。';

function visibleTool(name, format) {
    if (!format) return true;
    if (name === 'tscene-convert') return false;
    return format === 'text' ? !HIDDEN_IN_TEXT.has(name) && !EDITOR_PREVIEW_TOOLS.has(name) : name !== 'tscene-validate';
}

const ID = '[A-Za-z_$][\\w$]*';
const IDENTIFIER = new RegExp(`^${ID}$`);
const MODULE = /^declare\s+(?:module\s+["']([^"']+)["']|namespace\s+([\w$]+))\s*\{/;
const DECL = new RegExp(`^(?:(export)\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(const enum|namespace|class|interface|enum|type|function|const|let|var|import)\\s+(${ID})\\b`);
const MEMBER = new RegExp(`^(?:(?:public|protected|static|abstract|readonly|override|get|set)\\s+)*(${ID})\\s*\\??\\s*(?=[:(<])`);
const ENUM_MEMBER = new RegExp(`^(${ID})\\s*(?:[=,]|$)`);
const COMPONENT_LIFECYCLE = new Set(['onLoad', 'start', 'onEnable', 'onDisable', 'update', 'lateUpdate', 'onDestroy']);
const REFERENCE = /^\s*\/\/\/\s*<reference\s+path=["']([^"']+\.d\.ts)["']/gm;
const TOOL = /^\s*@tool\(\s*['"]([^'"]+)['"]/;
const COMPILED_TOOL = /^\s*(?:\(\s*0,\s*[\w$]+\.tool\s*\)|(?:[\w$]+\.)?tool)\(\s*['"]([^'"]+)['"]/;
const COMMAND = /\.command\(\s*['"]([^'"]+)['"]/;
const API_CLASS = new RegExp(`^export class (${ID})`);
const API_METHOD = new RegExp(`^    (?:(?:public|static|async|override|get|set)\\s+)*(${ID})\\s*(?=[(<])`);
const SUFFIXES = new Set(['.ts', '.js', '.mjs', '.cjs', '.c', '.cpp', '.mm', '.m', '.h', '.hpp', '.effect', '.chunk']);
const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'temp', '__tests__', 'tests']);
const ROOT_MARKERS = { engine: ['cc.config.json'], cli: ['src/api', 'dist', 'packages/cocos-cli-types'], project: ['assets'] };
const compare = (left, right) => Number(left > right) - Number(left < right);
const isDirectory = filename => Boolean(statIfPresent(filename)?.isDirectory());
const isFile = filename => Boolean(statIfPresent(filename)?.isFile());
const toPosix = value => value.split(path.sep).join('/');
const text = filename => readFileSync(filename, 'utf8').replace(/^\uFEFF/, '');

function children(directory) {
    return isDirectory(directory) ? readdirSync(directory).sort().map(name => path.join(directory, name)) : [];
}

function* files(directory, skip = new Set()) {
    if (!isDirectory(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            if (!skip.has(entry.name)) yield* files(filename, skip);
        } else if (entry.isFile() || (entry.isSymbolicLink() && isFile(filename))) {
            yield filename;
        }
    }
}

function entry(kind, name, filename, line, detail, origin = '') {
    return { kind, name, path: filename, line, detail, origin };
}

function* codeLines(content) {
    let block = false;
    for (const [index, raw] of content.split(/\r?\n/).entries()) {
        let line = raw;
        if (block) {
            const end = line.indexOf('*/');
            if (end === -1) continue;
            line = line.slice(end + 2);
            block = false;
        }
        while (line.trimStart().startsWith('/*')) {
            const end = line.indexOf('*/', line.indexOf('/*') + 2);
            if (end === -1) {
                block = true;
                line = '';
                break;
            }
            line = line.slice(end + 2);
        }
        if (line.trim() && !line.trimStart().startsWith('//')) {
            const pieces = line.split('\t');
            let expanded = pieces.shift();
            for (const piece of pieces) expanded += ' '.repeat(4 - expanded.length % 4) + piece;
            yield [index + 1, expanded];
        }
    }
}

function* declarations(filename, content, kind, fileModule) {
    const parents = [];
    if (fileModule) parents.push({ indent: -1, owner: fileModule, container: 'file', child: 0 });
    for (const [lineNo, line] of codeLines(content)) {
        const trimmed = line.trim();
        const indent = line.length - line.trimStart().length;
        while (parents.length && indent <= parents.at(-1).indent) parents.pop();
        const ambient = MODULE.exec(trimmed);
        if (ambient) {
            const name = ambient[1] || ambient[2];
            parents.push({ indent, owner: name, container: 'ambient' });
            yield entry(kind, name, filename, lineNo, trimmed);
            continue;
        }
        const parent = parents.at(-1);
        if (!parent || parent.hidden || (parent.child !== undefined && indent !== parent.child)) continue;
        parent.child ??= indent;
        const { owner, container } = parent;
        let category;
        let name;
        if (['ambient', 'namespace', 'file'].includes(container)) {
            const declaration = DECL.exec(trimmed);
            if (!declaration) {
                const aliases = /^export\s*\{([^}]+)\}/.exec(trimmed);
                for (const part of aliases?.[1].split(',') || []) {
                    const pair = part.trim().split(' as ');
                    if (pair.every(value => IDENTIFIER.test(value))) {
                        yield entry(kind, `${owner}.${pair.at(-1)}`, filename, lineNo, `export ${part.trim()}`);
                    }
                }
                continue;
            }
            let exported;
            [, exported, category, name] = declaration;
            if (!exported && (container === 'file' || category === 'import')) continue;
        } else if (['const enum', 'enum'].includes(container)) {
            const member = ENUM_MEMBER.exec(trimmed);
            if (!member) continue;
            category = 'member';
            name = member[1];
        } else {
            const member = MEMBER.exec(trimmed);
            if (!member) continue;
            category = 'member';
            name = member[1];
            if (trimmed.startsWith('protected ') && (owner !== 'cc.Component' || !COMPONENT_LIFECYCLE.has(name))) continue;
        }
        const qualified = `${owner}.${name}`;
        if (name !== '__private') yield entry(kind, qualified, filename, lineNo, trimmed.slice(0, 220));
        if (trimmed.endsWith('{') && category !== 'function') {
            parents.push({ indent, owner: qualified, container: category, hidden: name === '__private' });
        }
    }
}

function lineContaining(content, pattern) {
    return Math.max(1, content.split(/\r?\n/).findIndex(line => pattern.test(line)) + 1);
}

function quotedKey(name) {
    return new RegExp('^\\s*' + JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:');
}

function inventory(engine, cli, project, warnings, apiOnly = false, format) {
    const rows = [];
    const seen = new Set();
    function readDeclaration(filename, kind, origin, fileModule) {
        if (apiOnly && kind !== 'api') return;
        let content;
        try {
            filename = realPath(filename);
            if (seen.has(filename)) return;
            seen.add(filename);
            if (!isFile(filename)) {
                warnings.push(`声明引用缺失 ${filename}`);
                return;
            }
            content = text(filename);
        } catch (error) {
            if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
            warnings.push(`声明引用不可读 ${filename}`);
            return;
        }
        for (const match of content.matchAll(REFERENCE)) {
            const target = path.resolve(path.dirname(filename), match[1]);
            warnings.push(`声明引用 ${filename} → ${target}`);
            readDeclaration(target, kind, origin);
        }
        for (const row of declarations(filename, content, kind, fileModule)) rows.push({ ...row, origin });
    }
    if (project) {
        const declared = children(path.join(project, 'temp/declarations')).filter(filename => filename.endsWith('.d.ts'));
        if (!declared.length) warnings.push(engine
            ? `游戏尚无 temp/declarations/*.d.ts，改查引擎声明 ${path.join(engine, 'bin/.declarations')}`
            : '游戏尚无 temp/declarations/*.d.ts；传入 --engine 实际引擎目录，或使用该项目实际 CLI 初始化并检查 tsconfig。');
        for (const filename of declared) readDeclaration(filename, filename.includes('.editor.') ? 'editor' : 'api', 'project');
    }
    if (engine && !apiOnly) {
        const config = path.join(engine, 'cc.config.json');
        const content = text(config);
        for (const [name, info] of Object.entries(JSON.parse(content).features || {})) {
            const parts = ['modules', 'dependentModules'].filter(key => info[key]?.length).map(key => `${key}=${info[key].join(',')}`);
            rows.push(entry('feature', name, config, lineContaining(content, quotedKey(name)), parts.join(' '), 'engine'));
        }
        for (const folder of ['exports', 'editor/exports']) {
            for (const filename of children(path.join(engine, folder)).filter(filename => filename.endsWith('.ts'))) {
                rows.push(entry('module', `${folder}/${path.basename(filename, '.ts')}`, filename,
                    lineContaining(text(filename), /^\s*(?:export|import)\b/), '模块入口', 'engine'));
            }
        }
        for (const folder of ['cocos', 'native/cocos']) {
            for (const filename of children(path.join(engine, folder)).filter(isDirectory)) {
                const name = path.basename(filename);
                if (!name.startsWith('.')) rows.push(entry('module', `${folder}/${name}`, filename, 0, '源码目录', 'engine'));
            }
        }
    }
    if (engine) {
        const declared = children(path.join(engine, 'bin/.declarations')).filter(filename => filename.endsWith('.d.ts'));
        if (!declared.length) warnings.push('引擎尚无 bin/.declarations，先查模块入口。API 声明可来自 --project。');
        for (const filename of declared) readDeclaration(filename, filename.includes('.editor.') ? 'editor' : 'api', 'engine');
    }
    if (!cli || apiOnly) return rows;
    const source = isDirectory(path.join(cli, 'src/api'));
    const tree = source ? 'src' : 'dist';
    if (!source) warnings.push('CLI 源码缺失，按发行文件索引。用实际 CLI --help 和 MCP tools/list 核对运行中的接口。');
    const manifest = path.join(cli, 'package.json');
    if (isFile(manifest)) {
        const content = text(manifest);
        const data = JSON.parse(content);
        if (data.exports && typeof data.exports === 'object' && !Array.isArray(data.exports)) {
            for (const [subpath, target] of Object.entries(data.exports)) {
                const base = data.name ?? 'cocos-cli';
                const name = subpath === '.' ? base : `${base}/${subpath.replace(/^[./]+/, '')}`;
                rows.push(entry('module', name, manifest, lineContaining(content, quotedKey(subpath)),
                    'package exports ' + JSON.stringify(target), 'cli'));
            }
        }
    }
    for (const folder of [`${tree}/api`, `${tree}/core`]) {
        for (const filename of children(path.join(cli, folder)).filter(isDirectory)) {
            const name = path.basename(filename);
            if (!IGNORE.has(name)) rows.push(entry('module', `${folder}/${name}`, filename, 0, 'CLI 模块目录', 'cli'));
        }
    }
    for (const filename of children(path.join(cli, 'packages/cocos-cli-types')).filter(filename => filename.endsWith('.d.ts'))) {
        const base = path.basename(filename, '.d.ts');
        readDeclaration(filename, 'editor', 'cli', '@cocos/cocos-cli-types' + (base === 'index' ? '' : `/${base}`));
    }
    if (!source) {
        for (const filename of files(path.join(cli, 'dist'), new Set(['tests', '__tests__', 'node_modules']))) {
            if (filename.endsWith('.d.ts')) readDeclaration(filename, 'editor', 'cli', toPosix(path.relative(cli, filename)).slice(0, -5));
        }
    }
    for (const [folder, pattern, kind] of [[`${tree}/api`, source ? TOOL : COMPILED_TOOL, 'mcp'],
        [`${tree}/commands`, COMMAND, 'command']]) {
        const suffixes = source ? new Set(['.ts']) : new Set(['.cjs', '.js', '.mjs']);
        for (const filename of files(path.join(cli, folder))) {
            if (!suffixes.has(path.extname(filename))) continue;
            let owner;
            for (const [lineNo, line] of codeLines(text(filename))) {
                if (kind === 'mcp' && source) {
                    const cls = API_CLASS.exec(line);
                    if (cls) {
                        owner = cls[1];
                        rows.push(entry('editor', owner, filename, lineNo, 'CLI API 类 ' + line.trim(), 'cli'));
                    } else if (line.startsWith('}')) {
                        owner = undefined;
                    } else if (owner) {
                        const method = API_METHOD.exec(line);
                        if (method && method[1] !== 'constructor') rows.push(entry('editor', `${owner}.${method[1]}`, filename,
                            lineNo, 'CLI API 类方法 ' + line.trim().slice(0, 190), 'cli'));
                    }
                }
                const match = pattern.exec(line);
                if (match && (kind !== 'mcp' || visibleTool(match[1], format))) {
                    rows.push(entry(kind, match[1], filename, lineNo, line.trim(), 'cli'));
                }
            }
        }
    }
    // The validator is a custom MCP registration, not an @tool decorator.
    if (format === 'text') {
        const filename = path.join(cli, tree, 'mcp', source ? 'tscene-tools.ts' : 'tscene-tools.js');
        if (isFile(filename)) {
            for (const [lineNo, line] of codeLines(text(filename))) {
                if (/^\s*name:\s*['"]tscene-validate['"]/.test(line)) {
                    rows.push(entry('mcp', 'tscene-validate', filename, lineNo, line.trim(), 'cli'));
                }
            }
        }
    }
    for (const folder of ['packages/platforms', `${tree}/core/builder/platforms`]) {
        for (const directory of children(path.join(cli, folder))) {
            const filename = path.join(directory, 'package.json');
            if (!isFile(filename)) continue;
            const content = text(filename);
            const builder = JSON.parse(content).contributes?.builder;
            if (builder?.platform && builder.register) rows.push(entry('platform', builder.platform, filename,
                lineContaining(content, /"platform"\s*:/), `config=${builder.config ?? 'None'} hooks=${builder.hooks ?? 'None'}`, 'cli'));
        }
    }
    return rows;
}

function inside(root, file) {
    if (!root) return false;
    const relative = path.relative(root, file);
    return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function sourceHits(query, engine, cli, project) {
    const cliTree = cli && !isDirectory(path.join(cli, 'src/api')) ? 'dist' : 'src';
    const ignored = new Set([...IGNORE, 'pal']);
    if (cliTree === 'dist') ignored.delete('dist');
    const roots = [];
    const choices = [[engine, ['cocos', 'exports', 'editor', '@types', 'native/cocos']],
        [cli, [cliTree, 'packages/platforms', 'packages/cocos-cli-types']], [project, ['assets']]];
    for (const [root, folders] of choices) {
        if (root) roots.push(...folders.map(folder => path.join(root, folder)).filter(isDirectory));
    }
    if (!roots.length) return [];
    const hits = [];
    const rg = resolveExecutable('rg');
    if (rg) {
        const args = ['--no-config', '--no-heading', '--with-filename', '--line-number', '--max-count', '1',
            '--ignore-case', '--fixed-strings', '--color', 'never'];
        for (const extension of SUFFIXES) args.push('-g', '*' + extension);
        for (const folder of ignored) args.push('-g', `!**/${folder}/**`);
        const result = spawnSync(rg, [...args, '--', query, ...roots], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        if (result.error || ![0, 1].includes(result.status)) throw result.error || new Error(result.stderr.trim());
        for (const line of result.stdout.split(/\r?\n/)) {
            const match = /^(.+?):(\d+):(.*)$/.exec(line);
            if (match) hits.push(entry('source', path.basename(match[1]), match[1], Number(match[2]), match[3].trim().slice(0, 220)));
        }
    } else {
        for (const root of roots) {
            for (const filename of files(root, ignored)) {
                if (!SUFFIXES.has(path.extname(filename))) continue;
                const parts = path.relative(root, filename).split(path.sep);
                if (parts.some(part => part.startsWith('.'))) continue;
                const lines = text(filename).split(/\r?\n/);
                const index = lines.findIndex(line => line.toLowerCase().includes(query.toLowerCase()));
                if (index >= 0) hits.push(entry('source', path.basename(filename), filename, index + 1, lines[index].trim().slice(0, 220)));
            }
        }
    }
    for (const row of hits) row.origin = inside(project, row.path) ? 'project' : inside(engine, row.path) ? 'engine'
        : inside(cli, row.path) ? 'cli' : 'source';
    return hits.sort((a, b) => compare(a.path, b.path) || compare(a.line, b.line));
}

function rank(row, query) {
    const name = row.name.toLowerCase();
    const term = query.toLowerCase();
    if (name === term) return 0;
    if (name.endsWith('.' + term) || name.endsWith('/' + term)) return 1;
    if (name.split(/[./]/).at(-1).startsWith(term)) return 2;
    if (name.includes(term)) return 3;
    return Infinity;
}

function readLearningBindings(project, warnings) {
    const state = path.join(project, STATE_FILE);
    try {
        if (!statIfPresent(state)?.size) return;
        if (realPath(state) !== state) throw new Error(`学习状态路径含符号链接：${state}`);
        const db = new DatabaseSync(state, { readOnly: true });
        try {
            db.exec('BEGIN');
            return learningBindings(db);
        } finally {
            db.close();
        }
    } catch (error) {
        warnings.push(`无法读取学习绑定：${error.message}`);
    }
}

function projectSources(project, warnings, fallback, cli) {
    try {
        const profile = readToolProfile(project);
        const previous = profile.sdk ? undefined : readLearningBindings(project, warnings);
        if (!cli && !profile.sdk && !previous && !fallback && !environmentCliSdk()) return {};
        const bindings = selectLearningBindings(previous, { cli });
        return discover(project, bindings.engine, bindings.cli, gameMetadata(project), profile, fallback);
    } catch (error) {
        if (error.code === 'ENGINE_SELECTION' || (cli && !['EACCES', 'EPERM'].includes(error.code))) throw error;
        warnings.push(`无法读取项目的 SDK 绑定，请传 --engine 或 --cli 指定实际来源：${error.message}`);
        return {};
    }
}

function boundRoot(name, roots, warnings) {
    const value = roots[name];
    if (value === undefined) return;
    if (typeof value === 'string' && path.isAbsolute(value)) {
        try {
            if (ROOT_MARKERS[name].some(marker => statIfPresent(path.join(value, marker)))) return realPath(value);
        } catch (error) {
            if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
            warnings.push(`项目记录的 ${name} 入口受访问限制，可查询工程声明。`);
            return;
        }
    }
    warnings.push(`项目记录的 ${name} 入口无效：${value}。用 --${name} 指定实际目录。`);
}

function compareEntries(a, b) {
    return compare(a.kind, b.kind) || compare(a.name, b.name) || compare(a.path, b.path)
        || compare(a.line, b.line) || compare(a.detail, b.detail) || compare(a.origin, b.origin);
}

function queryApi(project, names, { engine, cli, projectOnly = false, fallback } = {}) {
    const warnings = [];
    project = realPath(project);
    if (projectOnly) engine = undefined;
    else engine = boundRoot('engine', engine ? { engine: realPath(engine) } : projectSources(project, warnings, fallback, cli), warnings);
    const results = Object.fromEntries(names.map(name => [name, []]));
    if (names.length) {
        try {
            const rows = inventory(engine, undefined, project, warnings, true);
            for (const name of names) {
                results[name] = rows.filter(row => rank(row, name) <= 1).sort((a, b) => compare(rank(a, name), rank(b, name))
                    || compare(a.origin !== 'project', b.origin !== 'project') || compare(a.name.length, b.name.length)
                    || compareEntries(a, b)).slice(0, 2);
            }
        } catch (error) {
            warnings.push(`声明读取失败：${error.message}`);
        }
    }
    return { results, warnings };
}

function main(argv = process.argv.slice(2)) {
    const options = Object.fromEntries(['engine', 'engine-path', 'cli', 'default-sdk', 'project', 'kind', 'limit'].map(key => [key, { type: 'string' }]));
    for (const key of ['exact', 'json', 'help']) options[key] = { type: 'boolean' };
    options.help.short = 'h';
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
    if (values.help) {
        console.log('用法：cocos tools capabilities [名称] [--engine 路径 | --cli 路径 | --project 路径] [--kind 类型] [--exact] [--limit 数量] [--json]');
        console.log('类型：all, ' + Object.keys(ROUTES).join(', '));
        return 0;
    }
    const limit = Number(values.limit ?? 15);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be positive');
    if (positionals.length > 1) throw new Error('只接受一个查询名称');
    const kind = values.kind ?? 'all';
    if (kind !== 'all' && !Object.hasOwn(ROUTES, kind)) throw new Error('无效的 --kind');
    let { engine, cli, project } = values;
    if (!engine && !cli && !project && values['engine-path'] === undefined) {
        const here = process.cwd();
        if (isFile(path.join(here, 'cc.config.json'))) engine = here;
        else if (['src/api', 'packages/cocos-cli-types'].some(folder => isDirectory(path.join(here, folder)))) cli = here;
        else if (isDirectory(path.join(here, 'assets'))) project = here;
        else throw new Error('请提供 --engine、--cli 或 --project');
    }
    function root(name, value) {
        if (!value) return;
        const resolved = realPath(value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : value);
        if (!ROOT_MARKERS[name].some(marker => statIfPresent(path.join(resolved, marker)))) {
            throw new Error(`--${name} 需要其中一个入口 ${ROOT_MARKERS[name].join(', ')}: ${resolved}`);
        }
        return resolved;
    }
    project = root('project', project);
    const override = inspectionEngineOverride(project || process.cwd(), values);
    engine = root('engine', override?.engine ?? engine);
    cli = root('cli', override?.cli ?? cli);
    const query = (positionals[0] ?? '').trim();
    if (!query && kind === 'source') throw new Error('--kind source 需要查询字词');
    if (values.exact && (!query || kind === 'source')) throw new Error('--exact 需要查询索引名称；源码字面量检索用 --kind source');
    const warnings = [];
    const boundApi = Boolean(project && !engine && kind === 'api');
    if (project && !engine) {
        const roots = projectSources(project, warnings, values['default-sdk'], cli);
        engine = boundRoot('engine', roots, warnings);
        cli = boundRoot('cli', roots, warnings);
    }
    // --cli and --engine select search roots independently of the game's format.
    const formatRoot = project || (['settings/cocos.config.json', 'settings/v2/packages/project.json']
        .some(file => isFile(path.resolve(file))) && process.cwd());
    const format = formatRoot && projectSceneFormat(formatRoot);
    const hidden = Boolean(format) && ['all', 'mcp', 'source', 'editor'].includes(kind)
        && Boolean(query) && !visibleTool(query.toLowerCase(), format);
    const index = kind === 'source' ? [] : inventory(engine, cli, project, warnings, boundApi, format);
    const counts = {};
    for (const row of index) counts[row.kind] = (counts[row.kind] || 0) + 1;
    let selected = index.filter(row => kind === 'all' || kind === row.kind);
    if (hidden) {
        selected = [];
        warnings.push(format === 'text'
            ? '文本模式下已隐藏该工具。' + TEXT_EDIT
            : `当前场景格式为 ${format}，该工具已隐藏。`);
    } else if (query) {
        const topics = format === 'text' ? TEXT_TOPICS : TOPICS;
        let topic = query.toLowerCase();
        if (format === 'text' && Object.hasOwn(TEXT_ALIASES, topic)) topic = TEXT_ALIASES[topic];
        const terms = [query, ...(!values.exact && Object.hasOwn(topics, topic) ? topics[topic] : [])];
        const ranked = [];
        for (const row of selected) {
            const scores = terms.map(term => rank(row, term));
            const score = Math.min(...scores);
            if (Number.isFinite(score) && (!values.exact || score <= 1)) ranked.push({ score, term: scores.indexOf(score), row });
        }
        selected = ranked.sort((a, b) => compare(a.score, b.score) || compare(a.term, b.term)
            || (boundApi ? compare(a.row.origin !== 'project', b.row.origin !== 'project') : 0)
            || compare(a.row.name.length, b.row.name.length) || compare(a.row.name, b.row.name)
            || compare(a.row.origin !== 'project', b.row.origin !== 'project') || compareEntries(a.row, b.row)).map(value => value.row);
        if (kind === 'source' || (kind === 'all' && !selected.length && !values.exact && visibleTool(query.toLowerCase(), format))) {
            selected = sourceHits(query, engine, cli, project);
        }
    } else if (kind === 'all') {
        selected = selected.filter(row => ['feature', 'module', 'command', 'platform'].includes(row.kind));
    }
    if (!hidden && query && !selected.length) {
        if (['mcp', 'command', 'platform'].includes(kind)) {
            if (project && !cli) warnings.push('尚无当前项目的 CLI 入口，用 --cli 指定实际安装目录。');
            warnings.push(ROUTES[kind]);
        } else warnings.push('可用未限定的成员名直接检索实际 .d.ts，再检查别名、extends 和游戏 tsconfig 的类型推导。');
    }
    const results = selected.slice(0, limit);
    const verify = Object.fromEntries(results.map(row => [row.kind, ROUTES[row.kind]]));
    if (format === 'text') {
        for (const row of results) {
            if (row.kind !== 'source' && row.kind !== 'editor') continue;
            verify[row.kind] = '源码和编辑器接口仅供参考。文本模式隐藏实时场景编辑工具。' + TEXT_EDIT;
            if (/scene|prefab|component|node/i.test(path.basename(row.path) + ' ' + row.name + ' ' + row.detail)) {
                row.detail += '（文本模式仅供查阅，' + TEXT_EDIT + '）';
            }
        }
    }
    const roots = Object.fromEntries(Object.entries({ engine, cli, project }).filter(([, value]) => value));
    const sortedCounts = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => compare(a, b)));
    if (values.json) {
        console.log(JSON.stringify({ roots, counts: sortedCounts, match_count: selected.length, warnings, results, verify }, null, 2));
    } else {
        if (!query) console.log('索引条目量', Object.entries(sortedCounts).map(([key, value]) => `${key}=${value}`).join('  '));
        console.log(`命中 ${selected.length} 条，显示 ${results.length} 条`);
        for (const item of results) console.log(`[${item.kind}/${item.origin}] ${item.name}  ${item.path}${item.line ? `:${item.line}` : ''}\n  ${item.detail}`);
        for (const [key, direction] of Object.entries(verify)) console.log(`[验证 ${key}] ${direction}`);
        for (const warning of warnings) console.log(warning);
    }
    return selected.length || !query ? 0 : 1;
}

if (require.main === module) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(`索引读取失败: ${error.message}`);
        process.exitCode = 2;
    }
}

module.exports = { main, queryApi, HIDDEN_IN_TEXT, EDITOR_PREVIEW_TOOLS };
