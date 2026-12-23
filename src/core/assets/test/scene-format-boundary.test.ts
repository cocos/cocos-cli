import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
        database.importerManager.add(EventImporter, ['.tscene', '.scene', '.fbx']);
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
            for (const lookup of [id, old, 'db://assets/Old.scene']) {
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

    it('keeps a generated prefab under its model across refresh and reimport', async () => {
        const modelFile = join(target, 'Hero.fbx');
        writeFileSync(modelFile, 'model');
        await database.refresh(modelFile);
        const model = await Assets.queryAssetInfo(modelFile);
        const child = Object.values(model!.subAssets!)[0];
        expect(child.url).toBe('db://assets/Hero.fbx/Hero.prefab');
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
