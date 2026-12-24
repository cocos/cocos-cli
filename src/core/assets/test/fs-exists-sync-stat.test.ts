import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

const fsModulePath = path.resolve(__dirname, '../../../../packages/asset-db/dist/libs/filesystem/index.js');
const fsMod = require(fsModulePath);

describe('fsExistsSyncStat switch and asset-db existence equivalence', () => {
    const envKey = 'COCOS_PERF_FS_EXISTS_SYNC_STAT';
    let savedEnv: string | undefined;
    let tmpDir = '';

    beforeEach(() => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            tmpDir = '';
        }
    });

    it('defaults to disabled and honors falsy values 0/false/off/no', () => {
        expect(isPerfSwitchEnabled('fsExistsSyncStat')).toBe(false);
        expect(fsMod.isFsExistsSyncStatEnabled()).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fsExistsSyncStat')).toBe(false);
            expect(fsMod.isFsExistsSyncStatEnabled()).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fsExistsSyncStat')).toBe(true);
        expect(fsMod.isFsExistsSyncStatEnabled()).toBe(true);
    });

    it('matches async fs.promises.stat fsExists results across existing, missing and ENOTDIR paths', async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-sync-stat-'));
        const fileA = path.join(tmpDir, 'a.txt');
        const dirSub = path.join(tmpDir, 'sub');
        const fileB = path.join(dirSub, 'b.txt');
        fs.writeFileSync(fileA, 'hello');
        fs.mkdirSync(dirSub);
        fs.writeFileSync(fileB, 'world');

        const candidates: Array<[string, boolean]> = [
            [fileA, true],
            [dirSub, true],
            [dirSub + path.sep, true],
            [fileB, true],
            [path.join(tmpDir, 'missing.txt'), false],
            [path.join(dirSub, 'missing', 'deep', 'x.json'), false],
            [path.join(fileA, 'child'), false],
            [fileA + path.sep, false],
            [path.join(tmpDir, '..', path.basename(tmpDir), 'a.txt'), true],
        ];

        process.env[envKey] = '0';
        const offResults: boolean[] = [];
        for (const [p] of candidates) {
            offResults.push(await fsMod.fsExists(p));
        }

        process.env[envKey] = '1';
        const onResults: boolean[] = [];
        for (const [p] of candidates) {
            onResults.push(fsMod.fsExistsSyncStatPath(p));
            expect(await fsMod.fsExists(p)).toBe(onResults[onResults.length - 1]);
        }

        expect(onResults).toEqual(offResults);
        for (let i = 0; i < candidates.length; i++) {
            const p = candidates[i][0];
            let nativeExpected = false;
            try {
                nativeExpected = (fs.statSync as unknown as (target: string, options: { throwIfNoEntry: boolean }) => fs.Stats | undefined)(p, { throwIfNoEntry: false }) !== undefined;
            } catch {
                nativeExpected = false;
            }
            expect(onResults[i]).toBe(nativeExpected);
        }
        // Unambiguous cases keep exact documented booleans
        expect(onResults[0]).toBe(true);
        expect(onResults[1]).toBe(true);
        expect(onResults[4]).toBe(false);
        expect(onResults[5]).toBe(false);
        expect(onResults[6]).toBe(false);
    });
});
