/**
 * 引擎按分包下载：用到哪个分包，才把它装进引擎目录。
 *
 * 分包怎么切写在 engine-parts.json 里。装好之后引擎目录的结构和完整引擎一样，读引擎文件的代码不用改。
 * 只有由这里装出来的引擎目录才会被补装；其它引擎目录（源码目录、整包 Engine SDK）当作完整的，不下载也不检查。
 */
import type { EngineSdkConfiguration } from '../../project/@types/public';
import { existsSync } from 'fs';
import { lstat, readdir, rm, rmdir } from 'fs/promises';
import { join } from 'path';
import { getEngineSelection, GlobalPaths } from '../../../global';
import { cliInstall } from '../../../entry/components';
import { installArchive, megabytes, queued, writeJson } from '../../../entry/store';
import { downloadRegistryFile, readEngineIndex, readRegistryIndex, readRegistryJson, registryFile, type EngineArtifact, type EngineRegistryIndex } from './registry';

export interface EnginePartsCatalog {
    base: string[];
    parts: Record<string, { deps: string[]; paths: string[]; host?: boolean; extensions?: string[] }>;
    platforms: Record<string, string[]>;
    defaultPlatform: string[];
}

/** 由分包装出来的引擎目录里记的：它是哪个引擎、从哪里下的 */
export interface ManagedEngine {
    schemaVersion: 1;
    engineVersion: string;
    revision?: string;
    standalone?: true;
    registry?: string;
    /** 装进来的压缩包是按哪一份 engine-parts.json 切的 */
    catalog?: string;
}

export interface InstalledEnginePart {
    schemaVersion: 1;
    name: string;
    artifact: string;
    sha256: string;
    bytes: number;
    files: number;
    unpackedBytes: number;
    installedAt: string;
}

const shared = require('../../../../workflow/engine-parts') as {
    STATE_DIR: string;
    readEngineParts(root: string): EnginePartsCatalog;
    catalogDigest(catalog: EnginePartsCatalog): string;
    partOf(catalog: EnginePartsCatalog, relative: string): string | undefined;
    resolvePartOrder(catalog: EnginePartsCatalog, names: readonly string[]): string[];
    platformParts(catalog: EnginePartsCatalog, platform: string): string[];
    artifactKey(catalog: EnginePartsCatalog, name: string): string;
    readManagedEngine(enginePath: string): ManagedEngine | undefined;
    readInstalledPart(enginePath: string, name: string): InstalledEnginePart | undefined;
    partIsInstalled(catalog: EnginePartsCatalog, enginePath: string, name: string): boolean;
    missingParts(catalog: EnginePartsCatalog, enginePath: string, names: readonly string[]): string[];
    normalizeRegistry(value: string, base?: string): string;
    engineRegistry(root: string, env?: NodeJS.ProcessEnv): string | undefined;
    withDirectoryLock<T>(lock: string, action: () => Promise<T>, options?: {
        timeoutMs?: number; graceMs?: number; pollMs?: number;
        onWait?(owner?: LockOwner): void;
        timeoutMessage?(owner?: LockOwner): string;
    }): Promise<T>;
    lockRecoveryHint(owner?: LockOwner): string;
};
/** 占着锁的进程，以及记着它的那个文件 */
interface LockOwner { pid: number; host: string; file: string }
const { locateEngine, isCustomPath } = require('../../../../workflow/engine-path') as {
    isCustomPath(directory: string): boolean;
    locateEngine(root: string, options: EngineRequest): { path: string; version?: string; type?: EngineSdkConfiguration['type'] }
        & ({ configured: true } | { configured: false; store: string });
};
const { readPolicy, matchEngineVersion, describePolicy } = require('../../../../workflow/engine-compatibility');

export interface EngineRequest {
    explicitPath?: string;
    projectRoot?: string;
    projectConfig?: EngineSdkConfiguration;
}

export interface EnsureEnginePartsOptions {
    /** 引擎目录，默认是当前选中的引擎 */
    enginePath?: string;
    /** 下载源没有给这台机器提供的分包跳过不装，连同依赖它的分包；默认是报错 */
    ifAvailable?: boolean;
}

let catalog: EnginePartsCatalog | undefined;
export function enginePartsCatalog(): EnginePartsCatalog {
    return catalog ??= shared.readEngineParts(GlobalPaths.workspace);
}

