import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NodeMod = require('node:module') as {
    _cache: Record<string, { exports: unknown } | undefined>;
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
};
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../perf-switches';
import { isCjsBundleDistEnvEnabled } from '../cjs-bundle-bootstrap';
import { installCjsBundleLoader, getCjsBundleLoaderStats, isCjsBundleLoaderInstalled } from '../cjs-bundle-loader';

describe('cjsBundleDist switch and CJS table bundle loader', () => {
    const envKey = 'COCOS_PERF_CJS_BUNDLE_DIST';
    let savedEnv: string | undefined;
    let tmpDirs: string[] = [];
    let uninstallers: Array<() => void> = [];
    let touchedCacheFiles: string[] = [];
    const origLoad = NodeMod._load;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        for (const u of uninstallers.splice(0).reverse()) {
            try { u(); } catch (e) { console.warn('test uninstall failed: ' + String(e)); }
        }
        for (const f of touchedCacheFiles.splice(0)) {
            try { delete NodeMod._cache[f]; } catch (e) { console.warn('test cache cleanup failed: ' + String(e)); }
        }
        expect(NodeMod._load).toBe(origLoad);
        expect(isCjsBundleLoaderInstalled()).toBe(false);
        for (const d of tmpDirs.splice(0)) {
            try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { console.warn('tmp cleanup failed: ' + String(e)); }
        }
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('defaults to false and honors falsy/truthy values and cache refresh', () => {
        expect(isPerfSwitchEnabled('cjsBundleDist')).toBe(false);
        expect(isCjsBundleDistEnvEnabled(undefined)).toBe(false);
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'False', 'NO']) {
            process.env[envKey] = falsy;
            expect(isCjsBundleDistEnvEnabled()).toBe(false);
            expect(isPerfSwitchEnabled('cjsBundleDist')).toBe(false);
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('cjsBundleDist')).toBe(false);
        }
        for (const truthy of ['1', 'true', 'TRUE', 'yes']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('cjsBundleDist')).toBe(true);
            expect(isCjsBundleDistEnvEnabled()).toBe(true);
        }
    });

    it('loads mapped modules from bundle with singleton cache, __dirname, JSON, Module._cache pre-existing identity and native fallback', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cjs-bundle-loader-test-'));
        tmpDirs.push(tmp);
        const baseDir = path.join(tmp, 'dist', 'core', 'base');
        fs.mkdirSync(baseDir, { recursive: true });
        const absA = path.join(baseDir, 'modA.js');
        const absB = path.join(baseDir, 'modB.js');
        const absPlain = path.join(baseDir, 'plain.js');
        fs.writeFileSync(absA, '// fixture module written to disk\n');
        fs.writeFileSync(absB, 'module.exports = { tag: "native-b" };\n');
        fs.writeFileSync(absPlain, 'module.exports = { tag: "native-plain" };\n');
        fs.writeFileSync(path.join(baseDir, 'data.json'), JSON.stringify({ name: 'pack-fixture', count: 3 }));
        touchedCacheFiles.push(absA, absB, absPlain);

        const sentinelB = { tag: 'pre-existing-cache-b' };
        (NodeMod._cache as Record<string, unknown>)[absB] = { id: absB, filename: absB, exports: sentinelB, loaded: true, children: [] };

        let modAFactoryCalls = 0;
        const st = installCjsBundleLoader({
            cliRoot: tmp,
            bundleObject: {
                role: 'test',
                modules: {
                    'dist/core/base/modA.js': (req, moduleObj, _exports, _fn, dn) => {
                        modAFactoryCalls++;
                        const bObj = req('./modB') as Record<string, unknown>;
                        const jsonObj = req('./data.json') as Record<string, unknown>;
                        const selfAgain = req(absA) as Record<string, unknown>;
                        moduleObj.exports = { b: bObj, j: jsonObj, dn, selfOk: selfAgain === moduleObj.exports };
                    },
                },
                json: {
                    'dist/core/base/data.json': { name: 'pack-fixture', count: 3 },
                },
                edges: {
                    'dist/core/base/modA.js': { './modB': 'dist/core/base/modB.js' },
                },
            },
        });
        uninstallers.push(() => {
            st.uninstall();
            for (const k of st.cache.keys()) {
                const f = path.join(tmp, k.replace(/^json:/, ''));
                try { delete NodeMod._cache[f]; } catch (e) { console.warn('state cache del failed: ' + String(e)); }
            }
        });

        const a1 = NodeMod._load(absA, null, false) as { b: unknown; j: { name: string }; dn: string; selfOk: boolean };
        const a2 = NodeMod._load(absA, null, false) as typeof a1;
        expect(a1).toBe(a2);
        expect(modAFactoryCalls).toBe(1);
        expect(a1.b).toBe(sentinelB);
        expect(a1.j).toEqual({ name: 'pack-fixture', count: 3 });
        expect(a1.dn).toBe(baseDir);
        expect(getCjsBundleLoaderStats().loadHits).toBeGreaterThanOrEqual(2);

        // Unmapped file falls back to native loading
        const plain = require(absPlain) as { tag: string };
        expect(plain.tag).toBe('native-plain');
    });
});
