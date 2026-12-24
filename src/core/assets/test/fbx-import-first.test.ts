import { prioritizeFbxInSuffix, isFbxAssetPath } from '../manager/fbx-import-order';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('fbxImportFirst switch and ordering', () => {
    const envKey = 'COCOS_PERF_FBX_IMPORT_FIRST';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[envKey];
        } else {
            process.env[envKey] = savedEnv;
        }
        refreshPerfSwitchCache();
    });

    it('is default disabled and supports COCOS_PERF falsy values', () => {
        expect(isPerfSwitchEnabled('fbxImportFirst')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxImportFirst')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxImportFirst')).toBe(true);
        expect(isFbxAssetPath('a/b/model.FBX')).toBe(true);
        expect(isFbxAssetPath('a/b/model.gltf')).toBe(false);
    });

    it('keeps prefix and non-fbx relative order while sorting fbx by size descending stably', () => {
        const files = [
            '/p/assets',
            '/p/assets/a.effect',
            '/p/assets/a.png',
            '/p/assets/mid.fbx',
            '/p/assets/mat.mtl',
            '/p/assets/big.FBX',
            '/p/assets/big2.fbx',
            '/p/assets/small.fbx',
            '/p/assets/tex.png',
        ];
        const sizes: Record<string, number> = {
            '/p/assets/mid.fbx': 500,
            '/p/assets/big.FBX': 1000,
            '/p/assets/big2.fbx': 1000,
            '/p/assets/small.fbx': 10,
        };
        prioritizeFbxInSuffix(files, 2, f => sizes[f] ?? 0);
        expect(files).toEqual([
            '/p/assets',
            '/p/assets/a.effect',
            '/p/assets/big.FBX',
            '/p/assets/big2.fbx',
            '/p/assets/mid.fbx',
            '/p/assets/small.fbx',
            '/p/assets/a.png',
            '/p/assets/mat.mtl',
            '/p/assets/tex.png',
        ]);
    });

    it('handles no fbx, single fbx and out-of-range startIndex safely', () => {
        const none = ['/p/a.png', '/p/b.mtl'];
        prioritizeFbxInSuffix(none, 0, () => 1);
        expect(none).toEqual(['/p/a.png', '/p/b.mtl']);

        const single = ['/p/a.png', '/p/b.mtl', '/p/c.fbx'];
        prioritizeFbxInSuffix(single, 0, () => 1);
        expect(single).toEqual(['/p/c.fbx', '/p/a.png', '/p/b.mtl']);

        const untouched = ['/p/a.png', '/p/c.fbx'];
        prioritizeFbxInSuffix(untouched, 5, () => 1);
        expect(untouched).toEqual(['/p/a.png', '/p/c.fbx']);
    });
});
