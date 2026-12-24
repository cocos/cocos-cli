/**
 * 把下载源里的压缩包装进一个本机目录时共用的几件事：跨进程的锁、进程内排队、下载并解压一个压缩包。
 * 引擎分包和 CLI 组件都用这里的实现。
 */
import { randomUUID } from 'crypto';
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'fs/promises';
import { hostname } from 'os';
import { basename, dirname, join } from 'path';
import { threadId } from 'worker_threads';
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

export function isAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export interface DirectoryLockOptions {
    /** 最多等多久，毫秒 */
    timeoutMs: number;
    /** 第一次发现别的进程占着锁时打印的一行 */
    waiting: string;
    /** 等到超时的报错，不带句号。owner 是占着锁的进程，例如 " (pid 123)"，读不到时是空串 */
    timedOut(owner: string): string;
    /** 锁里的文件读不出占用者时，从看到它算起过这么久还读不出，就当作没人用。默认 10 秒 */
    graceMs?: number;
    /** 多久看一次锁。默认 250 毫秒 */
    pollMs?: number;
}

/*
 * 目录锁。做法和 workflow/engine-parts.js 里引擎分包、发布用的那一把相同；
 * npm 入口包只带 dist/entry，用不到那个文件，所以这里有一份自己的实现。
 *
 * 被占着的锁是目录 `lock`，里面有一个文件，文件名是只有占用者自己知道的 token。
 * 换占用者的每一步都是一次文件系统操作，并且点名它要改的东西：
 *
 *  - 拿锁：在旁边备好一个目录，占用者文件已经放在里面，再把它改名成 `lock`。
 *    被占着的锁不是空目录，目录不能改名覆盖一个非空目录，所以有人占着的时候这一步一定失败。
 *  - 放锁、接手一把没人用的锁：按名字删掉占用者文件，再用 rmdir 删目录；rmdir 只删得掉空目录。
 *
 * 所以一个进程看过锁之后不管停了多久，都删不掉这之后别人拿到的锁：
 * 那把锁里的文件是另一个名字，而停住的进程只会删它当时看到的名字。
 */

/** 目录改名被已有的锁挡住时的错误码：POSIX 是 ENOTEMPTY、EEXIST，Windows 是 EPERM、EACCES、EBUSY */
const LOCK_TAKEN = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
/** Windows 上列一个正在被删的目录、删一个别人正在删的文件时的错误码：片刻之后它就没了 */
const LOCK_LEAVING = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** 占用者文件一直删不掉超过这么久，就当作真的出错 */
const OWNER_FILE_LEAVING_MS = 2000;
/** 没有锁、却一直拿不到（Windows 上目录刚被删的那一会儿）超过这么久，就当作真的出错 */
const REFUSED_WITHOUT_LOCK_MS = 10_000;

export interface LockOwner {
    pid: number;
    host: string;
    since?: number;
    token?: string;
    thread?: number;
    /** 这个占用者的文件。要手工解锁时删的就是它 */
    file: string;
}

export interface LockEntry {
    /** 锁目录里的文件名 */
    name: string;
    /** 文件里写的占用者。空文件、写了一半、不是占用者记录时没有 */
    owner?: LockOwner;
}

/**
 * 这个线程此刻拿着的锁，按 token 记。进程里加载了几份这个文件都共用这一个集合。
 * 锁里写着这个进程、这个线程，token 却不在这里面：那是进程号相同的上一个进程留下的
 * （容器每次重启，里面第一个进程的进程号都一样）。
 */
const globals = globalThis as unknown as Record<symbol, Set<string> | undefined>;
const heldLocks = globals[Symbol.for('cocos-cli.entry.held-locks')] ??= new Set<string>();

/** 占用者的进程已经不在了。只有本机的进程查得到 */
function ownerIsGone(owner: LockOwner): boolean {
    if (owner.host !== hostname()) return false;
    if (!isAlive(owner.pid)) return true;
    return owner.pid === process.pid && owner.thread === threadId && !heldLocks.has(owner.token ?? '');
}

/** 只认写完整的占用者记录：缺 pid、host，或者 pid 不是正整数，都当作读不到，不能据此判断进程已经不在 */
function parseOwner(text: string, file: string): LockOwner | undefined {
    try {
        const owner = JSON.parse(text) as Partial<LockOwner> | null;
        if (owner && typeof owner === 'object' && Number.isInteger(owner.pid) && owner.pid! > 0 && typeof owner.host === 'string' && owner.host) {
            return { ...owner, file } as LockOwner;
        }
    } catch { /* 写了一半 */ }
    return undefined;
}

const removeCandidate = (candidate: string) => rm(candidate, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });

/**
 * 把这个进程的锁放上去。拿到了返回 true；名字被占着就返回挡住它的那个错误。
 * 每次都用一个新名字备锁：上一次没拿到、又没删掉的目录（记进 leftovers）不会挡住下一次。
 */
