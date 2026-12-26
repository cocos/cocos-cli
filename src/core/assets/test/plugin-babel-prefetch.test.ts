import fs from 'fs';
import os from 'os';
import path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { transformPluginScript } from '../asset-handler/assets/utils/script-compiler';
import {
    schedulePluginScriptPrefetches,
    consumePluginScriptPrefetch,
    getPluginPrefetchActiveWorkerCountForTest,
} from '../asset-handler/assets/utils/plugin-babel-prefetch';

async function waitForWorkersIdle(timeoutMs = 15000): Promise<void> {
    const start = Date.now();
    while (getPluginPrefetchActiveWorkerCountForTest() > 0 && Date.now() - start < timeoutMs) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(getPluginPrefetchActiveWorkerCountForTest()).toBe(0);
}

describe('pluginBabelWorkerPrefetch', () => {
    const key = 'COCOS_PERF_PLUGIN_BABEL_WORKER_PREFETCH';
    let saved: string | undefined;
    let tmpRoot: string | undefined;

    beforeEach(() => {
        saved = process.env[key];
        refreshPerfSwitchCache();
    });

    afterEach(async () => {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
        refreshPerfSwitchCache();
        await waitForWorkersIdle();
        if (tmpRoot && fs.existsSync(tmpRoot)) {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
            tmpRoot = undefined;
        }
    });

    it('defaults to enabled and matches central switch falsy parsing', () => {
        const cases: Array<string | undefined> = [undefined, '', '0', 'false', 'off', 'no', ' OFF ', '1', 'true', 'yes'];
        for (const raw of cases) {
            if (raw === undefined) delete process.env[key];
            else process.env[key] = raw;
            refreshPerfSwitchCache();
            const expected = raw === undefined || raw === '' ? true : !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
            expect(isPerfSwitchEnabled('pluginBabelWorkerPrefetch')).toBe(expected);
        }
    }, 20000);

    it('switch off: schedule is no-op and consume runs original transformPluginScript', async () => {
        process.env[key] = '0';
        refreshPerfSwitchCache();
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w42-pb-off-'));
        const file = path.join(tmpRoot, 'p.js');
        const code = 'const a = 1; function f(x) { return x + a; }';
        fs.writeFileSync(file, code);
        fs.writeFileSync(file + '.meta', JSON.stringify({ userData: { isPlugin: true } }));
        schedulePluginScriptPrefetches([file]);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(getPluginPrefetchActiveWorkerCountForTest()).toBe(0);

        const opts = { simulateGlobals: [], hideCommonJs: true, hideAmd: true };
        const viaConsume = await consumePluginScriptPrefetch(file, opts, code);
        const direct = await transformPluginScript(code, opts);
        expect(viaConsume.code).toBe(direct.code);
        expect(getPluginPrefetchActiveWorkerCountForTest()).toBe(0);
    }, 30000);

    it('switch on: prefetches via real workers with byte-identical Babel output and disposes workers afterwards', async () => {
        process.env[key] = '1';
        refreshPerfSwitchCache();
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w42-pb-on-'));
        const file1 = path.join(tmpRoot, 'gpu-like.js');
        const file2 = path.join(tmpRoot, 'lite-like.js');
        const code1 = '"use strict";\nconst lib = { run(n) { return n * 2; } };\nwindow.libA = lib;\n' + '// filler comment\n'.repeat(2000);
        const code2 = 'function Node(x){ this.x = x; }\nNode.prototype.v = function(){ return this.x; };\n' + '/* pad */\n'.repeat(1500);
        fs.writeFileSync(file1, code1);
        fs.writeFileSync(file1 + '.meta', JSON.stringify({ userData: { isPlugin: true, simulateGlobals: ['window'] } }));
        fs.writeFileSync(file2, code2);
        fs.writeFileSync(file2 + '.meta', JSON.stringify({ userData: { isPlugin: true } }));
        const plainJs = path.join(tmpRoot, 'normal.js');
        fs.writeFileSync(plainJs, 'var normal = 1;');
        fs.writeFileSync(plainJs + '.meta', JSON.stringify({ userData: { isPlugin: false } }));

        schedulePluginScriptPrefetches([file1, file2, plainJs]);

        const opts1 = { simulateGlobals: ['window'], hideCommonJs: true, hideAmd: true };
        const opts2 = { simulateGlobals: [], hideCommonJs: true, hideAmd: true };
        // consume immediately while prefetch may still be running to exercise promise await path
        const res1 = await consumePluginScriptPrefetch(file1, opts1, code1);
        const res2 = await consumePluginScriptPrefetch(file2, opts2, code2);
        const direct1 = await transformPluginScript(code1, opts1);
        const direct2 = await transformPluginScript(code2, opts2);
        expect(res1.code).toBe(direct1.code);
        expect(res2.code).toBe(direct2.code);
        await waitForWorkersIdle(15000);
    }, 40000);

    it('falls back to main thread transform when source code changed after scheduling', async () => {
        process.env[key] = '1';
        refreshPerfSwitchCache();
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w42-pb-chg-'));
        const file = path.join(tmpRoot, 'changing.js');
        const originalCode = 'var originalToken = 111;';
        const changedCode = 'var changedToken = 999;';
        fs.writeFileSync(file, originalCode);
        fs.writeFileSync(file + '.meta', JSON.stringify({ userData: { isPlugin: true } }));
        schedulePluginScriptPrefetches([file]);

        // Pass different current code to simulate source modification before consumption
        const opts = { simulateGlobals: [], hideCommonJs: true, hideAmd: true };
        const res = await consumePluginScriptPrefetch(file, opts, changedCode);
        const expected = await transformPluginScript(changedCode, opts);
        expect(res.code).toBe(expected.code);
        expect(res.code).not.toContain('111');
        await waitForWorkersIdle(15000);
    }, 40000);
});
