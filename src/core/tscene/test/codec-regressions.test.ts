import { tsceneToSceneJson } from '../decode';
import { sceneJsonToTscene } from '../encode';

describe('Codec regressions', () => {
    test.each(['db://assets/icon.png', 'asset://icon'])('preserves a bare image UUID alongside a SpriteFrame for %s', ref => {
        const image = '11111111-1111-4111-8111-111111111111';
        const frame = `${image}@f9941`;
        const reference = (uuid: string) => uuid === frame ? `${ref}@spriteFrame` : ref;
        const { text } = sceneJsonToTscene([
            { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: 'Main', _components: [{ __id__: 2 }] },
            { __type__: 'cc.Button', node: { __id__: 1 }, _disabledSprite: { __uuid__: image }, _normalSprite: { __uuid__: frame } },
        ], { kind: 'scene', ...(ref.startsWith('db://') ? { assetUrl: reference } : { assetAlias: reference }) });

        expect(text).toContain(`disabledSprite: uuid://${image}`);
        expect(text).toContain(`normalSprite: ${ref}@spriteFrame`);
        const decoded = tsceneToSceneJson(text, {
            kind: 'scene',
            assetClass: path => path === ref ? 'cc.ImageAsset' : path === reference(frame) ? 'cc.SpriteFrame' : undefined,
            resolveAlias: path => path === ref ? image : path === reference(frame) ? frame : undefined,
        });
        if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics));
        expect(decoded.objects.find(obj => obj.__type__ === 'cc.Button')).toMatchObject({
            _disabledSprite: { __uuid__: image },
            _normalSprite: { __uuid__: frame },
        });
    });
});
