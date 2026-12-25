import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, type BigIntStats } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep, win32 } from 'node:path';

export function validImportPath(path: string): boolean {
    return typeof path === 'string' && !win32.isAbsolute(path) && !/[\\:\0]/.test(path)
        && path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !/\.meta$/i.test(part));
}

export function within(path: string, root: string): boolean {
    return path === root || path.startsWith(root + '/');
}

export async function importRoots(source: string, target: string): Promise<[string, string]> {
    async function check(root: string, inspect: typeof stat) {
        if (!isAbsolute(root) || !(await inspect(root)).isDirectory()) throw new Error('Expected an absolute directory');
        return realpath(root);
    }
    // Only the project mount itself may be an alias. Inventory still rejects links in selected paths.
    const [a, b] = await Promise.all([check(source, lstat), check(target, stat)]);
    const inside = (from: string, to: string) => {
        const path = relative(from, to);
        return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
    };
    if (inside(a, b) || inside(b, a)) throw new Error('Import directories overlap');
    return [a, b];
}

export interface ImportInventory {
    entries: Map<string, 'file' | 'directory' | 'link'>;
    payloads: Map<string, Buffer>;
    digest: string;
}

/** Never follow links. Read only sidecars and selected bytes, including files without sidecars. */
export async function inventory(root: string, paths: string[]): Promise<ImportInventory> {
    const entries: ImportInventory['entries'] = new Map();
    const payloads = new Map<string, Buffer>();
    const hash = createHash('sha256');
    async function visit(prefix: string): Promise<void> {
        const children = await readdir(join(root, prefix), { withFileTypes: true });
        for (const entry of children.sort((a, b) => a.name < b.name ? -1 : 1)) {
            const name = prefix + entry.name;
            const kind = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'link';
            entries.set(name, kind);
            const relevant = name.endsWith('.meta') || paths.some(path => within(name, path) || within(path, name));
            // Names outside a selection matter for case folding and same-stem format collisions.
            hash.update(JSON.stringify([name, kind]));
            if (kind === 'directory') await visit(name + '/');
            else if (kind === 'file' && relevant) {
                const bytes = await readFile(join(root, name));
                payloads.set(name, bytes);
                hash.update(createHash('sha256').update(bytes).digest());
            }
        }
    }
    await visit('');
    return { entries, payloads, digest: hash.digest('hex') };
}

/** Stream the digest of a regular file only, rejecting symbolic links. */
export async function hashImportFile(path: string): Promise<string> {
    const st = await lstat(path);
    if (!st.isFile()) throw new Error('Not a regular file: ' + path);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

export class ImportTargetChangedError extends Error {
    constructor(readonly path: string) {
        super('Import target changed before install: ' + path);
        this.name = 'ImportTargetChangedError';
    }
}

// Includes Windows filesystems without hardlink support. EEXIST is always a conflict.
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EMLINK', 'EINVAL']);

/** Never overwrite a file claimed by a concurrent writer during install or rollback. */
async function installExclusive(from: string, to: string) {
    try {
        await link(from, to);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (!code || !LINK_FALLBACK_CODES.has(code)) throw error;
        await copyFile(from, to, constants.COPYFILE_EXCL);
    }
}

async function restoreExclusive(backup: string, path: string) {
    try {
        await installExclusive(backup, path);
    } catch (cause) {
        throw new Error('Cannot restore ' + path + '. Backup retained at ' + backup, { cause });
    }
    await rm(backup);
}

/** Claim the path before checking it so a replacement cannot slip between verification and removal. */
async function removeOwned(
    path: string, quarantine: string, ownedStat: BigIntStats, size: bigint, expectedSha256: string,
) {
    try {
        await rename(path, quarantine);
    } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
        // In particular, a Windows writer can keep the file open (EPERM / EBUSY).
        throw new Error(`Cannot verify ownership of ${path} during rollback: ${cause}`, { cause });
    }
    let owned = false;
    try {
        const current = await lstat(quarantine, { bigint: true });
        owned = current.isFile() && current.size === size && current.dev === ownedStat.dev
            && (ownedStat.ino === 0n || current.ino === ownedStat.ino)
            && await hashImportFile(quarantine) === expectedSha256;
    } catch {
        // An unreadable file must be preserved just like a changed file.
    }
    if (!owned) {
        try {
            await installExclusive(quarantine, path);
        } catch (cause) {
            throw new Error(`Cannot restore ${path}. Concurrent change preserved at ${quarantine}`, { cause });
        }
    }
    await rm(quarantine, { force: true });
    if (!owned) throw new Error('Preserved concurrent change at ' + path);
}

/** Install individual members so merging a directory never removes unrelated project files. */
export async function installImport(
    root: string, directories: Set<string>, files: Map<string, Buffer>, occupied: ImportInventory['entries'],
    expected?: ReadonlyMap<string, string>,
): Promise<void> {
    const undo: Array<() => Promise<void>> = [];
    const backups: string[] = [];
    const writtenFiles: string[] = [];
    const retained = new Set<string>();
    let unverified: string | undefined;
    const id = randomUUID();
    let current = root;
    try {
        for (const directory of [...directories].sort()) {
            current = join(root, directory);
            if (occupied.has(directory)) continue;
            const path = current;
            await mkdir(path);
            undo.push(() => rmdir(path));
        }
        for (const [target, bytes] of files) {
            const path = current = join(root, target);
            const staged = join(dirname(path), '.import-stage-' + id);
            const backup = join(dirname(path), '.import-backup-' + id + '-' + backups.length);
            const handle = await open(staged, 'wx');
            undo.push(() => rm(staged, { force: true }));
            try {
                await handle.writeFile(bytes);
            } finally {
                await handle.close();
            }
            let rollbackConflict = false;
            if (occupied.has(target)) {
                await rename(path, backup);
                backups.push(backup);
                retained.add(backup);
                undo.push(async () => {
                    if (rollbackConflict) throw new Error('Backup retained at ' + backup);
                    await restoreExclusive(backup, path);
                    retained.delete(backup);
                });
                if (expected?.has(target) && (await hashImportFile(backup)) !== expected.get(target)) {
                    throw new ImportTargetChangedError(target);
                }
            }
            await installExclusive(staged, path);
            writtenFiles.push(target);
            unverified = path;
            const ownedStat = await lstat(path, { bigint: true });
            const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
            const quarantine = join(dirname(path), '.import-undo-' + id + '-' + undo.length);
            undo.push(async () => {
                rollbackConflict = true;
                await removeOwned(path, quarantine, ownedStat, BigInt(bytes.byteLength), expectedSha256);
                rollbackConflict = false;
            });
            unverified = undefined;
            await unlink(staged);
        }
    } catch (cause) {
        const errors: unknown[] = [];
        if (unverified) errors.push(new Error('Cannot verify ownership of ' + unverified));
        for (const restore of undo.reverse()) {
            try { await restore(); } catch (error) { errors.push(error); }
        }
        if (cause instanceof ImportTargetChangedError && !errors.length) throw cause;
        const detail = errors.length ? ' (rollback incomplete: ' + errors.join(', ') + ')' : '';
        const rollback = errors.length ? 'incomplete' : 'complete';
        const backupPaths = [...retained];
        const receipt = { writtenFiles, rollback, backupPaths };
        throw Object.assign(new Error('Failed to install ' + current + detail + ' ' + JSON.stringify(receipt), { cause }), receipt);
    }
    for (const backup of backups) {
        try {
            await rm(backup);
        } catch (error) {
            // The import is committed. Continue cleanup and let the caller refresh AssetDB.
            console.warn('Failed to remove import backup', backup, error);
        }
    }
}
