import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModLo } from '@cocos/creator-programming-mod-lo/lib/mod-lo';
import { ModuleNotFoundError } from '@cocos/creator-programming-mod-lo/lib/resolver/resolve-error';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { installModLoResolveResultMemo, type ModLoResolveMemoHandle } from '../packer-driver/module-resolve-memo';
import { attachModuleResolutionDiagnostics } from '../packer-driver/module-resolution-diagnostics';

const ENV_KEY = 'COCOS_PERF_PACKER_RESOLVE_MEMO';
type ModLoResolve = ModLo['resolve'];
type ResolveReturn = ReturnType<ModLoResolve>;

interface FakeModLo {
    resolve: ModLoResolve;
    resolveMock: jest.Mock;
    clearResolveCache: jest.Mock;
    setImportMap: jest.Mock;
    setLoadMappings: jest.Mock;
    setExtraExportsConditions: jest.Mock;
    setExternals: jest.Mock;
    setAssetPrefixes: jest.Mock;
}

function createFakeModLo(impl?: (specifier: string, from?: URL, fromType?: string) => ResolveReturn): FakeModLo {
    const resolveMock = jest.fn(impl || ((specifier: string, from?: URL) => ({
        isExternal: false as const,
        url: new URL(specifier.replace(/^\.\//, ''), from || 'file:///proj/assets/main.ts'),
    })));
    return {
        resolve: resolveMock as unknown as ModLoResolve,
        resolveMock,
        clearResolveCache: jest.fn(),
        setImportMap: jest.fn(),
        setLoadMappings: jest.fn(),
        setExtraExportsConditions: jest.fn(),
        setExternals: jest.fn(),
        setAssetPrefixes: jest.fn(),
    };
}

describe('packerResolveResultMemo (installModLoResolveResultMemo)', () => {
    const savedEnv = process.env[ENV_KEY];
    const handles: ModLoResolveMemoHandle[] = [];

    afterEach(() => {
        handles.length = 0;
        if (savedEnv === undefined) {
            delete process.env[ENV_KEY];
        } else {
            process.env[ENV_KEY] = savedEnv;
        }
        refreshPerfSwitchCache();
    });

    test('switch central definition defaults to false and parses falsy/truthy strings', () => {
        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('packerResolveResultMemo')).toBe(false);
        for (const v of ['0', 'false', 'OFF', 'no']) {
            process.env[ENV_KEY] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('packerResolveResultMemo')).toBe(false);
        }
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('packerResolveResultMemo')).toBe(true);
    });

    test('memoizes exact (specifier, from, fromType) hits and returns shallow-copied results', () => {
        const m = createFakeModLo();
        const h = installModLoResolveResultMemo(m);
        handles.push(h);
        const from = new URL('file:///proj/assets/a.ts');

        const r1 = m.resolve('./b', from, 'esm');
        const r2 = m.resolve('./b', from, 'esm');
        expect(m.resolveMock).toHaveBeenCalledTimes(1);
        expect(r1).not.toBe(r2);
        expect(r1).toEqual(r2);
        expect(h.size()).toBe(1);

        m.resolve('./b', from, 'commonjs');
        m.resolve('./b', new URL('file:///proj/assets/other.ts'), 'esm');
        m.resolve('./c', from, 'esm');
        expect(m.resolveMock).toHaveBeenCalledTimes(4);
        expect(h.size()).toBe(4);
    });

    test('distinguishes undefined from vs default and preserves `this` binding for underlying resolve', () => {
        const m = createFakeModLo(function (this: unknown, specifier: string) {
            expect(this).toBe(m);
            return { isExternal: false as const, url: new URL(`file:///proj/${specifier}.js`) };
        });
        installModLoResolveResultMemo(m);
        m.resolve('entry', undefined, 'esm');
        m.resolve('entry', undefined, 'esm');
        m.resolve('entry', undefined, undefined);
        // undefined fromType and explicit 'esm' with undefined from are distinct keys in our key builder: 2 unique keys -> 2 underlying calls
        expect(m.resolveMock).toHaveBeenCalledTimes(2);
    });

    test('failures are never cached and any error clears entire memo', () => {
        let failB = true;
        const m = createFakeModLo(((specifier: string, from?: URL) => {
            if (specifier === './miss' && failB) {
                throw new ModuleNotFoundError(specifier, from || new URL('file:///proj/assets/main.ts'));
            }
            return { isExternal: false as const, url: new URL(specifier.replace(/^\.\//, ''), from || 'file:///proj/assets/main.ts') };
        }) as (specifier: string, from?: URL, fromType?: string) => ResolveReturn);
        const h = installModLoResolveResultMemo(m);
        handles.push(h);
        const from = new URL('file:///proj/assets/main.ts');

        m.resolve('./ok', from, 'esm');
        m.resolve('./ok', from, 'esm');
        expect(m.resolveMock).toHaveBeenCalledTimes(1);
        expect(h.size()).toBe(1);

        expect(() => m.resolve('./miss', from, 'esm')).toThrow(ModuleNotFoundError);
        expect(() => m.resolve('./miss', from, 'esm')).toThrow(ModuleNotFoundError);
        expect(m.resolveMock).toHaveBeenCalledTimes(3); // 2 underlying failure calls (never cached)
        expect(h.size()).toBe(0); // memo cleared by error

        m.resolve('./ok', from, 'esm');
        expect(m.resolveMock).toHaveBeenCalledTimes(4); // underlying called again after memo clear

        failB = false;
        m.resolve('./miss', from, 'esm'); // underlying 5th call after failure-cleared memo
        m.resolve('./miss', from, 'esm'); // memo hit after success
        expect(m.resolveMock).toHaveBeenCalledTimes(5);
    });

    test('clearResolveCache and all 5 config setters clear memo and invoke original with receiver', () => {
        const m = createFakeModLo();
        type SetterKey = 'clearResolveCache' | 'setImportMap' | 'setLoadMappings' | 'setExtraExportsConditions' | 'setExternals' | 'setAssetPrefixes';
        const names: SetterKey[] = ['clearResolveCache', 'setImportMap', 'setLoadMappings', 'setExtraExportsConditions', 'setExternals', 'setAssetPrefixes'];
        const origMocks: Record<SetterKey, jest.Mock> = {
            clearResolveCache: m.clearResolveCache,
            setImportMap: m.setImportMap,
            setLoadMappings: m.setLoadMappings,
            setExtraExportsConditions: m.setExtraExportsConditions,
            setExternals: m.setExternals,
            setAssetPrefixes: m.setAssetPrefixes,
        };
        installModLoResolveResultMemo(m);
        const from = new URL('file:///proj/assets/a.ts');
        for (const name of names) {
            m.resolve('./b', from, 'esm');
            const before = m.resolveMock.mock.calls.length;
            m.resolve('./b', from, 'esm');
            expect(m.resolveMock.mock.calls.length).toBe(before);
            const wrappedFn = m[name] as (...args: unknown[]) => unknown;
            wrappedFn.call(m, { x: 1 });
            expect(origMocks[name].mock.calls.length).toBe(1);
            expect(origMocks[name].mock.instances[0]).toBe(m);
            m.resolve('./b', from, 'esm');
            expect(m.resolveMock.mock.calls.length).toBe(before + 1);
            origMocks[name].mockClear();
        }
    });

    test('real ModLo composed under attachModuleResolutionDiagnostics: failure then create file on disk resolves fresh, repeat keys memoize', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w95-modlo-memo-'));
        try {
            const mainTs = path.join(tempDir, 'main.ts');
            const depTs = path.join(tempDir, 'dep.ts');
            fs.writeFileSync(mainTs, 'export const a = 1;\n', 'utf8');
            const ModLoCtor = (require('@cocos/creator-programming-mod-lo/lib/mod-lo') as typeof import('@cocos/creator-programming-mod-lo/lib/mod-lo')).ModLo;
            const modLo = new ModLoCtor({ _compressUUID: (u: string) => u });
            const fromUrl = pathToFileURL(mainTs);
            const depUrl = pathToFileURL(depTs).href;
            modLo.setAssetPrefixes([new URL('./', fromUrl).href]);

            const memHandle = installModLoResolveResultMemo(modLo);
            attachModuleResolutionDiagnostics(modLo, 'w95-test-target', () => {});

            // Before dep.ts exists: relative import './dep' fails (extension-less .ts via asset prefix)
            expect(() => modLo.resolve('./dep', fromUrl, 'esm')).toThrow();
            expect(memHandle.size()).toBe(0);

            // Create dep.ts and resolve -> succeeds without manual cache clear because failure cleared memo
            fs.writeFileSync(depTs, 'export const b = 2;\n', 'utf8');
            const r1 = modLo.resolve('./dep', fromUrl, 'esm');
            expect(r1.isExternal).toBe(false);
            if (!r1.isExternal) expect(r1.url.href).toBe(depUrl);

            const sizeAfterFirstOk = memHandle.size();
            expect(sizeAfterFirstOk).toBeGreaterThan(0);
            const r2 = modLo.resolve('./dep', fromUrl, 'esm'); // memo hit underneath diagnostics wrapper
            expect(r2).not.toBe(r1);
            expect(r2).toEqual(r1);

            // clearResolveCache invalidates memo
            (modLo as unknown as { clearResolveCache: () => void }).clearResolveCache();
            expect(memHandle.size()).toBe(0);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
