/**
 * CLI 组件管理：npm 只装命令入口，其余代码和它们用到的第三方依赖按组件下载，用到哪个装哪个。
 *
 * 所有组件解压进同一个目录，结构和一份完整的 CLI 一样（dist、node_modules、static……），里面的代码不用知道自己是分开下载的。
 * 这个目录按 CLI 版本和修订号分开，默认在 ~/.cocos/cli 下；不同修订号的组件不会混在一起。
 * 组件怎么划分写在 catalog.json 里，下载源由 workflow/pack-cli-components.js 生成。
 *
 * 升级到另一个版本就是装出另一个目录。下载过的压缩包按内容摘要留在 ~/.cocos/cli/cache 里，
 * 新版本里内容没变的组件直接从缓存解压，只下载变了的。装完之后只留正在用的版本和之前最近用过的一个，更早的删掉。
 *
 * 只有 npm 装的命令入口、以及由它装出来的目录才会下载组件；源码目录和整包 CLI SDK 当作完整的，不下载也不检查。
 *
 * 加密的平台包是给一个合作方加密的，别的合作方领不到它的钥匙。同一份 CLI（同一个修订号）给所有合作方用：
 * 下载源的索引里这些包按合作方分开登记（partners），CLI 按自己的 client 取自己那个合作方的。
 * 每个合作方的包有自己的组件名和自己的平台目录（packages/platforms/<目录名>@<合作方>），几个 client 的包在本机并排放着：
 * 一个 client 装自己的包，不动别的 client 的进程正在用的目录。
 */
import { createHash, randomUUID } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { readdir, rename, rm } from 'fs/promises';
import { homedir, hostname } from 'os';
import { basename, dirname, join, resolve } from 'path';
import catalog from './catalog.json';
import { registryClient, type RegistryArtifact } from './registry';
import { installArchive, isAlive, megabytes, queued, readLockOwners, withDirectoryLock, writeJson } from './store';

export const STATE_DIR = '.cli-components';
/** 版本目录旁边放压缩包缓存的目录 */
const CACHE_DIR = 'cache';
/** 版本目录里记着哪些进程正在用它的目录，每个进程一个以进程号命名的文件 */
const IN_USE_DIR = 'in-use';
/** 版本目录里记着它最近一次被用是什么时候的文件 */
const LAST_USED = 'last-used';
/** 本机同一套系统架构上留几个版本目录：正在用的，加上之前最近用过的一个 */
const KEPT_RELEASES = 2;
/** npm 装的命令入口里的标记文件：它是哪个版本、哪个修订号，默认从哪里下载组件 */
export const ENTRY_MARKER = 'cli-entry.json';

export interface ManagedCli {
    schemaVersion: 1;
    cliVersion: string;
    revision: string;
    registry?: string;
    /** 引擎分包默认从哪里下载 */
    engineRegistry?: string;
    /** 命令叫什么名字，不写就是 cocos */
    command?: string;
}

export interface CliComponent {
    title: string;
    /** 直接依赖的组件 */
    deps: string[];
    /** 组成这个组件的能力包 */
    packs: string[];
    /** 键是 any，或者 <系统>-<CPU 架构> */
    artifacts: Record<string, RegistryArtifact>;
}

/** 只给一个合作方的组件和平台：给它加密的平台包 */
export interface CliPartnerComponents {
    components: Record<string, CliComponent>;
    platforms: Record<string, string>;
}

/** 一个 CLI 修订号的索引，在下载源的 <版本>/<修订号前 12 位>/index.json */
export interface CliIndex {
    schemaVersion: 1;
    cliVersion: string;
    revision: string;
    /** 只有公开发布的下载源有这一项。发布脚本用它把公开的和全量的下载源分开，安装时不读 */
    profile?: 'public';
    components: Record<string, CliComponent>;
    /** 构建目标平台 → 提供它的组件 */
    platforms: Record<string, string>;
    /**
     * 合作方 → 只给它的组件和平台。下载源里每个合作方的都在；
     * CLI 用的索引（cachedIndex、loadIndex 给出的）里，自己那个合作方的已经并进 components 和 platforms。
     */
    partners?: Record<string, CliPartnerComponents>;
}

export interface InstalledComponent {
    schemaVersion: 1;
    name: string;
    artifact: string;
    /** 装这个组件的机器（系统-CPU 架构） */
    host?: string;
    /** 装的是给这个合作方的那一份。所有 client 共用的组件没有这一项 */
    partner?: string;
    sha256: string;
    /** 装的内容的摘要。下载源没给时没有 */
    digest?: string;
    bytes: number;
    files: number;
    unpackedBytes: number;
    installedAt: string;
}

export interface CliInstall {
    /** false：一份完整的 CLI，不按组件下载 */
    managed: boolean;
    /** 运行时所在的目录，dist/cli.js 在它下面。按组件下载时就是组件解压进去的目录 */
    root: string;
    /**
     * 放各个版本目录和压缩包缓存的目录，root 是它下面的 <版本>-<修订号前 12 位>-<系统>-<架构>。
     * 按组件下载、但 root 不在这样一个目录里时（整个目录被搬到了别处）没有：这时不缓存压缩包，也不清理旁边的目录
     */
    store?: string;
    cliVersion: string;
    revision?: string;
    registry?: string;
    /** 没有另外配置引擎下载源时用的地址 */
    engineRegistry?: string;
    /** 命令的名字，用在帮助和提示里 */
    command: string;
    /** 这份 CLI 以哪个合作方的身份运行：决定装哪个合作方的加密平台包。见 resolvePartner */
    partner: string;
}

const DEFAULT_COMMAND = 'cocos';
/** 没有另外指定 client 时的合作方：CLI 自己 */
export const DEFAULT_PARTNER = 'cocos-cli';
/** 给 client 起名的环境变量。授权、领平台包的钥匙用的也是它 */
export const CLIENT_ENV = 'COCOS_OAUTH_CLIENT_ID';
/** 合作方的名字，和发布脚本（workflow/platform-npm-record.cjs 的 partnerName）一致 */
const isPartnerName = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);

