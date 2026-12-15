/**
 * 把下载源里的压缩包装进一个本机目录时共用的几件事：跨进程的锁、进程内排队、下载并解压一个压缩包。
 * 引擎分包和 CLI 组件都用这里的实现。
 */
import { randomUUID } from 'crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { hostname } from 'os';
import { basename, join } from 'path';
import type { RegistryArtifact, RegistryClient } from './registry';

export const megabytes = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 先写到临时文件再改名，读的一方不会读到写了一半的内容。
 * 临时目录用唯一的 `.write-<uuid>/`，写完删掉：既不会在组件目录留下常驻 `tmp`，
 * 也不会在 `.engine-parts` 旁留下 `engine.json.<uuid>.tmp` 挡住首次安装恢复。
 */
export async function writeJson(file: string, value: unknown): Promise<void> {
    const parent = join(file, '..');
    await mkdir(parent, { recursive: true });
    const staging = join(parent, `.write-${randomUUID()}`);
    await mkdir(staging);
    const temporary = join(staging, basename(file));
    try {
        await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
        await rename(temporary, file);
    } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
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

interface LockOwner {
    pid: number;
    host: string;
    since?: number;
    token?: string;
}

/** 刚建好锁、还没写下占用者的那一瞬间读不到；锁目录超过这么久没有动静还是读不到，就是建完锁进程就没了 */
const UNREADABLE_GRACE_MS = 10_000;
/** 接手别人留下的锁时要先占一个“接手”标记；标记超过这么久还在，就是接手的那个进程中途没了 */
const RECLAIM_STALE_MS = 30_000;

/** 只认写完整的 owner.json：缺 pid、host，或者 pid 不是正整数，都当作读不到，不能据此判断进程已经不在 */
function parseOwner(text: string): LockOwner | undefined {
    try {
        const owner = JSON.parse(text) as Partial<LockOwner> | null;
        if (owner && typeof owner === 'object' && Number.isInteger(owner.pid) && owner.pid! > 0 && typeof owner.host === 'string' && owner.host) {
            return owner as LockOwner;
        }
    } catch { /* 写了一半 */ }
    return undefined;
}

interface LockObservation {
    /** 锁已经没了 */
    gone?: boolean;
    owner?: LockOwner;
    /** 读到的 owner.json 原文。接手前后用它确认锁还是同一个 */
    text?: string;
    abandoned?: boolean;
}

async function observeLock(lock: string, ownerFile: string): Promise<LockObservation> {
    const text = await readFile(ownerFile, 'utf8').catch(() => undefined);
    const owner = text === undefined ? undefined : parseOwner(text);
    if (owner) return { owner, text, abandoned: owner.host === hostname() && !isAlive(owner.pid) };
    const stat = await lstat(lock).catch(() => undefined);
    if (!stat) return { gone: true };
    return { text, abandoned: Date.now() - stat.mtimeMs > UNREADABLE_GRACE_MS };
}

/**
 * 清掉一把被判定为没人用的锁。多个等锁的进程可能同时做出同样的判断，
 * 如果各自直接删锁，后到的会把先到的刚建好的新锁删掉，两边就同时进了临界区；
 * 所以先抢一个“接手”标记，抢到的才能删，并且删之前再确认一遍锁还是当初判断的那一把。
 */
/** Windows often returns EPERM/EACCES for a brief window after another process deleted a directory. */
function isTransientMkdirError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM' || code === 'EACCES';
}

async function reclaimLock(lock: string, ownerFile: string, observed: LockObservation): Promise<void> {
    const marker = `${lock}.reclaim`;
    try {
        await mkdir(marker);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && !isTransientMkdirError(error)) throw error;
        // Pending-delete races look like EPERM with no marker left; just back off.
        if (code !== 'EEXIST') return;
        const stat = await lstat(marker).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > RECLAIM_STALE_MS) await rm(marker, { recursive: true, force: true });
        return;
    }
    try {
        const current = await observeLock(lock, ownerFile);
        if (!current.gone && current.abandoned && current.text === observed.text) await rm(lock, { recursive: true, force: true });
    } finally {
        await rm(marker, { recursive: true, force: true });
    }
}

/** 一个目录一次只让一个进程往里装东西。占着锁的进程已经不在了就接手 */
export async function withDirectoryLock<T>(lock: string, options: DirectoryLockOptions, action: () => Promise<T>): Promise<T> {
    const ownerFile = join(lock, 'owner.json');
    const deadline = Date.now() + options.timeoutMs;
    let announced = false;
    await mkdir(join(lock, '..'), { recursive: true });
    for (;;) {
        try {
            await mkdir(lock);
            break;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST' && !isTransientMkdirError(error)) throw error;
            // After a delete, Windows may refuse mkdir until the directory is fully gone.
            if (isTransientMkdirError(error) && !(await lstat(lock).catch(() => undefined))) {
                if (Date.now() > deadline) throw error;
                await sleep(250);
                continue;
            }
        }
        const observed = await observeLock(lock, ownerFile);
        if (observed.gone) continue;
        if (observed.abandoned) { await reclaimLock(lock, ownerFile, observed); continue; }
        if (Date.now() > deadline) throw new Error(options.timedOut(observed.owner ? ` (pid ${observed.owner.pid})` : ''));
        // Keep wait noise off stdout so commands like `doctor --json` stay parseable.
        if (!announced) { console.error(options.waiting); announced = true; }
        await sleep(250);
    }
    const mine = JSON.stringify({ pid: process.pid, host: hostname(), since: Date.now(), token: randomUUID() } satisfies LockOwner);
    try {
        // 先写临时文件再改名：等锁的进程读到的要么没有 owner.json，要么是完整的
        const temporary = join(lock, `owner.${randomUUID()}.tmp`);
        await writeFile(temporary, mine);
        await rename(temporary, ownerFile);
        return await action();
    } finally {
        // 只放自己的锁：万一锁被当成没人用的接手了，不要把接手者的锁删掉
        const current = await readFile(ownerFile, 'utf8').catch(() => undefined);
        if (current === undefined || current === mine) await rm(lock, { recursive: true, force: true });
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
    /** 下载校验通过、开始解压之前调用。用来先去掉旧的“已装好”记录：解压中途失败时不能留着它 */
    beforeExtract?(): Promise<void>;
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
        await options.beforeExtract?.();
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
