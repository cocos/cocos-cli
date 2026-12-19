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
 * 目录里写了 static/tools 下的路径的组件固定按机器发布，不看这台机器上装没装那些工具：
 * 一个组件是 any 还是按机器发布，每台发布机器必须得出同一个结论。
 * any 固定由 macOS 发布；Windows / Linux 只补本机专用压缩包。同一个修订号下已有的压缩包保留不重写。
 *
 * 平台插件有两个来源，只用一个：
 * - 设了 COCOS_NPM_URL：按平台发布锁从下载源取加密的平台包（和 release、pack:cli-sdk 用同一套下载和校验），每个包一个组件；
 * - 没设：--platforms 指的目录，不给就是 CLI 自己的 packages/platforms，按目录里的原样打。
 *
 * 加密的平台包不属于 CLI 的修订号：CLI 只发布一份，平台包是发布“进”这个修订号的，平台重新发布之后换成新的。
 * 密钥由服务端保管的包是给一个合作方加密的（cocosPlatformKey.channelCode），登记在索引的 partners.<合作方> 下，
 * 一个下载源里可以有多个合作方的包；装的时候 CLI 按 client 取自己那个合作方的。每次运行发布一个合作方的包。
 * 每个合作方的包有自己的目录（packages/platforms/<目录名>@<合作方>）和自己的组件名：同一台机器上几个 client 的包并排放着，
 * 装一个不会动另一个正在用的。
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
const { platformRuntimePath, platformRuntimeContent, installPlatformDependencies } = require('./release-files');
const { usesPlatformReleaseLock } = require('./release-extension.cjs');
const { writeArchive } = require('./pack-engine-parts');
const { withDirectoryLock, lockRecoveryHint } = require('./engine-parts');
const { getToolsForPlatform } = require('./download-tools');
const { PORTABLE_PUBLISHER, publishesPortable } = require('./publish-portable');

