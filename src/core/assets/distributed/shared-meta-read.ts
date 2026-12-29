import { promises as fs } from 'node:fs';
import { isAbsolute } from 'node:path';

type Read = (path: string) => Promise<string>;
type Source = 'assetDB' | 'index';
interface MetaReader {
    startupMetaReads?: { read(path: string, load: Read): Promise<string>; invalidate(path: string): void };
}

interface Snapshot {
    source: Source;
    stamp: string;
    text: string;
}

// The two globs cover different file sets. Never derive an index file list from AssetDB source paths.
const maxSnapshots = 8192;
const maxChars = 8 * 1024 * 1024;

async function stamp(path: string): Promise<string | undefined> {
    try {
        const s = await fs.lstat(path, { bigint: true });
        if (s.isFile() && s.size > 0 && s.size <= 256 * 1024) {
            return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
        }
    } catch {
        // The normal reader owns ENOENT, permission failures, retries and diagnostics.
    }
}

// A prefix ending in a nested object's closing brace is still truncated JSON.
function completeObject(text: string): boolean {
    try {
        const parsed: unknown = JSON.parse(text);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
        return false;
    }
}

class StartupReads {
    private entries = new Map<string, Snapshot>();
    private chars = 0;
    private pending = new Map<string, symbol>();
    readonly counts = { assetDBHits: 0, indexHits: 0, assetDBReads: 0, indexReads: 0, stale: 0, retries: 0 };

    invalidate(path: string): void {
        this.pending.delete(path);
        const item = this.entries.get(path);
        if (item) {
            this.entries.delete(path);
            this.chars -= item.text.length;
        }
    }

    async read(source: Source, path: string, load: Read): Promise<string> {
        if (!isAbsolute(path) || !path.endsWith('.meta')) return load(path);
        const item = this.entries.get(path);
        // During concurrent reads, neither caller waits for the other or for a database barrier.
        const token = Symbol();
        this.pending.set(path, token);
        try {
            const current = await stamp(path);
            if (item && this.pending.get(path) === token && this.entries.get(path) === item) {
                this.invalidate(path);
                if (item.source !== source && current === item.stamp) {
                    if (source === 'index') this.counts.indexHits++;
                    else this.counts.assetDBHits++;
                    return item.text;
                }
                this.counts.stale++;
            }
            if (source === 'index') this.counts.indexReads++;
            else this.counts.assetDBReads++;
            const text = await load(path);
            if (!completeObject(text)) {
                // Keep UUID retries in the index reader. AssetDB prefetch otherwise accepts
                // partial JSON into applyContent, where completionMeta may generate a new UUID.
                if (source === 'assetDB') {
                    this.invalidate(path);
                    for (const delay of [1, 4, 16]) {
                        await new Promise(resolve => setTimeout(resolve, delay));
                        this.counts.retries++;
                        const retry = await load(path);
                        if (completeObject(retry)) return retry;
                    }
                    throw new SyntaxError('Incomplete metadata after bounded prefetch retries: ' + path);
                }
                return text;
            }
            // A second consumer validates the pre-read identity. At most one consumer can take it.
            if (current && this.pending.get(path) === token
                && this.entries.size < maxSnapshots && this.chars + text.length <= maxChars) {
                this.entries.set(path, { source, stamp: current, text });
                this.chars += text.length;
            }
            return text;
        } finally {
            if (this.pending.get(path) === token) this.pending.delete(path);
        }
    }
}

let active: StartupReads | undefined;

export function readSharedIndexMeta(path: string, load: Read): Promise<string> {
    return active ? active.read('index', path, load) : load(path);
}

export function beginSharedMetaReads(managers: MetaReader[]) {
    // The index callback has no project identifier. On overlapping startup generations
    // fall back to independent reads instead of attaching another project to this session.
    if (active) {
        active = undefined;
        return () => undefined;
    }
    const session = new StartupReads();
    active = session;
    const bridge = {
        read: (path: string, load: Read) => session.read('assetDB', path, load),
        invalidate: (path: string) => session.invalidate(path),
    };
    for (const manager of managers) manager.startupMetaReads = bridge;
    return () => {
        if (active === session) active = undefined;
        for (const manager of managers) {
            if (manager.startupMetaReads === bridge) delete manager.startupMetaReads;
        }
        console.log('[uuid-shared-read] ' + JSON.stringify(session.counts));
        return session.counts;
    };
}
