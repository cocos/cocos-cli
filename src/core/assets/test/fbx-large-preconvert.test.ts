import { isLargeFbxPreconvertActive, pickLargeFbxFiles } from '../manager/fbx-large-preconvert';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('fbxLargePreconvert switch and large fbx selection', () => {
    const envKey = 'COCOS_PERF_FBX_LARGE_PRECONVERT';
    const distKey = 'COCOS_PERF_DISTRIBUTED_IMPORT';
    let savedEnv: string | undefined;
    let savedDist: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        savedDist = process.env[distKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        if (savedDist === undefined) delete process.env[distKey];
        else process.env[distKey] = savedDist;
        refreshPerfSwitchCache();
    });

    it('defaults to disabled and is mutually exclusive with distributedImport', () => {
        expect(isPerfSwitchEnabled('fbxLargePreconvert')).toBe(false);
        expect(isLargeFbxPreconvertActive()).toBe(false);

        for (const falsy of ['0', 'false', 'off', 'no']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxLargePreconvert')).toBe(false);
        }

        process.env[envKey] = '1';
        process.env[distKey] = '0';
        refreshPerfSwitchCache();
        expect(isLargeFbxPreconvertActive()).toBe(true);

        process.env[distKey] = '1';
        refreshPerfSwitchCache();
        expect(isLargeFbxPreconvertActive()).toBe(false);
    });

    it('picks only fbx files >= minBytes (case-insensitive ext) sorted by size desc stably', () => {
        const files = ['a.png', 'a.fbx', 'b.FBX', 'c.gltf', 'd.fbx', 'e.fbx'];
        const sizes: Record<string, number> = {
            'a.png': 50 * 1024 * 1024,
            'a.fbx': 4 * 1024 * 1024,
            'b.FBX': 10 * 1024 * 1024,
            'c.gltf': 30 * 1024 * 1024,
            'd.fbx': 10 * 1024 * 1024,
            'e.fbx': 4 * 1024 * 1024 - 1,
        };
        const picked = pickLargeFbxFiles(files, 4 * 1024 * 1024, f => sizes[f]).map(x => x.file);
        expect(picked).toEqual(['b.FBX', 'd.fbx', 'a.fbx']);
    });
});