/**
 * 合作方就是 client 的名字：平台包是给哪个 client 加密的，哪个 client 才领得到它的钥匙。
 * 这里只读环境变量，不读授权记录：入口包里没有授权那部分代码，而且装哪个包不该取决于有没有授权过。
 */
export function resolvePartner(env: NodeJS.ProcessEnv = process.env): string {
    return env[CLIENT_ENV]?.trim() || DEFAULT_PARTNER;
}

/** Registry locations that mean the same from any cwd: URLs stay, directories become absolute. */
function normalizeCliRegistry(value: string | undefined, base: string = process.cwd()): string | undefined {
    if (!value) return undefined;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
    return resolve(base, value);
}

const PACKAGE_ROOT = join(__dirname, '..', '..');
const client = registryClient('CLI');

function readJson<T>(file: string): T | undefined {
    try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return undefined; }
}

const isManagedCli = (value: ManagedCli | undefined): value is ManagedCli =>
    value?.schemaVersion === 1 && typeof value.cliVersion === 'string' && typeof value.revision === 'string';

/** 入口可以按机器记下各自的修订号和下载源。Mac 和 Windows 的组件修订号不同时，一个入口包就能分别指向两套下载源。 */
interface PlatformRelease {
    revision: string;
    registry?: string;
    engineRegistry?: string;
}

interface EntryMarker extends Omit<ManagedCli, 'revision'> {
    revision?: string;
    platforms?: Record<string, PlatformRelease>;
}

/**
 * 选出这台机器用的修订号和下载源。标记里已经写了修订号时原样使用，旧的入口包不受影响。
 * 先认 <系统>-<架构>，再认系统名。选中之后，后面的安装记录仍是一份修订号。
 */
function resolvePlatformMarker(marker: EntryMarker | undefined): ManagedCli | undefined {
    if (!marker || marker.schemaVersion !== 1 || typeof marker.cliVersion !== 'string') return undefined;
    if (typeof marker.revision === 'string') return marker as ManagedCli;
    if (!marker.platforms || typeof marker.platforms !== 'object' || Array.isArray(marker.platforms)) return undefined;
    const selected = marker.platforms[hostKey()] ?? marker.platforms[process.platform];
    if (!selected || typeof selected !== 'object' || typeof selected.revision !== 'string') {
        throw new Error(`This CLI entry has no component package for ${hostKey()}.`);
    }
    return {
        schemaVersion: 1, cliVersion: marker.cliVersion, revision: selected.revision,
        registry: selected.registry ?? marker.registry,
        engineRegistry: selected.engineRegistry ?? marker.engineRegistry,
        command: marker.command,
    };
}

/**
 * 这台机器的系统和 CPU 架构。装在 Rosetta 下的 x64 Node 和原生 arm64 Node 看到的不一样，
 * 本机专用的组件（原生模块、工具）不能互相借用，所以也用它给本机的目录分开。
 */
export const hostKey = () => `${process.platform}-${process.arch}`;

/** 修订号里用来给目录和下载路径取名的一段 */
export function revisionTag(revision: string): string {
    const tag = revision.replace(/^sha256:/, '').slice(0, 12);
    if (!/^[0-9a-f]{12}$/.test(tag)) throw new Error(`Invalid CLI revision: ${revision}`);
    return tag;
}

/** 一个版本、修订号和这台机器的目录叫什么名字。修订号不成样子时没有 */
function releaseName(cli: { cliVersion: string; revision: string }): string | undefined {
    try { return `${cli.cliVersion}-${revisionTag(cli.revision)}-${hostKey()}`; } catch { return undefined; }
}

/** 本机放按组件下载的 CLI 的目录，每个版本、修订号和机器（系统-CPU 架构）一个子目录 */
export function cliStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
    // Relative COCOS_CLI_STORE must become absolute: Node treats a relative require() as a package name.
    return env.COCOS_CLI_STORE ? resolve(env.COCOS_CLI_STORE) : join(homedir(), '.cocos', 'cli');
}

/** 这份 CLI 是怎么装的。packageRoot、env 只在测试里传 */
export function resolveCliInstall(packageRoot: string = PACKAGE_ROOT, env: NodeJS.ProcessEnv = process.env): CliInstall {
    const registry = normalizeCliRegistry(env.COCOS_CLI_REGISTRY);
    const managed = (found: ManagedCli, root: string): CliInstall => ({
        managed: true, root, store: basename(root) === releaseName(found) ? dirname(root) : undefined,
        cliVersion: found.cliVersion, revision: found.revision, partner: resolvePartner(env),
        // Marker/registry paths may have been written relative at pack time; freeze them against the entry package.
        registry: registry ?? normalizeCliRegistry(found.registry, packageRoot),
        engineRegistry: normalizeCliRegistry(found.engineRegistry, packageRoot),
        command: found.command || DEFAULT_COMMAND,
    });
    const marker = resolvePlatformMarker(readJson<EntryMarker>(join(packageRoot, ENTRY_MARKER)));
    if (isManagedCli(marker)) {
        const install = managed(marker, join(cliStoreRoot(env), `${marker.cliVersion}-${revisionTag(marker.revision)}-${hostKey()}`));
        // 入口自己没带下载源、这次也没设环境变量：用装组件时记在组件目录里的那个。
        // 靠环境变量装好之后不带环境变量再执行，装好的东西照样能用，要补装也知道去哪里下载。
        install.registry ??= normalizeCliRegistry(readJson<ManagedCli>(join(install.root, STATE_DIR, 'cli.json'))?.registry);
        return install;
    }
    const state = readJson<ManagedCli>(join(packageRoot, STATE_DIR, 'cli.json'));
    if (isManagedCli(state)) return managed(state, packageRoot);
    return {
        managed: false, root: packageRoot, command: DEFAULT_COMMAND, partner: resolvePartner(env),
        cliVersion: readJson<{ version: string }>(join(packageRoot, 'package.json'))?.version ?? 'unknown',
    };
}