const EXTRAS = 'extras';
const PLATFORMS_DIR = 'packages/platforms';
/** 公开发布：游戏预览 + MCP。不含 simulator / native / sdk / extras 等 PinK 全量组件 */
const PUBLIC_COMPONENTS = ['project', 'assets', 'build-base', 'preview', 'mcp', 'scene', 'build-web'];
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hostKey = () => `${process.platform}-${process.arch}`;
/** 每个加密平台包都带着原生加载器的机器（发布记录必须有这两个，见 release-platform-npm.cjs） */
const PROTECTED_PLATFORM_HOSTS = ['win32-x64', 'darwin-arm64'];
const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`;
/** 合作方的名字是索引里的键，CLI 拿 client 的名字来对。只收字母、数字和 . _ - */
const PARTNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * 公开档里额外放行的平台（--public-platforms）各自的组件。只放行加密的平台包：
 * 目录里原样打的插件带着没加密的代码，CLI 自带的平台所在的组件又不在公开清单里，都不能借这个选项进公开的下载源。
 */
function publicPlatformComponents(planned, options) {
    const platforms = options.publicPlatforms || [];
    if (!platforms.length) return [];
    if (options.profile !== 'public') {
        throw new Error('--public-platforms adds platforms to the public profile; it has no use with another profile.');
    }
    // 公开的下载源谁都能下：只放密钥由服务端保管的包（package.json 里有 cocosPlatformKey），领不到密钥的人打不开它
    const accepted = name => planned.components[name].protected && planned.components[name].serverKey;
    const available = Object.keys(planned.platforms).filter(platform => accepted(planned.platforms[platform])).sort();
    return platforms.map(platform => {
        const name = Object.hasOwn(planned.platforms, platform) ? planned.platforms[platform] : undefined;
        if (name && accepted(name)) return name;
        throw new Error(`Platform "${platform}" cannot be added to the public profile: `
            + (!name ? 'no component provides it. '
                : planned.components[name].protected ? `the package of its component ${name} names no server-managed key (cocosPlatformKey). `
                    : `its component ${name} is not a protected platform package. `)
            + (planned.platformRelease
                ? `The platform release of COCOS_NPM_URL provides: ${available.join(', ') || 'none'}. `
                : 'Protected platform packages come from the platform release that COCOS_NPM_URL names. ')
            + 'Nothing was written.');
    });
}

function resolveRequestedComponents(planned, options) {
    const platformComponents = publicPlatformComponents(planned, options);
    if (options.profile !== 'public') return options.components?.length ? options.components : Object.keys(planned.components);
    // 公开档只发布公开清单里的组件，点名（--components）也越不过这份清单：
    // 否则不公开的组件会进到公开的下载源里，索引上还照旧记着 profile: public。
    // publicComponents 给组件名和这个仓库不一样的源目录用（测试里的夹具），命令行上没有这个选项。
    const allowed = [...new Set([...(options.publicComponents || PUBLIC_COMPONENTS), ...platformComponents])];
    if (!options.components?.length) return [...allowed];
    const outside = options.components.filter(name => planned.components[name] && !allowed.includes(name));
    if (outside.length) {
        throw new Error(`Not in the public profile: ${outside.join(', ')}. The public registry holds only ${allowed.join(', ')}. `
            + 'Publish other components with --profile pink, into the full registry. Nothing was written.');
    }
    return options.components;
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
        onWait: owner => console.error(`[cli components] waiting for another publisher${owner ? ` (pid ${owner.pid} on ${owner.host})` : ''} to finish writing this registry`),
        timeoutMessage: owner => `Timed out waiting for another publisher${owner ? ` (pid ${owner.pid} on ${owner.host})` : ''} to finish writing the registry in ${output}.${lockRecoveryHint(owner)}`,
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

const TOOLS_DIR = 'static/tools/';
/** 组件在目录里点名的工具（static/tools/<名字>/ 或其中一个文件）。收下其余工具的兜底规则 static/tools/ 不算点名 */
const toolRules = component => (component.files || []).filter(rule => rule.startsWith(TOOLS_DIR) && rule !== TOOLS_DIR);
/** 目录里把 static/tools 下的东西（点名的，或者兜底的）划给了这个组件 */
const holdsTools = component => (component.files || []).some(rule => rule.startsWith(TOOLS_DIR));
const matchesRule = (rule, file) => rule.endsWith('/') ? file.startsWith(rule) : file === rule;

/**
 * 这台机器该有、目录里又点了名、却没有装的工具，按组件列出。
 * 缺了工具照样能打出压缩包，修订号也一样（工具不算进修订号），装它的人拿到的就是不带工具的组件。
 */
function missingHostTools(catalog, files) {
    const present = new Set(files.filter(file => file.path.startsWith(TOOLS_DIR)).map(file => file.path.split('/')[2]));
    const missing = {};
    for (const tool of getToolsForPlatform()) {
        if (present.has(tool.dist)) continue;
        const probe = `${TOOLS_DIR}${tool.dist}/${tool.requiredFile || ''}`;
        const owner = Object.keys(catalog.components).find(name => toolRules(catalog.components[name]).some(rule => matchesRule(rule, probe)));
        if (owner) (missing[owner] ??= []).push(tool.dist);
    }
    return missing;
}

const MAGIC = ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', '7f454c46'];
/**
 * 原生模块、动态库、可执行文件：换一种机器就不能用。
 * 只看扩展名和文件开头的几个字节，不看可执行权限：Windows 上任何文件都不报这个权限，
 * 而同一个文件在每台发布机器上必须得出同一个结论，否则各台机器算出的修订号不一样。
 */
function isHostBinary(file) {
    if (/\.(node|dylib|so|dll|exe)$/i.test(file.path) || /\.so\.\d/.test(file.path)) return true;
    if (!file.source || file.bytes < 4) return false;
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
 * 一个平台插件目录里要发布的文件，放进 packages/platforms/<目录名>。from 只收这个子目录（'/node_modules'）。
 * 收哪些文件和 CLI SDK 一致：私有配置（.npmrc、.env*）、编辑器和版本库的残留一律不收，
 * 插件自己的文件只收发布用的那几类（dist、static、i18n、tools、webgame、package.json、说明文档），
 * 并且去掉脚本里的 sourceMappingURL。指到插件目录之外的链接不跟，直接报错。
 */
async function collectPluginFiles(root, entry, from = '') {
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
    const start = path.join(root, ...from.split('/').filter(Boolean));
    if (fs.existsSync(start)) await walk(start, from, new Set());
    return files;
}

/** 平台插件的组件名。和入口里的 pluginComponentName（src/entry/components.ts）是同一条规则，两边要一致 */
const pluginComponent = directory => `platform-${directory.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;

/** 目录里的平台插件：每个一个组件，连同插件自带的 node_modules */
async function planPlatformPlugins(directory) {
    const plugins = [];
    for (const entry of (await fsp.readdir(directory)).sort()) {
        const root = path.join(directory, entry);
        const manifestFile = path.join(root, 'package.json');
        if (!fs.existsSync(manifestFile)) continue;
        const platform = readJson(manifestFile).contributes?.builder?.platform;
        if (typeof platform !== 'string' || !platform) continue;
        plugins.push({ component: pluginComponent(entry), platform, title: `${platform} target (platform plugin ${entry})`, files: await collectPluginFiles(root, entry) });
    }
    return plugins;
}

/**
 * 平台发布锁里的加密平台包：每个一个组件。下载、校验、只留这台机器的原生加载器，都由 release-platform-npm.cjs 做，
 * 和完整的 CLI 发布拿到的是同一份文件。包里的文件照原样收，不过发布目录的那套筛选：loader 目录就是用来打开这个包的。
 * 文件都读进内存。包声明了运行时依赖的只记下来（pendingDependencies），这里不装：
 * 要等定下来发布哪些组件之后，只给要发布的那几个装（installPlatformComponentDependencies）。
 */
async function planProtectedPlatforms({ release }) {
    const { preparePlatformNpmFiles } = require('./release-platform-npm.cjs');
    const { files, metadata } = await preparePlatformNpmFiles({ ...release, files: [] }).catch(error => {
        // 发布记录里没有这台机器时，下载那一步报的是“记录无效”。记录本身可能没问题，只是这台机器没有加载器：说清楚
        const target = release?.target ?? hostKey();
        if (!PROTECTED_PLATFORM_HOSTS.includes(target) && /^Invalid platform npm release record/.test(error?.message)) {
            throw new Error(`${error.message}. Protected platform packages carry a native loader for ${PROTECTED_PLATFORM_HOSTS.join(' and ')}; `
                + `a release without one for this machine (${target}) is refused like this. Pack on one of those machines, or without COCOS_NPM_URL.`, { cause: error });
        }
        throw error;
    });
    const byDirectory = new Map();
    for (const file of files) {
        const [, , directory] = file.path.split('/');
        if (!file.path.startsWith(`${PLATFORMS_DIR}/`) || !directory) throw new Error(`Platform release file outside ${PLATFORMS_DIR}: ${file.path}`);
        if (!byDirectory.has(directory)) byDirectory.set(directory, []);
        byDirectory.get(directory).push(file);
    }
    const needDependencies = metadata.installPlatformDependencies || [];
    const plugins = [];
    for (const [directory, own] of [...byDirectory].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
        const manifest = own.find(file => file.path === `${PLATFORMS_DIR}/${directory}/package.json`);
        const packaged = manifest ? JSON.parse(manifest.content.toString('utf8')) : {};
        const platform = packaged.contributes?.builder?.platform;
        if (typeof platform !== 'string' || !platform) throw new Error(`Platform package ${directory} of the platform release names no build platform`);
        const serverKey = Boolean(packaged.cocosPlatformKey) && typeof packaged.cocosPlatformKey === 'object';
        // 密钥由服务端保管的包只有它的合作方领得到钥匙：记下是哪个合作方，索引里按合作方分开登记
        const partner = serverKey ? packaged.cocosPlatformKey.channelCode : undefined;
        if (serverKey && (typeof partner !== 'string' || !PARTNER_NAME.test(partner))) {
            throw new Error(`Platform package ${directory} of the platform release does not name the partner its key belongs to (cocosPlatformKey.channelCode)`);
        }
        const pending = needDependencies.includes(`${PLATFORMS_DIR}/${directory}/`);
        // 给一个合作方的包放在它自己的目录里（发布锁里的目录名只有小写字母、数字和连字符，@ 不会和别的目录重名）：
        // 别的合作方的包装在旁边，谁也不用为了装自己的去动对方的目录
        const target = serverKey ? `${directory}@${partner}` : directory;
        const from = `${PLATFORMS_DIR}/${directory}/`;
        const files = serverKey ? own.map(file => ({ ...file, path: `${PLATFORMS_DIR}/${target}/${file.path.slice(from.length)}` })) : own;
        plugins.push({
            component: pluginComponent(target), platform,
            title: `${platform} target (protected platform package ${directory}${serverKey ? ` for ${partner}` : ''})`,
            files, protected: true, directory: target, ...(serverKey ? { serverKey: true, partner } : {}), ...(pending ? { pendingDependencies: target } : {}),
        });
    }
    return { plugins, lockSha256: metadata.platformReleaseLockSha256 };
}

/**
 * 给要发布的加密平台包装运行时依赖（names 是要发布的组件）：在临时目录里装好，收进组件的文件里，临时目录随后删掉。
 * 只装点到的组件：没被选中的平台包的依赖装不上（源里没有、这台机器不支持），不该拦住别的组件发布。
 * 装进来的文件和包里别的文件一样按这台机器发布，不进修订号（见 cliRevision）。
 */
async function installPlatformComponentDependencies(planned, names) {
    const pending = names.filter(name => planned.components[name]?.pendingDependencies);
    if (!pending.length) return;
    const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'cli-platform-dependencies-'));
    try {
        for (const name of pending) {
            const component = planned.components[name];
            const directory = component.pendingDependencies;
            const prefix = `${PLATFORMS_DIR}/${directory}/`;
            const manifest = component.files.find(file => file.path === `${prefix}package.json`);
            await fsp.mkdir(path.join(stage, prefix), { recursive: true });
            await fsp.writeFile(path.join(stage, prefix, 'package.json'), manifest.content);
            await installPlatformDependencies(stage, [prefix]).catch(error => {
                throw new Error(`Installing the dependencies of platform package ${directory} (component ${name}) failed: ${error.message}. `
                    + 'The output of npm is above. Nothing was written.', { cause: error });
            });
            // node_modules 下直接放着的隐藏文件是 npm 自己的记录（.package-lock.json 里有这台机器用的下载地址），不发布
            const found = (await collectPluginFiles(path.join(stage, prefix), directory, '/node_modules'))
                .filter(file => !/\/node_modules\/\.[^/]*$/.test(file.path));
            // 只声明了可选依赖、而这台机器一个也用不上时，装完什么都没有是正常的
            const required = Object.keys(JSON.parse(manifest.content.toString('utf8')).dependencies || {});
            if (!found.length && required.length) throw new Error(`Installing the dependencies of platform package ${directory} produced no files`);
            // 临时目录马上就删，内容留在内存里
            const installed = await mapLimit(found, async file => {
                const content = file.content ?? await fsp.readFile(file.source);
                return { path: file.path, content, bytes: content.length, mode: file.mode };
            });
            for (const file of installed) planned.hostFiles.add(file.path);
            component.files = [...component.files, ...installed].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
            component.unpackedBytes = component.files.reduce((sum, file) => sum + file.bytes, 0);
            delete component.pendingDependencies;
        }
    } finally {
        await fsp.rm(stage, { recursive: true, force: true });
    }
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

