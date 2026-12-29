import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

jest.mock('@cocos/asset-db', () => ({ Asset: class {}, AssetDB: class {}, forEach: jest.fn() }));
jest.mock('cc', () => ({ EffectAsset: class {} }), { virtual: true });
jest.mock('cc/editor/custom-pipeline', () => {
    const log: string[] = [];
    class VisibilityGraph {
        static last: VisibilityGraph | null = null;
        merged: any[] = [];
        constructor() { VisibilityGraph.last = this; }
        mergeEffect(asset: any) { log.push(`merge:${asset.id}`); this.merged.push(asset); }
    }
    class LayoutGraphInfo {
        static last: LayoutGraphInfo | null = null;
        added: any[] = [];
        lg: { visg: VisibilityGraph; added: any[] };
        constructor(public visg: VisibilityGraph) {
            log.push('newLGInfo');
            LayoutGraphInfo.last = this;
            this.lg = { visg, added: this.added };
        }
        addEffect(asset: any) { log.push(`add:${asset.id}`); this.added.push(asset); }
        build() { log.push('build'); return false; }
    }
    return {
        __log: log,
        VisibilityGraph,
        LayoutGraphInfo,
        LayoutGraphData: class {},
        buildLayoutGraphData: (lg: any, target: any) => {
            log.push('buildLayoutGraphData');
            target.summary = {
                mergedIds: lg.visg.merged.map((e: any) => e.id),
                addedIds: lg.added.map((e: any) => e.id),
            };
        },
        BinaryOutputArchive: class {},
        saveLayoutGraphData: jest.fn(),
        getLayoutGraphDataVersion: jest.fn(() => 1),
    };
}, { virtual: true });
jest.mock('../effect-compiler', () => ({ buildEffect: jest.fn(), buildEffectWithLinkPool: jest.fn(), options: {}, addChunk: jest.fn() }));
jest.mock('../asset-handler/utils', () => ({ getDependUUIDList: jest.fn(), openCode: jest.fn() }));
jest.mock('../asset-config', () => ({ __esModule: true, default: { data: { tempRoot: '/tmp/mock-effect-temp' } } }));

import { compareDatabaseNames } from '../manager/database-priority';
import { buildCustomLayout } from '../asset-handler/assets/effect';

const switchKey = 'COCOS_PERF_EFFECT_LAYOUT_REUSE';
const mockCP = jest.requireMock('cc/editor/custom-pipeline') as { __log: string[] };