let current: CliInstall | undefined;
export function cliInstall(): CliInstall {
    return current ??= resolveCliInstall();
}

/** 组件名会用来拼本机的文件名，只接受小写字母、数字和连字符 */
const isComponentName = (name: string) => /^[a-z0-9][a-z0-9-]*$/.test(name);
/** 缓存里的组件压缩包：组件名加上内容摘要。别的 .tgz 不是这份 CLI 放下的。 */
const isCliArchive = (file: string) => /^[a-z0-9][a-z0-9-]*-[0-9a-f]{64}\.tgz$/.test(file);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function isComponents(components: unknown): components is Record<string, CliComponent> {
    return isObject(components) && Object.keys(components).every(name => {
        const component = components[name] as Partial<CliComponent> | undefined;
        return isComponentName(name) && Array.isArray(component?.deps) && Array.isArray(component.packs) && isObject(component.artifacts);
    });
}

/**
 * 合作方那一部分：名字合法；一个组件名在整个索引里只出现一次（所有 client 共用的，或者某一个合作方的）；
 * 平台不和所有 client 共用的重名。组件名也是本机安装记录和平台目录的名字，重名的两个组件会装进同一个地方；
 * 平台重名的话合出来的索引里不知道该用哪个。这样的索引不用。
 */
function isPartners(partners: unknown, index: CliIndex): boolean {
    if (partners === undefined) return true;
    const names = new Set(Object.keys(index.components));
    return isObject(partners) && Object.keys(partners).every(partner => {
        const own = partners[partner] as Partial<CliPartnerComponents> | undefined;
        return isPartnerName(partner) && isComponents(own?.components) && isObject(own.platforms)
            && Object.keys(own.components).every(name => !names.has(name) && !!names.add(name))
            && Object.keys(own.platforms).every(platform => !Object.hasOwn(index.platforms, platform));
    });
}

/** 这个组件在索引里是给别的合作方的 */
function belongsToAnotherPartner(index: CliIndex, name: string, install: CliInstall): boolean {
    return Object.keys(index.partners ?? {}).some(partner => partner !== install.partner && Object.hasOwn(index.partners![partner].components, name));
}

function isCliIndex(index: CliIndex | undefined, install: CliInstall): index is CliIndex {
    return index?.schemaVersion === 1 && index.cliVersion === install.cliVersion && index.revision === install.revision
        && isComponents(index.components) && isObject(index.platforms) && isPartners(index.partners, index);
}

/** 下载源给这个合作方单独登记的组件和平台。没有就是空的 */
function partnerComponents(index: CliIndex, partner: string): CliPartnerComponents {
    return index.partners && Object.hasOwn(index.partners, partner) ? index.partners[partner] : { components: {}, platforms: {} };
}

/**
 * 这份 CLI 用的索引：所有 client 共用的，加上它自己那个合作方的。别的合作方的组件不在里面，装不到。
 * 本机存的是下载源的原样（每个合作方的都在），换了 client 不用重新下载索引。
 */
function indexFor(index: CliIndex, install: CliInstall): CliIndex {
    const own = partnerComponents(index, install.partner);
    if (!Object.keys(own.components).length && !Object.keys(own.platforms).length) return index;
    return { ...index, components: { ...index.components, ...own.components }, platforms: { ...index.platforms, ...own.platforms } };
}

/** 这个平台下载源只给别的合作方提供，给的是哪些 */
function otherPartnersOf(index: CliIndex, platform: string, install: CliInstall): string[] {
    if (Object.hasOwn(index.platforms, platform)) return [];
    return Object.keys(index.partners ?? {}).filter(partner => partner !== install.partner && Object.hasOwn(index.partners![partner].platforms, platform)).sort();
}

const cachedIndexes = new Map<string, CliIndex>();
/** Cache key: same store root can hold indexes from different registries for the same revision, seen by different clients. */
function indexCacheKey(install: CliInstall): string {
    return `${install.root}\0${install.registry ?? ''}\0${install.partner}`;
}
function indexFile(install: CliInstall): string {
    const registry = install.registry ?? '';
    const tag = createHash('sha256').update(registry).digest('hex').slice(0, 12);
    return join(install.root, STATE_DIR, 'indexes', tag || 'none', 'index.json');
}
/** 装第一个组件时存在本机的那份索引。还没装过任何东西时没有 */
function cachedIndex(install: CliInstall): CliIndex | undefined {
    const key = indexCacheKey(install);
    const memory = cachedIndexes.get(key);
    if (memory) return memory;

    const scoped = readJson<CliIndex>(indexFile(install));
    if (isCliIndex(scoped, install)) {
        const view = indexFor(scoped, install);
        cachedIndexes.set(key, view);
        return view;
    }

    // Older installs wrote a single index.json; only reuse it for the same registry.
    const legacy = readJson<CliIndex>(join(install.root, STATE_DIR, 'index.json'));
    if (!isCliIndex(legacy, install)) return undefined;
    const marker = readJson<ManagedCli>(join(install.root, STATE_DIR, 'cli.json'));
    if (install.registry && marker?.registry && install.registry !== marker.registry) return undefined;
    const view = indexFor(legacy, install);
    cachedIndexes.set(key, view);
    return view;
}

/**
 * Index for "already installed?" checks: prefer the active registry, else the one recorded in the store.
 * Env may point at another registry (or a missing one) while every needed component is already on disk.
 */
function indexForInstalledCheck(install: CliInstall): CliIndex | undefined {
    const active = cachedIndex(install);
    if (active) return active;
    const marker = readJson<ManagedCli>(join(install.root, STATE_DIR, 'cli.json'));
    if (marker?.registry && marker.registry !== install.registry) {
        return cachedIndex({ ...install, registry: marker.registry });
    }
    return undefined;
}

function requireRegistry(install: CliInstall, purpose: string): string {
    if (!install.registry) throw new Error(`No CLI registry is configured to ${purpose}. Set COCOS_CLI_REGISTRY.`);
    return install.registry;
}