/**
 * dryRun：只看不改。真正打包（不是 dry-run）时和 CLI SDK 一样核对、必要时重新取一遍本机已装的工具。
 * 设了 COCOS_NPM_URL 时平台插件来自平台发布锁（见 planProtectedPlatforms）；platformRelease 是传给下载那一步的参数（测试用）。
 * 这里不装加密平台包的运行时依赖：修订号用不着它们，要发布的那几个在选定组件之后才装（installPlatformComponentDependencies）。
 * platformPackages 为 false：只要修订号（打入口时）。加密的平台包不进修订号，这时不去下载平台发布。
 */
async function planCliComponents({ source, platforms, dryRun = true, platformRelease, platformPackages = true }) {
    const fromRelease = usesPlatformReleaseLock();
    if (fromRelease && platforms) {
        throw new Error('COCOS_NPM_URL is set, so platform plugins come from the platform release it names; --platforms would pack a directory as it is. Use one of the two.');
    }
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

    const directory = fromRelease ? undefined : platforms ?? (fs.existsSync(path.join(root, PLATFORMS_DIR)) ? path.join(root, PLATFORMS_DIR) : undefined);
    const release = fromRelease && platformPackages ? await planProtectedPlatforms({ release: platformRelease }) : undefined;
    for (const plugin of release ? release.plugins : directory ? await planPlatformPlugins(directory) : []) {
        if (components[plugin.component]) throw new Error(`Platform plugin component name is taken: ${plugin.component}`);
        if (platformMap[plugin.platform]) throw new Error(`Platform "${plugin.platform}" is provided by both ${platformMap[plugin.platform]} and ${plugin.component}`);
        // 插件挂在构建流程上
        components[plugin.component] = {
            title: plugin.title, deps: [graph.owner['builder-common']], packs: [], files: plugin.files, packages: [], plugin: true,
            ...(plugin.protected ? { protected: true, directory: plugin.directory } : {}),
            ...(plugin.serverKey ? { serverKey: true, partner: plugin.partner } : {}),
            ...(plugin.pendingDependencies ? { pendingDependencies: plugin.pendingDependencies } : {}),
        };
        platformMap[plugin.platform] = plugin.component;
        if (plugin.protected) {
            // 加密的平台包是给这台机器裁好的：只带这台机器的原生加载器，package.json 里写着这台机器的 os / cpu，
            // 依赖也是在这台机器上装的。整个组件按机器发布，不进修订号（见 cliRevision）。
            for (const file of plugin.files) hostFiles.add(file.path);
            continue;
        }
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

    for (const [name, component] of Object.entries(components)) {
        component.files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        component.packages.sort();
        const declaredHost = !component.plugin && holdsTools(catalog.components[name]);
        component.artifact = declaredHost || component.files.some(file => hostFiles.has(file.path)) ? hostKey() : 'any';
        component.unpackedBytes = component.files.reduce((sum, file) => sum + file.bytes, 0);
    }
    return {
        root, version: plan.version, components, platforms: platformMap, hostFiles, files, entryDependencies: plan.graph.nodes,
        missingTools: missingHostTools(catalog, files),
        ...(release ? { platformRelease: { lockSha256: release.lockSha256 } } : {}),
    };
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
 * 加密的平台包不进修订号，平台发布锁也不进：同一份 CLI 只有一个修订号，哪个合作方的平台包、平台包发布了几次都不改它。
 * 平台包换了（重新加密、换了提交）之后在同一个修订号下重新发布，索引里每个压缩包记着它来自哪次平台发布，
 * 不是同一次的不会被当成“已经发布过”而留着（见 packCliComponents）。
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
    const entries = portable.map((file, index) => [file.path, hashes[index]]);
    hash.update(JSON.stringify(entries.sort((a, b) => a[0] < b[0] ? -1 : 1)));
    return `sha256:${hash.digest('hex')}`;
}

/** 包里每个条目的时间都写成这一个（npm 打包用的也是它）：同样的内容打出来的是同样的字节，才比得出已有的那个包是不是同一份 */
const ENTRY_MTIME = new Date('1985-10-26T08:15:00.000Z');

/**
 * npm 装的那个包：只有入口代码、命令清单、组件目录，依赖只有 commander 和 tar。
 * name 换掉包名和命令名（不写就是 CLI 自己的包名和 cocos），这时不带 CLI 的介绍、仓库地址、宿主版本要求和说明文档；
 * version 是这个包自己的版本号，不写就和 CLI 版本一样。
 * 同名的包已经在而内容不同时不覆盖（force 才覆盖）：一个版本号的包发出去之后不能换内容。
 */
async function packEntry({ planned, revision, registry, engineRegistry, name, version, output, force }) {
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
        // 先写到旁边再改名：正在下载这个包的人不会拿到写了一半的文件
        const temporary = `${file}.${crypto.randomUUID()}.tmp`;
        try {
            // 权限写成固定的，不跟着这个 shell 的 umask 走：同样的内容在哪个 shell 里打都是同样的字节
            const fixModes = async directory => {
                await fsp.chmod(directory, 0o755);
                for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
                    const child = path.join(directory, entry.name);
                    if (entry.isDirectory()) await fixModes(child); else await fsp.chmod(child, 0o644);
                }
            };
            await fixModes(target);
            await fsp.chmod(path.join(target, 'dist', 'entry', 'cli.js'), 0o755);
            await tar.create({ file: temporary, gzip: true, portable: true, mtime: ENTRY_MTIME, cwd: staging }, ['package']);
            const digest = async target => crypto.createHash('sha256').update(await fsp.readFile(target)).digest('hex');
            // 看那个位置有没有包、再把这个包放上去，要排着队做：两次同时打同名同版本、内容不同的包时，
            // 各自看到的都是“还没有”，后放的会把先放的换掉，两边还都报成功。
            return await withPublishLock(output, async () => {
                const kept = fs.existsSync(file) && await digest(file) === await digest(temporary);
                if (fs.existsSync(file) && !kept && !force) {
                    throw new Error(`${file} already exists with other contents. A package version that may have been handed out must not change: `
                        + 'give this one another --package-version, or pass --force to replace the file.');
                }
                if (!kept) await fsp.rename(temporary, file);
                return { file, bytes: (await fsp.stat(file)).size, files: entryFiles.length, ...(kept ? { kept: true } : {}) };
            });
        } finally {
            await fsp.rm(temporary, { force: true });
        }
    } finally {
        await fsp.rm(staging, { recursive: true, force: true });
    }
}

