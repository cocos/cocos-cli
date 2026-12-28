import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';

const limit = 32 * 1024 * 1024;
const digest = (data: Buffer) => createHash('sha256').update(data).digest();
const day = 86400000;

// A trusted, private, local directory only. Open readers hold a complete
// snapshot in memory. A concurrent eviction can at worst cause a cache miss.
function directory(): string | undefined {
    const base = process.env.COCOS_PERF_CAS_DIR;
    return base && isAbsolute(base) ? join(base, 'cocos-import-v1') : undefined;
}

export function pruneImportCache(bytes = 256 * 1024 * 1024): void {
    const root = directory();
    if (!root || !Number.isSafeInteger(bytes) || bytes < 0) return;
    try {
        let total = 0;
        const entries = [];
        for (const file of readdirSync(root, { withFileTypes: true })) {
            if (!file.isFile() || !/^(?:[a-f0-9]{64}\.cas|[a-f0-9-]{36}\.tmp)$/.test(file.name)) continue;
            const path = join(root, file.name);
            const { size, mtimeMs } = statSync(path);
            if (path.endsWith('.tmp')) {
                if (Date.now() - mtimeMs > day) unlinkSync(path);
                continue;
            }
            total += size;
            entries.push({ path, mtimeMs, size });
        }
        for (const item of entries.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
            if (total <= bytes) break;
            unlinkSync(item.path);
            total -= item.size;
        }
    } catch {
        // A racing writer or reader may temporarily own the file on Windows.
    }
}

export function importCache(kind: 'png' | 'cmft' | 'alpha' | 'fbx', inputs: (string | Buffer)[], options: unknown, count: number) {
    const root = directory();
    if (!root) return;
    try {
        const key = createHash('sha256').update(JSON.stringify([1, kind, process.platform, process.arch, options, count]));
        for (const file of inputs) {
            if ((typeof file === 'string' ? statSync(file).size : file.length) > limit) return;
            key.update(digest(typeof file === 'string' ? readFileSync(file) : file));
        }
        const id = key.digest('hex');
        const path = join(root, id + '.cas');
        const log = (event: string) => console.log('[import-cas]', kind, event, id.slice(0, 12));
        return {
            id,
            read(): Buffer[] | undefined {
                const miss = (): undefined => {
                    log('miss');
                    return undefined;
                };
                try {
                    if (statSync(path).size > limit) return miss();
                    const raw = readFileSync(path);
                    const payload = raw.subarray(32);
                    if (!createHash('sha256').update(id).update(payload).digest().equals(raw.subarray(0, 32))) return miss();
                    let offset = count * 4;
                    const parts: Buffer[] = [];
                    for (let i = 0; i < count; i++) {
                        const end = offset + payload.readUInt32LE(i * 4);
                        if (end <= offset || end > payload.length) return miss();
                        parts.push(payload.subarray(offset, end));
                        offset = end;
                    }
                    if (offset !== payload.length) return miss();
                    const now = new Date();
                    try { utimesSync(path, now, now); } catch { /* read-only stores cannot refresh eviction order */ }
                    log('hit');
                    return parts;
                } catch {
                    return miss();
                }
            },
            publish(parts: Buffer[]): void {
                const temp = join(root, randomUUID() + '.tmp');
                try {
                    if (parts.length !== count || parts.some(b => !b.length)
                        || parts.reduce((n, b) => n + b.length, 32 + count * 4) > limit) return;
                    const sizes = Buffer.alloc(count * 4);
                    parts.forEach((b, i) => sizes.writeUInt32LE(b.length, i * 4));
                    const payload = Buffer.concat([sizes, ...parts]);
                    const checksum = createHash('sha256').update(id).update(payload).digest();
                    mkdirSync(root, { recursive: true, mode: 0o700 });
                    writeFileSync(temp, Buffer.concat([checksum, payload]), { flag: 'wx', mode: 0o600 });
                    renameSync(temp, path);
                    log('publish');
                    pruneImportCache();
                } catch {
                    try { unlinkSync(temp); } catch { /* no staging file */ }
                    log('skip');
                }
            },
        };
    } catch {
        return;
    }
}

export async function cachedBake(tool: string, args: string[], produce: () => Promise<unknown>): Promise<void> {
    const input = args.indexOf('--input');
    const output = args.indexOf('--output0');
    const file = args[input + 1];
    if (!directory() || input < 0 || output < 0 || extname(file) !== '.hdr') {
        await produce();
        return;
    }
    const options = args.slice();
    options[input + 1] = '.hdr';
    options[output + 1] = '';
    const lookup = () => importCache('cmft', [file, tool], options, 6);
    const cache = lookup();
    const faces = Array.from({ length: 6 }, (_, i) => args[output + 1] + '_' + i + '.png');
    const hit = cache?.read();
    if (hit) {
        try {
            faces.forEach((face, i) => writeFileSync(face, hit[i]));
            return;
        } catch {
            // These files belong to the caller's private job, never a published library.
            for (const face of faces) {
                try { unlinkSync(face); } catch { /* partial restore */ }
            }
        }
    }
    await produce();
    if (cache && lookup()?.id === cache.id) {
        try { cache.publish(faces.map(face => readFileSync(face))); } catch { /* incomplete bake */ }
    }
}
