import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    buildLazyUuidSourceIndex,
    buildLazyUuidSourceIndexBounded,
    LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP,
} from '../distributed/lazy-uuid-index';

describe('lazyUuidIndexBoundedConcurrency switch and bounded index builder', () => {
    const envKey = 'COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_CONCURRENCY';
    const vooyaEnvKey = 'COCOS_PERF_VOOYA_META_FS';
    let savedEnv: string | undefined;
    let savedVooyaEnv: string | undefined;
    let tmpDir: string;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        savedVooyaEnv = process.env[vooyaEnvKey];
        delete process.env[envKey];
        // 本套件通过 mock fs.promises.readFile 验证 Node 路径并发度，固定关闭正交的 vooya 原生读取开关
        process.env[vooyaEnvKey] = '0';
        refreshPerfSwitchCache();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w113-lazy-bounded-'));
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
        expect(isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency')).toBe(false);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency')).toBe(false);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency')).toBe(true);
    });

    it('honors falsy values case-insensitively and truthy values', () => {
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'False', 'NO']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency')).toBe(false);
        }
        for (const truthy of ['1', 'true', 'TRUE', 'yes']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('lazyUuidIndexBoundedConcurrency')).toBe(true);
        }
    });

    function makeFixtureInputs(): Array<{ name: string; target: string }> {
        const inputs: Array<{ name: string; target: string }> = [];
        for (let d = 0; d < 3; d++) {
            const dir = path.join(tmpDir, `db${d}`);
            fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
            fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
            for (let i = 0; i < 50; i++) {
                const abs = i % 3 === 0 ? path.join(dir, 'sub', `m${i}.png`) : path.join(dir, `m${i}.png`);
                fs.writeFileSync(abs, 'x', 'utf8');
                const uuid = `w113-${d}-${String(i).padStart(4, '0')}`;
                fs.writeFileSync(abs + '.meta', JSON.stringify({ uuid }), 'utf8');
            }
            fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'skip.png.meta'), JSON.stringify({ uuid: `skip-${d}` }), 'utf8');
            inputs.push({ name: `db${d}`, target: dir });
        }
        return inputs;
    }

    it('produces identical index to OFF builder via buildLazyUuidSourceIndex env=0 vs env=1', async () => {
        const inputs = makeFixtureInputs();
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const offRes = await buildLazyUuidSourceIndex(inputs);

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const onRes = await buildLazyUuidSourceIndex(inputs);

        expect(onRes).toEqual(offRes);
        expect(onRes.version).toBe(1);
        expect(Object.keys(onRes.dbs)).toEqual(['db0', 'db1', 'db2']);
        expect(Object.keys(onRes.dbs.db0)).toHaveLength(50);
        for (const name of ['db0', 'db1', 'db2']) {
            expect(Object.keys(onRes.dbs[name]).some(k => k.startsWith('skip-'))).toBe(false);
        }
    });

    it('never exceeds globalCap concurrent readFile in flight (cap=8) and still matches OFF result', async () => {
        const inputs = makeFixtureInputs();
        const origRead = fs.promises.readFile.bind(fs.promises);
        let inFlight = 0;
        let maxInFlight = 0;
        jest.spyOn(fs.promises, 'readFile').mockImplementation(((...args: any[]) => {
            inFlight++;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            return new Promise((resolve, reject) => {
                setTimeout(() => {
                    (origRead as any)(...args).then((v: unknown) => {
                        inFlight--;
                        resolve(v);
                    }, (e: unknown) => {
                        inFlight--;
                        reject(e);
                    });
                }, 3);
            });
        }) as any);

        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        maxInFlight = 0;
        const offRes = await buildLazyUuidSourceIndex(inputs);
        const offMax = maxInFlight;

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        maxInFlight = 0;
        const onRes = await buildLazyUuidSourceIndex(inputs);
        const onMax = maxInFlight;

        expect(onRes).toEqual(offRes);
        expect(onMax).toBeLessThanOrEqual(LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP);
        expect(offMax).toBeGreaterThan(LAZY_UUID_INDEX_BOUNDED_CONCURRENCY_CAP);
    });

    it('warns via console.warn and skips unreadable meta without rejecting', async () => {
        const inputs = makeFixtureInputs();
        const badMeta = path.join(inputs[1].target, 'sub', 'm9.png.meta');
        expect(fs.existsSync(badMeta)).toBe(true);
        const origReadPr = fs.promises.readFile.bind(fs.promises);
        jest.spyOn(fs.promises, 'readFile').mockImplementation(((target: any, ...rest: any[]) => {
            if (typeof target === 'string' && path.resolve(target) === path.resolve(badMeta)) {
                return Promise.reject(new Error('mock EACCES w113'));
            }
            return (origReadPr as any)(target, ...rest);
        }) as any);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        const res = await buildLazyUuidSourceIndexBounded(inputs, 8);
        expect(warnSpy).toHaveBeenCalled();
        expect(warnSpy.mock.calls.some(args => String(args[0]).includes('mock EACCES w113'))).toBe(true);
        const found = Object.values(res.dbs.db1).some(v => v.endsWith('/m9.png') || v.endsWith('\\m9.png'));
        expect(found).toBe(false);
        expect(Object.keys(res.dbs.db1).length).toBe(49);
    });
});