/** 放运行时的组件：带 kernel 这个能力包、并且有压缩包的那个。入口装好之后先下载它，没有它什么命令都跑不了 */
const runtimeComponent = index => Object.keys(index?.components || {})
    .find(name => index.components[name].packs?.includes('kernel') && Object.keys(index.components[name].artifacts || {}).length);

/** 索引里登记的压缩包在输出目录里，大小和摘要都对得上。安装时两样都查：大小没变、内容变了的压缩包一样装不上 */
async function isPublishedArchive(output, artifact) {
    const file = path.join(output, artifact.file);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || (artifact.bytes !== undefined && stat.size !== artifact.bytes)) return false;
    return await fileHash({ source: file }) === artifact.sha256;
}

/** 输出目录里每个修订号的索引（<版本>/<修订号>/index.json） */
function revisionIndexes(output) {
    const found = [];
    const directories = directory => fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
    for (const version of directories(output)) {
        for (const tag of directories(path.join(output, version.name))) {
            const file = path.join(output, version.name, tag.name, 'index.json');
            if (!fs.existsSync(file)) continue;
            let index;
            try { index = readJson(file); } catch { continue; }
            if (index?.revision && index.components) found.push({ file, index });
        }
    }
    return found;
}

/**
 * 入口里写着一个修订号，装上之后它只去下载源的这个修订号下找组件。
 * 打入口之前这个修订号必须已经发布在同一个输出目录里，并且带着放运行时的那个组件；
 * 否则打出来的入口指向一个谁也下载不到的修订号（代码改过又没重新发布组件、两个命令的 --platforms 不一样……）。
 */
