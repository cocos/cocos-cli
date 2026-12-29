import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { installQuickPackAsyncChunkWrite, uninstallQuickPackAsyncChunkWrite } from '../packer-driver/quick-pack-async-write';

const switchKey = 'COCOS_PERF_QUICK_PACK_ASYNC_CHUNK_WRITE';

function makeLogger() {
    return { debug: jest.fn(), error: jest.fn(), warn: jest.fn(), info: jest.fn() };
}

function makeQuickPack(workspace: string, buildEntries: Array<{ url: URL; code: string; map?: unknown }>) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { QuickPack } = require('@cocos/creator-programming-quick-pack/lib/quick-pack');
    const qp = new QuickPack({
        modLo: {},
        origin: workspace,
        workspace,
        logger: makeLogger(),
        verbose: false,
        sourceMaps: true,
    });
    const mw = (qp as any)._middleware;
    mw.lock = async () => async () => undefined;
    mw.unlock = async () => undefined;
    (qp as any)._resolveEntry = (specifier: string) => new URL(specifier);
    const byUrl = new Map(buildEntries.map(item => [item.url.href, item]));
    (qp as any)._getOrCreateInspectRecord = (url: URL) => {
        const item = byUrl.get(url.href)!;
        return {
            inspect: undefined,
            linkCb: () => {
                const chunkId = (qp as any)._addChunk(url, { code: item.code, map: item.map });
                (qp as any)._moduleRecords[url.href] = {
                    mTimestamp: 1700000000000,
                    chunkId,
                    imports: [],
                    type: 'esm',
                    resolutions: [],
                };
                return [];
            },
        };
    };
    return qp;
}

