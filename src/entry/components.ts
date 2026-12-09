/**
 * CLI 组件管理：npm 只装命令入口，其余代码和它们用到的第三方依赖按组件下载，用到哪个装哪个。
 *
 * 所有组件解压进同一个目录，结构和一份完整的 CLI 一样（dist、node_modules、static……），里面的代码不用知道自己是分开下载的。
 * 这个目录按 CLI 版本和修订号分开，默认在 ~/cocos/cli 下；不同修订号的组件不会混在一起。
 * 不用 ~/.cocos：预览服务用 Express sendFile 时，路径里带点目录会被当成 dotfile 直接 404。
 * 组件怎么划分写在 catalog.json 里，下载源由 workflow/pack-cli-components.js 生成。
 *
 * 只有 npm 装的命令入口、以及由它装出来的目录才会下载组件；源码目录和整包 CLI SDK 当作完整的，不下载也不检查。
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import catalog from './catalog.json';
import { registryClient, type RegistryArtifact } from './registry';
import { installArchive, megabytes, queued, withDirectoryLock, writeJson } from './store';

export const STATE_DIR = '.cli-components';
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

/** 一个 CLI 修订号的索引，在下载源的 <版本>/<修订号前 12 位>/index.json */
export interface CliIndex {
    schemaVersion: 1;
    cliVersion: string;
    revision: string;
    components: Record<string, CliComponent>;
    /** 构建目标平台 → 提供它的组件 */
    platforms: Record<string, string>;
}

export interface InstalledComponent {
    schemaVersion: 1;
    name: string;
    artifact: string;
    sha256: string;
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
    cliVersion: string;
    revision?: string;
    registry?: string;
    /** 没有另外配置引擎下载源时用的地址 */
    engineRegistry?: string;
    /** 命令的名字，用在帮助和提示里 */
    command: string;
}

const DEFAULT_COMMAND = 'cocos';
const PACKAGE_ROOT = join(__dirname, '..', '..');
const client = registryClient('CLI');

function readJson<T>(file: string): T | undefined {
    try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return undefined; }
}

const isManagedCli = (value: ManagedCli | undefined): value is ManagedCli =>
    value?.schemaVersion === 1 && typeof value.cliVersion === 'string' && typeof value.revision === 'string';

/** 修订号里用来给目录和下载路径取名的一段 */
export function revisionTag(revision: string): string {
    const tag = revision.replace(/^sha256:/, '').slice(0, 12);
    if (!/^[0-9a-f]{12}$/.test(tag)) throw new Error(`Invalid CLI revision: ${revision}`);
    return tag;
}

/** 本机放按组件下载的 CLI 的目录，每个版本和修订号一个子目录 */
export function cliStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
    return env.COCOS_CLI_STORE || join(homedir(), 'cocos', 'cli');
}

/** 这份 CLI 是怎么装的。packageRoot、env 只在测试里传 */
export function resolveCliInstall(packageRoot: string = PACKAGE_ROOT, env: NodeJS.ProcessEnv = process.env): CliInstall {
    const registry = env.COCOS_CLI_REGISTRY || undefined;
    const managed = (found: ManagedCli, root: string): CliInstall => ({
        managed: true, root, cliVersion: found.cliVersion, revision: found.revision,
        registry: registry ?? found.registry, engineRegistry: found.engineRegistry, command: found.command || DEFAULT_COMMAND,
    });
    const marker = readJson<ManagedCli>(join(packageRoot, ENTRY_MARKER));
    if (isManagedCli(marker)) return managed(marker, join(cliStoreRoot(env), `${marker.cliVersion}-${revisionTag(marker.revision)}`));
    const state = readJson<ManagedCli>(join(packageRoot, STATE_DIR, 'cli.json'));
    if (isManagedCli(state)) return managed(state, packageRoot);
    return {
        managed: false, root: packageRoot, command: DEFAULT_COMMAND,
        cliVersion: readJson<{ version: string }>(join(packageRoot, 'package.json'))?.version ?? 'unknown',
    };
}

let current: CliInstall | undefined;
export function cliInstall(): CliInstall {
    return current ??= resolveCliInstall();
}

const hostKey = () => `${process.platform}-${process.arch}`;

/** 组件名会用来拼本机的文件名，只接受小写字母、数字和连字符 */
const isComponentName = (name: string) => /^[a-z0-9][a-z0-9-]*$/.test(name);

function isCliIndex(index: CliIndex | undefined, install: CliInstall): index is CliIndex {
    return index?.schemaVersion === 1 && index.cliVersion === install.cliVersion && index.revision === install.revision
        && !!index.components && typeof index.components === 'object' && !!index.platforms && typeof index.platforms === 'object'
        && Object.keys(index.components).every(name => isComponentName(name)
            && Array.isArray(index.components[name]?.deps) && Array.isArray(index.components[name].packs)
            && !!index.components[name].artifacts && typeof index.components[name].artifacts === 'object');
}

