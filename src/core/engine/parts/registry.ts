/**
 * 引擎分包的下载源：一个 http(s) 地址、file 地址或本机目录，里面是索引和每个分包的压缩包
 */
import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import { mkdir, readFile, rm } from 'fs/promises';
import { dirname, isAbsolute, join, resolve } from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream } from 'stream/web';
import { fileURLToPath } from 'url';

/** 一个分包在某种机器上的压缩包 */
export interface EngineArtifact {
    /** 相对下载源根目录的路径 */
    file: string;
    sha256: string;
    bytes: number;
    /** 解压后的文件数和总大小 */
    files: number;
    unpackedBytes: number;
}

/** 一个引擎版本的索引。artifacts 的键是 any，或者 <系统>-<CPU 架构> */
export interface EngineIndex {
    schemaVersion: 1;
    engineVersion: string;
    revision: string;
    /** 这个版本是从哪个引擎提交、按哪一份 engine-parts.json 切出来的 */
    builtFrom?: { engineCommit?: string; catalog?: string };
    parts: Record<string, { deps: string[]; artifacts: Record<string, EngineArtifact> }>;
}

/** 下载源根目录的索引：有哪些引擎版本，默认用哪个 */
export interface EngineRegistryIndex {
    schemaVersion: 1;
    default: string;
    engines: Record<string, { revision: string; index: string }>;
}

const isRemote = (location: string) => /^https?:\/\//i.test(location);

function reason(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
}

/** 下载源里一个文件的地址。索引只能指向下载源自己目录下的文件 */
export function registryFile(registry: string, relative: string): string {
    const segments = typeof relative === 'string' ? relative.split(/[\\/]/) : [];
    if (!segments.length || isAbsolute(relative) || /^[a-z][a-z0-9+.-]*:/i.test(relative) || segments.some(segment => !segment || segment === '.' || segment === '..')) {
        throw new Error(`Engine registry ${registry} names a file outside itself: ${relative}`);
    }
    if (isRemote(registry)) return new URL(segments.map(encodeURIComponent).join('/'), registry.endsWith('/') ? registry : `${registry}/`).href;
    return join(/^file:\/\//i.test(registry) ? fileURLToPath(registry) : resolve(registry), ...segments);
}

export async function readRegistryJson<T>(registry: string, relative: string): Promise<T> {
    const location = registryFile(registry, relative);
    try {
        if (!isRemote(location)) return JSON.parse(await readFile(location, 'utf8')) as T;
        const response = await fetch(location, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
        return await response.json() as T;
    } catch (error) {
        throw new Error(`Cannot read ${location} from the engine registry: ${reason(error)}`);
    }
}

/** 下载到一个还不存在的文件，边下边算 SHA-256。大小或摘要对不上就删掉并报错 */
export async function downloadRegistryFile(
    registry: string, relative: string, destination: string,
    expected: { sha256: string; bytes: number }, onProgress?: (received: number) => void,
): Promise<void> {
    const location = registryFile(registry, relative);
    await mkdir(dirname(destination), { recursive: true });
    const hash = createHash('sha256');
    let received = 0;
    try {
        let source: Readable;
        if (isRemote(location)) {
            const response = await fetch(location);
            if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
            source = Readable.fromWeb(response.body as ReadableStream);
        } else {
            source = createReadStream(location);
        }
        const meter = new Transform({
            transform(chunk: Buffer, _encoding, done) {
                hash.update(chunk);
                received += chunk.length;
                onProgress?.(received);
                done(null, chunk);
            },
        });
        await pipeline(source, meter, createWriteStream(destination, { flags: 'wx' }));
        const sha256 = hash.digest('hex');
        if (received !== expected.bytes || sha256 !== expected.sha256) {
            throw new Error(`expected ${expected.bytes} bytes with SHA-256 ${expected.sha256}, received ${received} bytes with SHA-256 ${sha256}`);
        }
    } catch (error) {
        await rm(destination, { force: true });
        throw new Error(`Cannot download ${location}: ${reason(error)}`);
    }
}

/** 一个引擎版本的索引。下载源里没有这个版本时列出有哪些 */
export async function readEngineIndex(registry: string, version: string, root?: EngineRegistryIndex): Promise<EngineIndex> {
    root ??= await readRegistryIndex(registry);
    const entry = Object.hasOwn(root.engines, version) ? root.engines[version] : undefined;
    if (!entry) throw new Error(`Engine registry ${registry} has no engine ${version}. Available: ${Object.keys(root.engines).join(', ') || 'none'}`);
    const index = await readRegistryJson<EngineIndex>(registry, entry.index);
    if (index?.schemaVersion !== 1 || index.engineVersion !== version || typeof index.revision !== 'string' || !index.parts || typeof index.parts !== 'object') {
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
