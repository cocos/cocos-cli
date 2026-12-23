jest.mock('../src/api/decorator/decorator.js', () => jest.requireActual('../src/api/decorator/decorator'), { virtual: true });

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetsApi } from '../src/api/assets/assets';
import * as Assets from '../src/lib/assets/assets';
import { SceneHandler } from '../src/core/assets/asset-handler/assets/scene';
import { PrefabHandler } from '../src/core/assets/asset-handler/assets/scene/prefab';
import AssetsMcpContribution from '../src/api/assets/mcp';
import { SchemaQueryAssetsOption } from '../src/api/assets/schema';
import { assetDBManager, assetManager } from '../src/core/assets';
import assetConfig from '../src/core/assets/asset-config';
import assetQuery from '../src/core/assets/manager/query';
import { resolveAssetReference } from '../src/core/scene/main-process/proxy/asset-reference-resolver';
import * as registry from '../src/core/tscene/format-registry';

describe('project format discovery and property assignment', () => {
    const project = mkdtempSync(join(tmpdir(), 'asset-format-'));
    const config = join(project, 'settings', 'cocos.config.json');
    const asset = (uuid: string, path: string, type = 'cc.Prefab', mount = 'assets') => {
        const url = 'db://' + mount + '/' + path;
        return { uuid, type, url, loadUrl: url, source: join(project, mount, path) };
    };
    const models = ['fbx', 'gltf'].map(ext => {
        const model = asset(ext, 'Hero@lod.' + ext, 'cc.Model');
        const prefab = {
            ...asset(ext + '@mesh@prefab', 'Hero@lod.' + ext + '/Hero.prefab'),
            _parent: { _parent: model },
        };
        return { ...model, subAssets: { prefab } };
    });
    const roots = [
        asset('json', 'Hero.prefab'), asset('text', 'Hero.tprefab'),
        asset('internal', 'Builtin.prefab', 'cc.Prefab', 'internal'),
        asset('oldScene', 'Old.scene', 'cc.SceneAsset'), asset('newScene', 'New.tscene', 'cc.SceneAsset'),
        ...models,
    ];
    const infos = [...roots, ...models.map(model => model.subAssets.prefab)];
    const query = (id: string) => infos.find(info => info.uuid === id || info.url === id) ?? null;
    const setMode = (sceneFormat: string) => writeFileSync(config, JSON.stringify({ sceneFormat }));
    const virtual = models.map(model => model.subAssets.prefab.uuid);
    const databases = ['db://assets', 'db://internal', 'db://example-kit'];
    const databaseUrls = (rows: ReturnType<typeof assetManager.queryAssetInfos>) =>
        rows.filter(info => info.type === 'cce.Database').map(info => info.url);

    beforeAll(() => mkdirSync(join(project, 'settings')));
    beforeEach(() => {
        setMode('text');
        jest.spyOn(assetConfig, 'data', 'get').mockReturnValue({
            root: project, assetDBList: [{ name: 'internal', target: join(project, 'internal') }],
        } as typeof assetConfig.data);
        jest.replaceProperty(assetDBManager, 'assetDBInfo', {
            assets: { target: join(project, 'assets') },
            internal: { target: join(project, 'internal') },
            'example-kit': { target: join(project, 'example-kit') },
        } as any);
        jest.replaceProperty(assetDBManager, 'assetDBMap', {
            assets: { uuid2asset: new Map(roots.map(a => [a.uuid, a])) },
            internal: { uuid2asset: new Map() },
            'example-kit': { uuid2asset: new Map() },
        } as any);
        jest.spyOn(assetQuery, 'queryAssetProperty').mockImplementation((item: any, key) => item[key]);
        jest.spyOn(assetQuery, 'encodeAsset').mockImplementation((item: any) => item);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });
    afterAll(() => {
        registry.clearProjectFormatModeCache(project);
        rmSync(project, { recursive: true, force: true });
    });

    it.each(['legacy', 'json', 'text'])('defaults both public queries and create menus to the active format (%s)', async mode => {
        if (mode === 'legacy') rmSync(config);
        else setMode(mode);
        const text = mode === 'text';
        const api = new AssetsApi();
        const extension = asset('extension', text ? 'Kit.prefab' : 'Kit.tprefab', 'cc.Prefab', 'example-kit');
        assetDBManager.assetDBMap['example-kit'].uuid2asset.set(extension.uuid, extension as any);
        const tree = [text ? 'text' : 'json', 'internal', text ? 'newScene' : 'oldScene', 'fbx', 'gltf', 'extension', ...databases];
        const ids = (rows: { uuid: string }[]) => rows.map(row => row.uuid);
        const all = [...roots.map(row => row.uuid), 'extension', ...databases];
        const scenes = [text ? 'newScene' : 'oldScene'];
        const prefabs = [text ? 'text' : 'json', 'internal', ...virtual, 'extension'];
        expect(ids(await Assets.queryAssetInfos())).toEqual(tree);
        expect(ids((await api.queryAssetInfos()).data!)).toEqual(tree);
        for (const [options, expected] of [
            [{}, tree],
            [{ compatibleFormat: undefined }, tree],
            [{ ccType: 'cc.SceneAsset' }, scenes],
            [{ ccType: 'cc.Prefab' }, prefabs],
            [{ compatibleFormat: false }, all],
            [{ ccType: 'cc.SceneAsset', compatibleFormat: false }, ['oldScene', 'newScene']],
        ] as const) {
            expect(ids(await Assets.queryAssetInfos(options))).toEqual(expected);
            expect(ids((await api.queryAssetInfos(options)).data!)).toEqual(expected);
        }
        expect(ids(assetManager.queryAssetInfos())).toEqual(all);
        const fresh = jest.spyOn(registry, 'resolveFreshProjectFormatMode');
        expect(assetManager.queryProjectFormatMode()).toBe(text ? 'text' : 'json');
        for (const handler of [SceneHandler, PrefabHandler]) {
            const menu = await handler.createInfo!.generateMenuInfo!();
            const suffix = '.' + (text ? 't' : '') + handler.name;
            expect(menu.length).toBeGreaterThan(0);
            for (const item of menu) expect(item.fullFileName.endsWith(suffix)).toBe(true);
        }
        expect(fresh).toHaveBeenCalledTimes(3);
    });

    it('keeps raw queries unfiltered and checks each owner before encoding with one fresh mode per query', () => {
        const resolveMode = jest.spyOn(registry, 'resolveFreshProjectFormatMode');
        const ccType = 'cc.Prefab';
        const ids = (options: { compatibleFormat?: boolean }) =>
            assetManager.queryAssetInfos({ ccType, ...options }).map(info => info.uuid);
        expect(ids({})).toEqual(['json', 'text', 'internal', ...virtual]);
        expect(ids({ compatibleFormat: false })).toEqual(ids({}));
        expect(resolveMode).not.toHaveBeenCalled();
        jest.mocked(assetQuery.encodeAsset).mockClear();
        const options = SchemaQueryAssetsOption.parse({ compatibleFormat: true })!;
        expect(ids(options)).toEqual(['text', 'internal', ...virtual]);
        expect(assetQuery.encodeAsset).toHaveBeenCalledTimes(4);
        expect(resolveMode).toHaveBeenCalledTimes(1);
        setMode('json');
        expect(ids(options)).toEqual(['json', 'internal', ...virtual]);
        expect(resolveMode).toHaveBeenCalledTimes(2);
    });

    it('keeps every database root in a compatible tree while filtering incompatible scenes and prefabs', () => {
        const tree = assetManager.queryAssetInfos({ compatibleFormat: true });
        expect(databaseUrls(tree)).toEqual(databases);
        expect(tree.map(info => info.uuid)).toEqual(['text', 'internal', 'newScene', 'fbx', 'gltf', ...databases]);
        expect(assetManager.queryAssetInfos({ ccType: undefined, compatibleFormat: true })).toEqual(tree);
    });

    it('keeps database roots even when every database is empty', () => {
        for (const db of Object.values(assetDBManager.assetDBMap)) db.uuid2asset.clear();
        const tree = assetManager.queryAssetInfos({ compatibleFormat: true });
        expect(tree).toHaveLength(3);
        expect(databaseUrls(tree)).toEqual(databases);
    });

    it('treats isBundle false as a filter and matches database roots only for matching patterns', () => {
        const nonBundles = assetManager.queryAssetInfos({ isBundle: false, compatibleFormat: true });
        expect(nonBundles.length).toBeGreaterThan(0);
        expect(databaseUrls(nonBundles)).toEqual([]);
        const children = assetManager.queryAssetInfos({ pattern: 'db://assets/**/*', compatibleFormat: true });
        expect(children.length).toBeGreaterThan(0);
        expect(databaseUrls(children)).toEqual([]);
        const root = assetManager.queryAssetInfos({ pattern: 'db://assets', compatibleFormat: true });
        expect(root).toMatchObject([{ type: 'cce.Database', url: 'db://assets' }]);
    });

    it('skips missing mount metadata in compatible and raw queries', () => {
        delete assetDBManager.assetDBInfo['example-kit'];
        for (const rows of [assetManager.queryAssetInfos({ compatibleFormat: true }), assetManager.queryAssetInfos()]) {
            expect(rows).not.toContain(null);
            expect(databaseUrls(rows)).toEqual(['db://assets', 'db://internal']);
        }
    });

    it('preserves the unfiltered tree and the raw ccType query without format filtering', () => {
        expect(assetManager.queryAssetInfos().map(info => info.uuid)).toEqual([...roots.map(item => item.uuid), ...databases]);
        expect(assetManager.queryAssetInfos({ ccType: 'cc.SceneAsset' }).map(info => info.uuid)).toEqual(['oldScene', 'newScene']);
    });

    it('excludes database pseudo-assets even when the filtered and root counts match', () => {
        const rows = roots.filter(asset => ['text', 'internal', 'fbx'].includes(asset.uuid));
        assetDBManager.assetDBMap.assets.uuid2asset = new Map(rows.map(item => [item.uuid, item])) as any;
        const options = { ccType: 'cc.Prefab', compatibleFormat: true };
        expect(assetManager.queryAssetInfos(options).map(info => info.uuid)).toEqual(['text', 'internal', virtual[0]]);
        expect(assetManager.queryAssets(options).map(info => info.uuid)).toEqual(['text', 'internal', virtual[0]]);
    });

    it.each([
        ['cc.Prefab', ['text', ...virtual]],
        ['cc.SceneAsset', ['newScene']],
    ] as const)('filters the %s MCP resource while keeping its internal-asset exclusion', async (ccType, expected) => {
        const resource = jest.fn();
        new AssetsMcpContribution().registerResources({ resource } as any);
        const [name, , , read] = resource.mock.calls[0];
        expect(name).toBe('project-assets-by-type');
        const response = await read(new URL('cocos://assets/' + ccType), { ccType });
        expect(JSON.parse(response.contents[0].text).map((info: { uuid: string }) => info.uuid)).toEqual(expected);
    });

    it.each(['json', 'oldScene'])('rejects incompatible property references by UUID and URL (%s)', async id => {
        const info = query(id)!;
        for (const uuid of [info.uuid, info.url]) {
            await expect(resolveAssetReference({ uuid }, info.type, 'target', query)).rejects.toThrow('[ASSET_FORMAT_MISMATCH]');
        }
    });

    it.each(['text', 'newScene', 'internal', ...virtual])('allows a compatible property reference (%s)', async id => {
        const info = query(id)!;
        await expect(resolveAssetReference({ uuid: info.url }, info.type, 'target', query)).resolves.toEqual({ uuid: id });
    });

    it.each(models)('resolves the imported prefab under $uuid by its owner', async model => {
        await expect(resolveAssetReference({ uuid: model.url }, 'cc.Prefab', 'target', query))
            .resolves.toEqual({ uuid: model.subAssets.prefab.uuid });
    });

    it('preserves an unresolved historical prefab UUID', async () => {
        const value = { uuid: '22222222-2222-4222-8222-222222222222' };
        await expect(resolveAssetReference(value, 'cc.Prefab', 'target', query)).resolves.toBe(value);
    });
});
