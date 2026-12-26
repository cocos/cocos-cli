import fs from 'node:fs';
import path from 'node:path';
import { isPerfSwitchEnabled } from './perf-switches';

export interface FlatDirTreeEntry {
    name: string;
    full: string;
    isDir: boolean;
    isFile: boolean;
    scriptExcluded: boolean;
}

export interface SharedDirTreeSnapshot {
    rootDir: string;
    entries: FlatDirTreeEntry[];
    readdirErrors: Array<{ dir: string; message: string }>;
}

const snapshotCache = new Map<string, SharedDirTreeSnapshot>();
let clearScheduled = false;

function scheduleCacheClear(): void {
    if (clearScheduled) {
        return;
    }
    clearScheduled = true;
    queueMicrotask(() => {
        snapshotCache.clear();
        clearScheduled = false;
    });
}

export function getSharedDirTreeSnapshot(rootDir: string): SharedDirTreeSnapshot | null {
    if (!isPerfSwitchEnabled('sharedDirTreeSnapshot')) {
        return null;
    }
    const cacheKey = path.resolve(rootDir);
    const cached = snapshotCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    const entries: FlatDirTreeEntry[] = [];
    const readdirErrors: Array<{ dir: string; message: string }> = [];
    const walk = (dir: string, parentExcluded: boolean): void => {
        let dirents: fs.Dirent[];
        try {
            dirents = fs.readdirSync(dir, { withFileTypes: true });
        } catch (err) {
            readdirErrors.push({ dir, message: (err as Error)?.message || String(err) });
            return;
        }
        for (const entry of dirents) {
            const name = entry.name;
            const full = path.join(dir, name);
            const excluded = parentExcluded || name.startsWith('.') || name === 'node_modules';
            const isDir = entry.isDirectory();
            const isFile = entry.isFile();
            entries.push({ name, full, isDir, isFile, scriptExcluded: excluded });
            if (isDir) {
                walk(full, excluded);
            }
        }
    };
    walk(rootDir, false);

    const snap: SharedDirTreeSnapshot = { rootDir, entries, readdirErrors };
    snapshotCache.set(cacheKey, snap);
    scheduleCacheClear();
    console.log(`[shared-dir-tree-snapshot] cached DFS walk root=${rootDir} entries=${entries.length} readdirErrors=${readdirErrors.length}`);
    return snap;
}

export function __clearSharedDirTreeSnapshotForTest(): void {
    snapshotCache.clear();
    clearScheduled = false;
}
