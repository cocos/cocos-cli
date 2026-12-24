import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

const modLoModulePath = require.resolve('@cocos/creator-programming-mod-lo/lib/mod-lo');
const { ModLo } = require(modLoModulePath);

function makeSilentLogger() {
    return {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        trace: () => {},
        log: () => {},
    };
}

describe('modLoResolveCache switch and mod-lo-swc resolve fs cache', () => {
    const envKey = 'COCOS_PERF_MODLO_RESOLVE_CACHE';
    let savedEnv: string | undefined;
    let tmpDirs: string[] = [];

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
        tmpDirs = [];
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    });

    function makeFixture(): { root: string; srcDir: string; aTs: string } {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modlo-rc-test-'));
        tmpDirs.push(root);
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture-root' }), 'utf8');

        const pkgDir = path.join(root, 'node_modules', 'demo-pkg');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'demo-pkg', main: 'index.js' }), 'utf8');
        fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = 1;\n', 'utf8');

        const cjsDir = path.join(root, 'node_modules', 'cjs-pkg');
        fs.mkdirSync(path.join(cjsDir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(cjsDir, 'package.json'), JSON.stringify({ name: 'cjs-pkg', main: 'lib/main.js' }), 'utf8');
        fs.writeFileSync(path.join(cjsDir, 'lib', 'main.js'), 'module.exports = 2;\n', 'utf8');

        const srcDir = path.join(root, 'src');
        fs.mkdirSync(srcDir, { recursive: true });
        const aTs = path.join(srcDir, 'a.ts');
        fs.writeFileSync(aTs, "import './b';\n", 'utf8');
        fs.writeFileSync(path.join(srcDir, 'b.ts'), 'export const b = 1;\n', 'utf8');
        return { root, srcDir, aTs };
    }

    function createModLo(assetPrefixDir: string): InstanceType<typeof ModLo> {
        const m = new ModLo({ _compressUUID: (u: string) => u, logger: makeSilentLogger() });
        m.setAssetPrefixes([pathToFileURL(assetPrefixDir).href]);
        return m;
    }

    it('wires mod-lo-swc junction and switch default / falsy semantics via perf-switches', () => {
        expect(modLoModulePath.replace(/\\/g, '/')).toContain('creator-programming-mod-lo-swc');
        expect(isPerfSwitchEnabled('modLoResolveCache')).toBe(false);
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('modLoResolveCache')).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('modLoResolveCache')).toBe(false);
        }
        expect(typeof createModLo('/tmp').clearResolveCache).toBe('function');
    });

    it('returns identical resolve outputs and error behavior for OFF and ON across ESM/extension-less/CJS/missing imports', () => {
        const { srcDir, aTs } = makeFixture();
        const aTsUrl = pathToFileURL(aTs);
        const jsUrl = pathToFileURL(aTs.replace(/\.ts$/, '.js'));
        const specs: Array<[string, URL, 'esm' | 'commonjs']> = [
            ['./b', aTsUrl, 'esm'],
            ['./b.ts', aTsUrl, 'esm'],
            ['demo-pkg', aTsUrl, 'esm'],
            ['cjs-pkg', jsUrl, 'commonjs'],
        ];

        const runFor = (val: string | undefined) => {
            if (val === undefined) delete process.env[envKey];
            else process.env[envKey] = val;
            const m = createModLo(srcDir);
            const okOut = specs.map(([s, from, t]) => {
                const r = m.resolve(s, from, t) as { isExternal: boolean; url?: URL; specifierOrURL?: string };
                return { isExternal: r.isExternal, href: r.url ? r.url.href : null, specOrUrl: r.specifierOrURL ?? null };
            });
            const errMsgs: string[] = [];
            for (const [badSpec, fromU, typeU] of [['./does-not-exist-xyz', aTsUrl, 'esm'], ['path', jsUrl, 'commonjs']] as Array<[string, URL, 'esm' | 'commonjs']>) {
                for (let i = 0; i < 2; i++) {
                    try {
                        m.resolve(badSpec, fromU, typeU);
                        errMsgs.push('NO_THROW');
                    } catch (e) {
                        errMsgs.push((e as Error).constructor.name);
                    }
                }
            }
            return { okOut, errMsgs };
        };

        const offRes = runFor('0');
        const onRes = runFor('1');
        expect(onRes).toEqual(offRes);
        for (let i = 0; i < offRes.errMsgs.length; i += 2) {
            expect(offRes.errMsgs[i]).toBe(offRes.errMsgs[i + 1]);
            expect(offRes.errMsgs[i]).not.toBe('NO_THROW');
        }
        expect(offRes.okOut[0].href).toContain('b.ts');
        expect(offRes.okOut[3].href).toContain('main.js');
    });

    it('ON significantly reduces statSync calls on shared directory/package scope lookups and clearResolveCache resets them', () => {
        const { srcDir } = makeFixture();
        const fromUrls = Array.from({ length: 24 }, (_, i) => pathToFileURL(path.join(srcDir, `mod${i}.ts`)));

        const fsExtra = require('fs-extra');
        const measure = (val: string) => {
            process.env[envKey] = val;
            const m = createModLo(srcDir);
            const spy = jest.spyOn(fsExtra, 'statSync');
            spy.mockClear();
            for (const u of fromUrls) m.resolve('demo-pkg', u, 'esm');
            const countPass1 = spy.mock.calls.length;
            spy.mockClear();
            for (const u of fromUrls) m.resolve('demo-pkg', u, 'esm');
            const countPass2 = spy.mock.calls.length;
            spy.mockClear();
            m.clearResolveCache();
            for (const u of fromUrls) m.resolve('demo-pkg', u, 'esm');
            const afterClearCalls = spy.mock.calls.length;
            spy.mockRestore();
            return { countPass1, countPass2, afterClearCalls };
        };

        const off = measure('0');
        const on = measure('1');
        expect(on.countPass1).toBeLessThan(off.countPass1);
        expect(on.countPass2).toBeLessThan(on.countPass1);
        expect(on.afterClearCalls).toBeGreaterThan(on.countPass2);
    });

    it('error-clears and setAssetPrefixes invalidate cached negative stat entries once files appear on disk', () => {
        const { srcDir } = makeFixture();
        process.env[envKey] = '1';
        const m = createModLo(srcDir);
        const aTsUrl = pathToFileURL(path.join(srcDir, 'a.ts'));

        expect(() => m.resolve('./later-mod', aTsUrl, 'esm')).toThrow();
        fs.writeFileSync(path.join(srcDir, 'later-mod.ts'), 'export const x = 1;\n', 'utf8');

        // First failure already cleared the whole resolve cache bag, so retry without manual clear must see the new file
        const r1 = m.resolve('./later-mod', aTsUrl, 'esm') as { url: URL };
        expect(r1.url.href.endsWith('later-mod.ts')).toBe(true);

        expect(() => m.resolve('./setter-mod', aTsUrl, 'esm')).toThrow();
        fs.writeFileSync(path.join(srcDir, 'setter-mod.ts'), 'export const y = 2;\n', 'utf8');
        m.setAssetPrefixes([pathToFileURL(srcDir).href]);
        const r2 = m.resolve('./setter-mod', aTsUrl, 'esm') as { url: URL };
        expect(r2.url.href.endsWith('setter-mod.ts')).toBe(true);
    });
});

