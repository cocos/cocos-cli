/**
 * 把一份准备好的 CLI（已编译、依赖已安装）切成 src/entry/catalog.json 里的组件，写出下载源。
 * 不安装、不编译、不上传；npm 入口包由 workflow/pack-cli-entry.js 单独打，避免绑进旧 dailybuild。
 *
 * 归组件的规则：
 * - dist 下的文件按 src/core/packs/packs.json 归能力包，再归到包含这个包的组件；
 * - 其它文件按组件目录里的 files 前缀归，最长的前缀胜出；
 * - node_modules 里的每个包，归到引用它的组件；被多个组件引用时归到这些组件共同依赖的那个，
 *   没有任何组件引用的归 extras。“引用”是指组件自己的代码里出现了这个包名的字符串，
 *   以及由此按 package.json 的依赖能走到的包——宁可多算，不漏。
 * - 每个文件必须恰好归一个组件，否则报错。
 *
 * 含有本机专用文件（原生模块、可执行文件、static/tools）的组件按 <系统>-<CPU 架构> 发布，其余是 any。
 * any 固定由 macOS 发布；Windows / Linux 只补本机专用压缩包。同一个修订号下已有的压缩包保留不重写。
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { planSdk, isExcludedName } = require('./pack-sdk');
const { platformRuntimePath, platformRuntimeContent } = require('./release-files');
const { writeArchive } = require('./pack-engine-parts');
const { withDirectoryLock } = require('./engine-parts');
const { PORTABLE_PUBLISHER, publishesPortable } = require('./publish-portable');

const EXTRAS = 'extras';
const PLATFORMS_DIR = 'packages/platforms';
/** 公开发布：游戏预览 + MCP。不含 simulator / native / sdk / extras 等 PinK 全量组件 */
const PUBLIC_COMPONENTS = ['project', 'assets', 'build-base', 'preview', 'mcp', 'scene', 'build-web'];
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hostKey = () => `${process.platform}-${process.arch}`;
const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`;

function resolveRequestedComponents(planned, options) {
    if (options.components?.length) return options.components;
    if (options.profile === 'public') return [...PUBLIC_COMPONENTS];
    return Object.keys(planned.components);
}

/** 先写到旁边的临时文件再改名：读的人看到的要么是旧内容，要么是新内容，不会是写了一半的 */
async function writeJson(file, value) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
        await fsp.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
        await fsp.rename(temporary, file);
    } finally {
        await fsp.rm(temporary, { force: true });
    }
}

/**
 * 一个下载源同时只让一个发布方写：从读索引到写回索引整段排队做。
 * 两个发布方（比如两台打包机）各自读到旧索引再写回时，后写的会把先写的组件和平台条目盖掉。
 */
function withPublishLock(output, action) {
    return withDirectoryLock(path.join(output, '.publish.lock'), action, {
        timeoutMs: 60 * 60 * 1000,
        onWait: () => console.error('[cli components] waiting for another publisher to finish writing this registry'),
        timeoutMessage: owner => `Timed out waiting for another publisher${owner ? ` (pid ${owner.pid})` : ''} to finish writing the registry in ${output}`,
    });
}

async function fileHash(file) {
    if (file.content) return crypto.createHash('sha256').update(file.content).digest('hex');
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file.source)) hash.update(chunk);
    return hash.digest('hex');
}

async function mapLimit(items, action, concurrency = 16) {
    let cursor = 0;
    const results = new Array(items.length);
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await action(items[index]);
        }
    }));
    return results;
}

/** 每个能力包恰好在一个组件里；组件之间的依赖 = 能力包的依赖推出来的 + 目录里写明的 */
function resolveComponents(catalog, packs) {
    const owner = {};
    for (const [name, component] of Object.entries(catalog.components)) {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`Invalid component name: ${name}`);
        for (const pack of component.packs) {
            if (!packs[pack]) throw new Error(`Component "${name}" lists unknown pack "${pack}"`);
            if (owner[pack]) throw new Error(`Pack "${pack}" is in both components "${owner[pack]}" and "${name}"`);
            owner[pack] = name;
        }
    }
    const unowned = Object.keys(packs).filter(pack => !owner[pack]);
    if (unowned.length) throw new Error(`Packs not in any component of src/entry/catalog.json: ${unowned.join(', ')}`);

    const deps = {};
    for (const [name, component] of Object.entries(catalog.components)) {
        const direct = new Set(component.deps || []);
        for (const dep of direct) if (!catalog.components[dep]) throw new Error(`Component "${name}" depends on unknown component "${dep}"`);
        for (const pack of component.packs) for (const dep of packs[pack].deps) if (owner[dep] !== name) direct.add(owner[dep]);
        deps[name] = [...direct].sort();
    }
    const closure = {};
    const visit = (name, seen) => {
        if (closure[name]) return closure[name];
        if (seen.has(name)) throw new Error(`Component dependency cycle through "${name}"`);
        seen.add(name);
        const result = new Set();
        for (const dep of deps[name]) { result.add(dep); for (const transitive of visit(dep, seen)) result.add(transitive); }
        seen.delete(name);
        return closure[name] = result;
    };
    for (const name of Object.keys(deps)) visit(name, new Set());
    for (const platform of Object.keys(catalog.platforms)) {
        if (!catalog.components[catalog.platforms[platform]]) throw new Error(`Platform "${platform}" names unknown component "${catalog.platforms[platform]}"`);
    }
    return { owner, deps, closure };
}

const stem = file => file.replace(/(\.d\.ts|\.js\.map|\.[cm]?[jt]sx?|\.json|\.map)$/, '');

/** dist 下的文件属于哪个能力包。packs.json 里写的是 src 下的路径，路径最长的声明胜出 */
function createPackResolver(packs) {
    const rules = [];
    for (const [name, pack] of Object.entries(packs)) for (const rule of pack.paths) rules.push({ name, rule, directory: rule.endsWith('/'), stem: stem(rule) });
    rules.sort((a, b) => b.rule.length - a.rule.length);
    return distFile => {
        const source = `src/${distFile.slice('dist/'.length)}`;
        const sourceStem = stem(source);
        return rules.find(rule => rule.directory ? source.startsWith(rule.rule) : sourceStem === rule.stem)?.name;
    };
}

function createFileResolver(catalog) {
    const rules = [];
    for (const [name, component] of Object.entries(catalog.components)) for (const rule of component.files || []) rules.push({ name, rule });
    rules.sort((a, b) => b.rule.length - a.rule.length);
    return file => rules.find(rule => rule.rule.endsWith('/') ? file.startsWith(rule.rule) : file === rule.rule)?.name;
}

const MAGIC = ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', '7f454c46'];
/** 原生模块、动态库、可执行文件：换一种机器就不能用 */
function isHostBinary(file) {
    if (/\.(node|dylib|so|dll|exe)$/i.test(file.path) || /\.so\.\d/.test(file.path)) return true;
    if (!file.source || !(file.mode & 0o111) || file.bytes < 4) return false;
    const header = Buffer.alloc(4);
    const descriptor = fs.openSync(file.source, 'r');
    try { fs.readSync(descriptor, header, 0, 4, 0); } finally { fs.closeSync(descriptor); }
    return MAGIC.includes(header.toString('hex')) || header.toString('latin1', 0, 2) === 'MZ';
}

const LITERAL = /(["'`])((?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+)(?:\/[^"'`\\\s]*)?\1/g;
/** 代码里出现过的、可能是包名的字符串 */
function literals(text) {
    const names = new Set();
    for (const match of text.replace(/\/\/# sourceMappingURL=.*$/gm, '').matchAll(LITERAL)) names.add(match[2]);
    return names;
}

/** 把 node_modules 里的每个包归到一个组件 */
async function attributePackages({ files, nodes, assigned, closure }) {
    const packages = new Map(nodes.map(node => [node.destination, node]));
    // 和 Node 找模块一样，从引用它的目录一层层往上找 node_modules
    const resolve = (name, from) => {
        for (let directory = from; ; directory = path.posix.dirname(directory)) {
            const candidate = path.posix.join(directory === '.' ? '' : directory, 'node_modules', name);
            if (packages.has(candidate)) return candidate;
            if (directory === '.' || directory === '/' || directory === '') return undefined;
        }
    };
    const reach = new Map(); // 包 → 引用到它的组件
    const queues = new Map(); // 组件 → 待展开的包
    const touch = (component, destination) => {
        if (!reach.has(destination)) reach.set(destination, new Set());
        if (reach.get(destination).has(component)) return;
        reach.get(destination).add(component);
        if (!queues.has(component)) queues.set(component, []);
        queues.get(component).push(destination);
    };
    // static/tools 下是独立的工具，不算 CLI 自己的代码
    const scripts = files.filter(file => assigned.has(file.path) && /\.[cm]?js$/.test(file.path) && !file.path.startsWith('static/tools/'));
    await mapLimit(scripts, async file => {
        const text = file.content ? file.content.toString('utf8') : await fsp.readFile(file.source, 'utf8');
        const component = assigned.get(file.path);
        for (const name of literals(text)) {
            const destination = resolve(name, path.posix.dirname(file.path));
            if (destination) touch(component, destination);
        }
    });
    for (const [component, queue] of queues) {
        for (let index = 0; index < queue.length; index++) {
            const node = packages.get(queue[index]);
            const specs = { ...node.manifest.peerDependencies, ...node.manifest.dependencies, ...node.manifest.optionalDependencies };
            for (const name of Object.keys(specs)) {
                const destination = resolve(name, node.destination);
                if (destination) touch(component, destination);
            }
        }
    }
    const owners = new Map();
    for (const destination of packages.keys()) {
        const users = [...(reach.get(destination) || [])];
        if (!users.length) { owners.set(destination, EXTRAS); continue; }
        if (users.length === 1) { owners.set(destination, users[0]); continue; }
        // 所有引用方都依赖（或者就是）它的组件里，最靠上的那个
        const common = Object.keys(closure).filter(candidate => users.every(user => user === candidate || closure[user].has(candidate)));
        const lowest = common.find(candidate => common.every(other => other === candidate || closure[candidate].has(other)));
        if (!lowest) throw new Error(`Components ${users.join(', ')} share ${destination} but have no component in common to hold it`);
        owners.set(destination, lowest);
    }
    return owners;
}

const within = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

/**
 * 目录里的平台插件：每个一个组件，放进 packages/platforms/<目录名>，连同插件自带的 node_modules。
 * 收哪些文件和 CLI SDK 一致：私有配置（.npmrc、.env*）、编辑器和版本库的残留一律不收，
 * 插件自己的文件只收发布用的那几类（dist、static、i18n、tools、webgame、package.json、说明文档），
 * 并且去掉脚本里的 sourceMappingURL。指到插件目录之外的链接不跟，直接报错。
 */
async function planPlatformPlugins(directory) {
    const plugins = [];
    for (const entry of (await fsp.readdir(directory)).sort()) {
        const root = path.join(directory, entry);
        const manifestFile = path.join(root, 'package.json');
        if (!fs.existsSync(manifestFile)) continue;
        const platform = readJson(manifestFile).contributes?.builder?.platform;
        if (typeof platform !== 'string' || !platform) continue;
        const component = `platform-${entry.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
        const realRoot = await fsp.realpath(root);
        const files = [];
        const walk = async (source, relative, ancestors) => {
            const name = path.basename(source);
            if (name === '.bin' || isExcludedName(name)) return;
            const real = await fsp.realpath(source).catch(() => undefined);
            if (!real) return; // 断掉的链接
            if (!within(realRoot, real)) throw new Error(`Platform plugin link escapes its directory: ${source} -> ${real}`);
            if (isExcludedName(path.basename(real))) return; // 换个名字指向私有文件的链接
            const stat = await fsp.stat(real);
            if (stat.isDirectory()) {
                if (ancestors.has(real)) throw new Error(`Circular link: ${source}`);
                const next = new Set(ancestors).add(real);
                for (const child of (await fsp.readdir(real)).sort()) await walk(path.join(source, child), `${relative}/${child}`, next);
            } else if (stat.isFile()) {
                const destination = `${PLATFORMS_DIR}/${entry}${relative}`;
                if (!platformRuntimePath(destination, { includeDependencies: true })) return;
                const content = await platformRuntimeContent(real, destination);
                files.push({ source: real, path: destination, content, bytes: content?.length ?? stat.size, mode: stat.mode & 0o777, nlink: stat.nlink });
            }
        };
        await walk(root, '', new Set());
        plugins.push({ component, platform, title: `${platform} target (platform plugin ${entry})`, files });
    }
    return plugins;
}

/** 文件所在的第三方包的目录（最里面一层 node_modules/<包名>）。不在任何包里时没有 */
function packageRootOf(file) {
    let found;
    for (const match of file.matchAll(/(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/@][^/]*)/g)) found = file.slice(0, match.index + match[0].length);
    return found;
}

/**
 * 装的时候在这台机器上生成的、不是二进制的文件：node-gyp 的 build 目录（config.gypi、Makefile……）、
 * 预编译产物目录、sharp 的 vendor/<版本>/<平台>/platform.json。它们的内容随机器而变，不能算进与机器无关的修订号。
 * 只对带原生模块的包（有二进制文件，或者有 binding.gyp）生效，纯脚本的包里叫 build、vendor 的目录照常算。
 */
const HOST_GENERATED_DIRECTORIES = new Set(['build', 'prebuilds', 'vendor']);
const HOST_GENERATED_NAMES = new Set(['config.gypi', 'platform.json']);
function markHostGenerated(files, hostFiles) {
    const native = new Set();
    for (const file of files) {
        const root = packageRootOf(file.path);
        if (root && (isHostBinary(file) || path.posix.basename(file.path) === 'binding.gyp')) native.add(root);
    }
    for (const file of files) {
        const root = packageRootOf(file.path);
        if (!root || !native.has(root)) continue;
        const relative = file.path.slice(root.length + 1);
        if (HOST_GENERATED_DIRECTORIES.has(relative.split('/')[0]) || HOST_GENERATED_NAMES.has(path.posix.basename(relative))) hostFiles.add(file.path);
    }
}

/** dryRun：只看不改。真正打包（不是 dry-run）时和 CLI SDK 一样核对、必要时重新取一遍本机已装的工具 */
async function planCliComponents({ source, platforms, dryRun = true }) {
    const plan = await planSdk({ kind: 'cli', source, dryRun });
    const root = plan.root;
    // 入口靠命令清单认命令；清单和实际的命令对不上，装出来的入口就会认错命令
    const { generateCommandManifest, serialize } = require('./generate-command-manifest');
    const manifestFile = path.join(root, 'dist', 'entry', 'commands.json');
    if (!fs.existsSync(manifestFile) || fs.readFileSync(manifestFile, 'utf8') !== serialize(generateCommandManifest(root))) {
        throw new Error('dist/entry/commands.json is missing or does not match the commands of this CLI. Run: npm run generate:commands');
    }
    const catalog = readJson(path.join(root, 'dist', 'entry', 'catalog.json'));
    const packs = readJson(path.join(root, 'dist', 'core', 'packs', 'packs.json')).packs;
    const graph = resolveComponents(catalog, packs);
    const packOf = createPackResolver(packs);
    const ruleOf = createFileResolver(catalog);

    // 平台插件不走 SDK 那套规则（它会丢掉插件自带的 node_modules），单独处理
    const files = plan.files.filter(file => !file.path.startsWith(`${PLATFORMS_DIR}/`));
    const assigned = new Map();
    const unassigned = [];
    for (const file of files) {
        if (file.path.startsWith('node_modules/')) continue;
        const component = ruleOf(file.path) ?? (file.path.startsWith('dist/') ? graph.owner[packOf(file.path)] : undefined);
        if (component) assigned.set(file.path, component); else unassigned.push(file.path);
    }
    if (unassigned.length) {
        throw new Error(`Files not assigned to any component (add them to a pack in src/core/packs/packs.json or to files in src/entry/catalog.json):\n  ${unassigned.slice(0, 40).join('\n  ')}${unassigned.length > 40 ? `\n  … ${unassigned.length - 40} more` : ''}`);
    }

    const owners = await attributePackages({ files, nodes: plan.graph.nodes, assigned, closure: graph.closure });
    const destinations = [...owners.keys()].sort((a, b) => b.length - a.length);
    const restricted = new Set(plan.graph.nodes.filter(node => node.manifest.os || node.manifest.cpu).map(node => node.destination));
    const hostFiles = new Set();
    for (const file of files) {
        if (file.path.startsWith('node_modules/')) {
            const destination = destinations.find(candidate => file.path.startsWith(`${candidate}/`));
            if (!destination) throw new Error(`File outside every installed package: ${file.path}`);
            assigned.set(file.path, owners.get(destination));
            if (restricted.has(destination)) hostFiles.add(file.path);
        }
        if (file.path.startsWith('static/tools/') || isHostBinary(file)) hostFiles.add(file.path);
    }
    markHostGenerated(files, hostFiles);

    const components = {};
    for (const [name, component] of Object.entries(catalog.components)) {
        components[name] = { title: component.title, deps: graph.deps[name], packs: component.packs, files: [], packages: [] };
    }
    for (const file of files) components[assigned.get(file.path)].files.push(file);
    for (const [destination, component] of owners) components[component].packages.push(destination);
    const platformMap = { ...catalog.platforms };

    const directory = platforms ?? (fs.existsSync(path.join(root, PLATFORMS_DIR)) ? path.join(root, PLATFORMS_DIR) : undefined);
    for (const plugin of directory ? await planPlatformPlugins(directory) : []) {
        if (components[plugin.component]) throw new Error(`Platform plugin component name is taken: ${plugin.component}`);
        if (platformMap[plugin.platform]) throw new Error(`Platform "${plugin.platform}" is provided by both ${platformMap[plugin.platform]} and ${plugin.component}`);
        // 插件挂在构建流程上
        components[plugin.component] = { title: plugin.title, deps: [graph.owner['builder-common']], packs: [], files: plugin.files, packages: [], plugin: true };
        platformMap[plugin.platform] = plugin.component;
        // Same as top-level deps: whole os/cpu-restricted packages are host-specific, not just binaries.
        const restrictedRoots = new Set();
        for (const file of plugin.files) {
            if (!file.path.endsWith('/package.json')) continue;
            let manifest;
            try { manifest = JSON.parse(fs.readFileSync(file.source, 'utf8')); } catch { continue; }
            if (!manifest || typeof manifest !== 'object' || (!manifest.os && !manifest.cpu)) continue;
            restrictedRoots.add(file.path.slice(0, -'/package.json'.length));
        }
        for (const file of plugin.files) {
            const underRestricted = [...restrictedRoots].some(root => file.path === root || file.path.startsWith(`${root}/`));
            if (underRestricted || isHostBinary(file)) hostFiles.add(file.path);
        }
        markHostGenerated(plugin.files, hostFiles);
    }

    for (const component of Object.values(components)) {
        component.files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        component.packages.sort();
        component.artifact = component.files.some(file => hostFiles.has(file.path)) ? hostKey() : 'any';
        component.unpackedBytes = component.files.reduce((sum, file) => sum + file.bytes, 0);
    }
    return { root, version: plan.version, components, platforms: platformMap, hostFiles, files, entryDependencies: plan.graph.nodes };
}

/**
 * 被 git 转过换行的发布文件：仓库里是 LF、工作区是 CRLF（或反过来）。只认 git 自己报告的结果；
 * 不是 git checkout（发布包、测试夹具）或没有 git 时没有可比的东西，返回空。
 */
function convertedLineEndings(root, portable) {
    const listed = spawnSync('git', ['ls-files', '--eol', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
    if (listed.error || listed.status !== 0) return [];
    const converted = [];
    for (const record of listed.stdout.split('\0')) {
        const match = /^i\/(\S+)\s+w\/(\S+)\s+attr\/[^\t]*\t(.+)$/s.exec(record);
        if (!match) continue;
        const [, committed, checkedOut, file] = match;
        const flipped = (committed === 'lf' && checkedOut === 'crlf') || (committed === 'crlf' && checkedOut === 'lf');
        if (flipped && portable.has(file)) converted.push(file);
    }
    return converted.sort();
}

/**
 * 修订号：这份 CLI 里与机器无关的文件的内容。同一份源码和依赖在不同机器上打出来的是同一个修订号，
 * 各台机器的本机专用压缩包才能放进同一个目录。
 * 修订号按字节算，所以 git 把换行转掉的 checkout（Windows 上 core.autocrlf=true 的默认行为）不能用来发布：
 * 算出来的是另一个修订号，压缩包会落到入口永远不去找的目录。发现这种 checkout 直接报错，不去猜哪些文件该按文本归一。
 */
async function cliRevision(planned) {
    // Platform plugins live outside planned.files; their portable files still change the revision.
    const byPath = new Map();
    for (const file of planned.files) byPath.set(file.path, file);
    for (const component of Object.values(planned.components)) {
        if (!component.plugin) continue;
        for (const file of component.files) byPath.set(file.path, file);
    }
    const portable = [...byPath.values()].filter(file => !planned.hostFiles.has(file.path));
    const converted = convertedLineEndings(planned.root, new Set(portable.map(file => file.path)));
    if (converted.length) {
        throw new Error(`${converted.length} release file${converted.length > 1 ? 's were' : ' was'} checked out with converted line endings (${converted.slice(0, 3).join(', ')}${converted.length > 3 ? ', ...' : ''}). `
            + 'The CLI revision is computed from file bytes, so this checkout would publish under a revision no other machine produces. '
            + 'Use a checkout that keeps line endings as committed: git clone -c core.autocrlf=false, or in this one: '
            + 'git config core.autocrlf false && git rm -r -q --cached . && git reset --hard, then rebuild.');
    }
    const hashes = await mapLimit(portable, fileHash);
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify(portable.map((file, index) => [file.path, hashes[index]]).sort((a, b) => a[0] < b[0] ? -1 : 1)));
    return `sha256:${hash.digest('hex')}`;
}

/** npm 装的包：只有入口代码、命令清单、组件目录，依赖只有 commander 和 tar */
/**
 * npm 装的那个包。name 换掉包名和命令名（不写就是 CLI 自己的包名和 cocos），这时不带 CLI 的介绍、仓库地址、宿主版本要求和说明文档；
 * version 是这个包自己的版本号，不写就和 CLI 版本一样。
 */
async function packEntry({ planned, revision, registry, engineRegistry, name, version, output }) {
    const tar = require('tar');
    const manifest = readJson(path.join(planned.root, 'package.json'));
    const installed = dependency => {
        const node = planned.entryDependencies.find(candidate => candidate.destination === `node_modules/${dependency}`);
        if (!node) throw new Error(`The entry needs ${dependency}, which is not installed`);
        return node.manifest.version;
    };
    const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'cli-entry-'));
    try {
        const target = path.join(staging, 'package');
        const entryFiles = planned.files.filter(file => file.path.startsWith('dist/entry/') && /\.(js|json)$/.test(file.path));
        for (const file of entryFiles) {
            const destination = path.join(target, ...file.path.split('/'));
            await fsp.mkdir(path.dirname(destination), { recursive: true });
            await fsp.copyFile(file.source, destination);
        }
        await fsp.chmod(path.join(target, 'dist', 'entry', 'cli.js'), 0o755);
        for (const document of name ? ['LICENSE'] : ['LICENSE', 'readme.md', 'README-zh.md']) {
            if (fs.existsSync(path.join(planned.root, document))) await fsp.copyFile(path.join(planned.root, document), path.join(target, document));
        }
        const packageName = name || manifest.name;
        const packageVersion = version || manifest.version;
        await writeJson(path.join(target, 'package.json'), {
            name: packageName, version: packageVersion,
            ...(name ? {} : { description: manifest.description, repository: manifest.repository, engines: manifest.engines }),
            license: manifest.license,
            bin: { [name || 'cocos']: './dist/entry/cli.js' },
            dependencies: { commander: installed('commander'), tar: installed('tar') },
        });
        await writeJson(path.join(target, 'cli-entry.json'), {
            schemaVersion: 1, cliVersion: planned.version, revision,
            ...(registry ? { registry } : {}), ...(engineRegistry ? { engineRegistry } : {}), ...(name ? { command: name } : {}),
        });
        const file = path.join(output, 'npm', `${packageName.replace(/^@/, '').replace('/', '-')}-${packageVersion}.tgz`);
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await tar.create({ file, gzip: true, portable: true, cwd: staging }, ['package']);
        return { file, bytes: (await fsp.stat(file)).size, files: entryFiles.length };
    } finally {
        await fsp.rm(staging, { recursive: true, force: true });
    }
}

async function packCliComponents(options) {
    const source = options.source || path.join(__dirname, '..');
    const planned = await planCliComponents({ source, platforms: options.platforms, dryRun: Boolean(options.dryRun) });
    const requested = resolveRequestedComponents(planned, options);
    for (const name of requested) if (!planned.components[name]) throw new Error(`Unknown CLI component: ${name}`);
    const selected = new Set(requested);
    // 只发布一部分组件时，它们依赖的组件也得在里面，否则装出来的索引里有指向不存在组件的依赖，谁也装不了
    for (const name of requested) {
        const absent = planned.components[name].deps.filter(dep => !selected.has(dep));
        if (absent.length) throw new Error(`Component "${name}" depends on ${absent.map(dep => `"${dep}"`).join(', ')}, which ${absent.length > 1 ? 'are' : 'is'} not selected. Add ${absent.length > 1 ? 'them' : 'it'} to --components, or publish with a profile.`);
    }
    const selectedPlatforms = Object.fromEntries(Object.entries(planned.platforms).filter(([, name]) => selected.has(name)));
    // 公开索引单独目录、单独写干净，避免和 PinK 全量 registry 混在一起留下多余组件
    const publicProfile = options.profile === 'public';
    const summary = {
        cliVersion: planned.version, output: path.resolve(options.output), profile: options.profile || null,
        components: requested.map(name => {
            const component = planned.components[name];
            return { name, artifact: component.artifact, deps: component.deps, files: component.files.length, unpackedBytes: component.unpackedBytes, packages: component.packages.length };
        }),
    };
    if (options.dryRun) return summary;

    summary.revision = await cliRevision(planned);
    const tag = summary.revision.replace(/^sha256:/, '').slice(0, 12);
    const relative = `${planned.version}/${tag}`;
    const directory = path.join(summary.output, planned.version, tag);
    const indexFile = path.join(directory, 'index.json');
    await fsp.mkdir(summary.output, { recursive: true });
    return withPublishLock(summary.output, async () => {
        const existingIndex = fs.existsSync(indexFile) ? readJson(indexFile) : null;
        if (existingIndex && existingIndex.revision !== summary.revision) {
            throw new Error(`${indexFile} belongs to another revision: ${existingIndex.revision}`);
        }
        // 这台机器不写 any 时，any 必须已经在同一个修订号下发布过。否则本机压缩包会落进一个入口不会去找的目录：
        // 要么 macOS 还没发布，要么两台机器打的不是同一份内容。什么都不写，直接说清楚。
        if (!publishesPortable(options)) {
            const missing = summary.components
                .filter(item => item.files && item.artifact === 'any' && !existingIndex?.components?.[item.name]?.artifacts?.any)
                .map(item => item.name);
            if (missing.length) {
                const registryFile = path.join(summary.output, 'index.json');
                const published = fs.existsSync(registryFile) ? readJson(registryFile).versions?.[planned.version]?.revision : undefined;
                throw new Error(`Revision ${tag} of CLI ${planned.version} has no portable archive for ${missing.join(', ')} in ${summary.output}. `
                    + `Portable archives are published from ${PORTABLE_PUBLISHER}; publish there first. `
                    + (published && published !== summary.revision
                        ? `This registry already has ${planned.version} under revision ${published.replace(/^sha256:/, '').slice(0, 12)}, so this machine is not packing the same files: build both from the same commit and lockfile.`
                        : 'If it has been published, this machine is not packing the same files: build both from the same commit and lockfile.'));
            }
        }
        await fsp.mkdir(directory, { recursive: true });
        let index;
        if (publicProfile) {
            // 公开索引始终只含公开组件，不和 PinK 全量条目混写；同 revision 已有压缩包元数据可复用
            index = {
                schemaVersion: 1, cliVersion: planned.version, revision: summary.revision,
                components: Object.fromEntries(requested.filter(name => existingIndex?.components?.[name]).map(name => [name, existingIndex.components[name]])),
                platforms: {},
            };
        } else {
            index = existingIndex || { schemaVersion: 1, cliVersion: planned.version, revision: summary.revision, components: {}, platforms: {} };
        }
        // 只列组件真的在索引里的平台：没发布的组件不能让它的平台被当成装得上
        const advertise = () => {
            const candidates = { ...(publicProfile ? {} : index.platforms), ...selectedPlatforms };
            index.platforms = Object.fromEntries(Object.entries(candidates).filter(([, name]) => index.components[name]));
        };
        advertise();
        const publishAny = publishesPortable(options);
        for (const item of summary.components) {
            const component = planned.components[item.name];
            // 没有文件的组件（这台机器没有的工具）不发布
            if (!item.files) { item.skipped = 'no files'; continue; }
            // any 固定由 macOS 写；其它机器只补 host，保留索引里已有的 any
            if (item.artifact === 'any' && !publishAny) {
                item.skipped = `portable archives are published from ${PORTABLE_PUBLISHER} only`;
                continue;
            }
            const entry = index.components[item.name] ??= { title: component.title, deps: component.deps, packs: component.packs, artifacts: {} };
            Object.assign(entry, { title: component.title, deps: component.deps, packs: component.packs });
            const baseName = `${item.name}${item.artifact === 'any' ? '' : `-${item.artifact}`}`;
            const existing = entry.artifacts[item.artifact];
            if (existing && !options.force && fs.existsSync(path.join(summary.output, existing.file))) {
                // 修订号相同，内容就相同；已经发布的压缩包不重写，装过它的机器记着它的摘要
                Object.assign(item, { sha256: existing.sha256, bytes: existing.bytes, kept: true });
                continue;
            }
            options.onProgress?.(item);
            // 压缩包按内容命名（<名字>-<摘要前缀>.tgz）：同一个下载地址永远是同一份内容，--force 重打出不同内容也不会动已经发布的文件
            const archive = await writeArchive(component.files, planned.root, directory, baseName);
            Object.assign(item, { sha256: archive.sha256, bytes: archive.bytes });
            entry.artifacts[item.artifact] = { file: `${relative}/${archive.file}`, sha256: archive.sha256, bytes: archive.bytes, files: item.files, unpackedBytes: item.unpackedBytes };
            advertise();
            await writeJson(indexFile, index); // 每写完一个就落盘，中途打断也留下可用的索引
        }
        advertise();
        for (const [name, component] of Object.entries(index.components)) {
            const absent = component.deps.filter(dep => !index.components[dep]);
            if (absent.length) throw new Error(`${indexFile}: component "${name}" depends on ${absent.join(', ')}, which ${absent.length > 1 ? 'are' : 'is'} not in the index`);
        }
        await writeJson(indexFile, index);
        // 每个组件里有哪些第三方包，查归属用；运行时不读
        await writeJson(path.join(directory, 'packages.json'), Object.fromEntries(
            Object.entries(planned.components).filter(([name]) => selected.has(name)).map(([name, component]) => [name, component.packages]),
        ));

        const registryFile = path.join(summary.output, 'index.json');
        const registry = fs.existsSync(registryFile) ? readJson(registryFile) : { schemaVersion: 1, latest: planned.version, versions: {} };
        registry.versions[planned.version] = { revision: summary.revision, index: `${relative}/index.json` };
        registry.latest = planned.version;
        await writeJson(registryFile, registry);
        return summary;
    });
}

async function main() {
    const { values } = parseArgs({ options: {
        source: { type: 'string' }, output: { type: 'string' }, platforms: { type: 'string' },
        profile: { type: 'string' }, components: { type: 'string' }, force: { type: 'boolean' },
        'publish-any': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log('node workflow/pack-cli-components.js [--source CLI] [--output DIRECTORY] [--platforms DIRECTORY]\n'
            + '    [--profile public|pink] [--components a,b] [--publish-any] [--force] [--dry-run]\n'
            + 'Cuts a built CLI with installed dependencies into the components of src/entry/catalog.json and writes a download registry.\n'
            + 'Does not build the npm entry package; use workflow/pack-cli-entry.js (npm run pack:cli-entry) for that.\n'
            + '--profile public (default) publishes only game preview + MCP components to .publish/cli-registry.\n'
            + `--profile pink publishes every component to .publish/pink-cli-registry (${PUBLIC_COMPONENTS.join(', ')} plus native/simulator/sdk/extras).\n`
            + '--components overrides the profile list. Public and PinK registries must use separate output directories.\n'
            + `Portable (any) archives are published from ${PORTABLE_PUBLISHER} only; other machines add host-specific archives. --publish-any overrides that.\n`
            + '--platforms is a directory of platform plugins; each becomes a component of its own. Default: packages/platforms of the CLI, if present.\n'
            + 'Archives already published for the same revision are kept unless --force is given.');
        return;
    }
    const profile = values.profile || (values.components ? undefined : 'public');
    if (profile && profile !== 'public' && profile !== 'pink') {
        throw new Error(`Unknown profile "${profile}"; use public or pink`);
    }
    const root = path.join(__dirname, '..');
    const defaultOutput = path.join(root, '.publish', profile === 'pink' ? 'pink-cli-registry' : 'cli-registry');
    const summary = await packCliComponents({
        source: values.source || root, output: values.output || defaultOutput,
        platforms: values.platforms, force: values.force, dryRun: values['dry-run'], profile,
        publishAny: values['publish-any'] || undefined,
        components: values.components?.split(',').map(name => name.trim()).filter(Boolean),
        onProgress: item => console.error(`[${item.name}] ${item.files} files, ${megabytes(item.unpackedBytes)}`),
    });
    console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {
    packCliComponents, planCliComponents, resolveComponents, createPackResolver, PUBLIC_COMPONENTS,
    cliRevision, packEntry, writeJson, readJson,
};
