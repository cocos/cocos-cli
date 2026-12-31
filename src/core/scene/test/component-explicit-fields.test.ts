let mockEditsTextDocument = false;

jest.mock('cc', () => ({
    CCClass: {},
    js: { getClassId: () => 'a1B2c3D4e5', getClassName: () => 'Hero' },
}));
jest.mock('../scene-process/service/core/decorator', () => ({
    queryRegisteredService: (name: string) => (name === 'Editor' ? { editsTextDocument: mockEditsTextDocument } : null),
}));

import {
    clearExplicitFields,
    markSet,
    mergeNonDefaultFields,
    withoutInheritedFields,
} from '../scene-process/service/component/explicit-state';

describe('explicit component fields follow the document format', () => {
    class Hero {
        speed = 5;
        hp = 100;
        __editorExtras__?: unknown;
    }
    const serialized = JSON.stringify([
        { __type__: 'cc.SceneAsset' },
        { __type__: 'a1B2c3D4e5', speed: 5, hp: 100, __editorExtras__: { tscene: { explicitFields: ['speed'] } } },
    ]);

    it('adds no bookkeeping to a JSON document and keeps every saved field across a reload', () => {
        mockEditsTextDocument = false;
        const hero = new Hero();
        markSet(hero, 'speed');
        clearExplicitFields(hero);
        mergeNonDefaultFields({ components: [hero], children: [] } as any);
        expect(hero.__editorExtras__).toBeUndefined();
        expect(withoutInheritedFields(serialized)).toBe(serialized);
    });

    it('tracks authored fields in a text document and drops inherited ones before a reload', () => {
        mockEditsTextDocument = true;
        const hero = new Hero();
        markSet(hero, 'speed');
        expect(hero.__editorExtras__).toEqual({ tscene: { explicitFields: ['speed'] } });
        clearExplicitFields(hero);
        expect(hero.__editorExtras__).toEqual({ tscene: { explicitFields: [] } });
        expect(JSON.parse(withoutInheritedFields(serialized))[1]).toEqual({
            __type__: 'a1B2c3D4e5',
            speed: 5,
            __editorExtras__: { tscene: { explicitFields: ['speed'] } },
        });
    });
});
