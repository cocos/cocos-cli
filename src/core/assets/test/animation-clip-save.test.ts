import { mkdtemp, readFile, rm, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import assetManager from '../manager/asset';
import assetQuery from '../manager/query';

describe('animation clip source writes', () => {
    it('updates existing sources but does not recreate a clip deleted after the source check', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'animation-save-'));
        const source = join(dir, 'Walk.anim');
        const reimport = jest.fn();
        const asset = {
            uuid: 'walk', source, imported: true, meta: { importer: 'animation-clip' },
            _assetDB: { options: { readonly: false }, reimport },
        };
        jest.spyOn(assetQuery, 'queryAsset').mockReturnValue(asset as any);
        jest.spyOn(assetQuery, 'encodeAsset').mockReturnValue({ uuid: asset.uuid } as any);
        try {
            await writeFile(source, 'long original clip');
            await assetManager.saveAsset(asset.uuid, 'short');
            expect(await readFile(source, 'utf8')).toBe('short');
            expect(assetManager.hasAssetSource(asset.uuid)).toBe(true);
            await unlink(source);
            await expect(assetManager.saveAsset(asset.uuid, 'new edit')).rejects.toMatchObject({ code: 'ENOENT' });
            expect(assetManager.hasAssetSource(asset.uuid)).toBe(false);
            expect(reimport).toHaveBeenCalledTimes(1);
        } finally {
            jest.restoreAllMocks();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