/**
 * 哪个文件属于哪个分包、分包之间谁依赖谁，这里一律按这个 CLI 自己的 engine-parts.json 算。
 * 压缩包如果是按另一份切的，分包记成装好了，它该有的文件却可能在别的压缩包里。所以切法对不上就不装、不用，而不是装出一个缺文件的引擎。
 */
function requireSameCut(cut: string | undefined, where: string, remedy: string): void {
    if (cut && cut !== shared.catalogDigest(enginePartsCatalog())) {
        throw new Error(`${where} was cut into parts by another engine-parts.json than the one this CLI has, so its parts do not hold the files this CLI expects of them. ${remedy}`);
    }
}

/** 下载源里这个引擎版本的索引。它的分包必须是按这个 CLI 的 engine-parts.json 切的 */
async function readIndex(registry: string, version: string, root?: EngineRegistryIndex) {
    const index = await readEngineIndex(registry, version, root);
    requireSameCut(index.builtFrom?.catalog, `Engine ${version} in ${registry}`, 'Use the cocos-cli version the registry was published with, or publish the engine again with this one.');
    return index;
}

/** 分包装出来的引擎目录的记录；不是这样的目录返回 undefined。装它的那个 CLI 切法和这个 CLI 不一样就报错 */
function managedEngine(enginePath: string): ManagedEngine | undefined {
    const managed = shared.readManagedEngine(enginePath);
    requireSameCut(managed?.catalog, `The engine in ${enginePath}`, `Delete ${enginePath} to install the engine again with this CLI, or use the cocos-cli version that installed it.`);
    return managed;
}

function currentEnginePath(enginePath?: string): string {
    return enginePath ?? getEngineSelection()?.path ?? GlobalPaths.enginePath;
}

/** 装这份 CLI 时入口带的默认引擎下载源 */
function entryRegistry(): string | undefined {
    const fallback = cliInstall().engineRegistry;
    return fallback ? shared.normalizeRegistry(fallback) : undefined;
}

/** 还没有引擎时从哪里装：环境变量和本机配置里写的优先，没写就用入口带的默认地址 */
function configuredRegistry(): string | undefined {
    return shared.engineRegistry(GlobalPaths.workspace) ?? entryRegistry();
}

/**
 * 给一个已经装了一部分的引擎补分包时从哪里下载：环境变量和本机配置里写的优先，其次是装它时记在 engine.json 里的地址，
 * 最后才是入口带的默认地址。从镜像装的引擎，之后不带环境变量也接着从那个镜像补，不去问另一个下载源。
 */
function registryOf(managed: { registry?: string } | undefined): string | undefined {
    return shared.engineRegistry(GlobalPaths.workspace) ?? managed?.registry ?? entryRegistry();
}

// PinK can register a directory while the installer is waiting for a lock or a download.
function assertOfficialInstallTarget(directory: string): void {
    if (isCustomPath(directory)) {
        throw Object.assign(new Error(`Cannot install official engine into a registered custom directory: ${directory}`),
            { code: 'ENGINE_TYPE_MISMATCH', path: directory });
    }
}

/** 同一个引擎目录一次只让一个进程装分包。占着锁的进程已经不在了就接手 */
function withEngineLock<T>(enginePath: string, action: () => Promise<T>): Promise<T> {
    return shared.withDirectoryLock(join(enginePath, shared.STATE_DIR, 'lock'), action, {
        timeoutMs: Number(process.env.COCOS_ENGINE_LOCK_TIMEOUT_MS || 60 * 60 * 1000),
        graceMs: Number(process.env.COCOS_ENGINE_LOCK_GRACE_MS || 10_000),
        // 等待的提示写到 stderr，stdout 留给 --json
        onWait: owner => console.error(`[Engine] Waiting for another process${owner ? ` (pid ${owner.pid})` : ''} to finish installing engine parts into ${enginePath}`),
        timeoutMessage: owner => `Timed out waiting for another process${owner ? ` (pid ${owner.pid})` : ''} to finish installing engine parts into ${enginePath}.${shared.lockRecoveryHint(owner)}`,
    });
}

/**
 * 删掉引擎目录里属于这个分包的文件。重装一个分包（换了机器架构、上次装到一半）时，
 * 上一份里有、这一份里没有的文件不能留下：留下的 node_modules 包照样会被 Node 找到。
 * 哪些文件属于这个分包按 engine-parts.json 判断，同一个目录下属于别的分包的文件不动。
 */
