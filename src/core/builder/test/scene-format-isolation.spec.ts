import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockProject = { path: '' };
const mockDB = { ready: true, isBusy: jest.fn() };
const mockAssets = {
    queryUrl: jest.fn(), queryAsset: jest.fn(), queryAssets: jest.fn(), queryAssetInfos: jest.fn(), queryAssetInfo: jest.fn(),
};
const mockLibrary = { assets: [] as any[], getAsset: jest.fn(), getAssetProperty: (asset: any) => asset.type, getDependUuids: jest.fn() };
const mockPreview = jest.fn();
const mockBuildConfig = jest.fn();
const mockGate = jest.fn();
jest.mock('../../project', () => ({ __esModule: true, default: mockProject }));
jest.mock('../../assets', () => ({ assetManager: mockAssets, assetDBManager: mockDB }));
jest.mock('../../assets/manager/asset', () => ({ __esModule: true, default: mockAssets }));
jest.mock('../../assets/manager/query', () => ({}));
jest.mock('../../engine', () => ({}));
jest.mock('../../scripting', () => ({}));
jest.mock('../core', () => ({
    queryRegisteredBuildConfigByPlatform: mockBuildConfig,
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

import {
    getCachedPreviewSettings, getCachedSceneEditorSettings, invalidatePreviewSettings, isPreviewSettingsReady,
    PreviewNotReadyError, PreviewStartSceneError,
} from '../../scene/runtime/resources/settings';
import { checkBuildCommonOptionsByKey, getDefaultScenes } from '../share/common-options-validator';
import { BundleManager } from '../worker/builder/asset-handler/bundle';
import { BuildTask } from '../worker/builder';
import { handle as writeAssetSettings } from '../worker/builder/tasks/setting-task/asset';

function asset(uuid: string, name: string, type = 'cc.SceneAsset', parent = false) {
    const url = 'db://assets/' + name;
    return { uuid, url, type, source: url, isDirectory: () => false, _parent: parent };
}
const old = asset('old', 'pack/Old.scene');
const current = asset('new', 'Main.tscene');
const template = { ...asset('template', '2d.scene'), url: 'db://internal/default_file_content/scene/2d.scene' };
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
        mockDB.isBusy.mockReturnValue(false);
        mockBuildConfig.mockResolvedValue({ includeModules: ['base'] });
        mockPreview.mockResolvedValue({ settings: { engine: { builtinAssets: ['builtin'] } } });
        mockAssets.queryAssetInfos.mockReturnValue(scenes);
        mockAssets.queryAssetInfo.mockImplementation(id => [...scenes, template].find(scene => scene.uuid === id || scene.url === id));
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
        await getCachedPreviewSettings('old', { strictStartScene: false });
        expect(warn).toHaveBeenCalled();
        expect(mockPreview.mock.calls[0][0]).toMatchObject({ startScene: 'new', scenes: [{ uuid: 'new' }] });
        const read = jest.spyOn(require('node:fs'), 'readFileSync');
        await getCachedPreviewSettings('old', { strictStartScene: false });
        expect(read).not.toHaveBeenCalled();
        mockDB.ready = false;
        await expect(getCachedPreviewSettings('old', { strictStartScene: false })).rejects.toBeInstanceOf(PreviewNotReadyError);
        mockDB.ready = true;
        mode('json');
        await getCachedPreviewSettings('old', { strictStartScene: false });
        expect(mockPreview.mock.calls[1][0]).toMatchObject({ startScene: 'old', scenes: [{ uuid: 'old' }] });
        await getCachedSceneEditorSettings();
        expect(mockPreview.mock.calls[2][0].scenes).toHaveLength(2);
    });

    it('rejects explicit incompatible scenes before generation and reports the same error in readiness checks', async () => {
        for (const check of [getCachedPreviewSettings, isPreviewSettingsReady]) {
            const result = check('old');
            await expect(result).rejects.toBeInstanceOf(PreviewStartSceneError);
            await expect(result).rejects.toMatchObject({
                code: 'ASSET_FORMAT_MISMATCH', startScene: 'old', message: expect.stringMatching(/^\[ASSET_FORMAT_MISMATCH\]/),
            });
        }
        expect(mockPreview).not.toHaveBeenCalled();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        await expect(isPreviewSettingsReady('old', { strictStartScene: false })).resolves.toBe(true);
        expect(mockPreview.mock.calls[0][0].startScene).toBe('new');
    });

    it.each(['C:\\Project\\assets\\', '/private/var/tmp/Project/assets/'])(
        'resolves native paths under %s using the project asset URL and format', async prefix => {
            const legacy = { ...old, file: prefix + 'Old.scene' };
            const text = { ...current, file: prefix + 'Main.tscene' };
            mockAssets.queryAssetInfo.mockImplementation(id => id === legacy.url ? legacy : id === text.url ? text : null);
            mockAssets.queryAssetInfos.mockReturnValue([legacy, text]);
            await expect(getCachedPreviewSettings(legacy.url)).rejects.toMatchObject({ code: 'ASSET_FORMAT_MISMATCH' });
            await getCachedPreviewSettings(text.url);
            expect(mockPreview.mock.calls[0][0]).toMatchObject({ startScene: 'new', scenes: [{ uuid: 'new' }] });
        });

    it('distinguishes a missing scene from an unavailable or busy database', async () => {
        await expect(getCachedPreviewSettings('missing')).rejects.toMatchObject({ code: 'START_SCENE_NOT_FOUND', startScene: 'missing' });
        mockDB.isBusy.mockReturnValue(true);
        await expect(getCachedPreviewSettings('missing')).rejects.toBeInstanceOf(PreviewNotReadyError);
        await expect(isPreviewSettingsReady('missing')).resolves.toBe(false);
        mockDB.ready = false;
        await expect(getCachedPreviewSettings('old')).rejects.toBeInstanceOf(PreviewNotReadyError);
        expect(mockPreview).not.toHaveBeenCalled();
    });

    it('distinguishes import failure, ongoing import and wrong type, checking format first', async () => {
        const broken = asset('broken', 'Broken.tscene');
        mockAssets.queryAssetInfo.mockReturnValue({ ...broken, invalid: true });
        await expect(getCachedPreviewSettings('broken')).rejects.toMatchObject({
            code: 'START_SCENE_NOT_FOUND', message: expect.stringContaining('import failed'),
        });
        mockAssets.queryAssetInfo.mockReturnValue({ ...broken, imported: false });
        await expect(getCachedPreviewSettings('broken')).rejects.toBeInstanceOf(PreviewNotReadyError);
        mockAssets.queryAssetInfo.mockReturnValue({ ...broken, type: 'cc.Prefab' });
        await expect(getCachedPreviewSettings('broken')).rejects.toMatchObject({
            code: 'START_SCENE_NOT_FOUND', message: expect.stringContaining('cc.Prefab'),
        });
        mockAssets.queryAssetInfo.mockReturnValue({ ...old, invalid: true });
        await expect(getCachedPreviewSettings('old')).rejects.toMatchObject({ code: 'ASSET_FORMAT_MISMATCH' });
        expect(mockPreview).not.toHaveBeenCalled();
    });

    it('rejects an explicit built-in template and excludes it from default game preview, even as the only scene', async () => {
        mockAssets.queryAssetInfos.mockReturnValue([template, current]);
        await expect(getCachedPreviewSettings(template.url)).rejects.toMatchObject({
            code: 'START_SCENE_NOT_FOUND', startScene: template.url,
        });
        await getCachedPreviewSettings();
        expect(mockPreview.mock.calls[0][0]).toMatchObject({ startScene: 'new', scenes: [{ uuid: 'new' }] });
        invalidatePreviewSettings();
        mockAssets.queryAssetInfos.mockReturnValue([template]);
        await expect(getCachedPreviewSettings()).rejects.toBeInstanceOf(PreviewNotReadyError);
        expect(mockPreview).toHaveBeenCalledTimes(1);
        await getCachedPreviewSettings('__current__');
        expect(mockPreview).toHaveBeenCalledTimes(2);
    });

    it('skips configured templates in game preview but preserves the editor candidate and scene list', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const other = asset('other', 'Other.tscene');
        mockAssets.queryAssetInfos.mockReturnValue([template, other, current]);
        mockBuildConfig.mockResolvedValue({
            includeModules: ['base'], startScene: template.url, packages: { 'web-desktop': { startScene: current.url } },
        });
        await getCachedPreviewSettings();
        expect(mockPreview.mock.calls[0][0]).toMatchObject({ startScene: 'new', scenes: [{ uuid: 'other' }, { uuid: 'new' }] });
        await getCachedSceneEditorSettings();
        expect(mockPreview.mock.calls[1][0]).toMatchObject({
            startScene: template.url, scenes: [{ uuid: 'template' }, { uuid: 'other' }, { uuid: 'new' }],
        });
    });

    it('never launches an invalid, importing or internal scene by default', async () => {
        const builtin = { ...asset('builtin', 'Builtin.scene'), url: 'db://internal/Builtin.scene' };
        mockAssets.queryAssetInfos.mockReturnValue([
            builtin, { ...asset('broken', 'Broken.tscene'), invalid: true },
            { ...asset('pending', 'Pending.tscene'), imported: false }, current,
        ]);
        await getCachedPreviewSettings();
        expect(mockPreview.mock.calls[0][0]).toMatchObject({
            startScene: 'new', scenes: [{ uuid: 'builtin' }, { uuid: 'pending' }, { uuid: 'new' }],
        });
    });

    it('requires an explicit scene to be included in the preview build', async () => {
        mockAssets.queryAssetInfos.mockReturnValue([old]);
        await expect(getCachedPreviewSettings('new')).rejects.toMatchObject({ code: 'START_SCENE_NOT_FOUND' });
        expect(mockPreview).not.toHaveBeenCalled();
    });

    it('revalidates explicit selections during generation and before serving cache hits', async () => {
        mockAssets.queryAssetInfo.mockReturnValueOnce(current).mockReturnValueOnce(null);
        await expect(getCachedPreviewSettings('new')).rejects.toMatchObject({ code: 'START_SCENE_NOT_FOUND' });
        expect(mockPreview).not.toHaveBeenCalled();
        await getCachedPreviewSettings('new');
        mockAssets.queryAssetInfo.mockReturnValue(null);
        await expect(getCachedPreviewSettings('new')).rejects.toMatchObject({ code: 'START_SCENE_NOT_FOUND' });
        expect(mockPreview).toHaveBeenCalledTimes(1);
    });

    it('isolates caches by selection policy and project, normalizing surrounding whitespace', async () => {
        await getCachedPreviewSettings('new');
        await getCachedPreviewSettings(' new ');
        expect(mockPreview).toHaveBeenCalledTimes(1);
        await getCachedPreviewSettings('new', { strictStartScene: false });
        await getCachedPreviewSettings('new', { strictStartScene: false });
        expect(mockPreview).toHaveBeenCalledTimes(2);
        const first = mockProject.path;
        try {
            mockProject.path = join(first, 'second');
            mkdirSync(join(mockProject.path, 'settings'), { recursive: true });
            mode('text');
            await getCachedPreviewSettings('new');
            expect(mockPreview).toHaveBeenCalledTimes(3);
        } finally {
            mockProject.path = first;
        }
    });

    it('shares one default cache entry for blank and omitted start scenes', async () => {
        const settings = await getCachedPreviewSettings('   ');
        await expect(getCachedPreviewSettings()).resolves.toBe(settings);
        expect(mockPreview).toHaveBeenCalledTimes(1);
        expect(mockPreview.mock.calls[0][0].startScene).toBe('new');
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

    it('checks import failures only for the active default scene format', async () => {
        const brokenLegacy = { ...old, invalid: true };
        mockAssets.queryAssets.mockImplementation(filter => filter.isBundle ? [] : [brokenLegacy, current]);
        await expect(checkBuildCommonOptionsByKey('scenes', undefined, {} as any)).resolves.toMatchObject({
            valid: false,
            fixedValue: [{ uuid: current.uuid }],
        });

        const brokenCurrent = { ...current, imported: false };
        mockAssets.queryAssets.mockImplementation(filter => filter.isBundle ? [] : [brokenLegacy, brokenCurrent]);
        await expect(checkBuildCommonOptionsByKey('scenes', undefined, {} as any)).resolves.toMatchObject({
            valid: false,
            fixedValue: null,
            message: expect.stringContaining(current.url),
        });
    });

    it.each(['text', 'json'])('rejects incompatible saved selections without replacing the scene in %s mode', async format => {
        mode(format);
        const rejected = format === 'text' ? old : current;
        const stale = { ...rejected, uuid: 'missing' };
        const options = { scenes: [stale], startScene: stale.uuid, skipCheck: true };
        for (const [key, value] of [['scenes', [stale]], ['startScene', stale.uuid], ['startScene', rejected.url]] as const) {
            const result = await checkBuildCommonOptionsByKey(key, value, options as any);
            expect(result).toMatchObject({ valid: false, fixedValue: undefined, message: expect.stringContaining(rejected.url) });
            expect(result?.message).toContain('ASSET_FORMAT_MISMATCH');
        }
        const task = Object.assign(Object.create(BuildTask.prototype), { options });
        await expect(task.run()).rejects.toThrow(rejected.url);
        task.options = { startScene: rejected.uuid, skipCheck: true };
        await expect(task.run()).rejects.toThrow(rejected.url);
        expect(mockGate).not.toHaveBeenCalled();
    });

    it('keeps the selected UUID for sub-platform validation and emits only the runtime URL in settings', async () => {
        const options = { scenes: [current], startScene: current.uuid, debug: true } as any;
        const valid = await checkBuildCommonOptionsByKey('startScene', current.url, options);
        expect(valid).toMatchObject({ valid: true, fixedValue: current.uuid });
        const settings = { launch: { launchScene: '' }, assets: {}, engine: {} };
        const builder = { bundleManager: { bundles: [], bundleMap: { internal: { _rootAssets: [] } } } };
        mockLibrary.getAsset.mockReturnValue(current);
        await writeAssetSettings.call(builder as any, options, { settings } as any, {} as any);
        expect(settings.launch.launchScene).toBe('db://assets/Main.scene');
        expect(options.startScene).toBe(current.uuid);
        expect(await checkBuildCommonOptionsByKey('startScene', options.startScene, options)).toEqual({ valid: true });
    });

    it('only defaults an omitted launch scene and keeps it in the selected list', async () => {
        const second = asset('second', 'Second.tscene');
        mockAssets.queryAssets.mockImplementation(filter => filter.isBundle ? [] : [old, current, second]);
        const options = { scenes: [second] } as any;
        expect((await checkBuildCommonOptionsByKey('startScene', '', options))?.fixedValue).toBe(second.uuid);
        for (const value of [current.uuid, 'missing']) {
            expect(await checkBuildCommonOptionsByKey('startScene', value, options)).toMatchObject({ valid: false, fixedValue: undefined });
        }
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

    it.each(['text', 'json'])('filters only implicit formal roots for resources and custom bundles in %s mode', async format => {
        mode(format);
        const suffix = format === 'text' ? '' : 't';
        const incompatible = asset('other', 'resources/Other.' + suffix + 'scene');
        const explicit = asset('explicit', 'pack/Selected.' + suffix + 'scene');
        const virtual = asset('virtual', 'pack/model.fbx/Node.prefab', 'cc.Prefab', true);
        mockLibrary.assets = [incompatible, explicit, virtual, asset('unused', 'pack/Unused.' + suffix + 'prefab', 'cc.Prefab')];
        const task = manager({ scenes: [explicit] });
        await task.initBundleRootAssets();
        expect(task.bundleMap.pack.addRootAsset.mock.calls).toEqual([[explicit], [virtual]]);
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
        await expect(task.initBundleShareAssets()).rejects.toThrow(/ASSET_FORMAT_MISMATCH.*Nested.prefab.*Main.tscene/);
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
