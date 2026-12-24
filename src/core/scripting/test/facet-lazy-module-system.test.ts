import fs from 'fs';
import os from 'os';
import path from 'path';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

jest.mock('@cocos/module-system', () => {
    (globalThis as any).__facetMsLoadCount = ((globalThis as any).__facetMsLoadCount || 0) + 1;
    return { build: jest.fn(async () => undefined) };
});

jest.mock('../../engine/stats-query', () => ({
    StatsQuery: { create: jest.fn(async () => ({ mockStatsQuery: true })) },
}));

jest.mock('../programming/systemjs-build', () => ({
    buildSystemJsInWorker: jest.fn(() => Promise.resolve()),
}));

const switchKey = 'COCOS_PERF_FACET_LAZY_MODULE_SYSTEM';
const facetModulePath = require.resolve('../programming/Facet');

describe('facetLazyModuleSystem lazy module-system loading', () => {
    const saved = process.env[switchKey];
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'facet-ms-test-'));
        delete (globalThis as any).__facetMsLoadCount;
        jest.resetModules();
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[switchKey];
        else process.env[switchKey] = saved;
        refreshPerfSwitchCache();
        jest.clearAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function requireFacetFresh() {
        (require('../../base/perf-switches') as typeof import('../../base/perf-switches')).refreshPerfSwitchCache();
        delete require.cache[facetModulePath];
        return require(facetModulePath) as typeof import('../programming/Facet');
    }

    it('loads @cocos/module-system eagerly at module init when switch OFF (preserving original behavior)', () => {
        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        expect((globalThis as any).__facetMsLoadCount || 0).toBe(0);
        requireFacetFresh();
        expect((globalThis as any).__facetMsLoadCount).toBe(1);
    });

    it('does NOT load @cocos/module-system at module init when switch ON, and still loads it lazily for _buildSystemJs', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        expect((globalThis as any).__facetMsLoadCount || 0).toBe(0);

        const mod = requireFacetFresh();
        expect((globalThis as any).__facetMsLoadCount || 0).toBe(0);

        const facet = new (mod.ProgrammingFacet as any)('/engine', '/engine/dist', tmpDir);
        await (facet as any)._buildSystemJs();
        expect((globalThis as any).__facetMsLoadCount).toBe(1);
        const ms = require('@cocos/module-system') as { build: jest.Mock };
        expect(ms.build).toHaveBeenCalledTimes(1);
        expect(ms.build.mock.calls[0][0]).toMatchObject({
            minify: false,
            sourceMap: true,
            platform: 'web-mobile',
            editor: true,
        });
        expect(ms.build.mock.calls[0][0].out).toBe(path.join(tmpDir, 'temp', 'programming', 'preview', 'systemjs', 'system.js'));
    });

    it('central switch defaults to true and respects falsy values', () => {
        const psMod = require('../../base/perf-switches') as typeof import('../../base/perf-switches');
        for (const [val, exp] of [[undefined, true], ['1', true], ['0', false], ['off', false], ['false', false], ['no', false]] as const) {
            if (val === undefined) delete process.env[switchKey];
            else process.env[switchKey] = val;
            psMod.refreshPerfSwitchCache();
            expect(psMod.isPerfSwitchEnabled('facetLazyModuleSystem')).toBe(exp);
        }
    });
});
