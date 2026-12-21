import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockProject = { path: '' };
const mockDB = { ready: true };
const mockAssets = {
    queryUrl: jest.fn(), queryAsset: jest.fn(), queryAssets: jest.fn(), queryAssetInfos: jest.fn(), queryAssetInfo: jest.fn(),
};
const mockLibrary = { assets: [] as any[], getAsset: jest.fn(), getAssetProperty: (asset: any) => asset.type, getDependUuids: jest.fn() };
const mockPreview = jest.fn();
const mockGate = jest.fn();
jest.mock('../../project', () => ({ __esModule: true, default: mockProject }));
jest.mock('../../assets', () => ({ assetManager: mockAssets, assetDBManager: mockDB }));
jest.mock('../../assets/manager/asset', () => ({ __esModule: true, default: mockAssets }));
jest.mock('../../assets/manager/query', () => ({}));
jest.mock('../../engine', () => ({}));
jest.mock('../../scripting', () => ({}));
jest.mock('../core', () => ({
    queryDefaultBuildConfigByPlatform: async () => ({ includeModules: ['base'] }),
    getPreviewSettings: mockPreview,
}));
jest.mock('../tscene-gate', () => ({
    runTsceneBuildGate: mockGate, resolveConfiguredBundleRoots: (configs: any[]) => configs.map(c => c.root),
}));
jest.mock('cc', () => ({}));
jest.mock('../manager/plugin', () => ({}));
jest.mock('../share/builder-config', () => ({}));
jest.mock('../worker/builder/task-core', () => ({ BuildTaskCore: class {} }));
jest.mock('../worker/builder/task-config', () => ({}));
jest.mock('../worker/builder/stage-task-manager', () => ({}));
jest.mock('../worker/builder/manager/build-result', () => ({}));
jest.mock('../worker/builder/manager/build-template', () => ({}));
jest.mock('../worker/worker-pools/sub-process-manager', () => ({}));
jest.mock('../worker/builder/manager/asset-library', () => ({ buildAssetLibrary: mockLibrary }));
jest.mock('../worker/builder/manager/asset', () => ({}));
jest.mock('../worker/builder/utils', () => ({}));
jest.mock('../worker/builder/utils/cconb', () => ({ hasCCONFormatAssetInLibrary: () => false }));
jest.mock('../worker/builder/asset-handler/bundle/bundle', () => ({}));
jest.mock('../worker/builder/asset-handler/bundle/texture-compress', () => ({}));
jest.mock('../worker/builder/asset-handler/bundle/json-group', () => ({}));
jest.mock('../worker/builder/asset-handler/bundle/bin-group', () => ({}));
jest.mock('../worker/builder/asset-handler/bundle/pac', () => ({}));
jest.mock('../worker/builder/asset-handler/script', () => ({}));

import { getCachedPreviewSettings, getCachedSceneEditorSettings, invalidatePreviewSettings, PreviewNotReadyError } from '../../scene/runtime/resources/settings';
import { checkBuildCommonOptionsByKey, getDefaultScenes } from '../share/common-options-validator';
import { BundleManager } from '../worker/builder/asset-handler/bundle';
import { BuildTask } from '../worker/builder';

function asset(uuid: string, name: string, type = 'cc.SceneAsset', parent = false) {
    const url = 'db://assets/' + name;
    return { uuid, url, type, source: url, isDirectory: () => false, _parent: parent };
}
const old = asset('old', 'pack/Old.scene');
const current = asset('new', 'Main.tscene');
const scenes = [old, current];
const mode = (sceneFormat: string) => writeFileSync(
    join(mockProject.path, 'settings/cocos.config.json'),
    JSON.stringify({ sceneFormat }, null, sceneFormat === 'json' ? 2 : 0),
);