/**
 * 把下载源和命令名记在组件目录里，运行时从这份记录里读。
 * 入口把命令交给运行时之前调用：同一个修订号换了一个入口包（比如下载源搬了地方）时，记录跟着入口走。
 */
export async function recordInstall(install: CliInstall = cliInstall()): Promise<void> {
    if (!install.managed) return;
    const file = join(install.root, STATE_DIR, 'cli.json');
    const existing = readJson<ManagedCli>(file);
    // Keep the last registry we actually loaded an index for. An env override that was never
    // fetched (offline / already-installed path) must not erase it.
    // 这次没有下载源时也留着原来记的那个：本机存的索引是按它存的，抹掉了就认不出已经装好的组件。
    const registry = install.registry && existing?.registry && install.registry !== existing.registry && !cachedIndex(install)
        ? existing.registry
        : install.registry ?? existing?.registry;
    const state: ManagedCli = {
        schemaVersion: 1, cliVersion: install.cliVersion, revision: install.revision!, registry,
        engineRegistry: install.engineRegistry ?? existing?.engineRegistry, command: install.command,
    };
    if (JSON.stringify(existing) !== JSON.stringify(state)) await writeJson(file, state);
}

/**
 * 这个进程里刚向下载源要过最新索引的，短时间内不再为同一个缺口反复访问（下载源连不上时尤其）。
 * 只在一段时间内有效：长时间运行的进程（MCP）要能看到下载源事后给这台机器补发的压缩包。
 */
const refreshedIndexes = new Map<string, number>();
export const INDEX_REFRESH_INTERVAL_MS = 10_000;
const refreshedRecently = (key: string) => {
    const at = refreshedIndexes.get(key);
    return at !== undefined && Date.now() - at < INDEX_REFRESH_INTERVAL_MS;
};

/**
 * 这个修订号的索引：本机有就用本机的，没有就从下载源读，并记到本机。
 * refresh：本机的索引里找不到要的东西（这台机器的压缩包、新的组件或平台）时，再向下载源要一次，
 * 因为同一个修订号的下载源可以事后给别的机器补发压缩包。下载源读不了就仍用本机的。
 */
async function loadIndex(install: CliInstall, refresh = false): Promise<CliIndex> {
    const key = indexCacheKey(install);
    const cached = cachedIndex(install);
    if (cached && (!refresh || refreshedRecently(key) || !install.registry)) return cached;
    const registry = requireRegistry(install, `download CLI ${install.cliVersion} components from`);
    const relative = `${install.cliVersion}/${revisionTag(install.revision!)}/index.json`;
    if (cached) refreshedIndexes.set(key, Date.now());
    try {
        const index = await client.readRegistryJson<CliIndex>(registry, relative);
        if (!isCliIndex(index, install)) {
            throw new Error(`CLI registry ${registry} has an invalid index for CLI ${install.cliVersion} (${install.revision}): ${relative}`);
        }
        const scoped = indexFile({ ...install, registry });
        // 存的是下载源的原样，用的是按 client 合出来的那一份
        await writeJson(scoped, index);
        const view = indexFor(index, install);
        cachedIndexes.set(indexCacheKey({ ...install, registry }), view);
        refreshedIndexes.set(indexCacheKey({ ...install, registry }), Date.now());
        // 记下载源要在索引存好之后：recordInstall 只在这个下载源的索引已经在本机时才把记录换成它
        await recordInstall({ ...install, registry });
        return view;
    } catch (error) {
        // 读不到的这一次也算要过了，间隔从读完算起：连不上的下载源每次都要等到超时
        if (cached) refreshedIndexes.set(key, Date.now());
        // Keep a previously stored index when the active registry is unreachable (offline / gone path).
        const fallback = cached ?? indexForInstalledCheck(install);
        if (fallback) return fallback;
        throw error;
    }
}

/**
 * 开始解压一个组件之前留在本机的记号，装完才删。记着这个组件提供哪些构建目标平台。
 * 有记号而没有完整的安装记录，就是解压到一半。这件事不能靠当前下载源的索引来判断：
 * 公开的和全量的下载源发布同一个修订号，装进同一个目录；全量源的组件解压到一半之后换成公开源，
 * 公开源的索引里没有这个组件，它留下的目录会被当成本机自己放的。
 */
interface PendingComponent {
    schemaVersion: 1;
    name: string;
    platforms: string[];
}
const pendingDirectory = (install: CliInstall) => join(install.root, STATE_DIR, 'installing');
const pendingFile = (install: CliInstall, name: string) => join(pendingDirectory(install), `${name}.json`);

/** 这个组件开始解压过、没有装完 */
function isInterrupted(install: CliInstall, name: string): boolean {
    return existsSync(pendingFile(install, name)) && !isInstalled(install, name);
}

/** 提供这个平台的组件开始解压过、没有装完 */
function isPlatformInterrupted(install: CliInstall, platform: string): boolean {
    let entries: string[];
    try { entries = readdirSync(pendingDirectory(install)); } catch { return false; }
    return entries.some(entry => {
        if (!entry.endsWith('.json')) return false;
        const name = entry.slice(0, -'.json'.length);
        const pending = readJson<PendingComponent>(join(pendingDirectory(install), entry));
        // 记号本身读不出来（写到一半）时不知道它提供哪些平台，只能按组件名问的那一处（平台插件）认它
        return Array.isArray(pending?.platforms) && pending.platforms.includes(platform) && !isInstalled(install, name);
    });
}

