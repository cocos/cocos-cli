import fs from 'fs-extra';
import path from 'node:path';

export interface PrescanDbEntry {
    source: string;
    meta: Record<string, unknown>;
}

export interface PrescanSnapshotData {
    version: 1;
    dbs: Record<string, PrescanDbEntry[]>;
}

/**
 * 与 worker-entry.ts 原 prescanDbIndex 完全相同的 fast-glob 参数与 64 批次顺序读取规则，
 * 仅把「读 .meta + JSON.parse + 过滤无效 uuid」提前在主进程做一次，保持 metaFiles 相对顺序不变。
 */
export async function buildPrescanSnapshotEntries(targetDir: string): Promise<PrescanDbEntry[]> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
    const metaFiles = await fg('**/*.meta', {
        cwd: targetDir,
        absolute: true,
        dot: false,
        ignore: ['**/node_modules/**'],
    });
    const BATCH = 64;
    const entries: PrescanDbEntry[] = [];
    for (let i = 0; i < metaFiles.length; i += BATCH) {
        const batch = metaFiles.slice(i, i + BATCH);
        const items = await Promise.all(batch.map(async (metaPath) => {
            try {
                const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8')) as Record<string, unknown>;
                if (!meta || !meta.uuid) return null;
                const source = metaPath.slice(0, -'.meta'.length);
                return { source, meta };
            } catch (metaErr) {
                console.warn(`[prescan-snapshot] skipped unreadable meta ${metaPath}: ${(metaErr as Error)?.message || metaErr}`);
                return null;
            }
        }));
        for (const it of items) {
            if (it) entries.push(it);
        }
    }
    return entries;
}

export async function writePrescanSnapshotAtomic(filePath: string, data: PrescanSnapshotData): Promise<void> {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(data), 'utf8');
    await fs.promises.rename(tmpPath, filePath);
}

export async function readPrescanSnapshotFile(filePath: string): Promise<PrescanSnapshotData> {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as PrescanSnapshotData;
    if (!parsed || parsed.version !== 1 || typeof parsed.dbs !== 'object' || !parsed.dbs) {
        throw new Error(`Invalid prescan snapshot format at ${filePath}`);
    }
    return parsed;
}
