import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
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

/** Install individual members so merging a directory never removes unrelated project files. */
export async function installImport(
    root: string, directories: Set<string>, files: Map<string, Buffer>, occupied: ImportInventory['entries'],
): Promise<void> {
    const undo: Array<() => Promise<void>> = [];
    const backups: string[] = [];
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
            if (occupied.has(target)) {
                await rename(path, backup);
                backups.push(backup);
                undo.push(() => rename(backup, path));
                await rename(staged, path);
                undo.push(() => rm(path, { force: true }));
            } else {
                // A concurrent writer may have claimed this path since the stamp check.
                try {
                    await link(staged, path);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
                    await copyFile(staged, path, constants.COPYFILE_EXCL);
                }
                undo.push(() => rm(path, { force: true }));
                await unlink(staged);
            }
        }
    } catch (cause) {
        const errors: unknown[] = [];
        for (const restore of undo.reverse()) {
            try { await restore(); } catch (error) { errors.push(error); }
        }
        const detail = errors.length ? ' (rollback incomplete: ' + errors.join(', ') + ')' : '';
        throw new Error('Failed to install ' + current + detail, { cause });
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
