import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    fsExists,
    isFsExistsAsyncStatEnabled,
    FS_EXISTS_ASYNC_STAT_DEFAULT,
} from '@cocos/asset-db/dist/libs/filesystem';

describe('fsExistsAsyncStat exists via stat throwIfNoEntry:false', () => {
    const switchKey = 'COCOS_PERF_FS_EXISTS_ASYNC_STAT';
    const baseKey = 'COCOS_PERF_ASYNC_FS_EXISTS';
    let savedStat: string | undefined;
    let savedBase: string | undefined;
    let tmpDir: string;

    beforeEach(() => {
        savedStat = process.env[switchKey];
        savedBase = process.env[baseKey];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-exists-stat-'));
    });

    afterEach(() => {
        if (savedStat === undefined) delete process.env[switchKey];
        else process.env[switchKey] = savedStat;
        if (savedBase === undefined) delete process.env[baseKey];
        else process.env[baseKey] = savedBase;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('is defaultEnabled: true in central governance and local helper matches central falsy parsing', () => {
        expect(FS_EXISTS_ASYNC_STAT_DEFAULT).toBe(true);
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', '1', 'true', 'random'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[switchKey];
            else process.env[switchKey] = raw;
            refreshPerfSwitchCache();
            expect(isFsExistsAsyncStatEnabled()).toBe(isPerfSwitchEnabled('fsExistsAsyncStat'));
        }
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fsExistsAsyncStat')).toBe(true);
    });

    it('uses fs.promises.stat and zero fs.promises.access when ON; identical booleans to access and existsSync paths', async () => {
        const file = path.join(tmpDir, 'a.txt');
        const subFile = path.join(tmpDir, 'sub', 'b.json');
        fs.writeFileSync(file, 'hello');
        fs.mkdirSync(path.dirname(subFile), { recursive: true });
        fs.writeFileSync(subFile, '{}');
        const inputs = [file, subFile, tmpDir, path.dirname(subFile), path.join(tmpDir, 'missing.txt'), path.join(tmpDir, 'missing', 'deep.txt'), path.join(file, 'child'), ''];

        process.env[baseKey] = '0';
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const existsSyncResults = [];
        for (const p of inputs) existsSyncResults.push(await fsExists(p));

        process.env[baseKey] = '1';
        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const accessResults = [];
        for (const p of inputs) accessResults.push(await fsExists(p));

        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const statSpy = jest.spyOn(require('node:fs').promises, 'stat');
        const accessSpy = jest.spyOn(require('node:fs').promises, 'access');
        const statResults = [];
        try {
            for (const p of inputs) statResults.push(await fsExists(p));
        } finally {
            statSpy.mockRestore();
            accessSpy.mockRestore();
        }

        expect(statResults).toEqual(accessResults);
        expect(statResults).toEqual(existsSyncResults);
        expect(statResults).toEqual([true, true, true, true, false, false, false, false]);
    });

    it('calls stat with throwIfNoEntry:false and zero access on stat path, and zero stat on access fallback', async () => {
        const file = path.join(tmpDir, 'real.bin');
        fs.writeFileSync(file, Buffer.from([1, 2, 3]));
        process.env[baseKey] = '1';
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const statSpy = jest.spyOn(require('node:fs').promises, 'stat');
        const accessSpy = jest.spyOn(require('node:fs').promises, 'access');
        try {
            expect(await fsExists(file)).toBe(true);
            expect(await fsExists(file + '.missing')).toBe(false);
            expect(statSpy).toHaveBeenCalledTimes(2);
            expect(statSpy.mock.calls[0][1]).toMatchObject({ throwIfNoEntry: false });
            expect(accessSpy).toHaveBeenCalledTimes(0);
        } finally {
            statSpy.mockRestore();
            accessSpy.mockRestore();
        }

        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const statSpy2 = jest.spyOn(require('node:fs').promises, 'stat');
        const accessSpy2 = jest.spyOn(require('node:fs').promises, 'access');
        try {
            expect(await fsExists(file)).toBe(true);
            expect(await fsExists(file + '.missing')).toBe(false);
            expect(accessSpy2).toHaveBeenCalledTimes(2);
            expect(statSpy2).toHaveBeenCalledTimes(0);
        } finally {
            statSpy2.mockRestore();
            accessSpy2.mockRestore();
        }
    });
});