async function removePartFiles(enginePath: string, name: string): Promise<void> {
    const parts = enginePartsCatalog();
    const clear = async (relative: string, directory: boolean): Promise<void> => {
        const absolute = join(enginePath, ...relative.split('/'));
        if (!directory) {
            if (shared.partOf(parts, relative) === name) await rm(absolute, { force: true });
            return;
        }
        for (const entry of await readdir(absolute, { withFileTypes: true })) await clear(`${relative}/${entry.name}`, entry.isDirectory());
        // 只有空目录删得掉：里面还有别的分包的文件就留着
        await rmdir(absolute).catch(() => undefined);
    };
    for (const prefix of parts.parts[name].paths) {
        const relative = prefix.split(/[\\/]/).join('/');
        const stat = await lstat(join(enginePath, ...relative.split('/'))).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
        if (stat) await clear(relative, stat.isDirectory());
    }
}

async function installPart(enginePath: string, name: string, key: string, artifact: EngineArtifact, registry: string, obsolete: Set<string>): Promise<void> {
    const stateDir = join(enginePath, shared.STATE_DIR);
    console.log(`[Engine] Downloading part ${name} (${megabytes(artifact.bytes)}) from ${registry}`);
    await installArchive({
        client: { registryFile, readRegistryJson, downloadRegistryFile }, registry, artifact,
        target: enginePath, temporary: join(stateDir, 'tmp'), label: `Engine part ${name}`,
        onProgress: percent => console.log(`[Engine] Downloading part ${name}: ${percent}%`),
        // 先去掉旧记录：解压中途失败时，不能留着一份说“已装好”的记录
        beforeExtract: async () => {
            assertOfficialInstallTarget(enginePath);
            // Wait for a verified download before invalidating parts from the previous host.
            obsolete.add(name);
            for (const part of obsolete) {
                await rm(join(stateDir, 'parts', `${part}.json`), { force: true });
                await removePartFiles(enginePath, part);
            }
            obsolete.clear();
        },
    });
    const state: InstalledEnginePart = {
        schemaVersion: 1, name, artifact: key, sha256: artifact.sha256, bytes: artifact.bytes,
        files: artifact.files, unpackedBytes: artifact.unpackedBytes, installedAt: new Date().toISOString(),
    };
    await writeJson(join(stateDir, 'parts', `${name}.json`), state);
    console.log(`[Engine] Installed part ${name} (${artifact.files} files, ${megabytes(artifact.unpackedBytes)})`);
}

/** Caller already holds withEngineLock for enginePath. */
async function installMissingPartsLocked(
    enginePath: string,
    names: readonly string[],
    options: EnsureEnginePartsOptions,
    index: Awaited<ReturnType<typeof readIndex>>,
    registry: string,
): Promise<string[]> {
    const parts = enginePartsCatalog();
    const installed: string[] = [];
    const skipped = new Set<string>();
    const obsolete = new Set<string>();
    // A standalone ZIP has no revision. Check the archives already installed before mixing in more parts.
    if (index.standalone) {
        for (const name of Object.keys(parts.parts)) {
            const local = shared.readInstalledPart(enginePath, name);
            if (!local) continue;
            if (parts.parts[name].host && local.artifact !== shared.artifactKey(parts, name)) {
                // Switching back must not revive a simulator built against a different source ZIP.
                obsolete.add(name);
                continue;
            }
            if (index.parts[name]?.artifacts?.[local.artifact]?.sha256 !== local.sha256) {
                throw new Error(`Installed engine part ${name} differs from ${registry}. Install this ZIP into a fresh engine directory.`);
            }
        }
    }
    for (const name of shared.missingParts(parts, enginePath, names)) {
        const key = shared.artifactKey(parts, name);
        const artifact = index.parts[name]?.artifacts?.[key];
        if (!artifact || parts.parts[name].deps.some(dep => skipped.has(dep))) {
            if (options.ifAvailable) { skipped.add(name); continue; }
            throw new Error(`Engine registry ${registry} has no part ${name}${key === 'any' ? '' : ` for ${key}`} of engine ${shared.readManagedEngine(enginePath)!.engineVersion}`);
        }
        const previous = shared.readInstalledPart(enginePath, name);
        if (previous && previous.artifact !== key) {
            console.log(`[Engine] Part ${name} in ${enginePath} was installed for ${previous.artifact}; installing it again for ${key}`);
        }
        await installPart(enginePath, name, key, artifact, registry, obsolete);
        installed.push(name);
    }
    return installed;
}

