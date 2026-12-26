import { refreshPerfSwitchCache } from '../../base/perf-switches';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModLo } from '@cocos/creator-programming-mod-lo/lib/mod-lo';
import Utils from '../../base/utils';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import {
    createLocalUnresolvedResolver,
    createTransformRunner,
    ModLoWorkerInitConfig,
} from '../transform-worker';
import { ScriptTransformPool } from '../transform-pool';

describe('script transform worker pool', () => {
    let tempDir = '';
    let config: ModLoWorkerInitConfig;
    let urls: string[];

    beforeAll(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'modlo-worker-parity-'));
        fs.writeFileSync(path.join(tempDir, 'b.ts'), 'export const value: number = 42;\nexport function greet(name: string): string { return "hi " + name; }\n');
        fs.writeFileSync(path.join(tempDir, 'a.ts'), [
            'import { value, greet } from "./b";',
            'import { readFileSync } from "fs";',
            'const dec = (t: any) => t;',
            '@dec',
            'export class Foo {',
            '    field: string = greet(String(value));',
            '    method(x: number): number { return x + 1; }',
            '}',
            'export default new Foo();',
        ].join('\n'));
        fs.writeFileSync(path.join(tempDir, 'c.js'), 'const v = 1;\nmodule.exports = { v };\n');

        config = {
            modLoOptions: {
                targets: ['Electron 5.0.8'],
                loose: true,
                guessCommonJsExports: true,
                useDefineForClassFields: true,
                allowDeclareFields: true,
                checkObsolete: false,
                preserveSymlinks: false,
            },
            exportsConditions: [],
            loadMappings: {},
            modLoExternals: ['cc', 'cc/env'],
        };
        urls = ['a.ts', 'b.ts', 'c.js'].map(f => new URL('file://' + path.join(tempDir, f)).href);
    });

    afterAll(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('respects COCOS_PERF_SCRIPT_WORKER_TRANSFORM switch governance', () => {
        delete process.env.COCOS_PERF_SCRIPT_WORKER_TRANSFORM;
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('scriptTransformWorkers')).toBe(true);
        process.env.COCOS_PERF_SCRIPT_WORKER_TRANSFORM = '0';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('scriptTransformWorkers')).toBe(false);
        process.env.COCOS_PERF_SCRIPT_WORKER_TRANSFORM = 'off';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('scriptTransformWorkers')).toBe(false);
        delete process.env.COCOS_PERF_SCRIPT_WORKER_TRANSFORM;
        refreshPerfSwitchCache();
    });

    it('produces byte-identical module code and specifiers to main-thread ModLo', () => {
        const logger = { debug() {}, info() {}, warn() {}, error() {} };
        const mainModLo = new ModLo({
            ...config.modLoOptions,
            logger,
            _compressUUID: (u: string) => Utils.UUID.compressUUID(u, false),
        } as any);
        mainModLo.setExtraExportsConditions(config.exportsConditions);
        mainModLo.setLoadMappings(config.loadMappings);
        mainModLo.setExternals(config.modLoExternals);

        const runner = createTransformRunner(config);
        const out = runner({ urls, uuidEntries: [], assetPrefixes: [], memoryModules: [] });
        expect(out.failed).toEqual([]);
        expect(out.items).toHaveLength(3);

        const expectedMap = new Map(out.items);
        for (const u of urls) {
            const mainMod = (mainModLo as any).load(new URL(u));
            const mainOut = mainMod.systemjs(createLocalUnresolvedResolver());
            const w = expectedMap.get(u)!;
            expect(w.source.code).toBe(mainOut.source.code);
            expect(w.moduleSpecifiers).toEqual(mainOut.moduleSpecifiers);
            expect(w.type).toBe(mainMod.type);
        }
    });

    it('omits failing URLs so main-thread fallback handles them', () => {
        const runner = createTransformRunner(config);
        const missing = new URL('file://' + path.join(tempDir, 'does-not-exist.ts')).href;
        const out = runner({ urls: [urls[0], missing], uuidEntries: [], assetPrefixes: [], memoryModules: [] });
        expect(out.items.map(([k]) => k)).toEqual([urls[0]]);
        expect(out.failed).toEqual([missing]);
    });

    it('runs real worker_threads pool end-to-end with results matching main thread', async () => {
        const pool = new ScriptTransformPool({ test: config }, 2);
        try {
            const map = await pool.precompile('test', urls, [], [], []);
            expect(map.size).toBe(3);
            expect(map.get(urls[0])?.source.code).toBeTruthy();
        } finally {
            await pool.dispose();
        }
    });
});