const installedNames = new Map<string, Set<string>>();
/** 同一个目录里装着的合作方平台包，只对它的合作方算装好了 */
const installedKey = (install: CliInstall) => `${install.root}\0${install.partner}`;
const receiptOf = (install: CliInstall, name: string) => readJson<InstalledComponent>(join(install.root, STATE_DIR, 'components', `${name}.json`));
function isInstalled(install: CliInstall, name: string): boolean {
    let names = installedNames.get(installedKey(install));
    if (!names) installedNames.set(installedKey(install), names = new Set());
    if (names.has(name)) return true;
    // 只认写完整的、这个组件自己的安装记录：空文件、写了一半的、别的组件的记录都不算，当作没装，下次用到时重装
    const receipt = receiptOf(install, name);
    if (receipt?.schemaVersion !== 1 || receipt.name !== name) return false;
    // 别的机器（系统或 CPU 架构不同，比如 Rosetta 下的 x64 和原生 arm64）装的不算
    if (receipt.host !== undefined && receipt.host !== hostKey()) return false;
    // 给别的合作方装的不算：那是给它加密的平台包，这个 client 领不到它的钥匙
    if (receipt.partner !== undefined && receipt.partner !== install.partner) return false;
    names.add(name);
    return true;
}

/** 本机这个组件是给别的合作方装的 */
function isInstalledForAnotherPartner(install: CliInstall, name: string): boolean {
    const receipt = receiptOf(install, name);
    return receipt?.schemaVersion === 1 && receipt.name === name && receipt.partner !== undefined && receipt.partner !== install.partner;
}

/** 把要用的组件连同它们依赖的组件排成安装顺序，被依赖的在前 */
export function resolveComponentOrder(components: Record<string, { deps: string[] }>, names: readonly string[]): string[] {
    const order: string[] = [];
    const visiting = new Set<string>();
    const visit = (name: string) => {
        if (order.includes(name)) return;
        const component = Object.hasOwn(components, name) ? components[name] : undefined;
        if (!component) throw new Error(`Unknown CLI component "${name}". Available: ${Object.keys(components).join(', ')}`);
        if (visiting.has(name)) throw new Error(`CLI component dependency cycle through "${name}"`);
        visiting.add(name);
        component.deps.forEach(visit);
        visiting.delete(name);
        order.push(name);
    };
    names.forEach(visit);
    return order;
}

const missing = (install: CliInstall, index: CliIndex, names: readonly string[]) =>
    resolveComponentOrder(index.components, names).filter(name => !isInstalled(install, name));

/** 这台机器用哪个压缩包：专给这台机器的优先，其次是通用的 */
function artifactOf(index: CliIndex, name: string): { key: string; artifact: RegistryArtifact } | undefined {
    const artifacts = index.components[name].artifacts;
    const key = Object.hasOwn(artifacts, hostKey()) ? hostKey() : 'any';
    return Object.hasOwn(artifacts, key) ? { key, artifact: artifacts[key] } : undefined;
}

/** 要装的组件和它们依赖的组件，索引都认识，而且还没装的那些下载源都给这台机器提供 */
function installable(install: CliInstall, index: CliIndex, names: readonly string[]): boolean {
    try { return missing(install, index, names).every(name => artifactOf(index, name)); } catch { return false; }
}

async function installComponent(install: CliInstall, index: CliIndex, name: string, registry: string): Promise<void> {
    const found = artifactOf(index, name);
    if (!found) throw new Error(`CLI registry ${registry} has no component ${name} of CLI ${install.cliVersion} for ${hostKey()}`);
    const { key, artifact } = found;
    const stateDir = join(install.root, STATE_DIR);
    const partner = Object.hasOwn(partnerComponents(index, install.partner).components, name) ? install.partner : undefined;
    let downloaded = false;
    await installArchive({
        client, registry, artifact, cache: cachedArchive(install, name, artifact),
        target: install.root, temporary: join(stateDir, 'tmp'), label: `CLI component ${name}`,
        // 进度写到标准错误，不混进命令自己的输出
        onDownload: () => {
            downloaded = true;
            console.error(`[CLI] Downloading component ${name} (${megabytes(artifact.bytes)}) from ${registry}`);
        },
        onProgress: percent => console.error(`[CLI] Downloading component ${name}: ${percent}%`),
        beforeExtract: async () => {
            // 先留记号再动文件：从这里到写完安装记录之间停下，这个组件的目录都算解压到一半，换了下载源也一样
            const pending: PendingComponent = { schemaVersion: 1, name, platforms: Object.keys(index.platforms).filter(platform => index.platforms[platform] === name) };
            await writeJson(pendingFile(install, name), pending);
            await rm(join(stateDir, 'components', `${name}.json`), { force: true });
        },
    });
    const state: InstalledComponent = {
        schemaVersion: 1, name, artifact: key, host: hostKey(), ...(partner ? { partner } : {}), sha256: artifact.sha256, digest: artifact.digest, bytes: artifact.bytes,
        files: artifact.files, unpackedBytes: artifact.unpackedBytes, installedAt: new Date().toISOString(),
    };
    await writeJson(join(stateDir, 'components', `${name}.json`), state);
    await rm(pendingFile(install, name), { force: true });
    console.error(`[CLI] Installed component ${name}${downloaded ? '' : ' from the local cache'} (${artifact.files} files, ${megabytes(artifact.unpackedBytes)})`);
}

/**
 * 这个压缩包在本机缓存里放在哪。文件名由组件名和内容摘要决定，所以另一个版本里内容相同的组件找到的是同一个文件。
 * 下载源没给内容摘要、或者这份 CLI 不在放版本目录的目录里时不缓存
 */
function cachedArchive(install: CliInstall, name: string, artifact: RegistryArtifact): string | undefined {
    const digest = typeof artifact.digest === 'string' ? /^sha256:([0-9a-f]{64})$/.exec(artifact.digest)?.[1] : undefined;
    return install.store && digest && isComponentName(name) ? join(install.store, CACHE_DIR, `${name}-${digest}.tgz`) : undefined;
}

/**
 * 记下这个进程在用这个版本目录，进程退出时去掉。执行命令之前调用。
 * 预览、MCP 这类服务会一直开着，代码又是用到才加载的；清理旧版本时靠这份记录不去删还有进程在用的目录。
 */