async function requirePublishedRevision(output, planned, revision) {
    const tag = revision.replace(/^sha256:/, '').slice(0, 12);
    const indexFile = path.join(output, planned.version, tag, 'index.json');
    const index = fs.existsSync(indexFile) ? readJson(indexFile) : undefined;
    const runtime = index?.revision === revision && runtimeComponent(index);
    if (runtime) {
        // 索引登记了还不够：压缩包本身也得在这个目录里，而且是完整的。
        // 只留着索引、压缩包被删掉的目录打出来的入口，装上之后下载不到运行时。
        const needed = new Set([runtime]);
        for (const name of needed) for (const dep of index.components[name]?.deps || []) needed.add(dep);
        const artifacts = [...needed].flatMap(name => Object.values(index.components[name]?.artifacts || {}));
        const intact = await mapLimit(artifacts, artifact => isPublishedArchive(output, artifact), 4);
        const absent = artifacts.filter((_, position) => !intact[position]).map(artifact => artifact.file);
        if (!absent.length) return;
        throw new Error(`${indexFile} lists the runtime of revision ${tag}, but ${absent.length > 1 ? `${absent.length} of its archives are` : 'its archive is'} not in ${output}, or not the bytes the index records `
            + `(${absent.slice(0, 3).join(', ')}${absent.length > 3 ? ', ...' : ''}). An install from this registry could not download the runtime. `
            + 'Publish the components again (npm run pack:cli-components) into the same directory, or pass --allow-unpublished when the archives are stored elsewhere.');
    }
    const registryFile = path.join(output, 'index.json');
    const published = fs.existsSync(registryFile) ? readJson(registryFile).versions?.[planned.version]?.revision : undefined;
    throw new Error(`${output} has no components of CLI ${planned.version} under revision ${tag}, which is what this entry would look for. `
        + (published && published !== revision
            ? `It has ${planned.version} under revision ${published.replace(/^sha256:/, '').slice(0, 12)}: the CLI was rebuilt or packed with other options since. `
            : '')
        + 'Publish the components first (npm run pack:cli-components) into the same directory, or pass --allow-unpublished when they are published elsewhere.');
}

