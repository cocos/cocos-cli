import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { collectLargeFbxFiles, isEarliestFbxPreconvertActive, MIN_EARLIEST_FBX_BYTES } from '../manager/fbx-earliest-preconvert';

describe('fbxEarliestPreconvert switch and large fbx candidate collection', () => {
    const envKey = 'COCOS_PERF_FBX_EARLIEST_PRECONVERT';
    let savedEnv: string | undefined;
    let savedDistEnv: string | undefined;
    let savedFastDistEnv: string | undefined;
    let tmpDir = '';

    beforeEach(() => {
        savedEnv = process.env[envKey];
        savedDistEnv = process.env.COCOS_PERF_DISTRIBUTED_IMPORT;
        savedFastDistEnv = process.env.COCOS_PERF_FAST_DISTRIBUTED_IMPORT;
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        if (savedDistEnv === undefined) delete process.env.COCOS_PERF_DISTRIBUTED_IMPORT;
        else process.env.COCOS_PERF_DISTRIBUTED_IMPORT = savedDistEnv;
        if (savedFastDistEnv === undefined) delete process.env.COCOS_PERF_FAST_DISTRIBUTED_IMPORT;
        else process.env.COCOS_PERF_FAST_DISTRIBUTED_IMPORT = savedFastDistEnv;
        refreshPerfSwitchCache();
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            tmpDir = '';
        }
    });

    it('defaults to enabled after Wave 69 and honors 0/false/off/no', () => {
        expect(isPerfSwitchEnabled('fbxEarliestPreconvert')).toBe(true);
        expect(isEarliestFbxPreconvertActive()).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxEarliestPreconvert')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxEarliestPreconvert')).toBe(true);
        expect(isEarliestFbxPreconvertActive()).toBe(true);
    });

    it('is mutually exclusive with distributedImport', () => {
        process.env[envKey] = '1';
        process.env.COCOS_PERF_DISTRIBUTED_IMPORT = '1';
        refreshPerfSwitchCache();
        expect(isEarliestFbxPreconvertActive()).toBe(false);
        process.env.COCOS_PERF_DISTRIBUTED_IMPORT = '0';
        refreshPerfSwitchCache();
        expect(isEarliestFbxPreconvertActive()).toBe(true);
        process.env.COCOS_PERF_FAST_DISTRIBUTED_IMPORT = '1';
        refreshPerfSwitchCache();
        expect(isEarliestFbxPreconvertActive()).toBe(true);
        process.env.COCOS_PERF_FAST_DISTRIBUTED_IMPORT = '0';
        refreshPerfSwitchCache();
        expect(isEarliestFbxPreconvertActive()).toBe(true);
    });

    it('collects only .fbx files >= minBytes recursively sorted by size descending', () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbx-earliest-'));
        fs.mkdirSync(path.join(tmpDir, 'sub', 'nested'), { recursive: true });
        const big1 = path.join(tmpDir, 'giant.fbx');
        const big2 = path.join(tmpDir, 'sub', 'BIG.FBX');
        fs.writeFileSync(big1, Buffer.alloc(5 * 1024 * 1024, 1));
        fs.writeFileSync(big2, Buffer.alloc(4 * 1024 * 1024 + 10, 2));
        fs.writeFileSync(path.join(tmpDir, 'small.fbx'), Buffer.alloc(1024));
        fs.writeFileSync(path.join(tmpDir, 'sub', 'model.gltf'), Buffer.alloc(10 * 1024 * 1024));

        const out = collectLargeFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        expect(out.map(o => o.file)).toEqual([big1, big2]);
        expect(out[0].size).toBe(5 * 1024 * 1024);
        expect(out[1].size).toBe(4 * 1024 * 1024 + 10);
    });
});
