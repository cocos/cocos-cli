import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JsZip from 'jszip';
import * as assetdb from '@cocos/asset-db';
import * as Assets from '../../../lib/assets/assets';
import { assetDBManager, assetManager } from '..';
import type { IAssetInfo } from '../@types/public';
import type { Importer } from '../@types/protected/asset-handler';
import assetConfig from '../asset-config';
import { SceneHandler } from '../asset-handler/assets/scene';
import { PrefabHandler } from '../asset-handler/assets/scene/prefab';
import { clearProjectFormatModeCache } from '../../tscene/format-registry';

// The event test exercises real file moves, UUID matching and AssetDB event
// dispatch, without requiring the engine to compile the scene contents.
class EventImporter extends assetdb.Importer {
    get name() { return 'format-events'; }
    async import(asset: assetdb.Asset | assetdb.VirtualAsset) {
        if (!asset.parent && asset.source.endsWith('.fbx')) {
            await asset.createSubAsset('Hero.prefab', this.name);
        } else if (!asset.parent && /Other\.t?prefab$/.test(asset.source)) {
            await asset.createSubAsset('Child.asset', this.name);
        }
        return true;
    }
}

describe('scene format boundaries on a temporary database', () => {
    let root: string;
    let target: string;
    let database: assetdb.AssetDB;
    const setMode = (sceneFormat: string) => writeFileSync(join(root, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat }));

    beforeEach(async () => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'scene-format-')));
        for (const dir of ['assets', 'library', 'temp', 'settings']) mkdirSync(join(root, dir));
        target = join(root, 'assets');
        setMode('text');
        jest.spyOn(assetConfig, 'data', 'get').mockReturnValue({ root } as typeof assetConfig.data);
        database = assetdb.create({
            name: 'assets', target, library: join(root, 'library'), temp: join(root, 'temp'),
            readonly: false, level: 0, ignoreFiles: [],
        });
        database.importerManager.add(EventImporter, ['.tscene', '.scene', '.fire', '.fbx', '.prefab', '.tprefab']);
        jest.replaceProperty(assetDBManager, 'assetDBMap', { assets: database });
        jest.replaceProperty(assetDBManager, 'assetDBInfo', {
            assets: { ...database.options, state: 'startup', visible: true, preImportExtList: [] },
        });
        jest.replaceProperty(assetDBManager, 'ready', false);
        await assetManager.init();
        assetDBManager.emit('db-created', database);
        writeFileSync(join(target, 'Start.tscene'), 'initial');
        await database.start();
        assetDBManager.ready = true;
        assetDBManager.emit('assets:ready');
    });

    afterEach(async () => {
        await assetDBManager.stop();
        assetManager.destroyed();
        jest.restoreAllMocks();
        clearProjectFormatModeCache(root);
        rmSync(root, { recursive: true, force: true });
    });

    it('replays the public tree across both directions of a format change, moves, refresh and deletion', async () => {
        const snapshot = async () => new Map((await Assets.queryAssetInfos()).map(row => [row.uuid, row.url]));
        const replay = await snapshot();
        const events: string[] = [];
        const record = (event: string) => (info: IAssetInfo) => {
            events.push(event + ' ' + info.url);
            if (event === 'delete') replay.delete(info.uuid);
            else replay.set(info.uuid, info.url);
        };
        const removed = jest.fn();
        const unsubscribe = [
            Assets.onAssetAdded(record('add')), Assets.onAssetChanged(record('change')),
            Assets.onAssetDeleted(record('delete')), Assets.onAssetRemoved(removed),
        ];
        const internal: string[] = [];
        const rawEvents = ['asset-add', 'asset-change', 'asset-delete'] as const;
        const listeners = rawEvents.map(type => (item: assetdb.Asset | assetdb.VirtualAsset) => internal.push(type + ' ' + item.url));
        rawEvents.forEach((name, i) => assetManager.on(name, listeners[i]));
        const check = async (...expected: string[]) => {
            await database.refresh(target, { ignoreSelf: true });
            expect(events.splice(0)).toEqual(expected);
            expect(replay).toEqual(await snapshot());
        };
        const move = (from: string, to: string) => {
            for (const suffix of ['', '.meta']) renameSync(join(target, from + suffix), join(target, to + suffix));
        };

        try {
            // Force a same-UUID "changed" callback, even on AssetDB versions that
            // express a rename as a pair of delete and add callbacks.
            const start = database.path2asset.get(join(target, 'Start.tscene'))!;
            setMode('json');
            await database.reimport(start.uuid);
            expect(events.splice(0)).toEqual(['delete db://assets/Start.tscene']);
            expect(replay).toEqual(await snapshot());
            setMode('text');
            await database.reimport(start.uuid);
            expect(events.splice(0)).toEqual(['add db://assets/Start.tscene']);
            expect(replay).toEqual(await snapshot());

            const old = join(target, 'Old.scene');
            writeFileSync(old, 'old');
            await check();
            const id = database.path2asset.get(old)!.uuid;
            for (const lookup of [id, old, 'db://assets/Old.scene', 'assets/Old.scene']) {
                expect(await Assets.queryAssetInfo(lookup)).toMatchObject({ uuid: id, url: 'db://assets/Old.scene' });
            }

            await database.reimport(id);
            expect(events).toEqual([]);
            move('Start.tscene', 'Start.scene');
            await check('delete db://assets/Start.tscene');
            move('Old.scene', 'Old.tscene');
            await check('add db://assets/Old.tscene');
            expect(replay.get(id)).toBe('db://assets/Old.tscene');
            await database.reimport(id);
            expect(events.splice(0)).toEqual(['change db://assets/Old.tscene']);
            expect(replay).toEqual(await snapshot());
            move('Old.tscene', 'Moved.tscene');
            await database.refresh(target, { ignoreSelf: true });
            expect([
                ['change db://assets/Moved.tscene'],
                ['delete db://assets/Old.tscene', 'add db://assets/Moved.tscene'],
            ]).toContainEqual(events.splice(0));
            expect(replay).toEqual(await snapshot());
            rmSync(join(target, 'Start.scene'));
            await check();

            setMode('json');
            assetDBManager.emit('assets:refresh-finish');
            expect(events.splice(0)).toEqual(['delete db://assets/Moved.tscene']);
            expect(replay).toEqual(await snapshot());
            setMode('text');
            assetDBManager.emit('assets:refresh-finish');
            expect(events.splice(0)).toEqual(['add db://assets/Moved.tscene']);
            expect(replay).toEqual(await snapshot());

            rmSync(join(target, 'Moved.tscene'));
            await check('delete db://assets/Moved.tscene');
            expect(removed).toHaveBeenCalledWith(expect.objectContaining({ url: 'db://assets/Start.tscene' }));
            expect(internal).toEqual(expect.arrayContaining([
                'asset-add db://assets/Old.scene', 'asset-change db://assets/Old.scene',
                'asset-change db://assets/Old.tscene', 'asset-change db://assets/Start.tscene',
                'asset-delete db://assets/Start.scene', 'asset-delete db://assets/Moved.tscene',
            ]));
        } finally {
            unsubscribe.forEach(off => off());
            rawEvents.forEach((name, i) => assetManager.removeListener(name, listeners[i]));
        }
    });

    it('scopes single lookups to the same sources as the project tree only when requested', async () => {
        const files = ['Old.scene', 'Old.fire', 'Other.prefab', 'Start.tscene', 'Other.tprefab'];
        for (const name of files) writeFileSync(join(target, name), name);
        await database.refresh(target, { ignoreSelf: true });
        const options = { compatibleFormat: true };
        for (const mode of ['text', 'json']) {
            setMode(mode);
            const tree = await Assets.queryAssetInfos();
            const visible = mode === 'text' ? ['Start.tscene', 'Other.tprefab'] : ['Old.scene', 'Old.fire', 'Other.prefab'];
            for (const name of files) {
                const file = join(target, name);
                const asset = (await Assets.queryAssetInfo(file))!;
                const expected = visible.includes(name) ? asset.uuid : null;
                expect(tree.find(row => row.url === asset.url)?.uuid ?? null).toBe(expected);
                for (const id of [asset.uuid, asset.url, file, `assets/${name}`]) {
                    const info = await Assets.queryAssetInfo(id, ['uuid', 'type'], options);
                    expect(info?.uuid ?? null).toBe(expected);
                }
                if (name.startsWith('Other')) {
                    const [child] = Object.values(asset.subAssets!);
                    const info = await Assets.queryAssetInfo(child.uuid, undefined, options);
                    expect(info?.uuid ?? null).toBe(expected ? child.uuid : null);
                }
            }
        }
        expect(await Assets.queryAssetInfo('db://assets', undefined, options)).toMatchObject({ type: 'cce.Database' });
        expect(await Assets.queryAssetInfo('db://assets/Absent.scene', undefined, options)).toBeNull();
    });

    it('suppresses only same-URL public build reimports, preserving raw events and visibility flips', async () => {
        const uuid = database.path2asset.get(join(target, 'Start.tscene'))!.uuid;
        const changed = jest.fn(), added = jest.fn(), removed = jest.fn(), raw = jest.fn();
        const off = [Assets.onAssetChanged(changed), Assets.onAssetAdded(added), Assets.onAssetRemoved(removed)];
        assetManager.on('asset-change', raw);
        try {
            const build = () => assetManager.reimportAsset(uuid, { origin: 'build-gate' });
            await build();
            expect(raw).toHaveBeenCalledWith(expect.objectContaining({ uuid }));
            expect(changed).not.toHaveBeenCalled();
            setMode('json');
            await build();
            expect(removed).toHaveBeenCalledWith(expect.objectContaining({ uuid }));
            setMode('text');
            await build();
            expect(added).toHaveBeenCalledWith(expect.objectContaining({ uuid }));
            expect(changed).not.toHaveBeenCalled();
            await assetManager.reimportAsset(uuid);
            expect(changed).toHaveBeenCalledWith(expect.objectContaining({ uuid }));
        } finally {
            off.forEach(stop => stop());
            assetManager.removeListener('asset-change', raw);
        }
    });

    it('skips unused opposite-format folder members and resolves FBX prefab dependencies to their owner', async () => {
        const folder = join(target, 'Group');
        mkdirSync(folder);
        for (const name of ['Map.tscene', 'Unit.tprefab', 'Old.scene', 'Other.prefab', 'Hero.fbx']) {
            writeFileSync(join(folder, name), name);
        }
        await database.refresh(target, { ignoreSelf: true });
        const info = (name: string) => assetManager.queryAssetInfo(join(folder, name))!;
        const child = Object.values(info('Hero.fbx').subAssets!)[0];
        const hidden = [info('Old.scene'), info('Other.prefab')];
        jest.spyOn(assetManager, 'queryAssetDependencies').mockImplementation(async uuid =>
            uuid === info('Map.tscene').uuid ? [child.uuid] : []);
        const output = join(root, 'export.zip');
        const files = async (url: string, deps: boolean) => {
            await Assets.exportAssetPackage([url], output, deps);
            return Object.keys((await JsZip.loadAsync(readFileSync(output))).files);
        };
        const model = ['Group/Hero.fbx', 'Group/Hero.fbx.meta'];
        const map = ['Group/Map.tscene', 'Group/Map.tscene.meta'];
        for (const deps of [false, true]) {
            const members = await files('db://assets/Group', deps);
            expect(members).toEqual(expect.arrayContaining([...model, ...map, 'Group/Unit.tprefab', 'Group/Unit.tprefab.meta']));
            expect(members.join(' ')).not.toMatch(/Old|Other/);
        }
        for (const item of hidden) await expect(files(item.url, false)).rejects.toThrow(`[ASSET_FORMAT_MISMATCH] ${item.url}`);
        const closure = await files(info('Map.tscene').url, true);
        expect(closure).toEqual(expect.arrayContaining([...map, ...model]));
        expect(closure.join(' ')).not.toMatch(/Old|Other/);
        expect(await files(child.url, false)).toEqual(expect.arrayContaining(model));
    });

    it.each([
        ['text', 'Other.tscene', 'Other.prefab', 'json'],
        ['json', 'Other.scene', 'Other.tprefab', 'text'],
    ])('rejects a cross-format dependency before writing a ZIP in a %s project', async (mode, scene, prefab, actual) => {
        setMode(mode);
        for (const name of [scene, prefab]) writeFileSync(join(target, name), name);
        await database.refresh(target, { ignoreSelf: true });
        const source = assetManager.queryAssetInfo(join(target, scene))!;
        const dependency = assetManager.queryAssetInfo(join(target, prefab))!;
        const child = Object.values(dependency.subAssets!)[0];
        const query = jest.spyOn(assetManager, 'queryAssetDependencies');
        const output = join(root, 'export.zip');
        for (const targetUuid of [dependency.uuid, child.uuid]) {
            query.mockImplementation(async uuid => uuid === source.uuid ? [targetUuid] : []);
            await expect(Assets.exportAssetPackage([source.url], output, true)).rejects.toThrow(
                `[ASSET_FORMAT_MISMATCH] ${dependency.url} is incompatible with sceneFormat=${mode} (asset format=${actual}, referenced by ${source.url})`,
            );
            expect(existsSync(output)).toBe(false);
        }

        query.mockClear();
        await expect(Assets.exportAssetPackage([source.url], output, false)).resolves.toBe(1);
        expect(query).not.toHaveBeenCalled();
        const zip = await JsZip.loadAsync(readFileSync(output));
        expect(Object.keys(zip.files).sort()).toEqual([scene, `${scene}.meta`]);
    });

    it('keeps a generated prefab under its model across refresh and reimport', async () => {
        const modelFile = join(target, 'Hero.fbx');
        writeFileSync(modelFile, 'model');
        await database.refresh(modelFile);
        const model = await Assets.queryAssetInfo(modelFile);
        const child = Object.values(model!.subAssets!)[0];
        expect(child.url).toBe('db://assets/Hero.fbx/Hero.prefab');
        expect(await Assets.queryAssetInfo(child.uuid, ['type'], { compatibleFormat: true }))
            .toMatchObject({ uuid: child.uuid, url: child.url, type: child.type });
        const removed = jest.fn();
        const changed = jest.fn();
        const remove = Assets.onAssetDeleted(removed);
        const change = Assets.onAssetChanged(changed);
        try {
            assetDBManager.emit('assets:refresh-finish');
            expect(removed).not.toHaveBeenCalled();
            await database.reimport(model!.uuid);
            expect(changed).toHaveBeenCalledWith(expect.objectContaining({ uuid: child.uuid, url: child.url }));
        } finally {
            remove();
            change();
        }
    });

    it.each([SceneHandler, PrefabHandler])('keeps $name source bytes intact in text mode and read-only databases', async handler => {
        const importer = handler.importer as Importer;
        expect(importer).toMatchObject({ version: '1.1.50', versionCode: 2 });
        const isScene = handler === SceneHandler;
        const source = JSON.stringify([{ _name: 'before' }, { __type__: isScene ? 'cc.Scene' : 'cc.Node', _name: 'before' }]);
        for (const [mode, readonly] of [['text', false], ['json', true], ['json', false]] as const) {
            setMode(mode);
            database.options.readonly = readonly;
            for (const extension of isScene ? ['.scene', '.fire'] : ['.prefab']) {
                const path = join(target, 'After' + extension);
                writeFileSync(path, source);
                const asset = new assetdb.Asset(path, { importer: handler.name } as assetdb.Asset['meta'], database);
                expect(await importer.import(asset)).toBe(true);
                const bytes = readFileSync(path, 'utf8');
                const library = JSON.parse(readFileSync(asset.library + '.json', 'utf8'));
                expect(library[0]._name).toBe('After');
                if (isScene) expect(library[1]._id).toBe(asset.uuid);
                if (mode === 'text' || readonly) expect(bytes).toBe(source);
                else expect(JSON.parse(bytes)).toEqual(library);
            }
        }
        const wrong = join(target, isScene ? 'Wrong.prefab' : 'Wrong.scene');
        writeFileSync(wrong, source);
        const stale = new assetdb.Asset(wrong, { importer: handler.name } as assetdb.Asset['meta'], database);
        await expect(importer.import(stale)).rejects.toThrow('Invalid ' + handler.name + ' source extension');
        expect(readFileSync(wrong, 'utf8')).toBe(source);
    });
});