async function packCliComponents(options) {
    const source = options.source || path.join(__dirname, '..');
    const planned = await planCliComponents({ source, platforms: options.platforms, dryRun: Boolean(options.dryRun), platformRelease: options.platformRelease });
    const requested = resolveRequestedComponents(planned, options);
    for (const name of requested) if (!planned.components[name]) throw new Error(`Unknown CLI component: ${name}`);
    const selected = new Set(requested);
    // 只发布一部分组件时，它们依赖的组件也得在里面，否则装出来的索引里有指向不存在组件的依赖，谁也装不了
    for (const name of requested) {
        const absent = planned.components[name].deps.filter(dep => !selected.has(dep));
        if (absent.length) throw new Error(`Component "${name}" depends on ${absent.map(dep => `"${dep}"`).join(', ')}, which ${absent.length > 1 ? 'are' : 'is'} not selected. Add ${absent.length > 1 ? 'them' : 'it'} to --components, or publish with a profile.`);
    }
    const selectedPlatforms = Object.fromEntries(Object.entries(planned.platforms).filter(([, name]) => selected.has(name)));
    // 公开的下载源和 PinK 全量的下载源各用各的目录。索引里记着它是哪一种，另一种发布不往里写
    const publicProfile = options.profile === 'public';
    const missingTools = requested.flatMap(name => (planned.missingTools[name] || []).map(tool => `${tool} (${name})`));
    if (!options.dryRun) {
        if (missingTools.length) {
            throw new Error(`Tools of this machine are not installed: ${missingTools.join(', ')}. Their components would be published without them, under the same revision. Run: npm run download-tools`);
        }
        // 组件选定之后才装依赖，而且只装要发布的平台包的：别的平台包的依赖装不上，不拦这一次发布
        await installPlatformComponentDependencies(planned, requested);
    }
    const summary = {
        cliVersion: planned.version, output: path.resolve(options.output), profile: options.profile || null,
        components: requested.map(name => {
            const component = planned.components[name];
            return {
                name, artifact: component.artifact, deps: component.deps, files: component.files.length, unpackedBytes: component.unpackedBytes, packages: component.packages.length,
                ...(component.partner ? { partner: component.partner } : {}),
                ...(component.pendingDependencies ? { dependencies: 'installed when packing, not counted here' } : {}),
            };
        }),
    };
    if (planned.platformRelease) summary.platformReleaseLockSha256 = planned.platformRelease.lockSha256;
    if (missingTools.length) summary.missingTools = missingTools;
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
        const registryFile = path.join(summary.output, 'index.json');
        const existingRegistry = fs.existsSync(registryFile) ? readJson(registryFile) : null;
        if (existingRegistry && (!existingRegistry.versions || typeof existingRegistry.versions !== 'object')) {
            throw new Error(`${registryFile} is not the index of a CLI component registry. Publish into a directory of its own.`);
        }
        // 公开的和全量的不混写，整个输出目录只能是其中一种：往全量的下载源里按公开的发布会让人以为其余组件该删，
        // 反过来会把不公开的组件放进公开的下载源。档位记在根索引里；只看这个修订号的索引不够，
        // 新的修订号还没有索引，另一种档位照样能写进来，还会把根索引指过去。
        // 根索引里还没记的（更早的脚本写的），看目录里每个修订号的索引。有不一致的就什么都不写，直接报错。
        const other = [
            ...(existingRegistry?.profile ? [{ file: registryFile, isPublic: existingRegistry.profile === 'public', recorded: true }] : []),
            ...revisionIndexes(summary.output).map(({ file, index }) => ({ file, isPublic: index.profile === 'public', recorded: index.profile !== undefined })),
        ].find(found => found.isPublic !== publicProfile);
        if (other) {
            throw new Error(`${other.file} was published ${other.isPublic ? 'with' : 'without'} --profile public, and this run is ${publicProfile ? 'with' : 'without'} it. `
                + 'The public registry and the full one are kept in separate directories; publish into the other one, or pass the same profile (--profile pink for the full one; the command publishes with --profile public when none is given). '
                + (other.recorded ? '' : 'An index written before the profile was recorded counts as the full one: remove that revision, or publish into a new directory. ')
                + 'Nothing was written.');
        }
        // 这台机器不写 any 时，any 必须已经在同一个修订号下发布过。否则本机压缩包会落进一个入口不会去找的目录：
        // 要么 macOS 还没发布，要么两台机器打的不是同一份内容。什么都不写，直接说清楚。
        if (!publishesPortable(options)) {
            const missing = summary.components
                .filter(item => item.files && item.artifact === 'any' && !existingIndex?.components?.[item.name]?.artifacts?.any)
                .map(item => item.name);
            if (missing.length) {
                const published = existingRegistry?.versions[planned.version]?.revision;
                throw new Error(`Revision ${tag} of CLI ${planned.version} has no portable archive for ${missing.join(', ')} in ${summary.output}. `
                    + `Portable archives are published from ${PORTABLE_PUBLISHER}; publish there first. `
                    + (published && published !== summary.revision
                        ? `This registry already has ${planned.version} under revision ${published.replace(/^sha256:/, '').slice(0, 12)}, so this machine is not packing the same files: build both from the same commit and lockfile.`
                        : 'If it has been published, this machine is not packing the same files: build both from the same commit and lockfile.'));
            }
        }
        // 一个修订号下必须有放运行时的组件，入口装好之后先下载的就是它。只发布一部分组件（--components）时，
        // 这个修订号要么已经有它，要么这次带上它。否则（代码和已发布的不是同一份，算出了新的修订号）
        // 会多出一个只有零散组件的修订号，根索引还被指过去，这个版本谁也装不了。什么都不写，直接报错。
        const publishAny = publishesPortable(options);
        const bringsRuntime = summary.components.some(item => item.files && planned.components[item.name].packs.includes('kernel')
            && (item.artifact !== 'any' || publishAny));
        if (!runtimeComponent(existingIndex) && !bringsRuntime) {
            const published = existingRegistry?.versions[planned.version]?.revision;
            throw new Error(`Revision ${tag} of CLI ${planned.version} has no runtime in ${summary.output}, and this run does not publish it. `
                + (publishAny ? 'Publish the component that holds the runtime first, or together with these. ' : `It is published from ${PORTABLE_PUBLISHER}; publish there first. `)
                + (published && published !== summary.revision
                    ? `This registry has ${planned.version} under revision ${published.replace(/^sha256:/, '').slice(0, 12)}, so this machine is not packing the same files: build from the same commit and lockfile. `
                    : '')
                + 'Nothing was written.');
        }
        // 一个组件名在整个索引里只属于一处：所有 client 共用的，或者某一个合作方的。组件名也是本机安装记录和平台目录的名字，
        // 两处重名（合作方的名字只差大小写或标点时会这样）就会装进同一个目录。
        // 一个构建平台要么所有 client 共用，要么按合作方登记：某个合作方看到的是共用的加上它自己的，两边都有就不知道该用哪个。
        // 什么都不写，直接报错。
        const partnerEntries = Object.entries(existingIndex?.partners || {});
        const clash = [
            ...requested.flatMap(name => {
                const partner = planned.components[name].partner;
                return [
                    ...(partner && existingIndex?.components?.[name] ? [`component ${name} is already published for every client`] : []),
                    ...partnerEntries.filter(([other, own]) => other !== partner && own.components?.[name]).map(([other]) => `component ${name} is already published for the partner ${other}`),
                ];
            }),
            ...Object.entries(selectedPlatforms).flatMap(([platform, name]) => planned.components[name].partner
                ? (existingIndex?.platforms?.[platform] ? [`platform ${platform} is already provided for every client by ${existingIndex.platforms[platform]}`] : [])
                : partnerEntries.filter(([, own]) => own.platforms?.[platform]).map(([partner]) => `platform ${platform} is already provided for the partner ${partner}`)),
        ];
        if (clash.length) {
            throw new Error(`${indexFile}: ${clash.join('; ')}. A component belongs to every client or to one partner, and a platform is either shared by every client or published per partner. `
                + 'Publish into a new directory, or remove that revision first. Nothing was written.');
        }
        await fsp.mkdir(directory, { recursive: true });
        const index = existingIndex || {
            schemaVersion: 1, cliVersion: planned.version, revision: summary.revision, ...(publicProfile ? { profile: 'public' } : {}), components: {}, platforms: {},
        };
        /** 这个组件登记在哪：共用的在 components 下，给一个合作方加密的平台包在 partners.<合作方>.components 下 */
        const holderOf = name => {
            const partner = planned.components[name].partner;
            if (!partner) return index;
            index.partners ??= {};
            return index.partners[partner] ??= { components: {}, platforms: {} };
        };
        // 只列组件真的在索引里的平台：没发布的组件不能让它的平台被当成装得上
        const advertise = () => {
            const listed = (holder, own) => Object.fromEntries(Object.entries({ ...holder.platforms, ...own }).filter(([, name]) => holder.components[name]));
            const platformsOf = partner => Object.fromEntries(Object.entries(selectedPlatforms).filter(([, name]) => planned.components[name].partner === partner));
            index.platforms = listed(index, platformsOf(undefined));
            for (const [partner, own] of Object.entries(index.partners || {})) own.platforms = listed(own, platformsOf(partner));
        };
        for (const item of summary.components) {
            const component = planned.components[item.name];
            // 没有文件的组件（这台机器没有的工具）不发布
            if (!item.files) { item.skipped = 'no files'; continue; }
            // any 固定由 macOS 写；其它机器只补 host，保留索引里已有的 any
            if (item.artifact === 'any' && !publishAny) {
                item.skipped = `portable archives are published from ${PORTABLE_PUBLISHER} only`;
                continue;
            }
            const entry = holderOf(item.name).components[item.name] ??= { title: component.title, deps: component.deps, packs: component.packs, artifacts: {} };
            // directory：加密的平台包整个占着 packages/platforms 下的这个目录，重装（平台重新发布之后更新）时先清掉里面原来的包
            Object.assign(entry, { title: component.title, deps: component.deps, packs: component.packs, ...(component.directory ? { directory: component.directory } : {}) });
            const baseName = `${item.name}${item.artifact === 'any' ? '' : `-${item.artifact}`}`;
            const existing = entry.artifacts[item.artifact];
            // 加密的平台包不在修订号里：同一个修订号下，它来自哪次平台发布记在压缩包上，不是这一次的就换掉
            const release = component.protected ? planned.platformRelease.lockSha256 : undefined;
            if (existing && !options.force && existing.release === release && await isPublishedArchive(summary.output, existing)) {
                // 修订号相同（加密的平台包：平台发布相同），内容就相同；已经发布的压缩包不重写，装过它的机器记着它的摘要。
                // 只留和索引记的摘要对得上的：文件在、内容坏了的，下面重新打一份，索引改记新打的这份
                Object.assign(item, { sha256: existing.sha256, bytes: existing.bytes, kept: true });
                continue;
            }
            options.onProgress?.(item);
            // 压缩包按内容命名（<名字>-<摘要前缀>.tgz）：同一个下载地址永远是同一份内容，--force 重打出不同内容也不会动已经发布的文件
            const archive = await writeArchive(component.files, planned.root, directory, baseName);
            Object.assign(item, { sha256: archive.sha256, bytes: archive.bytes });
            entry.artifacts[item.artifact] = {
                file: `${relative}/${archive.file}`, sha256: archive.sha256, bytes: archive.bytes, files: item.files, unpackedBytes: item.unpackedBytes,
                ...(release ? { release } : {}),
            };
        }
        // 索引到这里才写，而且只写一次：压缩包先全部写好，依赖查过都在，再整体替换。
        // 中途停下的话，下载源上还是上一份索引；不会出现组件已经登记、它依赖的组件还没写进来的索引。
        advertise();
        // 合作方的平台包依赖的是共用的组件
        const listedComponents = [...Object.entries(index.components), ...Object.values(index.partners || {}).flatMap(own => Object.entries(own.components))];
        for (const [name, component] of listedComponents) {
            const absent = component.deps.filter(dep => !index.components[dep]);
            if (absent.length) throw new Error(`${indexFile}: component "${name}" depends on ${absent.join(', ')}, which ${absent.length > 1 ? 'are' : 'is'} not in the index`);
        }
        // 索引只登记还在的压缩包。这次运行期间这个修订号的目录被人删掉（清掉一次发错的发布）的话，
        // 压缩包跟着没了；照写索引会得到一份指向不存在文件的索引，而且这次运行还报成功。
        const gone = listedComponents.flatMap(([, component]) => Object.values(component.artifacts))
            .map(artifact => artifact.file).filter(file => !fs.existsSync(path.join(summary.output, file)));
        if (gone.length) {
            throw new Error(`${indexFile} would list ${gone.length} archive${gone.length > 1 ? 's' : ''} that ${gone.length > 1 ? 'are' : 'is'} not in ${summary.output} (${gone.slice(0, 3).join(', ')}${gone.length > 3 ? ', ...' : ''}). `
                + 'The index is left as it was. Either the output directory holds the index of this revision without the archives published from other machines: '
                + `copy all of ${directory} here first. Or ${directory} was cleaned while or since they were published: publish again, with every component it should hold.`);
        }
        await writeJson(indexFile, index);
        // 每个组件里有哪些第三方包，查归属用；运行时不读。和索引一样，没在这次发布里的组件保留原来的
        const packagesFile = path.join(directory, 'packages.json');
        const packages = fs.existsSync(packagesFile) ? readJson(packagesFile) : {};
        for (const name of requested) packages[name] = planned.components[name].packages;
        await writeJson(packagesFile, packages);

        // 根索引记着这个版本现在是哪个修订号。它跟着发布运行时的那次运行走：只往一个修订号里补别的组件
        // （别的机器补本机压缩包、单独重发一个组件）不改它，否则给旧的修订号补一个压缩包会把根索引指回旧的。
        const registry = existingRegistry || { schemaVersion: 1, profile: null, latest: planned.version, versions: {} };
        registry.profile = publicProfile ? 'public' : 'full';
        if (bringsRuntime || !registry.versions[planned.version]) {
            registry.versions[planned.version] = { revision: summary.revision, index: `${relative}/index.json` };
            registry.latest = planned.version;
        }
        await writeJson(registryFile, registry);
        return summary;
    });
}

