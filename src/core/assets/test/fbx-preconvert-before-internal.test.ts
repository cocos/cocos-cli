import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    __resetEarliestFbxPreconvertStartedForTest,
    MIN_EARLIEST_FBX_BYTES,
    startEarliestFbxPreconvertIfEnabled,
    startFbxPreconvertBeforeInternalDbs,
    startSmallFbxPreconvertIfEnabled,
} from '../manager/fbx-earliest-preconvert';

const mockPreConvert = jest.fn();

jest.mock('../asset-handler/assets/gltf/reader-manager', () => ({
    preConvertFbxAsset: (...args: unknown[]) => mockPreConvert(...args),
}));
jest.mock('../../project', () => ({ __esModule: true, default: { path: '/tmp/proj' } }));

describe('fbxPreconvertBeforeInternalDb switch and deduplicated pre-start kick', () => {
    const envKey = 'COCOS_PERF_FBX_PRECONVERT_BEFORE_INTERNAL';
    const fastKey = 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT';
    const legacyKey = 'COCOS_PERF_DISTRIBUTED_IMPORT';
    const smallSwitchKey = 'COCOS_PERF_FBX_PRECONVERT_THEN_DISTRIBUTE';
    const preSwitchKey = 'COCOS_PERF_FBX_EARLIEST_PRECONVERT';
    const keys = [envKey, fastKey, legacyKey, smallSwitchKey, preSwitchKey];
    let saved: Record<string, string | undefined> = {};
    let tmpDirs: string[] = [];

    beforeEach(() => {
        saved = {};
        for (const k of keys) {
            saved[k] = process.env[k];
            delete process.env[k];
        }
        refreshPerfSwitchCache();
        __resetEarliestFbxPreconvertStartedForTest();
        mockPreConvert.mockReset().mockResolvedValue(undefined);
        tmpDirs = [];
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        __resetEarliestFbxPreconvertStartedForTest();
        for (const k of keys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        refreshPerfSwitchCache();
        for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
        jest.restoreAllMocks();
    });

    function makeTmp(): string {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fbx-before-int-test-'));
        tmpDirs.push(d);
        return d;
    }

    function makeDb(name: string, target: string, temp: string): any {
        return {
            options: { name, target, library: path.join(temp, 'lib'), temp: path.join(temp, 'asset-db', name) },
        };
    }

    function writeFbxWithMeta(dir: string, name: string, bytes: number, uuid: string): string {
        const p = path.join(dir, name);
        fs.writeFileSync(p, 'x');
        fs.truncateSync(p, bytes);
        fs.writeFileSync(p + '.meta', JSON.stringify({ uuid, userData: {} }), 'utf8');
        return p;
    }

    it('switch defaults to false and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('fbxPreconvertBeforeInternalDb')).toBe(false);
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fbxPreconvertBeforeInternalDb')).toBe(true);
        for (const f of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = f;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fbxPreconvertBeforeInternalDb')).toBe(false);
        }
    });

    it('OFF does nothing; ON kicks preconvert once per db and later _startDB calls dedupe to zero additional conversions', async () => {
        process.env[fastKey] = '1';
        process.env[preSwitchKey] = '1';
        process.env[smallSwitchKey] = '1';
        refreshPerfSwitchCache();

        const tAssets = makeTmp();
        const tInternal = makeTmp();
        const tempBase = makeTmp();
        writeFbxWithMeta(tAssets, 'giant.fbx', MIN_EARLIEST_FBX_BYTES + 128, 'u-giant');
        writeFbxWithMeta(tAssets, 'small.fbx', 1024, 'u-small');
        writeFbxWithMeta(tInternal, 'internal-small.fbx', 2048, 'u-int');

        const map = {
            internal: makeDb('internal', tInternal, path.join(tempBase, 'int')),
            assets: makeDb('assets', tAssets, path.join(tempBase, 'assets')),
        };

        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        startFbxPreconvertBeforeInternalDbs(map);
        await new Promise(r => setTimeout(r, 30));
        expect(mockPreConvert).toHaveBeenCalledTimes(0);

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        startFbxPreconvertBeforeInternalDbs(map);
        await new Promise(r => setTimeout(r, 60));
        // 1 giant in assets + 1 small in assets + 1 small in internal = 3 total
        expect(mockPreConvert).toHaveBeenCalledTimes(3);

        // Simulate later _startDB calling the original hooks for each db
        for (const db of Object.values(map)) {
            startEarliestFbxPreconvertIfEnabled(db as never);
            startSmallFbxPreconvertIfEnabled(db as never);
        }
        await new Promise(r => setTimeout(r, 30));
        expect(mockPreConvert).toHaveBeenCalledTimes(3);

        const calledSources = mockPreConvert.mock.calls.map(c => (c[0] as { source: string }).source).sort();
        expect(calledSources).toEqual([
            path.join(tAssets, 'giant.fbx'),
            path.join(tAssets, 'small.fbx'),
            path.join(tInternal, 'internal-small.fbx'),
        ].sort());
    });
});