async function takeLock(lock: string, token: string, leftovers: string[]): Promise<true | NodeJS.ErrnoException> {
    const candidate = `${lock}.${randomUUID()}`;
    await mkdir(candidate);
    try {
        await writeFile(join(candidate, `${token}.json`), JSON.stringify({ pid: process.pid, thread: threadId, host: hostname(), since: Date.now(), token }));
        await rename(candidate, lock);
        return true;
    } catch (error) {
        await removeCandidate(candidate).catch(() => leftovers.push(candidate));
        if (!LOCK_TAKEN.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
        return error as NodeJS.ErrnoException;
    }
}

/** 锁目录里的每个文件和它写的占用者。没有锁目录时返回 undefined */
export async function readLockOwners(lock: string): Promise<LockEntry[] | undefined> {
    let names: string[];
    try { names = await readdir(lock); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    const entries: LockEntry[] = [];
    for (const name of names) {
        const file = join(lock, name);
        let owner: LockOwner | undefined;
        try {
            owner = parseOwner(await readFile(file, 'utf8'), file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; // 正读的时候被放掉了
        }
        entries.push({ name, owner });
    }
    return entries;
}

/** rmdir 只删得掉空目录，所以这期间别人拿到的锁会留着 */
async function removeEmptyLock(lock: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
        try { await rmdir(lock); return; } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            const names = await readdir(lock).catch(() => undefined);
            if (!names || names.length) return;
            await sleep(20); // Windows 上删掉目录里最后一个文件之后，目录还会留一会儿
        }
    }
}

/**
 * 删掉锁里的一个占用者文件。几个等待者同时接手一把没人用的锁时，Windows 上先删的那一个还没删完
 * （别的等待者正开着这个文件读），其余的对它做什么都报 EPERM、EACCES、EBUSY，片刻之后文件就没了。
 * fs.rm 的 maxRetries 管不到它开头的那次 lstat，所以在这里重试；过了 OWNER_FILE_LEAVING_MS 还是这样，照原样报出来。
 */
async function removeOwnerFile(file: string): Promise<void> {
    const deadline = Date.now() + OWNER_FILE_LEAVING_MS;
    for (;;) {
        try { await rm(file, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); return; } catch (error) {
            if (!LOCK_LEAVING.has((error as NodeJS.ErrnoException).code ?? '') || Date.now() > deadline) throw error;
            await sleep(20);
        }
    }
}

/** 只结束点了名的这些占用者：删掉它们的文件，目录因此空了就把目录也删掉 */
export async function dropLockOwners(lock: string, names: readonly string[]): Promise<void> {
    for (const name of names) await removeOwnerFile(join(lock, name));
    await removeEmptyLock(lock);
}

/**
 * 一把锁的占用者可能已经不在、却没有被自动接手时，该手工删哪个文件：
 * 占用者是在别的机器上启动的（这台机器查不到那边的进程），或者它的进程号在本机有进程在用（可能已经是别的程序）。
 */
function lockRecoveryHint(owner?: LockOwner): string {
    if (!owner) return '';
    if (owner.host !== hostname()) return ` It was started on ${owner.host}, which cannot be checked from this machine. If it is no longer running, delete ${owner.file} and try again.`;
    return ` Process ${owner.pid} is running on this machine. If it is not the one that took the lock (a process number is used again after a restart), delete ${owner.file} and try again.`;
}

/**
 * 一个目录一次只让一个进程往里装东西。
 * 占用者的进程已经不在了（本机），或者锁里的东西过了 graceMs 还读不出占用者，就接手。
 * 别的机器上拿的锁不接手；进程号在本机被别的进程占着的锁也不接手。这两种情况超时的报错里写着要删的文件。
 */
export async function withDirectoryLock<T>(lock: string, options: DirectoryLockOptions, action: () => Promise<T>): Promise<T> {
    const token = randomUUID();
    const leftovers: string[] = [];
    heldLocks.add(token);
    try {
        return await runLocked(lock, token, leftovers, options, action);
    } finally {
        heldLocks.delete(token);
        for (const candidate of leftovers) await removeCandidate(candidate).catch(() => undefined);
    }
}

async function runLocked<T>(lock: string, token: string, leftovers: string[], options: DirectoryLockOptions, action: () => Promise<T>): Promise<T> {
    const { graceMs = 10_000, pollMs = 250 } = options;
    const deadline = Date.now() + options.timeoutMs;
    const unreadableSince = new Map<string, number>();
    let announced = false;
    let refusedSince: number | undefined;
    await mkdir(join(lock, '..'), { recursive: true });
    for (;;) {
        const refused = await takeLock(lock, token, leftovers);
        if (refused === true) break;
        let entries: LockEntry[] | undefined;
        let unlisted: unknown;
        try { entries = await readLockOwners(lock); } catch (error) {
            if (!LOCK_LEAVING.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
            unlisted = error;
        }
        const owner = entries?.find(entry => entry.owner)?.owner;
        const expired = () => Date.now() > deadline;
        const timeout = () => new Error(`${options.timedOut(owner ? ` (pid ${owner.pid})` : '')}.${lockRecoveryHint(owner)}`);
        if (!entries) {
            // 没有锁，或者锁正在消失：占用者刚走。别的原因会一直失败，到时候照原样报出来
            refusedSince ??= Date.now();
            if (expired() || Date.now() - refusedSince > REFUSED_WITHOUT_LOCK_MS) throw unlisted ?? refused;
            await sleep(Math.min(pollMs, 20));
            continue;
        }
        refusedSince = undefined;
        if (!entries.length) {
            // 没人占着的空目录：某个进程删了自己的文件、还没删目录就停了
            await removeEmptyLock(lock);
            if (expired()) throw timeout();
            await sleep(Math.min(pollMs, 20));
            continue;
        }
        const now = Date.now();
        for (const name of [...unreadableSince.keys()]) if (!entries.some(entry => entry.name === name)) unreadableSince.delete(name);
        const abandoned = entries.every(entry => {
            // 读得出占用者，之前读不出的那一次就不算数了：宽限期只给一直读不出的文件，
            // 不然隔了很久的两次偶然读不出（文件被别的程序占了一下）会被算成“读不出已经这么久”，把活着的占用者的锁删掉
            if (entry.owner) { unreadableSince.delete(entry.name); return ownerIsGone(entry.owner); }
            if (!unreadableSince.has(entry.name)) unreadableSince.set(entry.name, now);
            return now - unreadableSince.get(entry.name)! > graceMs;
        });
        if (abandoned) {
            await dropLockOwners(lock, entries.map(entry => entry.name));
            continue;
        }
        if (expired()) throw timeout();
        // 等待的提示写到标准错误，doctor --json 这类命令的标准输出才解析得了
        if (!announced) { console.error(options.waiting); announced = true; }
        await sleep(pollMs);
    }
    // 只放自己的那个文件：这个进程停住期间锁被接手了的话，现在这把锁是别人的
    const release = () => dropLockOwners(lock, [`${token}.json`]);
    let result: T;
    try {
        result = await action();
    } catch (error) {
        await release().catch(() => undefined);
        throw error;
    }
    // 要做的事已经做完。锁放不掉只提示，不把做完的事报成失败
    await release().catch((error: Error) => console.error(`Could not release the lock ${lock}: ${error.message}. It ends with this process; delete ${join(lock, `${token}.json`)} if others keep waiting for it.`));
    return result;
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
    /**
     * 这个压缩包在本机缓存里的文件。给了就先看缓存：有就直接解压，不下载；没有就下载，装完留在这里。
     * 文件名要由内容决定（见 RegistryArtifact.digest），这里不再核对它的 SHA-256。不给就不缓存，装完删掉
     */
    cache?: string;
    /** 缓存里没有、真的要下载时调用 */
    onDownload?(): void;
    onProgress?(percent: number): void;
    /** 下载校验通过、开始解压之前调用。用来先去掉旧的“已装好”记录：解压中途失败时不能留着它 */
    beforeExtract?(): Promise<void>;
}

/**
 * 下载一个压缩包，校验后解压进目标目录。
 * 压缩包里只能有普通文件：链接之类的条目一律不解，并且算安装失败；解出的文件数要和索引里写的一致。
 */
export async function installArchive(options: InstallArchiveOptions): Promise<void> {
    const { artifact, label, cache } = options;
    const extract = async (archive: string) => {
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
    };
    if (cache && await stat(cache).then(found => found.isFile(), () => false)) {
        // 缓存的文件坏了（解不开、文件数不对）就丢掉它，按没有缓存处理
        if (await extract(cache).then(() => true, () => false)) return;
        await rm(cache, { force: true });
    }
    const archive = join(options.temporary, `${randomUUID()}.tgz`);
    let reported = Date.now();
    try {
        options.onDownload?.();
        await options.client.downloadRegistryFile(options.registry, artifact.file, archive, artifact, received => {
            if (Date.now() - reported < 5000) return;
            reported = Date.now();
            options.onProgress?.(Math.floor(received / artifact.bytes * 100));
        });
        await extract(archive);
        // 留进缓存是顺带的事：放不进去（比如缓存在另一个盘上）不算安装失败
        if (cache) await mkdir(dirname(cache), { recursive: true }).then(() => rename(archive, cache)).catch(() => undefined);
    } finally {
        await rm(archive, { force: true });
    }
}