async function main() {
    const { values } = parseArgs({ options: {
        source: { type: 'string' }, output: { type: 'string' }, platforms: { type: 'string' },
        profile: { type: 'string' }, components: { type: 'string' }, 'public-platforms': { type: 'string' }, force: { type: 'boolean' },
        'publish-any': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log('node workflow/pack-cli-components.js [--source CLI] [--output DIRECTORY] [--platforms DIRECTORY]\n'
            + '    [--profile public|pink] [--components a,b] [--public-platforms a,b] [--publish-any] [--force] [--dry-run]\n'
            + 'Cuts a built CLI with installed dependencies into the components of src/entry/catalog.json and writes a download registry.\n'
            + 'Does not build the npm entry package; use workflow/pack-cli-entry.js (npm run pack:cli-entry) for that.\n'
            + '--profile public (default) publishes only game preview + MCP components to .publish/cli-registry.\n'
            + `--profile pink publishes every component to .publish/pink-cli-registry (${PUBLIC_COMPONENTS.join(', ')} plus native/simulator/sdk/extras).\n`
            + '--components publishes only the named components; the others already in the index stay. With the public profile (the default)\n'
            + '    only components of the public profile can be named; the others need --profile pink. Public and PinK registries use\n'
            + '    separate output directories: a run with one profile refuses a directory that holds a release of the other.\n'
            + 'A revision needs the component that holds the runtime: a run that starts a revision has to publish it.\n'
            + `Portable (any) archives are published from ${PORTABLE_PUBLISHER} only; other machines add host-specific archives. --publish-any overrides that.\n`
            + '--platforms is a directory of platform plugins; each becomes a component of its own. Default: packages/platforms of the CLI, if present.\n'
            + 'With COCOS_NPM_URL set, platform plugins are the protected platform packages of the platform release in that directory instead\n'
            + '    (the same download and checks as npm run release); --platforms is refused. Their components are published per machine.\n'
            + '    They are not part of the revision: the CLI is published once, and a new platform release replaces its packages under the same revision.\n'
            + '    A package with a server-managed key is listed for the partner it is encrypted for, in a directory of its own\n'
            + '    (packages/platforms/<directory>@<partner>); run once per partner into the same output directory.\n'
            + '--public-platforms adds the components of these build platforms (for example openpaas) to the public profile. Protected platform packages only.\n'
            + 'Archives already published for the same revision are kept unless --force is given.');
        return;
    }
    // --components 只换掉要发布哪些组件，档位照旧默认是公开的：输出目录默认就是公开的那个，索引里记的档位要和它一致
    const profile = values.profile || 'public';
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
        publicPlatforms: values['public-platforms']?.split(',').map(name => name.trim()).filter(Boolean),
        onProgress: item => console.error(`[${item.name}] ${item.files} files, ${megabytes(item.unpackedBytes)}`),
    });
    console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {
    packCliComponents, planCliComponents, resolveComponents, createPackResolver, PUBLIC_COMPONENTS,
    cliRevision, packEntry, requirePublishedRevision, writeJson, readJson,
};
