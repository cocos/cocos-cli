/**
 * 能力包的目录和加载入口。
 *
 * packs.json 写明每个包由哪些源码组成、依赖哪些包、入口模块在哪。
 * 包之间只能按依赖方向直接 import；反方向、以及调用方不要求对方一定存在的引用，
 * 都要经过这里按包名加载，这样包不在本机时有一个统一的地方去处理：
 * 按组件下载的 CLI（见 src/entry/components.ts）里，importPackModule 会先把包所在的组件装上。
 */
import { join } from 'path';
import catalog from './packs.json';
import { describeMissingPack, ensurePack, isPackInstalled as isPackOnDisk } from '../../entry/components';
import { lookupStandalonePackModule } from '../base/standalone-bundle-runtime';
import { isStandaloneBundleModeEnabled } from '../base/standalone-script-path';

/** 工程后台启动一个包时交给它的信息 */
export interface PackStartContext {
    projectPath: string;
    /** 调用方给这个包的启动参数，内容由各个包自己约定 */
    options: Record<string, unknown>;
}

/** 包的入口模块（packs.json 里的 entry）默认导出的内容 */
export interface PackEntry {
    /** 工程后台启动这个包。它依赖的包此时已经启动 */
    start?(context: PackStartContext): Promise<void>;
    /** 工程后台关闭这个包，顺序与启动相反。start 中途失败、或者从未 start 过也可能被调用 */
    stop?(): Promise<void>;
}

interface PackManifest {
    /** 直接依赖的包 */
    deps: string[];
    /** 属于这个包的源码，相对仓库根目录 */
    paths: string[];
    /** 入口模块，相对 src（发布后是 dist）目录，不带扩展名 */
    entry?: string;
    /** 这个包提供的命令行命令，每项是一个默认导出命令类的模块，路径写法同 entry */
    commands?: string[];
    /** 这个包给 MCP 服务提供的资源和工具钩子，每项是一个默认导出 McpContribution 类的模块 */
    mcp?: string[];
    /** 这个包运行时要读的引擎分包，名字见 engine-parts.json。构建各目标平台要的分包不写在这里，在 engine-parts.json 的 platforms 里 */
    engine?: string[];
}

const packs: Record<string, PackManifest> = catalog.packs;

function manifest(name: string): PackManifest {
    const pack = packs[name];
    if (!pack) {
        throw new Error(`Unknown pack "${name}"`);
    }
    return pack;
}

/**
 * 包的安装目录，对应源码里的 src、发布后的 dist。
 * 所有包都在同一个目录里：完整的 CLI 自带全部，按组件下载的 CLI 把组件都解压到这一个目录。
 */
function packRoot(name: string): string {
    manifest(name);
    return join(__dirname, '../..');
}

/** 目录里所有包的名字，被依赖的排在前面 */
export function packNames(): string[] {
    return resolvePackOrder(Object.keys(packs));
}

/** 把要用的包连同它们依赖的包排成启动顺序：被依赖的在前，其余保持传入的先后 */
export function resolvePackOrder(names: readonly string[]): string[] {
    const order: string[] = [];
    const visit = (name: string) => {
        if (order.includes(name)) {
            return;
        }
        manifest(name).deps.forEach(visit);
        order.push(name);
    };
    names.forEach(visit);
    return order;
}

/** 这些包连同它们依赖的包运行时要读的引擎分包，去重，顺序同启动顺序 */
export function packEngineParts(names: readonly string[]): string[] {
    return [...new Set(resolvePackOrder(names).flatMap(name => packs[name].engine ?? []))];
}

/** 这个包的代码在不在本机。完整的 CLI 里都在；按组件下载的 CLI 里，要它所在的组件装过才在 */
export function isPackInstalled(name: string): boolean {
    manifest(name);
    return isPackOnDisk(name);
}

/**
 * 加载本机已有的各个包在 packs.json 里声明的某一类模块，返回每个模块的默认导出和它属于哪个包。
 * 不在本机的包跳过，不为了列举去下载。
 */
export function loadPackContributions<T>(kind: 'commands' | 'mcp'): Array<{ pack: string; contribution: T }> {
    return packNames().filter(isPackInstalled).flatMap(pack =>
        (packs[pack][kind] ?? []).map(module => ({ pack, contribution: requirePackModule<{ default: T }>(pack, module).default })));
}

/** 加载包的入口。包没有入口时返回 undefined。包不在本机时会先把它所在的组件装上 */
export async function loadPack(name: string): Promise<PackEntry | undefined> {
    const { entry } = manifest(name);
    if (!entry) {
        return undefined;
    }
    return (await importPackModule<{ default: PackEntry }>(name, entry)).default;
}

/**
 * 按包名加载包里的一个模块。modulePath 相对 src（发布后是 dist）目录，不带扩展名。
 * 类型参数写成 typeof import('…')，指向同一个模块。
 * 包不在本机时先把它所在的组件装上。
 */
export async function importPackModule<T>(pack: string, modulePath: string): Promise<T> {
    manifest(pack);
    await ensurePack(pack);
    return requirePackModule<T>(pack, modulePath);
}

/** importPackModule 的同步版本，只在调用方必须同步拿到模块时用。它不能等下载，包不在本机时报错 */
export function requirePackModule<T>(pack: string, modulePath: string): T {
    if (!isPackInstalled(pack)) throw new Error(describeMissingPack(pack));
    if (isStandaloneBundleModeEnabled()) {
        const hit = lookupStandalonePackModule<T>(pack, modulePath);
        if (hit.found) {
            return hit.value as T;
        }
        console.warn(`[standalone-bundle] pack module ${pack}:${modulePath} not found in bundle registry, fallback to disk require`);
    }
    return require(join(packRoot(pack), modulePath));
}
