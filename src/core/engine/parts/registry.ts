/**
 * 引擎分包的下载源：一个 http(s) 地址、file 地址或本机目录，里面是索引和每个分包的压缩包
 */
import { registryClient, type RegistryArtifact } from '../../../entry/registry';

/** 一个分包在某种机器上的压缩包 */
export type EngineArtifact = RegistryArtifact;

/** 一个引擎版本的索引。artifacts 的键是 any，或者 <系统>-<CPU 架构> */
export interface EngineIndex {
    schemaVersion: 1;
    engineVersion: string;
    revision?: string;
    standalone?: true;
    /** 这个版本是从哪个引擎提交、按哪一份 engine-parts.json 切出来的 */
    builtFrom?: { engineCommit?: string; catalog?: string };
    parts: Record<string, { deps: string[]; artifacts: Record<string, EngineArtifact> }>;
}

/** 下载源根目录的索引：有哪些引擎版本，默认用哪个 */
export interface EngineRegistryIndex {
    schemaVersion: 1;
    default: string;
    engines: Record<string, { revision?: string; standalone?: true; index: string }>;
}

/** 下载和读索引的实现在 entry 里，CLI 组件用的是同一套 */
export const { registryFile, readRegistryJson, downloadRegistryFile } = registryClient('engine');

/** 一个引擎版本的索引。下载源里没有这个版本时列出有哪些 */
export async function readEngineIndex(registry: string, version: string, root?: EngineRegistryIndex): Promise<EngineIndex> {
    root ??= await readRegistryIndex(registry);
    const entry = Object.hasOwn(root.engines, version) ? root.engines[version] : undefined;
    if (!entry) throw new Error(`Engine registry ${registry} has no engine ${version}. Available: ${Object.keys(root.engines).join(', ') || 'none'}`);
    const index = await readRegistryJson<EngineIndex>(registry, entry.index);
    const validIdentity = entry.standalone === true
        ? index?.standalone === true && entry.revision === undefined && index.revision === undefined
        : index?.standalone === undefined && typeof index?.revision === 'string' && !!index.revision;
    if (index?.schemaVersion !== 1 || index.engineVersion !== version || !validIdentity || !index.parts || typeof index.parts !== 'object') {
        throw new Error(`Engine registry ${registry} has an invalid index for engine ${version}: ${entry.index}`);
    }
    return index;
}

export async function readRegistryIndex(registry: string): Promise<EngineRegistryIndex> {
    const root = await readRegistryJson<EngineRegistryIndex>(registry, 'index.json');
    if (root?.schemaVersion !== 1 || typeof root.default !== 'string' || !root.engines || typeof root.engines !== 'object') {
        throw new Error(`Engine registry ${registry} has an invalid index.json`);
    }
    return root;
}