const cachedIndexes = new Map<string, CliIndex>();
/** 装第一个组件时存在本机的那份索引。还没装过任何东西时没有 */
function cachedIndex(install: CliInstall): CliIndex | undefined {
    let index = cachedIndexes.get(install.root);
    if (!index) {
        const stored = readJson<CliIndex>(join(install.root, STATE_DIR, 'index.json'));
        if (isCliIndex(stored, install)) cachedIndexes.set(install.root, index = stored);
    }
    return index;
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
    const state: ManagedCli = {
        schemaVersion: 1, cliVersion: install.cliVersion, revision: install.revision!, registry: install.registry,
        engineRegistry: install.engineRegistry, command: install.command,
    };
    const file = join(install.root, STATE_DIR, 'cli.json');
    if (JSON.stringify(readJson(file)) !== JSON.stringify(state)) await writeJson(file, state);
}

/** 这个修订号的索引：本机有就用本机的，没有就从下载源读，并记到本机 */
async function loadIndex(install: CliInstall): Promise<CliIndex> {
    const cached = cachedIndex(install);
    if (cached) return cached;
    const registry = requireRegistry(install, `download CLI ${install.cliVersion} components from`);
    const relative = `${install.cliVersion}/${revisionTag(install.revision!)}/index.json`;
    const index = await client.readRegistryJson<CliIndex>(registry, relative);
    if (!isCliIndex(index, install)) {
        throw new Error(`CLI registry ${registry} has an invalid index for CLI ${install.cliVersion} (${install.revision}): ${relative}`);
    }
    await recordInstall({ ...install, registry });
    await writeJson(join(install.root, STATE_DIR, 'index.json'), index);
    cachedIndexes.set(install.root, index);
    return index;
}

const installedNames = new Map<string, Set<string>>();
function isInstalled(install: CliInstall, name: string): boolean {
    let names = installedNames.get(install.root);
    if (!names) installedNames.set(install.root, names = new Set());
    if (names.has(name)) return true;
    if (!existsSync(join(install.root, STATE_DIR, 'components', `${name}.json`))) return false;
    names.add(name);
    return true;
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

async function installComponent(install: CliInstall, index: CliIndex, name: string, registry: string): Promise<void> {
    const artifacts = index.components[name].artifacts;
    const key = Object.hasOwn(artifacts, hostKey()) ? hostKey() : 'any';
    const artifact = Object.hasOwn(artifacts, key) ? artifacts[key] : undefined;
    if (!artifact) throw new Error(`CLI registry ${registry} has no component ${name} of CLI ${install.cliVersion} for ${hostKey()}`);
    const stateDir = join(install.root, STATE_DIR);
    // 进度写到标准错误，不混进命令自己的输出
    console.error(`[CLI] Downloading component ${name} (${megabytes(artifact.bytes)}) from ${registry}`);
    await installArchive({
        client, registry, artifact, target: install.root, temporary: join(stateDir, 'tmp'), label: `CLI component ${name}`,
        onProgress: percent => console.error(`[CLI] Downloading component ${name}: ${percent}%`),
    });
    const state: InstalledComponent = {
        schemaVersion: 1, name, artifact: key, sha256: artifact.sha256, bytes: artifact.bytes,
        files: artifact.files, unpackedBytes: artifact.unpackedBytes, installedAt: new Date().toISOString(),
    };
    await writeJson(join(stateDir, 'components', `${name}.json`), state);
    console.error(`[CLI] Installed component ${name} (${artifact.files} files, ${megabytes(artifact.unpackedBytes)})`);
}

/**
 * 保证这些组件和它们依赖的组件已经装好，缺的从下载源装上。返回这次新装的组件。
 * 已经齐了就不访问下载源。完整的 CLI 直接返回。
 */
export async function ensureComponents(names: readonly string[], install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed || !names.length) return [];
    const cached = cachedIndex(install);
    if (cached && !missing(install, cached, names).length) return [];
    return queued(install.root, async () => {
        const index = await loadIndex(install);
        if (!missing(install, index, names).length) return [];
        const registry = requireRegistry(install, `download the CLI components ${missing(install, index, names).join(', ')} from`);
        return withDirectoryLock(join(install.root, STATE_DIR, 'lock'), {
            timeoutMs: Number(process.env.COCOS_CLI_LOCK_TIMEOUT_MS || 60 * 60 * 1000),
            waiting: `[CLI] Waiting for another process to finish installing CLI components into ${install.root}`,
            timedOut: owner => `Timed out waiting for another process${owner} to finish installing CLI components into ${install.root}`,
        }, async () => {
            const installed: string[] = [];
            // 等锁的时候别的进程可能已经装了一部分
            installedNames.delete(install.root);
            for (const name of missing(install, index, names)) {
                await installComponent(install, index, name, registry);
                installed.push(name);
            }
            return installed;
        });
    });
}

function componentOf(components: Record<string, { packs: string[] }>, pack: string): string | undefined {
    return Object.keys(components).find(name => components[name].packs.includes(pack));
}

/** 这些能力包和构建目标平台分别在哪些组件里。不认识的平台不算（可能是本机另外放的平台插件），由构建去报错 */
export async function componentsFor(packs: readonly string[], platforms: readonly string[] = [], install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed) return [];
    const index = await loadIndex(install);
    const names = packs.map(pack => {
        const name = componentOf(index.components, pack);
        if (!name) throw new Error(`No CLI component provides the pack "${pack}"`);
        return name;
    });
    for (const platform of platforms) if (Object.hasOwn(index.platforms, platform)) names.push(index.platforms[platform]);
    return [...new Set(names)];
}

