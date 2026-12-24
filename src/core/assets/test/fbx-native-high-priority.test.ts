import { normalizeDirectSpawnArgs } from '../asset-handler/assets/utils/fbx-converter';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('fbxNativeHighPriority switch and direct spawn arg normalization', () => {
    const envKey = 'COCOS_PERF_FBX_NATIVE_HIGH_PRIORITY';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('defaults to disabled and honors falsy values 0/false/off/no', () => {
        expect(isPerfSwitchEnabled('fbxNativeHighPriority')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxNativeHighPriority')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxNativeHighPriority')).toBe(true);
    });

    it('strips manual outer quotes for shell:false while leaving inner values untouched', () => {
        const r = normalizeDirectSpawnArgs('"C:\\tools dir\\FBX.exe"', ['"C:\\a b\\m.fbx"', '--prefer-local-time-span=false', '"--out"', '"C:\\out\\out.gltf"']);
        expect(r.tool).toBe('C:\\tools dir\\FBX.exe');
        expect(r.args).toEqual(['C:\\a b\\m.fbx', '--prefer-local-time-span=false', '--out', 'C:\\out\\out.gltf']);

        const r2 = normalizeDirectSpawnArgs('plain-tool', ['plain.fbx']);
        expect(r2).toEqual({ tool: 'plain-tool', args: ['plain.fbx'] });
    });
});
