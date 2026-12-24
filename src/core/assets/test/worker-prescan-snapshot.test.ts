import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildPrescanSnapshotEntries, readPrescanSnapshotFile, writePrescanSnapshotAtomic } from '../distributed/prescan-snapshot';

describe('workerPrescanSnapshot switch and prescan snapshot equivalence', () => {
    const envKey = 'COCOS_PERF_WORKER_PRESCAN_SNAPSHOT';
    let saved: string | undefined;
    let tmpDirs: string[] = [];

    beforeEach(() => {
        saved = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[envKey];
        else process.env[envKey] = saved;
        refreshPerfSwitchCache();
        for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
        tmpDirs = [];
    });

    function mkTmp(): string {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prescan-snap-test-'));
        tmpDirs.push(d);
        return d;
    }

    it('switch defaults to false before A/B and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('workerPrescanSnapshot')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('workerPrescanSnapshot')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('workerPrescanSnapshot')).toBe(true);
    });

    it('buildPrescanSnapshotEntries matches original per-meta prescan insertion order and Map keys', async () => {
        const dir = mkTmp();
        const sub = path.join(dir, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
        const writeMeta = (rel: string, obj: Record<string, unknown> | string) => {
            const full = path.join(dir, rel);
            fs.writeFileSync(full, typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
        };
        writeMeta('a.png.meta', { uuid: 'u-a', name: 'a', userData: { x: 1 } });
        writeMeta('b.txt', 'not meta');
        writeMeta('sub/c.gltf.meta', { uuid: 'u-c', name: 'c', userData: { nested: { k: [1, 2] } } });
        writeMeta('sub/nouuid.meta', { name: 'no-uuid' });
        writeMeta('node_modules/pkg/skip.meta', { uuid: 'u-skip' });

        // Reference: original prescanDbIndex sequential batch loop order over metaFiles from identical fg call
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const fg = require('fast-glob') as (pattern: string, opts: Record<string, unknown>) => Promise<string[]>;
        const metaFiles = await fg('**/*.meta', { cwd: dir, absolute: true, dot: false, ignore: ['**/node_modules/**'] });
        const refPathKeys: string[] = [];
        const refUuidKeys: string[] = [];
        const refMap = new Map<string, Record<string, unknown>>();
        const BATCH = 64;
        for (let i = 0; i < metaFiles.length; i += BATCH) {
            const batch = metaFiles.slice(i, i + BATCH);
            const items = await Promise.all(batch.map(async (mp) => {
                const meta = JSON.parse(await fs.promises.readFile(mp, 'utf8'));
                if (!meta || !meta.uuid) return null;
                return { source: mp.slice(0, -'.meta'.length), meta };
            }));
            for (const it of items) {
                if (!it) continue;
                if (!refMap.has(it.source)) refPathKeys.push(it.source);
                refMap.set(it.source, it.meta);
                if (!refUuidKeys.includes(it.meta.uuid)) refUuidKeys.push(it.meta.uuid);
            }
        }

        const entries = await buildPrescanSnapshotEntries(dir);
        const snapMap = new Map<string, Record<string, unknown>>();
        const snapUuidKeys: string[] = [];
        for (const e of entries) {
            const u = String(e.meta.uuid);
            if (!snapUuidKeys.includes(u)) snapUuidKeys.push(u);
            snapMap.set(e.source, JSON.parse(JSON.stringify(e.meta)));
        }

        expect(entries.every(e => !e.source.endsWith('.meta'))).toBe(true);
        expect(entries.some(e => String(e.source).includes('node_modules'))).toBe(false);
        expect(entries.some(e => String(e.source).includes('nouuid'))).toBe(false);
        expect(Array.from(snapMap.keys())).toEqual(refPathKeys);
        expect(snapUuidKeys).toEqual(refUuidKeys);
        expect(Array.from(snapMap.values())).toEqual(Array.from(refMap.values()));

        const outFile = path.join(mkTmp(), 'nested', 'prescan.json');
        const data = { version: 1 as const, dbs: { assets: entries } };
        await writePrescanSnapshotAtomic(outFile, data);
        expect(fs.existsSync(outFile)).toBe(true);
        expect(fs.existsSync(outFile + '.tmp')).toBe(false);
        const readBack = await readPrescanSnapshotFile(outFile);
        expect(readBack).toEqual(data);
    });

    it('readPrescanSnapshotFile rejects malformed content with clear error', async () => {
        const dir = mkTmp();
        const bad = path.join(dir, 'bad.json');
        fs.writeFileSync(bad, '{"version":2}', 'utf8');
        await expect(readPrescanSnapshotFile(bad)).rejects.toThrow('Invalid prescan snapshot format');
    });
});
