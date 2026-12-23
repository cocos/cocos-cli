import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { MetaManager, isMetaAsyncBatchReadEnabled, META_ASYNC_BATCH_READ_DEFAULT } from '@cocos/asset-db/dist/libs/meta';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function normUuids(text: string): string {
    return text.replace(UUID_RE, '<UUID>');
}

function hashTreeUtf8Normalized(root: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (dir: string) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                walk(p);
            } else {
                out[path.relative(root, p).replace(/\\/g, '/')] = createHash('sha256').update(normUuids(fs.readFileSync(p, 'utf8'))).digest('hex');
            }
        }
    };
    walk(root);
    return out;
}

describe('meta async batch read', () => {
    const key = 'COCOS_PERF_META_ASYNC_BATCH_READ';
    let savedRaw: string | undefined;
    let tmpRoot: string | undefined;

    beforeEach(() => {
        savedRaw = process.env[key];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        try {
            if (savedRaw === undefined) delete process.env[key];
            else process.env[key] = savedRaw;
        } finally {
            refreshPerfSwitchCache();
        }
    });

    afterAll(() => {
        if (tmpRoot) {
            try {
                fs.rmSync(tmpRoot, { recursive: true, force: true });
            } catch (err) {
                console.warn('[meta-async-batch-read.test] temp cleanup failed:', err);
            }
        }
    });

    function makeCaseDirs(): { offDir: string; onDir: string } {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w39-meta-prefetch-'));
        const offDir = path.join(tmpRoot, 'off');
        const onDir = path.join(tmpRoot, 'on');
        const metas: Record<string, string> = {};
        for (let i = 0; i < 80; i++) {
            const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
            const eol = i % 2 === 0 ? '\r\n' : '\n';
            const obj: Record<string, unknown> = {
                ver: '4.0.0',
                importer: i % 3 === 0 ? 'image' : '*',
                imported: i % 4 !== 0,
                uuid,
                files: ['library/a', `library/${i}`],
            };
            if (i % 5 === 0) {
                obj.userData = { nested: { arr: [1, 2, '中文'], flag: true } };
            }
            if (i % 6 === 0) {
                obj.subMetas = {
                    sub1: { ver: '1.0.0', uuid: `11111111-2222-4333-8444-${String(i).padStart(12, '0')}` },
                };
                obj.displayName = '展示名';
                obj.id = `id-${i}`;
                obj.name = `n-${i}`;
            }
            metas[`sub${i % 7}/file-${i}.json.meta`] = JSON.stringify(obj, null, 2).replace(/\n/g, eol) + eol;
        }
        metas['root.meta'] = JSON.stringify({ uuid: '99999999-8888-4777-8666-555555555555', ver: '4.0.1' }, null, 2);
        metas['broken/bad-json.meta'] = '{ invalid json ,, ';

        for (const root of [offDir, onDir]) {
            for (const [rel, content] of Object.entries(metas)) {
                const full = path.join(root, rel);
                fs.mkdirSync(path.dirname(full), { recursive: true });
                fs.writeFileSync(full, content, 'utf8');
            }
        }
        return { offDir, onDir };
    }

    function collectMetaPaths(root: string): string[] {
        const list: string[] = [];
        const walk = (d: string) => {
            for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
                const p = path.join(d, ent.name);
                if (ent.isDirectory()) walk(p);
                else if (ent.name.endsWith('.meta')) list.push(p);
            }
        };
        walk(root);
        list.sort();
        return list;
    }

    function makeLogger(warns: string[]) {
        return {
            log() {},
            info() {},
            debug() {},
            warn(...args: unknown[]) {
                warns.push(args.map(a => (a instanceof Error ? a.message : String(a))).join(' '));
            },
            error(...args: unknown[]) {
                warns.push('ERROR ' + args.map(a => String(a)).join(' '));
            },
        } as unknown as ConstructorParameters<typeof MetaManager>[0];
    }

    it('matches central perf switch default and falsy parsing for every input', () => {
        expect(META_ASYNC_BATCH_READ_DEFAULT).toBe(true);
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', 'FALSE', ' 0\t', '1', 'true', 'on', 'yes', 'random'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[key];
            else process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isMetaAsyncBatchReadEnabled()).toBe(isPerfSwitchEnabled('metaAsyncBatchRead'));
        }
    });

    it('prefetch is a no-op when switch is off', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w39-meta-off-'));
        tmpRoot = dir;
        try {
            const mp = path.join(dir, 'a.json.meta');
            fs.writeFileSync(mp, JSON.stringify({ uuid: '11111111-1111-4111-8111-111111111111' }));
            process.env[key] = '0';
            refreshPerfSwitchCache();
            const warns: string[] = [];
            const mm = new MetaManager(makeLogger(warns));
            const r = await mm.prefetch([mp], 16);
            expect(r).toEqual({ readCount: 0, failedCount: 0 });
            expect(Object.keys(mm.path2meta)).toHaveLength(0);
            expect(warns).toHaveLength(0);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            tmpRoot = undefined;
        }
    });

    it('produces identical path2meta, EOL, warnings and written .meta bytes between OFF get-loop and ON prefetch+get-loop', async () => {
        const { offDir, onDir } = makeCaseDirs();
        try {
            const runSide = async (root: string, enabled: boolean) => {
                process.env[key] = enabled ? '1' : '0';
                refreshPerfSwitchCache();
                const warns: string[] = [];
                const mm = new MetaManager(makeLogger(warns));
                const list = collectMetaPaths(root);
                const inputs = [list[0], list[1], ...list, list[2], path.join(root, 'missing-a.json.meta'), path.join(root, 'missing-b.dir.meta')];
                await mm.get(inputs[0]);
                if (enabled && isMetaAsyncBatchReadEnabled()) {
                    await mm.prefetch(inputs, 16);
                }
                for (const p of inputs) {
                    await mm.get(p);
                }
                const existingRel = 'sub0/file-0.json.meta';
                const existingFull = path.join(root, existingRel);
                mm.path2meta[existingFull].json.ver = '9.8.7';
                await mm.write(existingFull);
                const existingWrittenText = fs.readFileSync(existingFull, 'utf8');
                expect(existingWrittenText.includes('\r\n')).toBe(true);

                const allByRel: Record<string, { EOL: string; backup: string; json: unknown }> = {};
                for (const k of Object.keys(mm.path2meta).sort()) {
                    const item = mm.path2meta[k];
                    allByRel[path.relative(root, k).replace(/\\/g, '/')] = {
                        EOL: item.EOL,
                        backup: item.backup,
                        json: item.json,
                    };
                }
                const deterministicEntries: Record<string, { EOL: string; backup: string; json: unknown }> = {};
                for (const [rel, v] of Object.entries(allByRel)) {
                    if (!rel.startsWith('missing-') && rel !== 'broken/bad-json.meta') {
                        deterministicEntries[rel] = v;
                    }
                }
                return {
                    allByRelNormalizedUuids: JSON.parse(normUuids(JSON.stringify(allByRel))),
                    deterministicEntries,
                    badJsonWarnCount: warns.filter(w => w.includes('Read meta in ') && w.includes('bad-json.meta')).length,
                    writtenHashes: hashTreeUtf8Normalized(root),
                    existingKeyInsertionOrder: Object.keys(mm.path2meta)
                        .map(k => path.relative(root, k).replace(/\\/g, '/'))
                        .filter(rel => !rel.startsWith('missing-')),
                };
            };

            const offRes = await runSide(offDir, false);
            const onRes = await runSide(onDir, true);
            expect(onRes.existingKeyInsertionOrder).toEqual(offRes.existingKeyInsertionOrder);
            expect(onRes.deterministicEntries).toEqual(offRes.deterministicEntries);
            expect(onRes.allByRelNormalizedUuids).toEqual(offRes.allByRelNormalizedUuids);
            expect(offRes.badJsonWarnCount).toBe(1);
            expect(onRes.badJsonWarnCount).toBe(1);
            expect(onRes.writtenHashes).toEqual(offRes.writtenHashes);
        } finally {
            if (tmpRoot && fs.existsSync(tmpRoot)) {
                fs.rmSync(tmpRoot, { recursive: true, force: true });
                tmpRoot = undefined;
            }
        }
    });
});
