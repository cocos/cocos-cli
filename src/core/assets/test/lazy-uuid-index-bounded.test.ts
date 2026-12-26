import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildLazyUuidSourceIndex } from '../distributed/lazy-uuid-index';

describe('lazyUuidIndexBoundedIo switch and index equivalence', () => {
    const envKey = 'COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_IO';
    let savedEnv: string | undefined;
    let tmpDir: string;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w112-lazy-idx-'));
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (err) {
            console.warn('failed to clean tmpDir in test:', (err as Error)?.message || err);
        }
    });

    it('defaults to false when env unset and caches value until refreshPerfSwitchCache', () => {
        expect(isPerfSwitchEnabled('lazyUuidIndexBoundedIo')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('lazyUuidIndexBoundedIo')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('lazyUuidIndexBoundedIo')).toBe(true);
    });

    it('honors falsy values case-insensitively and truthy values', () => {
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'False', 'NO']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('lazyUuidIndexBoundedIo')).toBe(false);
        }
        for (const truthy of ['1', 'true', 'TRUE', 'yes']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('lazyUuidIndexBoundedIo')).toBe(true);
        }
    });

    it('produces identical uuid->source index to original mode, ignores node_modules, warns and skips unreadable/bad meta', async () => {
        const dbA = path.join(tmpDir, 'dbA');
        const dbB = path.join(tmpDir, 'dbB');
        fs.mkdirSync(path.join(dbA, 'sub'), { recursive: true });
        fs.mkdirSync(path.join(dbA, 'node_modules', 'pkg'), { recursive: true });
        fs.mkdirSync(path.join(dbB, 'nested', 'deep'), { recursive: true });

        const norm = (s: string) => s.replace(/\\/g, '/');
        const expectedA: Record<string, string> = {};
        for (let i = 0; i < 150; i++) {
            const name = `item-${i}.json`;
            const abs = i % 2 === 0 ? path.join(dbA, name) : path.join(dbA, 'sub', name);
            fs.writeFileSync(abs, 'content', 'utf8');
            const uuid = `11111111-0000-4000-8000-${String(i).padStart(12, '0')}`;
            fs.writeFileSync(abs + '.meta', JSON.stringify({ uuid, importer: 'json' }), 'utf8');
            expectedA[uuid] = norm(abs);
        }
        // node_modules meta should be ignored
        fs.writeFileSync(path.join(dbA, 'node_modules', 'pkg', 'skip.json'), 'x', 'utf8');
        fs.writeFileSync(path.join(dbA, 'node_modules', 'pkg', 'skip.json.meta'), JSON.stringify({ uuid: 'skipped-uuid' }), 'utf8');
        // .meta without uuid -> skipped without crash
        fs.writeFileSync(path.join(dbA, 'no-uuid.json.meta'), JSON.stringify({ importer: 'json' }), 'utf8');
        // malformed non-json without uuid pattern -> skipped without throwing
        fs.writeFileSync(path.join(dbA, 'broken.json.meta'), '{not valid json"', 'utf8');

        const expectedB: Record<string, string> = {};
        for (let i = 0; i < 20; i++) {
            const abs = path.join(dbB, 'nested', 'deep', `b${i}.txt`);
            fs.writeFileSync(abs, 'b', 'utf8');
            const uuid = `22222222-0000-4000-8000-${String(i).padStart(12, '0')}`;
            fs.writeFileSync(abs + '.meta', JSON.stringify({ uuid }), 'utf8');
            expectedB[uuid] = norm(abs);
        }

        const inputs = [
            { name: 'dbA', target: dbA },
            { name: 'dbB', target: dbB },
        ];
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const offRes = await buildLazyUuidSourceIndex(inputs);

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        warnSpy.mockClear();
        const onRes = await buildLazyUuidSourceIndex(inputs);

        expect(onRes).toEqual(offRes);
        expect(onRes.version).toBe(1);
        expect(Object.keys(onRes.dbs)).toEqual(['dbA', 'dbB']);
        expect(onRes.dbs.dbA).toEqual(expectedA);
        expect(onRes.dbs.dbB).toEqual(expectedB);
        expect(Object.prototype.hasOwnProperty.call(onRes.dbs.dbA, 'skipped-uuid')).toBe(false);
        expect(Object.values(onRes.dbs.dbA).some(v => v.includes('node_modules'))).toBe(false);
        // readFileSync failure path never throws and warns via console.warn (mock a file read error deterministically for a listed file)
        const errMetaPath = path.join(dbB, 'mock-err.json.meta');
        fs.writeFileSync(errMetaPath, JSON.stringify({ uuid: 'mock-err-uuid' }), 'utf8');
        const origReadFileSync = fs.readFileSync.bind(fs);
        const origReadFilePromise = fs.promises.readFile.bind(fs.promises);
        const isErrTarget = (t: any) => typeof t === 'string' && path.resolve(t) === path.resolve(errMetaPath);
        const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(((target: any, ...rest: any[]) => {
            if (isErrTarget(target)) {
                throw new Error('mock EACCES read failure');
            }
            return (origReadFileSync as any)(target, ...rest);
        }) as any);
        const readPrSpy = jest.spyOn(fs.promises, 'readFile').mockImplementation(((target: any, ...rest: any[]) => {
            if (isErrTarget(target)) {
                return Promise.reject(new Error('mock EACCES read failure'));
            }
            return (origReadFilePromise as any)(target, ...rest);
        }) as any);
        try {
            warnSpy.mockClear();
            const onRes2 = await buildLazyUuidSourceIndex(inputs);
            expect(onRes2.dbs.dbB).toEqual(expectedB);
            expect(warnSpy).toHaveBeenCalled();
            expect(warnSpy.mock.calls.some(args => String(args[0]).includes('mock EACCES read failure'))).toBe(true);

            process.env[envKey] = '0';
            refreshPerfSwitchCache();
            warnSpy.mockClear();
            const offRes2 = await buildLazyUuidSourceIndex(inputs);
            expect(offRes2.dbs.dbB).toEqual(expectedB);
            expect(warnSpy).toHaveBeenCalled();
        } finally {
            readSpy.mockRestore();
            readPrSpy.mockRestore();
        }
    });
});