/**
 * 保证引擎目录里有这些分包和它们依赖的分包，缺的从下载源装上。返回这次新装的分包。
 * 已经齐了就不访问下载源。不是由分包装出来的引擎目录直接返回。
 */
export async function ensureEngineParts(names: readonly string[], options: EnsureEnginePartsOptions = {}): Promise<string[]> {
    const enginePath = currentEnginePath(options.enginePath);
    const parts = enginePartsCatalog();
    // 分包齐不齐是按这个 CLI 的切法问的，先确认目录里装的也是这个切法
    if (!managedEngine(enginePath) || !shared.missingParts(parts, enginePath, names).length) return [];
    assertOfficialInstallTarget(enginePath);
    return queued(enginePath, async () => {
        const missing = shared.missingParts(parts, enginePath, names);
        if (!missing.length) return [];
        const managed = managedEngine(enginePath)!;
        const registry = registryOf(managed);
        if (!registry) {
            throw new Error(`Engine ${managed.engineVersion} at ${enginePath} does not have the parts ${missing.join(', ')} yet, and no engine registry is configured to download them from. Set COCOS_ENGINE_REGISTRY, or engineRegistry in config.local.json.`);
        }
        const index = await readIndex(registry, managed.engineVersion);
        if (index.revision !== managed.revision) {
            throw new Error(`Engine ${managed.engineVersion} at ${enginePath} was installed from revision ${managed.revision}, but ${registry} now publishes ${index.revision}. Parts of different revisions cannot be mixed; delete ${enginePath} to install the engine again.`);
        }
        return withEngineLock(enginePath, () => installMissingPartsLocked(enginePath, names, options, index, registry));
    });
}

/** 这个分包是不是下载装好的，并且装的是这台机器用的那一份。不是由分包装出来的引擎目录一律返回 false */
export function hasInstalledEnginePart(name: string, enginePath?: string): boolean {
    const directory = currentEnginePath(enginePath);
    return !!shared.readManagedEngine(directory) && shared.partIsInstalled(enginePartsCatalog(), directory, name);
}

/** 构建这个目标平台要读的引擎分包 */
export function enginePartsForPlatform(platform: string): string[] {
    return shared.platformParts(enginePartsCatalog(), platform);
}

/** 构建、生成、运行这个目标平台之前调用 */
export function ensureEnginePlatform(platform: string, options?: EnsureEnginePartsOptions): Promise<string[]> {
    return ensureEngineParts(enginePartsForPlatform(platform), options);
}

/**
 * 目录里还没有引擎、可以开始第一次安装：空的或不存在，或者只有上一次没装完留下的状态目录
 * （已经建了 .engine-parts，但没写下 engine.json）。其它情况，包括已经写好 engine.json 的，都当作别人的目录。
 * 状态目录是安装器自己的，里面不管留着什么（锁、下载到一半的文件、写到一半的记录）都不算目录里的内容：
 * 这里不逐个认名字，安装器以后多写一种文件，也不会让没装完的目录再也装不下去。
 */
async function isReadyForFirstInstall(directory: string): Promise<boolean> {
    const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
    if (!entries.length) return true;
    return entries.length === 1 && entries[0] === shared.STATE_DIR && !shared.readManagedEngine(directory);
}