describe('scene format at preview and build entry points', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockProject.path = mkdtempSync(join(tmpdir(), 'build-format-'));
        mkdirSync(join(mockProject.path, 'settings'));
        mode('text');
        mockDB.ready = true;
        mockPreview.mockResolvedValue({ settings: { engine: { builtinAssets: ['builtin'] } } });
        mockAssets.queryAssetInfos.mockReturnValue(scenes);
        mockAssets.queryAssetInfo.mockImplementation(uuid => scenes.find(scene => scene.uuid === uuid));
        mockAssets.queryAsset.mockImplementation(mockAssets.queryAssetInfo);
        mockAssets.queryUrl.mockImplementation(uuid => mockAssets.queryAssetInfo(uuid)?.url);
        mockAssets.queryAssets.mockImplementation(filter => filter.isBundle ? [{ url: 'db://assets/pack' }] : scenes);
    });
    afterEach(() => {
        invalidatePreviewSettings();
        jest.restoreAllMocks();
        rmSync(mockProject.path, { recursive: true, force: true });
    });

    it('warns and falls back, checks readiness on hits, and switches caches with the configured format', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        await getCachedPreviewSettings('old');
        expect(warn).toHaveBeenCalled();
        expect(mockPreview.mock.calls[0][0]).toMatchObject({ startScene: 'new', scenes: [{ uuid: 'new' }] });
        const read = jest.spyOn(require('node:fs'), 'readFileSync');
        await getCachedPreviewSettings('old');
        expect(read).not.toHaveBeenCalled();
        mockDB.ready = false;
        await expect(getCachedPreviewSettings('old')).rejects.toBeInstanceOf(PreviewNotReadyError);
        mockDB.ready = true;
        mode('json');
        await getCachedPreviewSettings('old');
        expect(mockPreview.mock.calls[1][0]).toMatchObject({ startScene: 'old', scenes: [{ uuid: 'old' }] });
        await getCachedSceneEditorSettings();
        expect(mockPreview.mock.calls[2][0].scenes).toHaveLength(2);
    });

    it('prioritizes format failures over missing UUIDs and bundle placement without automatic corrections', async () => {
        expect(getDefaultScenes().map(s => s.uuid)).toEqual(['new']);
        const check = (key: string, value: unknown) => checkBuildCommonOptionsByKey(key, value, {} as any);
        for (const result of [await check('scenes', [{ uuid: 'missing' }, {}, old]), await check('startScene', 'old')]) {
            expect(result).toMatchObject({ valid: false, message: expect.stringContaining('ASSET_FORMAT_MISMATCH') });
            expect(result?.fixedValue).toBeUndefined();
        }
        mockAssets.queryAssets.mockReturnValue([]);
        expect((await check('scenes', []))?.fixedValue).toBeUndefined();
        expect((await check('startScene', 'missing'))?.fixedValue).toBeUndefined();
    });

    function manager(options: object) {
        const main = { root: '', addRootAsset: jest.fn() };
        const pack = { root: 'db://assets/pack', addRootAsset: jest.fn() };
        const resources = { root: 'db://assets/resources', addRootAsset: jest.fn() };
        return Object.assign(Object.create(BundleManager.prototype), {
            bundles: [main, pack, resources], bundleMap: { main, pack, resources }, options: { physicsConfig: {}, ...options },
            cache: { addAsset: jest.fn(), scenes: [], assetUuids: [], scriptUuids: [] }, updateProcess: jest.fn(),
        });
    }

    it.each([true, false])('generates preview settings with a legacy resources prefab (sceneEditor %s)', async sceneEditor => {
        const legacy = asset('prefab', 'resources/Legacy.prefab', 'cc.Prefab');
        mockLibrary.assets = [current, legacy];
        mockLibrary.getAsset.mockImplementation(id => mockLibrary.assets.find(item => item.uuid === id));
        mockLibrary.getDependUuids.mockImplementation(async id => id === current.uuid ? [legacy.uuid] : []);
        mockPreview.mockImplementationOnce(async options => {
            const task = manager({ ...options, preview: true });
            for (const bundle of task.bundles) {
                bundle.output = true;
                bundle.rootAssets = [];
                bundle.addRootAsset.mockImplementation((item: typeof current) => bundle.rootAssets.push(item.uuid));
            }
            await task.initBundleRootAssets();
            await task.initBundleShareAssets();
            return {
                settings: { engine: { builtinAssets: ['builtin'] }, launch: { launchScene: options.startScene } },
                bundleConfigs: task.bundles.map((bundle: any) => ({ root: bundle.root, assets: bundle.rootAssets })),
            };
        });
        const result = sceneEditor ? await getCachedSceneEditorSettings() : await getCachedPreviewSettings();
        expect(result.settings.engine.builtinAssets).toEqual(['builtin']);
        expect(result.bundleConfigs).toContainEqual({ root: 'db://assets/resources', assets: sceneEditor ? ['prefab'] : [] });
        expect(mockLibrary.getDependUuids).not.toHaveBeenCalled();
    });

    it('filters resources and custom bundle roots but keeps virtual model prefabs in game preview', async () => {
        const task = manager({ preview: true, scenes: [current] });
        const virtual = asset('virtual', 'pack/model.fbx/Node.prefab', 'cc.Prefab', true);
        mockLibrary.assets = [old, current, asset('legacy', 'resources/Game.scene'), asset('prefab', 'resources/P.prefab', 'cc.Prefab'), virtual];
        await task.initBundleRootAssets();
        expect(task.bundleMap.main.addRootAsset.mock.calls).toEqual([[current]]);
        expect(task.bundleMap.pack.addRootAsset.mock.calls).toEqual([[virtual]]);
        expect(task.bundleMap.resources.addRootAsset).not.toHaveBeenCalled();
    });

    it('skips implicit residual scenes and rejects indirect incompatible prefabs in the output closure', async () => {
        const task = manager({ skipCheck: true });
        const prefab = asset('prefab', 'Nested.prefab', 'cc.Prefab');
        mockLibrary.assets = [asset('residual', 'Old.scene'), current];
        await task.initBundleRootAssets();
        expect(task.bundleMap.main.addRootAsset.mock.calls).toEqual([[current]]);
        task.bundles = [{ output: true, rootAssets: ['new'] }];
        task._bundleGroupInPriority = [];
        mockLibrary.getAsset.mockImplementation(id => id === 'prefab' ? prefab : current);
        mockLibrary.getDependUuids.mockImplementation(async id => id === 'new' ? ['child'] : ['new', 'prefab']);
        await expect(task.initBundleShareAssets()).rejects.toThrow(/ASSET_FORMAT_MISMATCH.*Nested.prefab/);
        task.bundles[0].output = false;
        await expect(task.initBundleShareAssets()).resolves.toBeUndefined();
    });

    it.each(['direct', 'bundle', 'standalone', 'child', 'preview'])('owns one gate outside the hook lifecycle (%s)', async kind => {
        const order: string[] = [];
        const standalone = kind === 'standalone';
        const bundleConfigs = [{ root: 'db://assets/pack' }];
        const options = { bundleConfigs, buildMode: kind === 'bundle' ? 'bundle' : 'normal', preview: kind === 'preview',
            parentTaskId: kind === 'child' ? 'parent' : undefined, startScene: 'new', scenes: [current] };
        const task = standalone ? manager(options) : Object.assign(Object.create(BuildTask.prototype), { options });
        const oldCC = (globalThis as any).cc;
        (globalThis as any).cc = { assetManager: { releaseAll: () => order.push('release') } };
        mockGate.mockImplementation(async () => {
            order.push('gate');
            return { releaseOverlay: () => order.push('overlay') };
        });
        task.withHookLifecycle = async (run: () => Promise<void>) => { order.push('hook'); await run(); };
        if (standalone) {
            task.cache.init = async () => { order.push('cache'); };
            task.runAllTask = async () => { order.push('run'); };
        } else task.runTask = async () => { order.push('run'); };
        try {
            await task.run();
        } finally {
            (globalThis as any).cc = oldCC;
        }
        if (kind === 'child' || kind === 'preview') {
            expect(order).toEqual(['hook', 'run']);
        } else {
            expect(mockGate).toHaveBeenCalledWith(kind === 'direct' ? { startScene: 'new', scenes: [current] }
                : { bundleOnly: true, bundleRoots: ['db://assets/pack'] });
            expect(order).toEqual(['gate', 'hook', ...(standalone ? ['release', 'cache'] : []), 'run', 'overlay']);
        }
    });
});