export function markInUse(install: CliInstall = cliInstall()): void {
    if (!install.managed || !install.store) return;
    const stateDir = join(install.root, STATE_DIR);
    const marker = join(stateDir, IN_USE_DIR, String(process.pid));
    try {
        mkdirSync(join(stateDir, IN_USE_DIR), { recursive: true });
        writeFileSync(marker, '');
        writeFileSync(join(stateDir, LAST_USED), `${new Date().toISOString()}\n`);
        process.once('exit', () => { try { rmSync(marker, { force: true }); } catch { /* 留下的记录下次清理时按进程已经不在处理 */ } });
    } catch { /* 记不下来不影响执行命令 */ }
}

async function isInUse(root: string): Promise<boolean> {
    const stateDir = join(root, STATE_DIR);
    const owners = await readLockOwners(join(stateDir, 'lock'));
    // 有进程正在往里装。别的机器上的占用者、以及读不出占用者的锁，都先当作还在用
    if (owners?.some(entry => !entry.owner || entry.owner.host !== hostname() || isAlive(entry.owner.pid))) return true;
    const markers = await readdir(join(stateDir, IN_USE_DIR)).catch(() => [] as string[]);
    return markers.some(marker => /^\d+$/.test(marker) && isAlive(Number(marker)));
}

const modifiedAt = (file: string) => { try { return statSync(file).mtimeMs; } catch { return 0; } };

/**
 * 装完组件之后清理这份 CLI 旁边的东西：
 * - 这台机器的版本目录只留正在用的这个和之前最近用过的一个，其余的删掉。还有进程在用的不删。
 * - 别的系统架构的版本目录不在这里清，缓存里它们还用得到的压缩包留着。
 * - 缓存里的压缩包，留下的版本都用不到的删掉。
 * 只认名字和自己的记录对得上的版本目录，别的文件和目录不碰。返回删掉的版本目录的名字。
 */
export async function pruneStore(install: CliInstall = cliInstall()): Promise<string[]> {
    const store = install.store;
    if (!install.managed || !store) return [];
    const others: Array<{ name: string; root: string; lastUsed: number }> = [];
    const kept = [install.root];
    for (const name of await readdir(store).catch(() => [] as string[])) {
        const root = join(store, name);
        if (/\.removing-[0-9a-f-]{36}$/.test(name)) {
            // 改名删到一半的目录也要先对上这份 CLI 自己的记录，旁边碰巧叫这个名字的目录不删
            const state = readJson<ManagedCli>(join(root, STATE_DIR, 'cli.json'));
            if (isManagedCli(state)) await rm(root, { recursive: true, force: true }).catch(() => undefined);
            continue;
        }
        if (root === install.root) continue;
        const state = readJson<ManagedCli>(join(root, STATE_DIR, 'cli.json'));
        if (!isManagedCli(state)) continue;
        const tag = (() => { try { return revisionTag(state.revision); } catch { return undefined; } })();
        if (!tag || !name.startsWith(`${state.cliVersion}-${tag}-`)) continue;
        if (name !== releaseName(state)) { kept.push(root); continue; }
        others.push({ name, root, lastUsed: modifiedAt(join(root, STATE_DIR, LAST_USED)) || modifiedAt(join(root, STATE_DIR, 'cli.json')) });
    }
    others.sort((a, b) => b.lastUsed - a.lastUsed);
    kept.push(...others.slice(0, KEPT_RELEASES - 1).map(release => release.root));
    const removed: string[] = [];
    for (const release of others.slice(KEPT_RELEASES - 1)) {
        if (await isInUse(release.root)) { kept.push(release.root); continue; }
        const doomed = `${release.root}.removing-${randomUUID()}`;
        try { await rename(release.root, doomed); } catch { kept.push(release.root); continue; }
        removed.push(release.name);
        await rm(doomed, { recursive: true, force: true }).catch(() => undefined);
    }
    const wanted = new Set<string>();
    for (const root of kept) {
        // 当前版本把索引按下载源分开存在 indexes/ 下；更早的安装只写过一份 index.json
        const indexes = [readJson<CliIndex>(join(root, STATE_DIR, 'index.json'))];
        const indexDir = join(root, STATE_DIR, 'indexes');
        for (const tag of (() => { try { return readdirSync(indexDir); } catch { return [] as string[]; } })()) {
            indexes.push(readJson<CliIndex>(join(indexDir, tag, 'index.json')));
        }
        for (const index of indexes) {
            const listed: Record<string, CliComponent> | undefined = index?.partners
                ? { ...index.components, ...Object.assign({}, ...Object.values(index.partners).map(partner => partner.components)) }
                : index?.components;
            if (!listed || typeof listed !== 'object') continue;
            for (const [name, component] of Object.entries(listed)) {
                for (const artifact of Object.values(component?.artifacts ?? {})) {
                    const archive = artifact && cachedArchive(install, name, artifact);
                    if (archive) wanted.add(basename(archive));
                }
            }
        }
    }
    const cache = join(store, CACHE_DIR);
    for (const file of await readdir(cache).catch(() => [] as string[])) {
        if (isCliArchive(file) && !wanted.has(file)) await rm(join(cache, file), { force: true }).catch(() => undefined);
    }
    return removed;
}

/**
 * 保证这些组件和它们依赖的组件已经装好，缺的从下载源装上。返回这次新装的组件。
 * 已经齐了就不访问下载源。完整的 CLI 直接返回。
 */