/** 在一个空目录里开始装某个版本的引擎，记下来源后再装基础分包 */
export async function installEngine(target: string, version: string, registry: string, root?: EngineRegistryIndex): Promise<void> {
    assertOfficialInstallTarget(target);
    // engine.json 里记的下载源要在别的工作目录下也指向同一处
    registry = shared.normalizeRegistry(registry);
    const policy = readPolicy(GlobalPaths.workspace);
    if (!matchEngineVersion(version, policy).supported) {
        throw new Error(`Engine ${version} from ${registry} is not supported by this CLI. Supported: ${describePolicy(policy)}`);
    }
    const index = await readIndex(registry, version, root);
    await queued(target, async () => withEngineLock(target, async () => {
        const managed = managedEngine(target);
        if (managed) {
            if (managed.engineVersion !== version || managed.revision !== index.revision) {
                throw new Error(`${target} already holds engine ${managed.engineVersion} (${managed.revision}); ${registry} publishes ${version} (${index.revision}). Delete ${target} to install the engine again.`);
            }
        } else {
            if (!await isReadyForFirstInstall(target)) {
                throw new Error(`Cannot install engine ${version} into ${target}: the directory is not empty and was not created by cocos-cli`);
            }
            const state: ManagedEngine = { schemaVersion: 1, engineVersion: version, registry, catalog: index.builtFrom?.catalog,
                ...(index.standalone ? { standalone: true } : { revision: index.revision }) };
            assertOfficialInstallTarget(target);
            await writeJson(join(target, shared.STATE_DIR, 'engine.json'), state);
        }
        await installMissingPartsLocked(target, enginePartsCatalog().base, {}, index, registry);
    }));
}

/**
 * 选引擎之前调用：要用的引擎目录里还没有引擎、又配置了下载源时，先把基础分包装好。
 * 没有人指定引擎目录时装到本机的引擎存放目录，按版本分开；指定了一个空目录就装在那个目录里。
 */
export async function prepareEngine(request: EngineRequest = {}): Promise<void> {
    const root = GlobalPaths.workspace;
    const located = locateEngine(root, request);
    // 自定义目录由用户维护，不能用同版本的官方分包填充。
    if (located.type === 'custom') return;
    // 目录已经归安装器管：等正在装的那个进程装完，没装完的基础分包接着装
    const joinInstall = async (): Promise<boolean> => {
        const managed = shared.readManagedEngine(located.path);
        if (!managed) return false;
        if (located.version && managed.engineVersion !== located.version) {
            throw Object.assign(new Error(`engineSdk.selection.version requires ${located.version}; actual ${managed.engineVersion} at ${located.path}`),
                { code: 'ENGINE_VERSION_MISMATCH', path: located.path });
        }
        await ensureEngineParts(enginePartsCatalog().base, { enginePath: located.path });
        return true;
    };
    if (await joinInstall()) return;
    // 下面每一处“这个目录不归我们装”的判断，看的都是另一个进程可能正在装的目录，看的时候没有拿锁。
    // 安装器先写 engine.json，再往目录里放引擎的文件。所以判断完再读一次 engine.json：
    // 刚才看到的东西如果是安装器放的，这时一定读得到，就去等它装完，而不是把装到一半的目录当成完整的引擎。
    if (existsSync(join(located.path, 'package.json'))) {
        await joinInstall();
        return;
    }
    const registry = configuredRegistry();
    if (!registry) return; // 没有下载源：交给选引擎那一步报“引擎不存在”
    if (located.configured && !await isReadyForFirstInstall(located.path)) {
        await joinInstall();
        return;
    }
    const index = await readRegistryIndex(registry);
    const version = located.version ?? index.default;
    const target = located.configured ? located.path : join(located.store, version);
    await installEngine(target, version, registry, index);
}

export interface EnginePartsReport {
    enginePath: string;
    /** false：不是由分包装出来的引擎目录，当作完整的 */
    managed: boolean;
    engineVersion?: string;
    revision?: string;
    registry?: string;
    /** installed 为 null：引擎目录不是分包装出来的，没有逐个分包的记录 */
    parts: Array<{ name: string; deps: string[]; installed: boolean | null; files?: number; unpackedBytes?: number; installedAt?: string }>;
}

/** 引擎目录里每个分包装没装。只读本机，不访问下载源 */
export function describeEngineParts(enginePath?: string): EnginePartsReport {
    const directory = currentEnginePath(enginePath);
    const managed = shared.readManagedEngine(directory);
    const parts = enginePartsCatalog();
    return {
        enginePath: directory, managed: !!managed,
        engineVersion: managed?.engineVersion, revision: managed?.revision,
        registry: registryOf(managed),
        parts: Object.keys(parts.parts).map(name => {
            // 记录是别的机器那一份的分包算没装
            const state = managed && shared.partIsInstalled(parts, directory, name) ? shared.readInstalledPart(directory, name) : undefined;
            return { name, deps: parts.parts[name].deps, installed: managed ? !!state : null, files: state?.files, unpackedBytes: state?.unpackedBytes, installedAt: state?.installedAt };
        }),
    };
}
