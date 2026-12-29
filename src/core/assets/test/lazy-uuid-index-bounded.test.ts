import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildLazyUuidSourceIndex, buildLazyUuidSourceIndexInWorker } from '../distributed/lazy-uuid-index';
import { DistributedImportPool } from '../distributed/pool';

describe('lazyUuidIndexBoundedIo worker-0 offload switch and bounded index builder', () => {
    const envKey = 'COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_IO';
    const vooyaEnvKey = 'COCOS_PERF_VOOYA_META_FS';
    let savedEnv: string | undefined;
    let savedVooyaEnv: string | undefined;
    let tmpDir: string;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        savedVooyaEnv = process.env[vooyaEnvKey];
        delete process.env[envKey];
        // 本套件通过 mock fs.promises.readFile 注入读取失败，固定关闭正交的 vooya 原生读取开关
        process.env[vooyaEnvKey] = '0';
        refreshPerfSwitchCache();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w112-lazy-offload-'));
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        if (savedVooyaEnv === undefined) delete process.env[vooyaEnvKey];
        else process.env[vooyaEnvKey] = savedVooyaEnv;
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

    function makeFixtures(): { inputs: Array<{ name: string; target: string }>; expectedA: Record<string, string>; expectedB: Record<string, string> } {
        const norm = (s: string) => s.replace(/\\/g, '/');
        const dbA = path.join(tmpDir, 'dbA');
        const dbB = path.join(tmpDir, 'dbB');
        fs.mkdirSync(path.join(dbA, 'sub'), { recursive: true });
        fs.mkdirSync(path.join(dbA, 'node_modules', 'pkg'), { recursive: true });
        fs.mkdirSync(path.join(dbB, 'nested'), { recursive: true });

        const expectedA: Record<string, string> = {};
        for (let i = 0; i < 60; i++) {
            const abs = i % 2 === 0 ? path.join(dbA, `a${i}.json`) : path.join(dbA, 'sub', `a${i}.json`);
            fs.writeFileSync(abs, 'x', 'utf8');
            const uuid = `11111111-0000-4000-8000-${String(i).padStart(12, '0')}`;
            fs.writeFileSync(abs + '.meta', JSON.stringify({ uuid }), 'utf8');
            expectedA[uuid] = norm(abs);
        }
        fs.writeFileSync(path.join(dbA, 'node_modules', 'pkg', 's.json'), 'x', 'utf8');
        fs.writeFileSync(path.join(dbA, 'node_modules', 'pkg', 's.json.meta'), JSON.stringify({ uuid: 'skip-me' }), 'utf8');
        fs.writeFileSync(path.join(dbA, 'nouuid.json.meta'), JSON.stringify({ importer: 'json' }), 'utf8');

        const expectedB: Record<string, string> = {};
        for (let i = 0; i < 25; i++) {
            const abs = path.join(dbB, 'nested', `b${i}.txt`);
            fs.writeFileSync(abs, 'b', 'utf8');
            const uuid = `22222222-0000-4000-8000-${String(i).padStart(12, '0')}`;
            fs.writeFileSync(abs + '.meta', JSON.stringify({ uuid }), 'utf8');
            expectedB[uuid] = norm(abs);
        }
        return { inputs: [{ name: 'dbA', target: dbA }, { name: 'dbB', target: dbB }], expectedA, expectedB };
    }

    it('buildLazyUuidSourceIndexInWorker produces identical index to original builder and ignores node_modules', async () => {
        const { inputs, expectedA, expectedB } = makeFixtures();
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const mainRes = await buildLazyUuidSourceIndex(inputs);
        const workerRes = await buildLazyUuidSourceIndexInWorker(inputs, 16);

        expect(workerRes).toEqual(mainRes);
        expect(workerRes.version).toBe(1);
        expect(Object.keys(workerRes.dbs)).toEqual(['dbA', 'dbB']);
        expect(workerRes.dbs.dbA).toEqual(expectedA);
        expect(workerRes.dbs.dbB).toEqual(expectedB);
        expect(Object.prototype.hasOwnProperty.call(workerRes.dbs.dbA, 'skip-me')).toBe(false);
        expect(Object.values(workerRes.dbs.dbA).some(v => v.includes('node_modules'))).toBe(false);
    });

    it('both builders warn via console.warn and skip meta whose readFile rejects', async () => {
        const { inputs, expectedA, expectedB } = makeFixtures();
        const badMeta = path.join(inputs[0].target, 'sub', 'a7.json.meta');
        const norm = (s: string) => s.replace(/\\/g, '/');
        const origReadPr = fs.promises.readFile.bind(fs.promises);
        jest.spyOn(fs.promises, 'readFile').mockImplementation(((target: any, ...rest: any[]) => {
            if (typeof target === 'string' && path.resolve(target) === path.resolve(badMeta)) {
                return Promise.reject(new Error('mock EACCES'));
            }
            return (origReadPr as any)(target, ...rest);
        }) as any);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        const expectUuidMissing = '11111111-0000-4000-8000-000000000007';
        const expA = { ...expectedA };
        delete expA[expectUuidMissing];
        expect(expectedA[expectUuidMissing]).toBe(norm(badMeta.slice(0, -'.meta'.length)));

        warnSpy.mockClear();
        const mainRes = await buildLazyUuidSourceIndex(inputs);
        expect(Object.prototype.hasOwnProperty.call(mainRes.dbs.dbA, expectUuidMissing)).toBe(false);
        expect(warnSpy).toHaveBeenCalled();

        warnSpy.mockClear();
        const workerRes = await buildLazyUuidSourceIndexInWorker(inputs, 8);
        expect(workerRes.dbs.dbA).toEqual(expA);
        expect(workerRes.dbs.dbB).toEqual(expectedB);
        expect(warnSpy).toHaveBeenCalled();
        expect(warnSpy.mock.calls.some(args => String(args[0]).includes('mock EACCES'))).toBe(true);
    });

    it('pool.sendControlToSlot sends only to target slot and lazy-uuid-index-built message triggers onLazyUuidIndexBuilt callback', async () => {
        const cp = require('child_process') as typeof import('child_process');
        const children: any[] = [];
        jest.spyOn(cp, 'fork').mockImplementation(() => {
            const c: any = new EventEmitter();
            c.sent = [];
            c.send = jest.fn((msg: any, cb?: (err?: Error) => void) => {
                c.sent.push(msg);
                if (cb) cb();
            });
            c.kill = jest.fn(() => { c.emit('exit', 0); });
            children.push(c);
            return c;
        });

        const pool = new DistributedImportPool(2, 1, 60_000);
        try {
            pool.start({ projectPath: '/tmp/p', dbs: [] } as any);
            for (const c of children) c.emit('message', { type: 'ready' });
            const cbSpy = jest.fn();
            pool.onLazyUuidIndexBuilt = cbSpy;

            const dispatched = pool.sendControlToSlot(0, { type: 'build-lazy-uuid-index', path: '/tmp/idx.json', inputs: [] });
            expect(dispatched).toBe(true);
            expect(children[0].sent.some((m: any) => m.type === 'build-lazy-uuid-index')).toBe(true);
            expect(children[1].sent.some((m: any) => m.type === 'build-lazy-uuid-index')).toBe(false);

            children[0].emit('message', { type: 'lazy-uuid-index-built', path: '/tmp/idx.json', ms: 88 });
            expect(cbSpy).toHaveBeenCalledTimes(1);
            expect(cbSpy.mock.calls[0][0]).toMatchObject({ path: '/tmp/idx.json', ms: 88 });

            // Broken / out-of-range slot warns via console.warn rather than throwing
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            expect(pool.sendControlToSlot(99, { type: 'noop' })).toBe(false);
            expect(warnSpy).toHaveBeenCalled();
        } finally {
            await pool.dispose();
        }
    });
});