describe('quickPackAsyncChunkWrite deferred chunk writes', () => {
    let tmpRoot: string;
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[switchKey];
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-async-write-'));
        installQuickPackAsyncChunkWrite();
    });

    afterEach(() => {
        uninstallQuickPackAsyncChunkWrite();
        if (savedEnv === undefined) {
            delete process.env[switchKey];
        } else {
            process.env[switchKey] = savedEnv;
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('is defaultEnabled: true in central governance and honors falsy env values', () => {
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('quickPackAsyncChunkWrite')).toBe(true);
        for (const falsy of ['0', 'false', 'off', 'no', ' OFF ']) {
            process.env[switchKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('quickPackAsyncChunkWrite')).toBe(false);
        }
    });

    it('ON: uses async fs.promises.writeFile, no sync outputFileSync for chunks, and flushes exact bytes before build resolves', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const workspace = path.join(tmpRoot, 'ws-on');
        const entries = [
            { url: new URL('file:///C:/proj/src/a.ts'), code: 'System.register([], function() { return "α"; });', map: { version: 3, sources: ['a.ts'], mappings: 'AAAA' } },
            { url: new URL('file:///C:/proj/src/b.ts'), code: 'export default 123;', map: undefined },
        ];
        const qp = makeQuickPack(workspace, entries);
        const writeFileSpy = jest.spyOn(fs.promises, 'writeFile');
        const fsExtra = require('fs-extra');
        const outputFileSyncSpy = jest.spyOn(fsExtra, 'outputFileSync');

        const result = await qp.build([entries[0].url.href, entries[1].url.href], {});
        expect(result).toBeDefined();
        for (const item of entries) {
            const chunkId = (qp as any)._moduleRecords[item.url.href].chunkId as string;
            const jsPath = path.join(workspace, 'chunks', chunkId.slice(0, 2), `${chunkId}.js`);
            expect(fs.existsSync(jsPath)).toBe(true);
            const expectedJs = item.map ? `${item.code}\n//# sourceMappingURL=${path.basename(jsPath)}.map` : item.code;
            expect(fs.readFileSync(jsPath, 'utf8')).toBe(expectedJs);
            if (item.map) {
                expect(fs.readFileSync(jsPath + '.map', 'utf8')).toBe(JSON.stringify(item.map));
            }
            expect(writeFileSpy.mock.calls.some(c => path.resolve(String(c[0])) === path.resolve(jsPath))).toBe(true);
        }
        const chunkSyncWrites = outputFileSyncSpy.mock.calls.filter(c => String(c[0]).endsWith('.js') || String(c[0]).endsWith('.js.map'));
        expect(chunkSyncWrites).toHaveLength(0);
        expect(fs.existsSync(path.join(workspace, 'main-record.json'))).toBe(true);
        expect(fs.existsSync(path.join(workspace, 'assembly-record.json'))).toBe(true);
    });

    it('OFF: delegates to original addChunk and writes chunk synchronously during _inspect', async () => {
        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const workspace = path.join(tmpRoot, 'ws-off');
        const entries = [{ url: new URL('file:///C:/proj/src/c.ts'), code: 'export const c = 1;', map: undefined }];
        const qp = makeQuickPack(workspace, entries);
        const writeFileSpy = jest.spyOn(fs.promises, 'writeFile');
        let syncExistsInsideLink = false;
        const origGet = (qp as any)._getOrCreateInspectRecord;
        (qp as any)._getOrCreateInspectRecord = (url: URL) => {
            const rec = origGet(url);
            const origLink = rec.linkCb;
            rec.linkCb = () => {
                const deps = origLink();
                const chunkId = (qp as any)._moduleRecords[url.href].chunkId as string;
                const jsPath = path.join(workspace, 'chunks', chunkId.slice(0, 2), `${chunkId}.js`);
                syncExistsInsideLink = fs.existsSync(jsPath);
                return deps;
            };
            return rec;
        };
        await qp.build([entries[0].url.href], {});
        expect(syncExistsInsideLink).toBe(true);
        const chunkAsyncWrites = writeFileSpy.mock.calls.filter(c => String(c[0]).includes(`${path.sep}chunks${path.sep}`));
        expect(chunkAsyncWrites).toHaveLength(0);
    });

    it('ON and OFF produce byte-identical chunk files, maps and record JSONs', async () => {
        const entries = [
            { url: new URL('file:///C:/proj/src/m1.ts'), code: 'System.register([], function() {}); // 一', map: { version: 3, sources: ['m1.ts'], mappings: 'AAAA,BBBB' } },
            { url: new URL('file:///C:/proj/src/m2.ts'), code: 'System.register([], function() {});', map: undefined },
        ];
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const wsOn = path.join(tmpRoot, 'cmp-on');
        const qpOn = makeQuickPack(wsOn, entries);
        await qpOn.build(entries.map(e => e.url.href), {});

        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const wsOff = path.join(tmpRoot, 'cmp-off');
        const qpOff = makeQuickPack(wsOff, entries);
        await qpOff.build(entries.map(e => e.url.href), {});

        const listRel = (root: string): string[] => {
            const out: string[] = [];
            const walk = (d: string) => {
                for (const name of fs.readdirSync(d).sort()) {
                    const full = path.join(d, name);
                    if (fs.statSync(full).isDirectory()) walk(full);
                    else out.push(path.relative(root, full));
                }
            };
            walk(root);
            return out.sort();
        };
        const relOn = listRel(wsOn);
        const relOff = listRel(wsOff);
        expect(relOn).toEqual(relOff);
        for (const rel of relOn) {
            if (rel.endsWith('main-record.json') || rel.endsWith('assembly-record.json')) {
                const a = JSON.parse(fs.readFileSync(path.join(wsOn, rel), 'utf8'));
                const b = JSON.parse(fs.readFileSync(path.join(wsOff, rel), 'utf8'));
                if (a.chunks) {
                    for (const k of Object.keys(a.chunks)) {
                        a.chunks[k].timestamp = 0;
                        b.chunks[k].timestamp = 0;
                    }
                }
                expect(a).toEqual(b);
            } else {
                expect(fs.readFileSync(path.join(wsOn, rel))).toEqual(fs.readFileSync(path.join(wsOff, rel)));
            }
        }
    });

    it('ON: propagates async write failure from build with console.error instead of swallowing it', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const workspace = path.join(tmpRoot, 'ws-err');
        const entries = [{ url: new URL('file:///C:/proj/src/err.ts'), code: 'export const err = 1;', map: undefined }];
        const qp = makeQuickPack(workspace, entries);
        const origWriteFile = fs.promises.writeFile.bind(fs.promises);
        const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockImplementation(async (filePath: any, data?: any, options?: any) => {
            const s = String(filePath);
            if (s.endsWith('.js') && s.includes(`${path.sep}chunks${path.sep}`)) {
                throw new Error('simulated-chunk-write-failure');
            }
            return origWriteFile(filePath, data, options);
        });
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await expect(qp.build([entries[0].url.href], {})).rejects.toThrow('simulated-chunk-write-failure');
        expect(errSpy).toHaveBeenCalled();
        expect(writeSpy).toHaveBeenCalled();
    });
});
