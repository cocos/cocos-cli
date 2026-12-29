import fs from 'node:fs';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { GlobalPaths } from '../../../global';

let mockTsLoadCount = 0;

jest.mock('typescript', () => {
    mockTsLoadCount++;
    return jest.requireActual('typescript');
});

describe('macroPrecomputedForWorkers switch and precomputed macro descriptors', () => {
    const envKey = 'COCOS_PERF_MACRO_PRECOMPUTED_FOR_WORKERS';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    it('switch defaults to false and honors 0/false/off/no and 1/true', () => {
        expect(isPerfSwitchEnabled('macroPrecomputedForWorkers')).toBe(false);
        for (const falsy of ['0', 'false', 'off', 'no', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('macroPrecomputedForWorkers')).toBe(false);
        }
        for (const truthy of ['1', 'true']) {
            process.env[envKey] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('macroPrecomputedForWorkers')).toBe(true);
        }
    });

    it('precomputed injection produces identical defaults/metadata while never loading TypeScript compiler', () => {
        const candidates = [
            GlobalPaths.enginePath,
            path.resolve(__dirname, '../../../../packages/engine'),
        ].filter(Boolean);
        const engineRoot = candidates.find(p => fs.existsSync(path.join(p, 'cocos/core/platform/macro.ts')));
        expect(engineRoot).toBeTruthy();
        const fallbackConfig = { includeModules: [], flags: {}, macroConfig: {} };

        let baselineDefs: unknown;
        let baselineMacroProps: unknown;
        let baselineDescriptors: Array<{ key: string; descriptions: { en?: string; zh?: string }; default: string | number | boolean }> = [];

        mockTsLoadCount = 0;
        jest.isolateModules(() => {
            const dm = require('../../engine/dynamic-metadata') as typeof import('../../engine/dynamic-metadata');
            baselineDefs = dm.getEngineDynamicConfigDefaults({ engineRoot: engineRoot!, fallbackConfig });
            const meta = dm.getEngineDynamicConfigMetadata({ engineRoot: engineRoot!, fallbackConfig }, (s) => s, 'en');
            baselineMacroProps = meta.macroProperties;
            baselineDescriptors = dm.getOrCollectMacroDescriptors(engineRoot!);
        });
        expect(mockTsLoadCount).toBe(1);
        expect(baselineDescriptors.length).toBeGreaterThan(0);

        mockTsLoadCount = 0;
        jest.isolateModules(() => {
            const dm = require('../../engine/dynamic-metadata') as typeof import('../../engine/dynamic-metadata');
            dm.setPrecomputedMacroDescriptors(engineRoot!, baselineDescriptors);
            const preDefs = dm.getEngineDynamicConfigDefaults({ engineRoot: engineRoot!, fallbackConfig });
            const preMeta = dm.getEngineDynamicConfigMetadata({ engineRoot: engineRoot!, fallbackConfig }, (s) => s, 'en');
            expect(JSON.parse(JSON.stringify(preDefs))).toEqual(JSON.parse(JSON.stringify(baselineDefs)));
            expect(JSON.parse(JSON.stringify(preMeta.macroProperties))).toEqual(JSON.parse(JSON.stringify(baselineMacroProps)));
            const roundTrip = JSON.parse(JSON.stringify(baselineDescriptors)) as typeof baselineDescriptors;
            dm.setPrecomputedMacroDescriptors(engineRoot!, roundTrip);
            const roundTripDefs = dm.getEngineDynamicConfigDefaults({ engineRoot: engineRoot!, fallbackConfig });
            expect(JSON.parse(JSON.stringify(roundTripDefs))).toEqual(JSON.parse(JSON.stringify(baselineDefs)));
        });
        expect(mockTsLoadCount).toBe(0);
    }, 30000);
});
