import { refreshPerfSwitchCache } from '../../base/perf-switches';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ModLo } from '@cocos/creator-programming-mod-lo/lib/mod-lo';
import Utils from '../../base/utils';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { createLocalUnresolvedResolver, createTransformRunner, ModLoWorkerInitConfig } from '../transform-worker';
import { ScriptTransformPool } from '../transform-pool';
import {
    clearEarlyPrecompilePromises,
    collectScriptCandidateUrls,
    getEarlyPrecompilePromise,
    startEarlyPrecompile,
} from '../early-precompile';

describe('early script precompile during asset import', () => {
    let tempDir = '';
    let config: ModLoWorkerInitConfig;

    beforeAll(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'early-precompile-'));
        fs.mkdirSync(path.join(tempDir, 'node_modules', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, 'node_modules', 'pkg', 'skip.ts'), 'export const x = 1;');

        const s1 = path.join(tempDir, 's1.ts');
        fs.writeFileSync(s1, 'export class S1 { a: number = 1; }\n');
        fs.writeFileSync(s1 + '.meta', JSON.stringify({ importer: 'typescript', uuid: 'uuid-s1', userData: {} }));

        const p1 = path.join(tempDir, 'plugin.ts');
        fs.writeFileSync(p1, 'export const pluginVal = 2;\n');
        fs.writeFileSync(p1 + '.meta', JSON.stringify({ importer: 'typescript', uuid: 'uuid-p1', userData: { isPlugin: true } }));

        const lib = path.join(tempDir, 'lib.js');
        fs.writeFileSync(lib, 'module.exports = { libVal: 3 };\n');
        fs.writeFileSync(lib + '.meta', JSON.stringify({ importer: 'javascript', uuid: 'uuid-lib', userData: {} }));

        fs.writeFileSync(path.join(tempDir, 'types.d.ts'), 'export declare const t: number;\n');

        config = {
            modLoOptions: {
                targets: ['Electron 5.0.8'],
                loose: true,
                useDefineForClassFields: true,
                allowDeclareFields: true,
                checkObsolete: true,
                preserveSymlinks: false,
            },
            exportsConditions: [],
            loadMappings: {},
            modLoExternals: ['cc'],
        };
    });

    afterAll(() => {
        clearEarlyPrecompilePromises();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('collects script candidate URLs excluding node_modules and .d.ts and respects switch', () => {
        const urls = collectScriptCandidateUrls([tempDir]);
        expect(urls).toHaveLength(3);
        expect(urls.some(u => u.endsWith('.d.ts'))).toBe(false);
        expect(urls.some(u => u.includes('node_modules'))).toBe(false);

        delete process.env.COCOS_PERF_SCRIPT_EARLY_PRECOMPILE;
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('scriptEarlyPrecompile')).toBe(true);
        process.env.COCOS_PERF_SCRIPT_EARLY_PRECOMPILE = '0';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('scriptEarlyPrecompile')).toBe(false);
        delete process.env.COCOS_PERF_SCRIPT_EARLY_PRECOMPILE;
        refreshPerfSwitchCache();
    });

    it('worker resolveMetaUuid compiles only non-plugin scripts with identical annotated output', () => {
        const urls = collectScriptCandidateUrls([tempDir]);
        const s1Url = pathToFileURL(path.join(tempDir, 's1.ts')).href;
        const assetPrefix = pathToFileURL(tempDir + path.sep).href;
        const runner = createTransformRunner(config);
        const out = runner({ urls, uuidEntries: [], assetPrefixes: [assetPrefix], memoryModules: [], resolveMetaUuid: true });

        const keys = out.items.map(([k]) => k).sort();
        expect(keys).toEqual([s1Url, pathToFileURL(path.join(tempDir, 'lib.js')).href].sort());

        const mainModLo = new ModLo({
            ...config.modLoOptions,
            logger: { debug() {}, info() {}, warn() {}, error() {} },
            _compressUUID: (u: string) => Utils.UUID.compressUUID(u, false),
        } as any);
        mainModLo.setExtraExportsConditions(config.exportsConditions);
        mainModLo.setLoadMappings(config.loadMappings);
        mainModLo.setExternals(config.modLoExternals);
        (mainModLo as any)._assetPrefixes = [assetPrefix];
        (mainModLo as any).setUUID(s1Url, 'uuid-s1');
        const mainMod = (mainModLo as any).load(new URL(s1Url));
        const mainOut = mainMod.systemjs(createLocalUnresolvedResolver());
        const workerItem = out.items.find(([k]) => k === s1Url)![1];
        expect(workerItem.source.code).toBe(mainOut.source.code);
        expect(workerItem.moduleSpecifiers).toEqual(mainOut.moduleSpecifiers);
        expect(out.failed).toEqual([]);
    });

    it('registers background precompile promises and resolves module cache', async () => {
        const pool = new ScriptTransformPool({ editor: config }, 2);
        try {
            clearEarlyPrecompilePromises();
            const urls = collectScriptCandidateUrls([tempDir]);
            startEarlyPrecompile(pool, [{ targetName: 'editor', urls, assetPrefixes: [pathToFileURL(tempDir + path.sep).href] }]);
            const p = getEarlyPrecompilePromise('editor');
            expect(p).toBeDefined();
            const map = await p!;
            expect(map.size).toBe(2);
            expect(map.has(pathToFileURL(path.join(tempDir, 'plugin.ts')).href)).toBe(false);
            clearEarlyPrecompilePromises();
            expect(getEarlyPrecompilePromise('editor')).toBeUndefined();
        } finally {
            await pool.dispose();
        }
    });
});
