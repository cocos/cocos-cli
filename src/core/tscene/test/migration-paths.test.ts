import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildAssetIndex } from '../asset-index';
import { convertAssets, migratedReferenceLookup } from '../convert';
import { createProjectLookups } from '../document-loader';
import { createAssetIndexLookup, resolveAssetReferences } from '../ref-resolver';

const enginePath = resolve(__dirname, '../../../../packages/engine');
const main = '11111111-1111-4111-8111-111111111111';
const image = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const prefab = '44444444-4444-4444-8444-444444444444';
const sprite = (ref: string) => `format: tprefab\n.:\n  UITransform: {}\n  Sprite: {spriteFrame: ${ref}}\n`;

describe('asset paths containing @ during project migration', () => {
    let projectPath: string;
    const target = () => ({ projectPath, enginePath, useCache: false });
    const file = (name: string) => join(projectPath, 'assets', name);
    const put = (name: string, meta: object, body = '') => {
        writeFileSync(file(name), body);
        writeFileSync(file(name + '.meta'), JSON.stringify(meta));
    };
    const migrate = () => {
        const result = convertAssets(target(), { to: 'json', inPlace: true, requireComplete: true });
        if (!result.committed) throw new Error(JSON.stringify(result));
        expect(result.status).toBe('ok');
        const objects = JSON.parse(readFileSync(file('Main.prefab'), 'utf8'));
        const frame = objects.find((obj: { __type__: string }) => obj.__type__ === 'cc.Sprite')._spriteFrame;
        const lookup = createAssetIndexLookup(buildAssetIndex(target()));
        const resolved = resolveAssetReferences(frame, lookup);
        expect(resolved.diagnostics).toEqual([]);
        expect(resolved.json).toMatchObject({ __uuid__: frame.__uuid__, __expectedType__: 'cc.SpriteFrame' });
        return frame;
    };

    beforeEach(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'tscene-paths-'));
        mkdirSync(join(projectPath, 'assets'));
        mkdirSync(join(projectPath, 'settings'));
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
    });
    afterEach(() => rmSync(projectPath, { recursive: true, force: true }));

    it.each(['none', 'name', 'both'])('round-trips atlas aliases when files shadow the frame name or id (%s)', shadow => {
        const frame = main + '@ce456';
        put('Sprites.plist', {
            uuid: main, importer: 'sprite-atlas', userData: { alias: 'icons' },
            subMetas: { ce456: { uuid: frame, name: 'hero.png', importer: 'sprite-frame' } },
        });
        if (shadow !== 'none') put('Sprites.plist@hero.png', { uuid: image, importer: 'image' });
        if (shadow === 'both') put('Sprites.plist@ce456', { uuid: other, importer: 'text' });
        put('Main.tprefab', { uuid: prefab, importer: 'prefab' }, sprite('asset://icons@hero.png'));
        const ref = migrate();
        expect(ref.__uuid__).toBe(frame);
        if (shadow === 'both') expect(ref).not.toHaveProperty('__path__');
        else expect(ref.__path__).toBe('db://assets/Sprites.plist@' + (shadow === 'none' ? 'hero.png' : 'ce456'));
    });

    it('moves only genuine prefab references and preserves independent images and their sub-assets', () => {
        const oldUrl = 'db://assets/Main.tprefab';
        const newUrl = 'db://assets/Main.prefab';
        const originalImage = oldUrl + '@2x.png';
        const otherImage = newUrl + '@2x.png';
        const imageMeta = (uuid: string) => ({
            uuid, importer: 'image', subMetas: {
                f9941: { uuid: uuid + '@f9941', name: 'spriteFrame', importer: 'sprite-frame' },
            },
        });
        put('Main.tprefab@2x.png', imageMeta(image));
        put('Main.prefab@2x.png', imageMeta(other));
        put('Main.tprefab', { uuid: prefab, importer: 'prefab' }, sprite(originalImage + '@spriteFrame'));
        const related = [originalImage, originalImage + '@spriteFrame', otherImage];
        const config = join(projectPath, 'build-config.json');
        const references = JSON.stringify([oldUrl, oldUrl + '@nested@part', ...related]);
        writeFileSync(config, references);
        writeFileSync(file('material.mtl'), references);

        const preview = migratedReferenceLookup(createProjectLookups(target()), [[oldUrl, newUrl]]);
        expect(preview.resolvePath(oldUrl)).toMatchObject({ status: 'missing' });
        expect(preview.resolvePath(newUrl)).toMatchObject({ status: 'found', target: { uuid: prefab } });
        expect(preview.resolvePath(otherImage)).toMatchObject({ status: 'found', target: { uuid: other } });
        expect(preview.resolveUuid(image)).toMatchObject({ status: 'found', target: { mainUrl: originalImage, pathUrl: originalImage } });
        expect(migrate()).toMatchObject({ __uuid__: image + '@f9941', __path__: originalImage + '@spriteFrame' });
        for (const path of [config, file('material.mtl')]) {
            expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([newUrl, newUrl + '@nested@part', ...related]);
        }
    });
});