export async function ensureComponents(names: readonly string[], install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed || !names.length) return [];
    const cached = indexForInstalledCheck(install);
    if (cached) {
        try {
            if (!missing(install, cached, names).length) return [];
        } catch {
            // Cached index is from another registry and does not list these components.
        }
    }
    return queued(install.root, async () => {
        let index = await loadIndex(install);
        // 本机存着的索引可能是别的机器先装时留下的：没有这台机器的压缩包，或者不认识要装的组件，就去下载源看看现在有没有
        if (!installable(install, index, names)) index = await loadIndex(install, true);
        if (!missing(install, index, names).length) return [];
        const registry = requireRegistry(install, `download the CLI components ${missing(install, index, names).join(', ')} from`);
        const installed = await withDirectoryLock(join(install.root, STATE_DIR, 'lock'), {
            timeoutMs: Number(process.env.COCOS_CLI_LOCK_TIMEOUT_MS || 60 * 60 * 1000),
            waiting: `[CLI] Waiting for another process to finish installing CLI components into ${install.root}`,
            timedOut: owner => `Timed out waiting for another process${owner} to finish installing CLI components into ${install.root}`,
        }, async () => {
            const installed: string[] = [];
            // 等锁的时候别的进程可能已经装了一部分
            installedNames.delete(installedKey(install));
            // 每个组件在一次安装里只换一次压缩包：下载源来回换登记的那一份时，不能占着锁一直装下去
            const replaced = new Set<string>();
            for (let name = missing(install, index, names)[0]; name; name = missing(install, index, names)[0]) {
                try {
                    await installComponent(install, index, name, registry);
                } catch (error) {
                    // 本机存的索引可能过时了：同一个修订号重新发布过这个组件（坏掉的压缩包重打了一份，地址是新的），
                    // 旧地址上的文件已经不在，或者内容和索引对不上。向下载源再要一次索引，它给这个组件登记的是另一份压缩包时装那一份；
                    // 还是同一份就是真的装不上，报原来的错。换过一次的那一份也装不上，同样报错，不再问下载源。
                    if (replaced.has(name)) throw error;
                    const tried = artifactOf(index, name)?.artifact;
                    const fresh = await loadIndex(install, true).catch(() => index);
                    const current = artifactOf(fresh, name)?.artifact;
                    if (!tried || !current || (current.file === tried.file && current.sha256 === tried.sha256)) throw error;
                    console.error(`[CLI] The registry lists another archive of component ${name} now (${(error as Error)?.message ?? error}). Installing that one.`);
                    replaced.add(name);
                    index = fresh;
                    continue;
                }
                installed.push(name);
            }
            return installed;
        });
        // 清理是顺带的事，清不掉不算安装失败
        const removed = await pruneStore(install).catch(() => [] as string[]);
        for (const name of removed) console.error(`[CLI] Removed CLI ${name}: only the version in use and the one used before it are kept`);
        return installed;
    });
}

function componentOf(components: Record<string, { packs: string[] }>, pack: string): string | undefined {
    return Object.keys(components).find(name => components[name].packs.includes(pack));
}

/** 这些能力包和构建目标平台分别在哪些组件里。不认识的平台不算（可能是本机另外放的平台插件），由构建去报错 */
export async function componentsFor(packs: readonly string[], platforms: readonly string[] = [], install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed) return [];
    const cached = indexForInstalledCheck(install);
    let index = cached && packs.every(pack => componentOf(cached.components, pack))
        ? cached
        : await loadIndex(install);
    // The stored index may be from another registry (e.g. public), or from before the registry added this pack or platform.
    // Ask the active registry before treating it as an unknown/local plugin platform.
    if (packs.some(pack => !componentOf(index.components, pack)) || platforms.some(platform => !Object.hasOwn(index.platforms, platform))) {
        index = await loadIndex(install, true);
    }
    const names = packs.map(pack => {
        const name = componentOf(index.components, pack);
        if (!name) throw new Error(`No CLI component provides the pack "${pack}"`);
        return name;
    });
    for (const platform of platforms) if (Object.hasOwn(index.platforms, platform)) names.push(index.platforms[platform]);
    return [...new Set(names)];
}

/**
 * 这些构建目标平台里，下载源的哪些没有组件提供。provided 是它提供的全部平台。
 * 给明确要预先安装平台的命令用：执行命令时遇到不认识的平台不报错（可能是本机另外放的平台插件），预先安装时不认识就是装不了。
 */
export async function unprovidedPlatforms(
    platforms: readonly string[], install: CliInstall = cliInstall(),
): Promise<{ unknown: string[]; provided: string[]; otherClients: string[] }> {
    if (!install.managed || !platforms.length) return { unknown: [], provided: [], otherClients: [] };
    let index = await loadIndex(install);
    if (platforms.some(platform => !Object.hasOwn(index.platforms, platform))) index = await loadIndex(install, true);
    const unknown = platforms.filter(platform => !Object.hasOwn(index.platforms, platform));
    return {
        unknown, provided: Object.keys(index.platforms).sort(),
        // 其中下载源有、但只给别的合作方的
        otherClients: unknown.filter(platform => otherPartnersOf(index, platform, install).length),
    };
}

/** 一个平台下载源只给别的合作方提供时的说明 */
export function describeOtherClients(platforms: readonly string[], install: CliInstall = cliInstall()): string {
    return `${platforms.join(', ')} ${platforms.length > 1 ? 'are' : 'is'} published in this registry for other clients only. `
        + `This CLI runs as the client "${install.partner}"; the client is named by ${CLIENT_ENV}.`;
}

/** 这个能力包的代码在不在本机。完整的 CLI 里都在 */
export function isPackInstalled(pack: string, install: CliInstall = cliInstall()): boolean {
    if (!install.managed) return true;
    const index = indexForInstalledCheck(install);
    const name = index && componentOf(index.components, pack);
    return !!name && isInstalled(install, name);
}

/**
 * 本机这个构建目标平台的目录能不能用，只读本机。完整的 CLI 里都能用；
 * 下载源不提供的平台（本机另外放的平台插件）不归组件管，也算能用。
 * 按组件下载时有两种情况能用：
 * - 提供这个平台的组件装完整了；
 * - 平台的配置单独放在能力包 platform-<平台> 里，而这个包所在的组件装完整了。预览只读平台的配置
 *   （现在是 web-desktop，配置在 build-base 里），不需要执行构建的那个组件，这时目录里只有配置是正常的。
 * 两个都不是，目录里的东西就是某次解压到一半留下的。
 */
