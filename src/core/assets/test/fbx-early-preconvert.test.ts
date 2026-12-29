import fs from 'fs-extra';
import os from 'os';
import ps from 'path';
import { modelConvertRoutine, getInflightModelConversionCount } from '../asset-handler/assets/utils/model-convert-routine';
import { sortFbxBySizeDesc, shouldRunEarlyFbxPreconvert } from '../manager/fbx-early-preconvert';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('fbxEarlyPreconvert switch and modelConvertRoutine inflight dedup', () => {
    const envKey = 'COCOS_PERF_FBX_EARLY_PRECONVERT';
    let savedEnv: string | undefined;
    let tempRoot: string;

    beforeEach(async () => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
        tempRoot = await fs.mkdtemp(ps.join(os.tmpdir(), 'mcr-dedup-'));
    });

    afterEach(async () => {
        if (savedEnv === undefined) {
            delete process.env[envKey];
        } else {
            process.env[envKey] = savedEnv;
        }
        refreshPerfSwitchCache();
        await fs.remove(tempRoot);
    });

    it('governs COCOS_PERF_FBX_EARLY_PRECONVERT default and falsy values', () => {
        expect(isPerfSwitchEnabled('fbxEarlyPreconvert')).toBe(false);
        for (const falsy of ['0', 'false', 'off', 'NO']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxEarlyPreconvert')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxEarlyPreconvert')).toBe(true);
    });

    it('skips early preconvert when distributedImport is enabled (mutex guard)', () => {
        const distKey = 'COCOS_PERF_DISTRIBUTED_IMPORT';
        const savedDist = process.env[distKey];
        try {
            process.env[envKey] = '1';
            process.env[distKey] = '0';
            refreshPerfSwitchCache();
            expect(shouldRunEarlyFbxPreconvert()).toBe(true);

            process.env[distKey] = '1';
            refreshPerfSwitchCache();
            expect(shouldRunEarlyFbxPreconvert()).toBe(false);

            process.env[envKey] = '0';
            process.env[distKey] = '0';
            refreshPerfSwitchCache();
            expect(shouldRunEarlyFbxPreconvert()).toBe(false);
        } finally {
            if (savedDist === undefined) delete process.env[distKey];
            else process.env[distKey] = savedDist;
            refreshPerfSwitchCache();
        }
    });

    it('deduplicates concurrent conversions, runs printLogs once for normal caller, and writes byte-stable status cache', async () => {
        const src = ps.join(tempRoot, 'a.fbx');
        await fs.writeFile(src, 'fbx-bytes');
        const asset = { source: src, uuid: 'u1' } as any;
        const assetDB = { options: { temp: ps.join(tempRoot, 'temp') } } as any;

        const outFileName = 'out.gltf';
        const convertMock = jest.fn(async (_a: any, outDir: string) => {
            await new Promise(r => setTimeout(r, 40));
            await fs.writeFile(ps.join(outDir, outFileName), 'gltf-json');
            return true;
        });
        const printLogsMock = jest.fn(async () => undefined);
        const converter = {
            options: { matchMeshNames: false, preferLocalTimeSpan: false },
            convert: convertMock,
            printLogs: printLogsMock,
            get: (_a: any, outDir: string) => ps.join(outDir, outFileName),
        };

        const [rEarly, rNormal] = await Promise.all([
            modelConvertRoutine('fbx.FBX-glTF-conv', asset, assetDB, undefined as any, converter, { skipPrintLogs: true }),
            modelConvertRoutine('fbx.FBX-glTF-conv', asset, assetDB, undefined as any, converter),
        ]);

        expect(rEarly).toBe(rNormal);
        expect(rNormal).toBeDefined();
        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(printLogsMock).toHaveBeenCalledTimes(1);
        expect(getInflightModelConversionCount()).toBe(0);

        const statusFile = ps.join(assetDB.options.temp, 'fbx.FBX-glTF-conv', 'u1', 'status.json');
        const statusJson = JSON.parse(await fs.readFile(statusFile, 'utf8'));
        expect('version' in statusJson).toBe(false);
        expect(statusJson.options).toEqual(converter.options);

        // Normal later call hits modelConvertRoutine cache: no second convert, prints logs once for this call.
        const rCached = await modelConvertRoutine('fbx.FBX-glTF-conv', asset, assetDB, undefined as any, converter);
        expect(rCached).toBe(rNormal);
        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(printLogsMock).toHaveBeenCalledTimes(2);
    });

    it('cleans inflight entry on failure so normal path can retry independently', async () => {
        const src = ps.join(tempRoot, 'b.fbx');
        await fs.writeFile(src, 'fbx-bytes-2');
        const asset = { source: src, uuid: 'u2' } as any;
        const assetDB = { options: { temp: ps.join(tempRoot, 'temp') } } as any;

        const convertMock = jest.fn()
            .mockRejectedValueOnce(new Error('early transient failure'))
            .mockImplementationOnce(async (_a: any, outDir: string) => {
                await fs.writeFile(ps.join(outDir, 'out.gltf'), 'ok');
                return true;
            });
        const converter = {
            options: { matchMeshNames: false },
            convert: convertMock,
            printLogs: jest.fn(async () => undefined),
            get: (_a: any, outDir: string) => ps.join(outDir, 'out.gltf'),
        };

        await expect(modelConvertRoutine('fbx.FBX-glTF-conv', asset, assetDB, undefined as any, converter, { skipPrintLogs: true }))
            .rejects.toThrow('early transient failure');
        expect(getInflightModelConversionCount()).toBe(0);

        const okResult = await modelConvertRoutine('fbx.FBX-glTF-conv', asset, assetDB, undefined as any, converter);
        expect(okResult).toBeDefined();
        expect(convertMock).toHaveBeenCalledTimes(2);
        expect(getInflightModelConversionCount()).toBe(0);
    });

    it('sorts fbx files by size descending with stable tie-break', () => {
        const files = ['a.fbx', 'b.fbx', 'c.fbx', 'd.fbx'];
        const sizes: Record<string, number> = { 'a.fbx': 10, 'b.fbx': 100, 'c.fbx': 100, 'd.fbx': 50 };
        expect(sortFbxBySizeDesc(files, f => sizes[f])).toEqual(['b.fbx', 'c.fbx', 'd.fbx', 'a.fbx']);
    });
});
