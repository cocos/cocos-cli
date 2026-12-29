import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as moduleSystem from '@cocos/module-system';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildSystemJsInWorker } from '../programming/systemjs-build';

describe('system.js background worker build', () => {
    const key = 'COCOS_PERF_SYSTEMJS_BUILD_WORKER';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[key];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = savedEnv;
        }
        refreshPerfSwitchCache();
    });

    it('is enabled by default and obeys unified COCOS_PERF_* falsy values', () => {
        for (const raw of [undefined, '', '1', 'true', 'on', 'yes']) {
            if (raw === undefined) delete process.env[key];
            else process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('systemJsBuildWorker')).toBe(true);
        }
        for (const raw of ['0', 'false', 'off', 'no', ' FALSE ', 'Off']) {
            process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('systemJsBuildWorker')).toBe(false);
        }
    });

    it('builds system.js and source map byte-identical to direct moduleSystem.build at the same out path', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'systemjs-worker-test-'));
        const outFile = path.join(dir, 'system.js');
        try {
            await moduleSystem.build({
                out: outFile,
                minify: false,
                sourceMap: true,
                platform: 'web-mobile',
                editor: true,
            });
            const directJs = fs.readFileSync(outFile);
            const directMap = fs.readFileSync(outFile + '.map');
            fs.rmSync(outFile, { force: true });
            fs.rmSync(outFile + '.map', { force: true });

            await buildSystemJsInWorker(outFile);

            const workerJs = fs.readFileSync(outFile);
            const workerMap = fs.readFileSync(outFile + '.map');
            expect(workerJs.equals(directJs)).toBe(true);
            expect(workerMap.equals(directMap)).toBe(true);
            expect(crypto.createHash('sha256').update(workerJs).digest('hex'))
                .toBe(crypto.createHash('sha256').update(directJs).digest('hex'));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 90000);

    it('rejects and logs errors when worker module path cannot be loaded', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'systemjs-worker-err-'));
        const outFile = path.join(dir, 'system.js');
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await expect(buildSystemJsInWorker(outFile, path.join(dir, 'nonexistent-module.js'))).rejects.toThrow();
            expect(spy).toHaveBeenCalled();
        } finally {
            spy.mockRestore();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 30000);
});
