/**
 * 下载源的读取和下载：一个 http(s) 地址、file 地址或本机目录，里面是索引和压缩包。
 * 引擎分包和 CLI 组件用的是同一套，只是报错里的名字不同。
 */
import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import { mkdir, readFile, rm } from 'fs/promises';
import { dirname, isAbsolute, join, resolve } from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream } from 'stream/web';
import { fileURLToPath } from 'url';

/** 下载源里的一个压缩包 */
export interface RegistryArtifact {
    /** 相对下载源根目录的路径 */
    file: string;
    sha256: string;
    bytes: number;
    /**
     * 压缩包里的内容的摘要，形如 sha256:<64 位十六进制>。同样的内容每次打出来的压缩包字节不同、sha256 也不同，
     * 这个摘要相同就说明解压出来的东西相同，本机缓存的压缩包可以直接用。引擎分包和旧的下载源没有
     */
    digest?: string;
    /** 解压后的文件数和总大小 */
    files: number;
    unpackedBytes: number;
}

export interface RegistryClient {
    /** 下载源里一个文件的地址。索引只能指向下载源自己目录下的文件 */
    registryFile(registry: string, relative: string): string;
    readRegistryJson<T>(registry: string, relative: string): Promise<T>;
    /** 下载到一个还不存在的文件，边下边算 SHA-256。大小或摘要对不上就删掉并报错 */
    downloadRegistryFile(
        registry: string, relative: string, destination: string,
        expected: { sha256: string; bytes: number }, onProgress?: (received: number) => void,
    ): Promise<void>;
}

const isRemote = (location: string) => /^https?:\/\//i.test(location);

function reason(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
}

/** kind 只用在报错里：engine 是引擎分包的下载源，CLI 是组件的下载源 */
export function registryClient(kind: 'engine' | 'CLI'): RegistryClient {
    const title = `${kind[0].toUpperCase()}${kind.slice(1)} registry`;

    function registryFile(registry: string, relative: string): string {
        const segments = typeof relative === 'string' ? relative.split(/[\\/]/) : [];
        if (!segments.length || isAbsolute(relative) || /^[a-z][a-z0-9+.-]*:/i.test(relative) || segments.some(segment => !segment || segment === '.' || segment === '..')) {
            throw new Error(`${title} ${registry} names a file outside itself: ${relative}`);
        }
        if (isRemote(registry)) return new URL(segments.map(encodeURIComponent).join('/'), registry.endsWith('/') ? registry : `${registry}/`).href;
        return join(/^file:\/\//i.test(registry) ? fileURLToPath(registry) : resolve(registry), ...segments);
    }

    async function readRegistryJson<T>(registry: string, relative: string): Promise<T> {
        const location = registryFile(registry, relative);
        try {
            if (!isRemote(location)) return JSON.parse(await readFile(location, 'utf8')) as T;
            const response = await fetch(location, { signal: AbortSignal.timeout(30_000) });
            if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
            return await response.json() as T;
        } catch (error) {
            throw new Error(`Cannot read ${location} from the ${kind} registry: ${reason(error)}`);
        }
    }

    async function downloadRegistryFile(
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

    return { registryFile, readRegistryJson, downloadRegistryFile };
}
