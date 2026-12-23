import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { clearEffectMigrationCache, upgradeProperties } from '../asset-handler/assets/utils/material-upgrader';
import { queryAsset } from '@cocos/asset-db';

jest.mock('@cocos/asset-db', () => ({
    queryAsset: jest.fn(),
}));

const switchKey = 'COCOS_PERF_EFFECT_MIGRATION_CACHE';
const queryAssetMock = queryAsset as jest.MockedFunction<typeof queryAsset>;

function makeEffectJson(sourceProp = 'roughnessOld'): Record<string, unknown> {
    return {
        techniques: [
            {
                passes: [
                    {
                        migrations: {
                            properties: {
                                roughness: { formerlySerializedAs: sourceProp },
                                extraProp: { removeImmediately: true },
                            },
                            macros: {
                                USE_TEX: { formerlySerializedAs: 'USE_OLD_TEX' },
                            },
                        },
                    },
                ],
            },
        ],
    };
}

function makeMaterial() {
    return {
        _effectAsset: { __uuid__: 'eff-uuid-1' },
        _techIdx: 0,
        _props: [{ roughnessOld: 0.5, roughnessNew: 0.75, extraProp: 1, keepMe: 2 }],
        _defines: [{ USE_OLD_TEX: true }],
    };
}

describe('effectMigrationCache effect library JSON cache', () => {
    let tmpDir: string;
    let effectLibBase: string;
    let effectJsonPath: string;
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[switchKey];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'effect-mig-cache-'));
        effectLibBase = path.join(tmpDir, 'effect-lib');
        effectJsonPath = effectLibBase + '.json';
        fs.writeFileSync(effectJsonPath, JSON.stringify(makeEffectJson()), 'utf8');
        clearEffectMigrationCache();
        queryAssetMock.mockReset();
        queryAssetMock.mockReturnValue({
            imported: true,
            library: effectLibBase,
            source: 'db://effect/test.effect',
        } as any);
    });

    afterEach(() => {
        clearEffectMigrationCache();
        if (savedEnv === undefined) {
            delete process.env[switchKey];
        } else {
            process.env[switchKey] = savedEnv;
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('is defaultEnabled: true in central governance and honors falsy env values', () => {
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('effectMigrationCache')).toBe(true);
        for (const falsy of ['0', 'false', 'off', 'no', ' Off ']) {
            process.env[switchKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('effectMigrationCache')).toBe(false);
        }
    });

    it('ON reads effect library JSON only once across materials and upgrades each material identically', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const fsExtra = require('fs-extra');
        const readSpy = jest.spyOn(fsExtra, 'readJSONSync');

        const m1 = makeMaterial();
        const m2 = makeMaterial();
        const r1 = await upgradeProperties(m1, { uuid: 'm1' } as any);
        const r2 = await upgradeProperties(m2, { uuid: 'm2' } as any);

        expect(r1).toBe(true);
        expect(r2).toBe(true);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(m1._props[0]).toEqual({ roughness: 0.5, roughnessNew: 0.75, keepMe: 2 });
        expect(m2._props[0]).toEqual({ roughness: 0.5, roughnessNew: 0.75, keepMe: 2 });
        expect(m1._defines[0]).toEqual({ USE_TEX: true });
        expect(m2._defines[0]).toEqual({ USE_TEX: true });
    });

    it('ON invalidates cache when effect library mtime/size changes', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const fsExtra = require('fs-extra');
        const readSpy = jest.spyOn(fsExtra, 'readJSONSync');

        await upgradeProperties(makeMaterial(), { uuid: 'm1' } as any);
        const updated = makeEffectJson('roughnessNew');
        fs.writeFileSync(effectJsonPath, JSON.stringify(updated) + ' ', 'utf8');
        const future = new Date(Date.now() + 10000);
        fs.utimesSync(effectJsonPath, future, future);

        const m2 = makeMaterial();
        const r2 = await upgradeProperties(m2, { uuid: 'm2' } as any);
        expect(r2).toBe(true);
        expect(readSpy).toHaveBeenCalledTimes(2);
        expect((m2._props[0] as any).roughness).toBe(0.75);
    });

    it('ON and OFF produce byte-identical upgraded materials and results', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const onMat = makeMaterial();
        const onRes = await upgradeProperties(onMat, { uuid: 'm-on' } as any);

        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const fsExtra = require('fs-extra');
        const readSpy = jest.spyOn(fsExtra, 'readJSONSync');
        const offMat = makeMaterial();
        const offRes = await upgradeProperties(offMat, { uuid: 'm-on' } as any);

        expect(onRes).toBe(offRes);
        expect(onMat).toEqual(offMat);
        expect(readSpy).toHaveBeenCalledTimes(1);
    });

    it('ON returns false and logs console.error when effect library json is missing', async () => {
        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        fs.rmSync(effectJsonPath);
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const res = await upgradeProperties(makeMaterial(), { uuid: 'm-missing' } as any);
        expect(res).toBe(false);
        expect(errSpy).toHaveBeenCalled();
    });
});