describe('effectLayoutReuse single-pass effect deserialize reuse in buildCustomLayout', () => {
    let tmpDir: string;
    let savedEnv: string | undefined;
    let savedGlobalCc: unknown;
    let readJsonSpy: jest.SpyInstance;

    beforeEach(() => {
        savedEnv = process.env[switchKey];
        savedGlobalCc = (global as any).cc;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'effect-layout-reuse-'));
        const fsExtra = require('fs-extra');
        readJsonSpy = jest.spyOn(fsExtra, 'readJSON');
        mockCP.__log.length = 0;
    });

    afterEach(() => {
        readJsonSpy.mockRestore();
        if (savedEnv === undefined) delete process.env[switchKey];
        else process.env[switchKey] = savedEnv;
        (global as any).cc = savedGlobalCc;
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function makeFixtures(n: number) {
        const assets: any[] = [];
        (global as any).cc = {
            deserialize: jest.fn((json: any) => ({ id: json.id, payload: json.payload, techniques: [], shaders: [] })),
        };
        for (let i = 0; i < n; i++) {
            const base = path.join(tmpDir, `effect-lib-${i}`);
            fs.writeFileSync(base + '.json', JSON.stringify({ id: i, payload: `pass-data-${i}` }), 'utf8');
            assets.push({ library: base, imported: true });
        }
        return { assets, deserializeMock: (global as any).cc.deserialize as jest.Mock };
    }

    it('is defaultEnabled: true in central governance and honors falsy env values', () => {
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('effectLayoutReuse')).toBe(true);
        for (const falsy of ['0', 'false', 'off', 'no', ' OFF ']) {
            process.env[switchKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('effectLayoutReuse')).toBe(false);
        }
    });

    it('consumes concurrent reads in order and reports the earliest failed input', async () => {
        const key = 'COCOS_PERF_EFFECT_READ_AHEAD';
        const previous = process.env[key];
        try {
            process.env[key] = '1';
            process.env[switchKey] = '1';
            refreshPerfSwitchCache();
            const { assets } = makeFixtures(6);
            readJsonSpy.mockImplementationOnce(() => Promise.resolve({ id: 0 }))
                .mockImplementationOnce(async () => {
                    await new Promise(resolve => setTimeout(resolve, 5));
                    throw new Error('first input');
                })
                .mockRejectedValueOnce(new Error('later input'));
            await expect(buildCustomLayout(assets, {} as never)).rejects.toThrow('first input');
            expect(readJsonSpy).toHaveBeenCalledTimes(4);
            expect(mockCP.__log).toEqual(['merge:0']);
        } finally {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        }
    });

    it('ON reads and deserializes each effect exactly once, preserving merge -> newLGInfo -> add -> build order', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const { assets, deserializeMock } = makeFixtures(6);
        const lgData: any = {};
        await buildCustomLayout(assets, lgData);

        expect(readJsonSpy).toHaveBeenCalledTimes(6);
        expect(deserializeMock).toHaveBeenCalledTimes(6);
        expect(mockCP.__log).toEqual([
            'merge:0', 'merge:1', 'merge:2', 'merge:3', 'merge:4', 'merge:5',
            'newLGInfo',
            'add:0', 'add:1', 'add:2', 'add:3', 'add:4', 'add:5',
            'build', 'buildLayoutGraphData',
        ]);
        expect(lgData.summary).toEqual({
            mergedIds: [0, 1, 2, 3, 4, 5],
            addedIds: [0, 1, 2, 3, 4, 5],
        });
    });

    it('OFF keeps original two-pass read behavior and ON/OFF layout summaries match identically', async () => {
        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const fOff = makeFixtures(5);
        const lgOff: any = {};
        await buildCustomLayout(fOff.assets, lgOff);
        expect(readJsonSpy).toHaveBeenCalledTimes(10);
        expect(fOff.deserializeMock).toHaveBeenCalledTimes(10);

        readJsonSpy.mockClear();
        mockCP.__log.length = 0;
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const fOn = makeFixtures(5);
        const lgOn: any = {};
        await buildCustomLayout(fOn.assets, lgOn);
        expect(readJsonSpy).toHaveBeenCalledTimes(5);
        expect(fOn.deserializeMock).toHaveBeenCalledTimes(5);
        expect(lgOn.summary).toEqual(lgOff.summary);
    });
});

it('restores internal and project priority after a cached DB opens late', () => {
    expect(['assets', 'pipeline', 'internal', 'extra'].sort(compareDatabaseNames))
        .toEqual(['internal', 'assets', 'pipeline', 'extra']);
});

describe('parallel database startup visibility', () => {
    it('looks up the owning database even when a shared queue drains in another context', async () => {
        const { hiddenEffectDatabases, withDatabaseOrder } = await import('../manager/database-priority');
        const names = ['internal', 'assets', 'pipeline', 'extension'];
        const owners = names.map(() => ({}));
        const visible = (owner: object) => names.filter(name => !hiddenEffectDatabases(owner)?.has(name));
        let unblock!: () => void;
        const barrier = new Promise<void>(resolve => { unblock = resolve; });
        const tasks = owners.map((owner, index) => withDatabaseOrder(owner, names, index, async () => {
            await barrier;
            expect(visible(owner)).toEqual(names.slice(0, index + 1));
            expect(hiddenEffectDatabases(owner)?.has('registered-before-start')).toBe(false);
        }));
        expect(owners.map(visible)).toEqual(names.map((_, index) => names.slice(0, index + 1)));
        unblock();
        await Promise.all(tasks);
        expect(owners.map(visible)).toEqual(owners.map(() => names));
    });

    it('clears the startup view after failure for retained callbacks', async () => {
        const { hiddenEffectDatabases, withDatabaseOrder } = await import('../manager/database-priority');
        const owner = {};
        let captured: ReadonlySet<string> | undefined;
        await expect(withDatabaseOrder(owner, ['internal', 'assets'], 0, async () => {
            captured = hiddenEffectDatabases(owner);
            throw new Error('open failed');
        })).rejects.toThrow('open failed');
        expect(captured?.size).toBe(0);
        expect(hiddenEffectDatabases(owner)).toBeUndefined();
    });
});