export function isPlatformInstalled(platform: string, install: CliInstall = cliInstall()): boolean {
    if (!install.managed) return true;
    const index = indexForInstalledCheck(install);
    const name = index && Object.hasOwn(index.platforms, platform) ? index.platforms[platform] : undefined;
    // 当前的索引不提供这个平台时，还要看是不是别的下载源的组件解压到一半留下的
    if (name ? isInstalled(install, name) : !isPlatformInterrupted(install, platform)) return true;
    const config = index && componentOf(index.components, `platform-${platform}`);
    return !!config && isInstalled(install, config);
}

/** 发布脚本给 packages/platforms/<目录名> 里的平台插件起的组件名（workflow/pack-cli-components.js 的 planPlatformPlugins），两边要一致 */
export const pluginComponentName = (directory: string) => `platform-${directory.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;

/**
 * packages/platforms/<目录名> 里的这个平台插件能不能用，只读本机。完整的 CLI 里都能用。
 * 下载源提供的插件（提供这个平台的组件就是这个目录的组件）要装完整才算：目录在、安装记录不全，是某次解压到一半留下的。
 * 其余的是本机另外放的插件，包括替换自带平台的那种，不归组件管，照常用。
 */
export function isPlatformPluginInstalled(directory: string, platform: string, install: CliInstall = cliInstall()): boolean {
    if (!install.managed) return true;
    const own = pluginComponentName(directory);
    // 这个目录的组件开始解压过、没有装完：不看当前的索引里有没有它，换了下载源它也还是解压到一半的
    if (isInterrupted(install, own)) return false;
    // 目录里是给别的合作方加密的包：这个 client 领不到它的钥匙，不能用。自己这个合作方的包在另一个目录里，用到时装上
    if (isInstalledForAnotherPartner(install, own)) return false;
    const index = indexForInstalledCheck(install);
    if (index && belongsToAnotherPartner(index, own, install)) return false;
    const name = index && Object.hasOwn(index.platforms, platform) ? index.platforms[platform] : undefined;
    if (!name || name !== own) return true;
    return isInstalled(install, name);
}

/** 用一个能力包之前调用：它所在的组件还没装就装上 */
export async function ensurePack(pack: string, install: CliInstall = cliInstall()): Promise<void> {
    if (!install.managed || isPackInstalled(pack, install)) return;
    await ensureComponents(await componentsFor([pack], [], install), install);
}

/** 构建、生成、运行一个目标平台之前调用。返回这次新装的组件 */
export async function ensurePlatformComponents(platform: string, install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed) return [];
    const names = await componentsFor([], [platform], install);
    // 本机没有这个平台才会走到这里。下载源有它、但只给别的合作方：说清楚，不要等构建去报“不支持的平台”
    if (!names.length) {
        const index = indexForInstalledCheck(install);
        if (index && otherPartnersOf(index, platform, install).length) {
            throw new Error(`The build platform ${describeOtherClients([platform], install)}`);
        }
    }
    return ensureComponents(names, install);
}

/** 一个能力包不在本机时的说明，给不能等下载的调用方报错用 */
export function describeMissingPack(pack: string, install: CliInstall = cliInstall()): string {
    const index = install.managed ? indexForInstalledCheck(install) : undefined;
    const name = index && componentOf(index.components, pack);
    return `The pack "${pack}" is not installed.${name ? ` Run: ${install.command} component install ${name}` : ''}`;
}

export interface ComponentsReport {
    managed: boolean;
    root: string;
    cliVersion: string;
    revision?: string;
    registry?: string;
    /** 这份 CLI 以哪个合作方的身份运行。列出来的是所有 client 共用的组件加上它的 */
    partner: string;
    /** installed 为 null：完整的 CLI，没有逐个组件的记录 */
    components: Array<{
        name: string; title: string;
        /** 直接依赖的组件。完整的 CLI 不列 */
        deps?: string[]; installed: boolean | null;
        /** 这台机器要下载的压缩包大小。下载源没有给这台机器提供时没有 */
        bytes?: number; files?: number; unpackedBytes?: number; installedAt?: string;
        /** 只给这个合作方的组件（给它加密的平台包） */
        partner?: string;
    }>;
}

/**
 * 每个组件装没装。按组件下载时会读一次下载源的索引（读不到就用本机存的那份），不下载组件：
 * 同一个修订号的下载源可以事后给这台机器补发压缩包，只看本机存的索引会一直说“没有给这台机器发布”。
 */
export async function describeComponents(install: CliInstall = cliInstall()): Promise<ComponentsReport> {
    const report = { managed: install.managed, root: install.root, cliVersion: install.cliVersion, revision: install.revision, registry: install.registry, partner: install.partner };
    if (!install.managed) {
        const components: Record<string, { title: string }> = catalog.components;
        return { ...report, components: Object.keys(components).map(name => ({ name, title: components[name].title, installed: null })) };
    }
    const index = await loadIndex(install, true);
    return {
        ...report,
        components: Object.keys(index.components).map(name => {
            const component = index.components[name];
            const artifact = component.artifacts[hostKey()] ?? component.artifacts.any;
            const state = isInstalled(install, name) ? readJson<InstalledComponent>(join(install.root, STATE_DIR, 'components', `${name}.json`)) : undefined;
            return {
                name, title: component.title, deps: component.deps, installed: !!state,
                bytes: artifact?.bytes, files: artifact?.files, unpackedBytes: artifact?.unpackedBytes, installedAt: state?.installedAt,
                ...(Object.hasOwn(partnerComponents(index, install.partner).components, name) ? { partner: install.partner } : {}),
            };
        }),
    };
}

/**
 * 这台机器装得上的所有组件：它自己和它依赖的每一个组件，要么已经装好，要么下载源给这台机器提供了压缩包。
 * 只看组件自己有没有压缩包不够：依赖的组件这台机器装不上的话，--all 会因为它整个失败，连装得上的也不装了。
 */
export async function availableComponents(install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed) return [];
    // 和 describeComponents 一样先向下载源要一次索引：本机存的那份可能早于给这台机器补发的压缩包
    const index = await loadIndex(install, true);
    return Object.keys(index.components).filter(name => installable(install, index, [name]));
}
