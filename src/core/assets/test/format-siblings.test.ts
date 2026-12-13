import { join } from 'path';
import { copy, outputFile, readJSONSync, remove } from 'fs-extra';
import { VirtualAsset } from '@cocos/asset-db';
import { globalSetup } from '../../test/global-setup';
import { TestGlobalEnv } from '../../../tests/global-env';
import { assetManager } from '..';
import { sceneJsonToTscene } from '../../tscene/encode';

describe('same-stem scenes and prefabs in one directory', () => {
    const directory = join(TestGlobalEnv.testRoot, 'format-siblings');
    const url = `${TestGlobalEnv.testRootUrl}/format-siblings`;
    const templates = join(TestGlobalEnv.engineRoot, 'editor/assets/default_file_content');
    const settle = () => new Promise(resolve => setTimeout(resolve, 300));
    const state = async (name: string) => {
        const info = await assetManager.queryAssetInfo(`${url}/${name}`);
        return info && { imported: info.imported, invalid: info.invalid };
    };

    beforeAll(async () => {
        await globalSetup();
    });

    afterAll(async () => {
        try {
            await assetManager.removeAsset(TestGlobalEnv.testRootUrl);
        } catch (error) {
            // Test root may already be absent if a previous test cleaned it.
        }
        await remove(TestGlobalEnv.testRoot);
        await remove(TestGlobalEnv.testRoot + '.meta');
    });

    it('imports the project format, reports only the other one and re-validates it once its sibling is gone', async () => {
        await assetManager.createAsset({ target: directory });
        const prefab = join(templates, 'prefab/default.prefab');
        await copy(prefab, join(directory, 'Twin.prefab'));
        await outputFile(join(directory, 'Twin.tprefab'), sceneJsonToTscene(readJSONSync(prefab), { kind: 'prefab' }).text);
        await copy(join(templates, 'scene/2d.scene'), join(directory, 'Pair.scene'));
        await copy(join(templates, 'scene/2d.scene'), join(directory, 'Pair.fire'));
        const depend = jest.spyOn(VirtualAsset.prototype, 'depend');
        const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await assetManager.refreshAsset(directory);
            await settle();
            expect(await state('Twin.prefab')).toEqual({ imported: true, invalid: false });
            expect(await state('Twin.tprefab')).toMatchObject({ invalid: true });
            expect(await state('Pair.scene')).toEqual({ imported: true, invalid: false });
            expect(await state('Pair.fire')).toEqual({ imported: true, invalid: false });
            const siblings = depend.mock.calls.map(([target]) => String(target)).filter(target => target.startsWith(directory));
            expect(new Set(siblings)).toEqual(new Set([join(directory, 'Twin.prefab')]));
            expect(siblings.length).toBeLessThan(5);

            await remove(join(directory, 'Twin.prefab'));
            await remove(join(directory, 'Twin.prefab.meta'));
            await assetManager.refreshAsset(directory);
            await settle();
            expect(await state('Twin.prefab')).toBeNull();
            expect(await state('Twin.tprefab')).toEqual({ imported: true, invalid: false });
        } finally {
            depend.mockRestore();
            error.mockRestore();
        }
    });
});
