/**
 * 把下载源里的压缩包装进一个本机目录时共用的几件事：跨进程的锁、进程内排队、下载并解压一个压缩包。
 * 引擎分包和 CLI 组件都用这里的实现。
 */
import { randomUUID } from 'crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { hostname } from 'os';
import { join } from 'path';
import type { RegistryArtifact, RegistryClient } from './registry';

export const megabytes = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** 先写到临时文件再改名，读的一方不会读到写了一半的内容 */
export async function writeJson(file: string, value: unknown): Promise<void> {
    await mkdir(join(file, '..'), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
    await rename(temporary, file);
}

function isAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export interface DirectoryLockOptions {
    /** 最多等多久，毫秒 */
    timeoutMs: number;
    /** 第一次发现别的进程占着锁时打印的一行 */
    waiting: string;
    /** 等到超时的报错。owner 是占着锁的进程，例如 " (pid 123)"，读不到时是空串 */
    timedOut(owner: string): string;
}

/** 一个目录一次只让一个进程往里装东西。占着锁的进程已经不在了就接手 */
export async function withDirectoryLock<T>(lock: string, options: DirectoryLockOptions, action: () => Promise<T>): Promise<T> {
    const ownerFile = join(lock, 'owner.json');
    const deadline = Date.now() + options.timeoutMs;
    let announced = false;
    let unreadableSince: number | undefined;
    await mkdir(join(lock, '..'), { recursive: true });
    for (;;) {
        try { await mkdir(lock); break; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        const owner = await readFile(ownerFile, 'utf8').then(text => JSON.parse(text) as { pid: number; host: string }, () => undefined);
        // 刚建好锁、还没写下占用者的那一瞬间读不到；连续 10 秒都读不到，就是建完锁进程就没了
        if (owner) unreadableSince = undefined; else unreadableSince ??= Date.now();
        const abandoned = owner ? owner.host === hostname() && !isAlive(owner.pid) : Date.now() - unreadableSince! > 10_000;
        if (abandoned) { await rm(lock, { recursive: true, force: true }); continue; }
        if (Date.now() > deadline) throw new Error(options.timedOut(owner ? ` (pid ${owner.pid})` : ''));
        // Keep wait noise off stdout so commands like `doctor --json` stay parseable.
        if (!announced) { console.error(options.waiting); announced = true; }
        await sleep(250);
    }
    try {
        await writeFile(ownerFile, JSON.stringify({ pid: process.pid, host: hostname(), since: Date.now() }));
        return await action();
    } finally {
        await rm(lock, { recursive: true, force: true });
    }
}

const queues = new Map<string, Promise<unknown>>();
/** 同一个进程里对同一个目录的安装排队做 */
export function queued<T>(directory: string, action: () => Promise<T>): Promise<T> {
    const task = (queues.get(directory) ?? Promise.resolve()).catch(() => undefined).then(action);
    queues.set(directory, task);
    void task.catch(() => undefined).then(() => { if (queues.get(directory) === task) queues.delete(directory); });
    return task;
}

export interface InstallArchiveOptions {
    client: RegistryClient;
    registry: string;
    artifact: RegistryArtifact;
    /** 解压到哪个目录 */
    target: string;
    /** 下载的压缩包临时放在哪个目录，装完删掉 */
    temporary: string;
    /** 报错和进度里怎么称呼它，例如 "Engine part html5" */
    label: string;
    onProgress?(percent: number): void;
}

/**
 * 下载一个压缩包，校验后解压进目标目录。
 * 压缩包里只能有普通文件：链接之类的条目一律不解，并且算安装失败；解出的文件数要和索引里写的一致。
 */
export async function installArchive(options: InstallArchiveOptions): Promise<void> {
    const { artifact, label } = options;
    const archive = join(options.temporary, `${randomUUID()}.tgz`);
    let reported = Date.now();
    try {
        await options.client.downloadRegistryFile(options.registry, artifact.file, archive, artifact, received => {
            if (Date.now() - reported < 5000) return;
            reported = Date.now();
            options.onProgress?.(Math.floor(received / artifact.bytes * 100));
        });
        const tar = await import('tar');
        let files = 0;
        const rejected: string[] = [];
        await mkdir(options.target, { recursive: true });
        await tar.extract({
            file: archive, cwd: options.target, strict: true,
            filter: (path, entry) => {
                const type = (entry as { type?: string }).type;
                if (type === 'File') { files++; return true; }
                if (type === 'Directory') return true;
                rejected.push(`${path} (${type})`);
                return false;
            },
        });
        if (rejected.length) throw new Error(`${label} contains entries that are not plain files: ${rejected.slice(0, 5).join(', ')}`);
        if (files !== artifact.files) throw new Error(`${label} unpacked ${files} files; its index entry lists ${artifact.files}`);
    } finally {
        await rm(archive, { force: true });
    }
}