/** 这个能力包的代码在不在本机。完整的 CLI 里都在 */
export function isPackInstalled(pack: string, install: CliInstall = cliInstall()): boolean {
    if (!install.managed) return true;
    const index = cachedIndex(install);
    const name = index && componentOf(index.components, pack);
    return !!name && isInstalled(install, name);
}

/** 用一个能力包之前调用：它所在的组件还没装就装上 */
export async function ensurePack(pack: string, install: CliInstall = cliInstall()): Promise<void> {
    if (!install.managed || isPackInstalled(pack, install)) return;
    await ensureComponents(await componentsFor([pack], [], install), install);
}

/** 构建、生成、运行一个目标平台之前调用。返回这次新装的组件 */
export async function ensurePlatformComponents(platform: string, install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed) return [];
    return ensureComponents(await componentsFor([], [platform], install), install);
}

/** 一个能力包不在本机时的说明，给不能等下载的调用方报错用 */
export function describeMissingPack(pack: string, install: CliInstall = cliInstall()): string {
    const index = install.managed ? cachedIndex(install) : undefined;
    const name = index && componentOf(index.components, pack);
    return `The pack "${pack}" is not installed.${name ? ` Run: ${install.command} component install ${name}` : ''}`;
}

export interface ComponentsReport {
    managed: boolean;
    root: string;
    cliVersion: string;
    revision?: string;
    registry?: string;
    /** installed 为 null：完整的 CLI，没有逐个组件的记录 */
    components: Array<{
        name: string; title: string;
        /** 直接依赖的组件。完整的 CLI 不列 */
        deps?: string[]; installed: boolean | null;
        /** 这台机器要下载的压缩包大小。下载源没有给这台机器提供时没有 */
        bytes?: number; files?: number; unpackedBytes?: number; installedAt?: string;
    }>;
}

/** 每个组件装没装。按组件下载、本机又还没有索引时会读一次下载源，不下载组件 */
export async function describeComponents(install: CliInstall = cliInstall()): Promise<ComponentsReport> {
    const report = { managed: install.managed, root: install.root, cliVersion: install.cliVersion, revision: install.revision, registry: install.registry };
    if (!install.managed) {
        const components: Record<string, { title: string }> = catalog.components;
        return { ...report, components: Object.keys(components).map(name => ({ name, title: components[name].title, installed: null })) };
    }
    const index = await loadIndex(install);
    return {
        ...report,
        components: Object.keys(index.components).map(name => {
            const component = index.components[name];
            const artifact = component.artifacts[hostKey()] ?? component.artifacts.any;
            const state = isInstalled(install, name) ? readJson<InstalledComponent>(join(install.root, STATE_DIR, 'components', `${name}.json`)) : undefined;
            return {
                name, title: component.title, deps: component.deps, installed: !!state,
                bytes: artifact?.bytes, files: artifact?.files, unpackedBytes: artifact?.unpackedBytes, installedAt: state?.installedAt,
            };
        }),
    };
}

const PLATFORMS_DIR = 'packages/platforms';
/** 平台插件组件的名字，和 workflow/pack-cli-components.js 里保持一致 */
const platformComponentName = (dir: string) => `platform-${dir.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;

/** 本机 packages/platforms 下提供这个构建平台的插件目录名 */
function platformPluginDir(install: CliInstall, platform: string): string | undefined {
    const root = join(install.root, PLATFORMS_DIR);
    if (!existsSync(root)) return undefined;
    for (const dir of readdirSync(root)) {
        const manifest = readJson<{ contributes?: { builder?: { platform?: string } } }>(join(root, dir, 'package.json'));
        if (manifest?.contributes?.builder?.platform === platform) return dir;
    }
    return undefined;
}

/**
 * 删掉某个构建平台的本机插件包和它的组件安装记录。返回是否真的删了东西。
 * 构建授权被拒绝时用它清掉合作平台包。完整的 CLI 不按组件管理，不动。
 */
export function removePlatformPackage(platform: string, install: CliInstall = cliInstall()): boolean {
    if (!install.managed) return false;
    const dir = platformPluginDir(install, platform);
    if (!dir) return false;
    const name = platformComponentName(dir);
    rmSync(join(install.root, PLATFORMS_DIR, dir), { recursive: true, force: true });
    rmSync(join(install.root, STATE_DIR, 'components', `${name}.json`), { force: true });
    installedNames.get(install.root)?.delete(name);
    console.error(`[CLI] Removed the local build package for platform ${platform}`);
    return true;
}

/** 下载源给这台机器提供的所有组件 */
export async function availableComponents(install: CliInstall = cliInstall()): Promise<string[]> {
    if (!install.managed) return [];
    const index = await loadIndex(install);
    return Object.keys(index.components).filter(name => index.components[name].artifacts[hostKey()] ?? index.components[name].artifacts.any);
}
