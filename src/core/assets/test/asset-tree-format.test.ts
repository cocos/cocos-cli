import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assetDBManager from '../manager/asset-db';
import assetQuery from '../manager/query';
import { assetOperation } from '../manager/operation';
import { assertTargetTreeFormat, copyAssetSource } from '../manager/asset-copy';

describe.each(['json', 'text'])('target tree checks in %s projects', mode => {
    let root: string;
    let assets: string;
    let extension: string;
    let source: string;
    let target: string;
    const previous = assetDBManager.assetDBMap;
    const info = assetDBManager.assetDBInfo;
    const bad = mode === 'text' ? 'Old.PREFAB' : 'New.TSCENE';
    const good = mode === 'text' ? 'New.TPREFAB' : 'Old.SCENE';
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'format-tree-'));
        assets = join(root, 'assets');
        extension = join(assets, 'ext/assets');
        source = join(assets, 'Source');
        target = join(assets, 'Target');
        mkdirSync(extension, { recursive: true });
        mkdirSync(join(root, 'settings'));
        writeFileSync(join(root, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: mode }));
        const mounts = { assets: { target: assets, name: 'assets' }, ext: { target: extension, name: 'ext' } };
        assetDBManager.assetDBInfo = mounts as any;
        assetDBManager.assetDBMap = { assets: { options: mounts.assets }, ext: { options: mounts.ext } } as any;
        jest.spyOn(assetQuery, 'queryAsset').mockImplementation(path => path === source ? {
            source, uuid: 'dir', isDirectory: () => true, _assetDB: source.startsWith(extension)
                ? assetDBManager.assetDBMap.ext : assetDBManager.assetDBMap.assets,
        } as any : null);
        jest.spyOn(assetQuery, 'queryUrl').mockReturnValue('db://assets/Target');
        jest.spyOn(assetQuery, 'queryAssets').mockReturnValue([]);
    });
    afterEach(() => {
        jest.restoreAllMocks();
        assetDBManager.assetDBMap = previous;
        assetDBManager.assetDBInfo = info;
        rmSync(root, { recursive: true, force: true });
    });

    function prepare(name: string, sidecar: boolean) {
        mkdirSync(join(source, 'folder.scene'), { recursive: true });
        writeFileSync(source + '.meta', '{"uuid":"dir","importer":"directory"}');
        const path = join(source, 'folder.scene', name);
        writeFileSync(path, 'original');
        if (sidecar) writeFileSync(path + '.meta', '{"uuid":"file"}');
        return path;
    }

    it.each(['copy', 'move', 'move across DB', 'copy across DB', 'rename', 'auto rename', 'auto move'])(
        'rejects mapped paths before %s with or without a sidecar', async action => {
            if (action.includes('across')) source = join(extension, 'Source');
            if (action.startsWith('auto')) mkdirSync(target);
            for (const sidecar of [false, true]) {
                const path = prepare(bad, sidecar);
                const before = readdirSync(root, { recursive: true }).sort();
                const operation = assetOperation as any;
                const options = { rename: true };
                const run = action.startsWith('copy') ? operation._copyAsset(source, target)
                    : action.includes('move') ? operation._moveAsset(source, target, options)
                        : operation._renameAsset(source, 'Target', options);
                await expect(run).rejects.toThrow(new RegExp('ASSET_FORMAT_MISMATCH.*Target.*' + bad));
                expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
                expect(readFileSync(path, 'utf8')).toBe('original');
                expect(existsSync(path + '.meta')).toBe(sidecar);
                expect(existsSync(join(assets, '.rename_temp'))).toBe(false);
            }
        });

    it('checks nested formats before rejecting a copy without a top-level sidecar', async () => {
        const path = prepare(bad, true);
        rmSync(source + '.meta');
        const before = readdirSync(assets, { recursive: true }).sort();
        await expect(copyAssetSource(source, target)).rejects.toThrow(new RegExp('ASSET_FORMAT_MISMATCH.*Target.*' + bad));
        expect(readdirSync(assets, { recursive: true }).sort()).toEqual(before);
        expect(readFileSync(path, 'utf8')).toBe('original');
    });

    it('ignores scene-named directories, reads config lazily and shares a single copy walk', async () => {
        prepare('image.png', false);
        const reads = jest.spyOn(require('node:fs'), 'readFileSync');
        const walks = jest.spyOn(require('node:fs/promises'), 'readdir');
        const count = () => reads.mock.calls.filter(([file]) => file === join(root, 'settings/cocos.config.json')).length;
        await assertTargetTreeFormat(source, target);
        expect(count()).toBe(0);
        prepare(good, true);
        prepare('second-' + good, false);
        walks.mockClear();
        const transaction = await copyAssetSource(source, target);
        await transaction.finalize();
        expect(walks.mock.calls.filter(([path]) => path === source)).toHaveLength(1);
        expect(count()).toBe(1);
        expect(existsSync(join(target, 'folder.scene', good))).toBe(true);
    });

    it('bypasses the nested extension mount without traversal or config I/O', async () => {
        prepare(bad, false);
        const walks = jest.spyOn(require('node:fs/promises'), 'readdir');
        const reads = jest.spyOn(require('node:fs'), 'readFileSync');
        await assertTargetTreeFormat(source, join(extension, 'Target'));
        expect(walks).not.toHaveBeenCalled();
        expect(reads).not.toHaveBeenCalled();
    });

    it('allows an external legacy prefab import regardless of scene format', async () => {
        const path = join(root, 'legacy.prefab');
        const imported = join(assets, 'legacy.prefab');
        writeFileSync(path, '[]');
        jest.spyOn(assetDBManager, 'addTask').mockResolvedValue(1);
        jest.spyOn(assetQuery, 'queryAssetInfo').mockReturnValue(null);
        await (assetOperation as any)._importAsset(path, imported);
        expect(readFileSync(imported, 'utf8')).toBe('[]');
    });
});
