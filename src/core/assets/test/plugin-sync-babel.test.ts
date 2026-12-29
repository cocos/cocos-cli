import { transformPluginScript } from '../asset-handler/assets/utils/script-compiler';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

describe('plugin transformPluginScript sync+skip fast path equivalence', () => {
    afterEach(() => {
        delete process.env.COCOS_PERF_PLUGIN_SYNC_BABEL;
        refreshPerfSwitchCache();
    });

    it('produces byte-identical code OFF vs ON across options, directives and auto-compact threshold', async () => {
        const cases: Array<{ code: string; options: Parameters<typeof transformPluginScript>[1] }> = [
            { code: 'var a = 1; function f(x){ return x + a; } window.res = f(3);', options: { simulateGlobals: ['window'], hideCommonJs: true, hideAmd: true } },
            { code: '"use strict";\n(function(){ var module = { exports: 1 }; define = null; console.log(module); })();', options: { simulateGlobals: ['console'], hideCommonJs: true, hideAmd: true } },
            { code: '/*\n' + 'line comment\n'.repeat(45000) + '*/\nconst v = 42;', options: { simulateGlobals: [], hideCommonJs: false, hideAmd: false } },
            { code: '"中文注释" ;\nlet u = "\\u4e2d文"; u += "!";', options: { simulateGlobals: ['u'], hideCommonJs: true, hideAmd: false } },
            { code: 'export const q = [1,2,3].map(n => n * 2);', options: { simulateGlobals: ['exports'], hideCommonJs: true, hideAmd: true } },
        ];
        for (const c of cases) {
            process.env.COCOS_PERF_PLUGIN_SYNC_BABEL = '0';
            refreshPerfSwitchCache();
            const off = await transformPluginScript(c.code, c.options);
            process.env.COCOS_PERF_PLUGIN_SYNC_BABEL = '1';
            refreshPerfSwitchCache();
            const on = await transformPluginScript(c.code, c.options);
            expect(on.code).toBe(off.code);
        }
    });

    it('rejects syntax errors in both modes', async () => {
        const bad = 'function ( {';
        for (const v of ['0', '1']) {
            process.env.COCOS_PERF_PLUGIN_SYNC_BABEL = v;
            refreshPerfSwitchCache();
            await expect(transformPluginScript(bad, { simulateGlobals: [], hideCommonJs: true, hideAmd: true })).rejects.toThrow();
        }
    });
});
