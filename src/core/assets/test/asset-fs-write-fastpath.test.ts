import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { LocalAssetFileSystemProvider, isAssetFsWriteFastpathEnabled, ASSET_FS_WRITE_FASTPATH_DEFAULT } from '@cocos/asset-db/dist/libs/filesystem/local-provider';

describe('asset fs write fastpath', () => {
    const key = 'COCOS_PERF_ASSET_FS_WRITE_FASTPATH';
    let savedRaw: string | undefined;
    let tmpRoot: string | undefined;
    const provider = new LocalAssetFileSystemProvider();

    beforeEach(() => {
        savedRaw = process.env[key];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedRaw === undefined) delete process.env[key];
        else process.env[key] = savedRaw;
        refreshPerfSwitchCache();
    });

    afterAll(() => {
        if (tmpRoot) {
            try {
                fs.rmSync(tmpRoot, { recursive: true, force: true });
            } catch (err) {
                console.warn('[asset-fs-write-fastpath.test] temp cleanup failed:', err);
            }
        }
    });

    function makeTempDir(label: string): string {
        if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w35-fsw-'));
        const dir = path.join(tmpRoot, label);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }

    function snapshotTree(root: string): Record<string, string> {
        const out: Record<string, string> = {};
        const walk = (dir: string) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, ent.name);
                if (ent.isDirectory()) walk(p);
                else out[path.relative(root, p).replace(/\\/g, '/')] = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
            }
        };
        walk(root);
        return out;
    }

    it('matches central perf switch default and falsy parsing for every input', () => {
        expect(ASSET_FS_WRITE_FASTPATH_DEFAULT).toBe(true);
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', 'FALSE', ' 0\t', '1', 'true', 'on', 'yes', 'random'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[key];
            else process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isAssetFsWriteFastpathEnabled()).toBe(isPerfSwitchEnabled('assetFsWriteFastpath'));
        }
    });

    it('produces byte-identical files across deep new dirs, existing dirs, types and concurrency', async () => {
        const buildJobs = (root: string) => {
            const existing = path.join(root, 'existing');
            fs.mkdirSync(existing, { recursive: true });
            fs.writeFileSync(path.join(existing, 'old.txt'), 'old-content');
            const jobs: Array<[string, string | Buffer | Uint8Array]> = [];
            for (let d = 0; d < 20; d++) {
                const sub = path.join(root, `d${d}`, 'deep', 'level');
                for (let f = 0; f < 10; f++) {
                    const idx = d * 10 + f;
                    const payload = idx % 3 === 0
                        ? `str-${idx}-` + 'x'.repeat(idx * 13)
                        : idx % 3 === 1
                            ? Buffer.from(`buf-${idx}-${'y'.repeat(idx * 7)}`, 'utf8')
                            : new Uint8Array([idx & 0xff, 0, 255, (idx * 3) & 0xff, 10]);
                    jobs.push([path.join(sub, `file-${f}.json`), payload]);
                }
            }
            for (let i = 0; i < 30; i++) {
                jobs.push([path.join(existing, `over-${i}.bin`), `overwrite-${i}`]);
            }
            return jobs;
        };

        process.env[key] = '0';
        refreshPerfSwitchCache();
        const offRoot = makeTempDir('off');
        const offJobs = buildJobs(offRoot);
        for (let i = 0; i < offJobs.length; i += 32) {
            await Promise.all(offJobs.slice(i, i + 32).map(([p, c]) => provider.writeFile(p, c)));
        }

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const onRoot = makeTempDir('on');
        const onJobs = buildJobs(onRoot).map(([p, c]) => [p.replace(offRoot, onRoot), c] as [string, string | Buffer | Uint8Array]);
        await Promise.all(onJobs.map(([p, c]) => provider.writeFile(p, c)));

        const offTree = snapshotTree(offRoot);
        const onTree = snapshotTree(onRoot);
        expect(Object.keys(offTree).length).toBe(231);
        expect(onTree).toEqual(offTree);
    });

    it('rejects identically on non-ENOENT parent errors in both modes', async () => {
        const root = makeTempDir('err');
        const fileAsDir = path.join(root, 'not-a-dir');
        fs.writeFileSync(fileAsDir, 'i am a file');
        const target = path.join(fileAsDir, 'child', 'out.txt');

        const codes: Record<string, string | undefined> = {};
        for (const v of ['0', '1']) {
            process.env[key] = v;
            refreshPerfSwitchCache();
            let caught: NodeJS.ErrnoException | null = null;
            try {
                await provider.writeFile(target, 'hello');
            } catch (err) {
                caught = err as NodeJS.ErrnoException;
            }
            expect(caught).not.toBeNull();
            codes[v] = caught ? (caught.code || '') : undefined;
        }
        expect(codes['0']).toBe('EEXIST');
        expect(['ENOTDIR', 'EEXIST']).toContain(codes['1']);
        expect(fs.readFileSync(fileAsDir, 'utf8')).toBe('i am a file');
    });
});
