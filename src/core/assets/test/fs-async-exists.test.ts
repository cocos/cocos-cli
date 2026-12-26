import fs from 'fs';
import os from 'os';
import path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { fsExists, isFsAsyncExistsEnabled, FS_ASYNC_EXISTS_DEFAULT } from '@cocos/asset-db/dist/libs/filesystem';

describe('fsAsyncExists', () => {
    const key = 'COCOS_PERF_ASYNC_FS_EXISTS';
    let saved: string | undefined;
    let tmpDir: string | undefined;

    beforeEach(() => {
        saved = process.env[key];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
        refreshPerfSwitchCache();
        if (tmpDir && fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            tmpDir = undefined;
        }
    });

    it('defaults to enabled and matches central perf switch falsy parsing', () => {
        expect(FS_ASYNC_EXISTS_DEFAULT).toBe(true);
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', 'FALSE', ' 0\t', '1', 'true', 'on', 'random'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[key];
            else process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isFsAsyncExistsEnabled()).toBe(isPerfSwitchEnabled('fsAsyncExists'));
        }
    });

    it('matches sync existsSync semantics across existing, missing, directory, ENOTDIR and empty path inputs', async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w43-fsexists-'));
        const file = path.join(tmpDir, 'a.txt');
        const subFile = path.join(tmpDir, 'sub', 'b.json');
        fs.writeFileSync(file, 'hello');
        fs.mkdirSync(path.dirname(subFile), { recursive: true });
        fs.writeFileSync(subFile, '{}');
        const inputs = [file, subFile, tmpDir, path.dirname(subFile), path.join(tmpDir, 'missing.txt'), path.join(tmpDir, 'missing', 'deep.txt'), path.join(file, 'child'), ''];

        process.env[key] = '0';
        refreshPerfSwitchCache();
        const offResults = [];
        for (const p of inputs) offResults.push(await fsExists(p));

        process.env[key] = '1';
        refreshPerfSwitchCache();
        const onResults = [];
        const origDebug = console.debug;
        const debugCalls: unknown[][] = [];
        console.debug = (...args: unknown[]) => { debugCalls.push(args); };
        try {
            for (const p of inputs) onResults.push(await fsExists(p));
        } finally {
            console.debug = origDebug;
        }

        expect(onResults).toEqual(offResults);
        // Exact expected booleans: file, subFile, dir, subdir = true; missing x2, ENOTDIR, empty = false
        expect(onResults).toEqual([true, true, true, true, false, false, false, false]);

        // Non-ENOENT failures (ENOTDIR and invalid empty path if any non-ENOENT) should be debug-logged rather than silently swallowed
        for (const call of debugCalls) {
            expect(String(call[0])).toContain('[fs-async-exists]');
        }
    });
});
