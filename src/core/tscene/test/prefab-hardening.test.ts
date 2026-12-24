import { DiagnosticCode } from '../codes';
import { DecodeResult, tsceneToSceneJson } from '../decode';
import { derivedChainedComponentFileId } from '../encode';
import { components, deref, flattenLive, LiveDangling } from '../prefab-tree';
import { compilePrefab, decodeScene, expandRoot, findNode, makeLoader, UUID_A, UUID_B } from './prefab-test-helpers';

const instance = 'I: {instance: db://assets/B.tprefab}';
const scene = `format: tscene
.: {name: Main}
${instance}
`;
const prefab = `format: tprefab
.: {name: A}
${instance}
`;

function source(body: string) {
    return { [UUID_B]: compilePrefab(`format: tprefab\n.: {name: B}\n${body}\n`, UUID_B, 'B') };
}

function expectError(result: DecodeResult, code: DiagnosticCode) {
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', code }));
}

describe('prefab instance fileId allocation', () => {
    test.each(['other', 'camera'])('rejects mounted components colliding with another node or its component (%s)', id => {
        const store = source('Leaf: {id: leaf}\nOther: {id: other, Camera: {id: camera}}');
        const text = `${prefab}I/Leaf: {+Camera: {id: ${id}}}\n`;
        const options = { kind: 'prefab' as const, sceneUuid: UUID_A, prefabLoader: makeLoader(store) };
        expectError(tsceneToSceneJson(text, options), DiagnosticCode.FILE_ID_DUPLICATE);
        const tolerant = tsceneToSceneJson(text, { ...options, tolerantOverrides: true });
        expect(tolerant.diagnostics).toContainEqual(expect.objectContaining({ code: DiagnosticCode.FILE_ID_DUPLICATE }));
    });

    test('salts an implicit mounted id so a nested override targets only the new component', () => {
        const occupied = derivedChainedComponentFileId('leaf', 'Camera');
        const store = source(`Leaf: {id: leaf}\nOther: {Camera: {id: ${occupied}, fov: 55}}`);
        const objects = compilePrefab(`${prefab}I/Leaf: {+Camera: {fov: 60}}\n`, UUID_A, 'A', store);
        const mounted = objects.find(o => o.__type__ === 'cc.CompPrefabInfo');
        expect(mounted?.fileId).toEqual(expect.any(String));
        expect(mounted!.fileId).not.toBe(occupied);
        const nested = { ...store, [UUID_A]: objects };
        const result = decodeScene(`format: tscene
.: {name: Main}
A: {instance: db://assets/A.tprefab}
A/I/Leaf: {Camera: {fov: 75}}
`, nested);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const root = expandRoot(result.objects, 1, nested);
        expect(components(findNode(root, ['A', 'I', 'Leaf']))[0]._fov).toBe(75);
        expect(components(findNode(root, ['A', 'I', 'Other']))[0]._fov).toBe(55);
    });

    test('reports duplicate target ids from an already compiled nested dependency', () => {
        const store = source('Leaf: {Camera: {id: ca, fov: 56}}\nOther: {}');
        const dependency = compilePrefab(`format: tprefab
.: {name: A}
I: {instance: db://assets/B.tprefab, id: i}
I/Other: {+Camera: {id: ca, fov: 60}}
`, UUID_A, 'A', store, { tolerantOverrides: true });
        const nested = { ...store, [UUID_A]: dependency };
        const text = `format: tscene
.: {name: Main}
A: {instance: db://assets/A.tprefab}
A/I/Leaf: {Camera: {fov: 80}}
`;
        expectError(decodeScene(text, nested), DiagnosticCode.FILE_ID_DUPLICATE);
        const tolerant = decodeScene(text, nested, { tolerantOverrides: true });
        expect(tolerant.diagnostics).toContainEqual(expect.objectContaining({
            code: DiagnosticCode.FILE_ID_DUPLICATE,
            candidates: ['A/I/Leaf Camera', 'A/I/Other Camera'],
        }));
    });

    test('the same local ids in different nested instances remain independent', () => {
        const store = source('Leaf: {Camera: {id: ca, fov: 56}}');
        const dependency = compilePrefab(`${prefab}J: {instance: db://assets/B.tprefab}\n`, UUID_A, 'A', store);
        const nested = { ...store, [UUID_A]: dependency };
        const result = decodeScene(`format: tscene
.: {name: Main}
A: {instance: db://assets/A.tprefab}
A/I/Leaf: {Camera: {fov: 80}}
`, nested);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const root = expandRoot(result.objects, 1, nested);
        expect(components(findNode(root, ['A', 'I', 'Leaf']))[0]._fov).toBe(80);
        expect(components(findNode(root, ['A', 'J', 'Leaf']))[0]._fov).toBe(56);
    });
});

describe('prefab component references', () => {
    const cameraRef = 'U: {Canvas: {cameraComponent: {$ref: {node: I/Leaf, component: Camera, id: ca}}}}';
    test.each(['[Camera]', '{Camera: ca}'])('rejects references to a removed id even after a replacement mount (%s)', removal => {
        const store = source('Leaf: {Camera: {id: ca}}');
        const text = `${scene}${cameraRef}\nI/Leaf: {-Components: ${removal}, +Camera: {}}\n`;
        expectError(decodeScene(text, store, { tolerantOverrides: true }), DiagnosticCode.REF_BROKEN);
    });

    test('rejects overrides targeting a removed component regardless of declaration order', () => {
        const store = source('Leaf: {Camera: {id: ca}}');
        const text = `${scene}I/Leaf: {Camera: {fov: 75}, -Components: [Camera]}\n`;
        expectError(decodeScene(text, store), DiagnosticCode.OVERRIDE_TARGET_CONFLICT);
    });

    test.each(['Widget: {id: ca}', 'Camera: {id: other}, Widget: {id: ca}'])('rejects a different class under the same id (%s)', body => {
        const store = source(`Leaf: {${body}}`);
        const result = decodeScene(`${scene}${cameraRef}\n`, store, { tolerantOverrides: true });
        expectError(result, DiagnosticCode.OVERRIDE_TARGET_CONFLICT);
        expect(result.diagnostics.some(d => d.fix)).toBe(false);
    });

    test('a stale component key cannot apply a shared property to a different class by id', () => {
        const store = source('Leaf: {Widget: {id: ca}}');
        const result = decodeScene(`${scene}I/Leaf: {Camera: {id: ca, enabled: false}}\n`, store);
        expectError(result, DiagnosticCode.OVERRIDE_TARGET_CONFLICT);
        expect(result.diagnostics.some(d => d.fix)).toBe(false);
    });
});

describe('indexed prefab overrides', () => {
    test('grows the inherited array once, before the first indexed write, and applies all events', () => {
        const store = source('Leaf: {Button: {id: button}}');
        const result = decodeScene(`${scene}I/Leaf:
  Button:
    "clickEvents[1]": {handler: second}
    "clickEvents[0]": {handler: first}
`, store);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const overrides = result.objects.filter(o => o.__type__ === 'CCPropertyOverrideInfo');
        expect(overrides.filter(o => Array.isArray(o.propertyPath) && o.propertyPath[0] === 'clickEvents').map(o => o.propertyPath))
            .toEqual([['clickEvents', 'length'], ['clickEvents', '1'], ['clickEvents', '0']]);
        const button = components(findNode(expandRoot(result.objects, 1, store), ['I', 'Leaf']))[0];
        expect(Array.isArray(button.clickEvents) && button.clickEvents.map(event => deref(event)?.handler)).toEqual(['first', 'second']);
    });

    test('editing one inherited item preserves the existing tail', () => {
        const store = source('Leaf: {Button: {clickEvents: [{handler: old}, {handler: keep}]}}');
        const result = decodeScene(`${scene}I/Leaf: {Button: {"clickEvents[0]": {handler: edited}}}\n`, store);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const button = components(findNode(expandRoot(result.objects, 1, store), ['I', 'Leaf']))[0];
        expect(Array.isArray(button.clickEvents) && button.clickEvents.map(event => deref(event)?.handler)).toEqual(['edited', 'keep']);
    });

    test('rejects indexed writes outside an explicitly overridden length', () => {
        const store = source('Leaf: {Button: {}}');
        const result = decodeScene(`${scene}I/Leaf: {Button: {"clickEvents[1]": {handler: lost}, clickEvents.length: 1}}\n`, store);
        expectError(result, DiagnosticCode.OVERRIDE_FIELD_INVALID);
    });

    test.each(['', 'clickEvents.length: 1, '])('rejects a subfield write through an empty slot (%s)', length => {
        const store = source('Leaf: {Button: {}}');
        const result = decodeScene(`${scene}I/Leaf: {Button: {${length}"clickEvents[0].handler": lost}}\n`, store);
        expectError(result, DiagnosticCode.OVERRIDE_FIELD_INVALID);
    });

    test('rejects reducing the length below an edited inherited item', () => {
        const store = source('Leaf: {Button: {clickEvents: [{handler: old}]}}');
        const result = decodeScene(`${scene}I/Leaf: {Button: {"clickEvents[0].handler": lost, clickEvents.length: 0}}\n`, store);
        expectError(result, DiagnosticCode.OVERRIDE_FIELD_INVALID);
    });

    test('rejects replacing an array after editing its elements', () => {
        const store = source('Leaf: {Button: {}}');
        const result = decodeScene(`${scene}I/Leaf: {Button: {"clickEvents[0]": {handler: lost}, clickEvents: []}}\n`, store);
        expectError(result, DiagnosticCode.DUPLICATE_KEY);
    });

    test.each([
        'clickEvents: [{handler: old}]',
        'clickEvents: [], "clickEvents[0]": {handler: old}',
    ])('applies a subfield write after assigning its container (%s)', initial => {
        const store = source('Leaf: {Button: {}}');
        const result = decodeScene(`${scene}I/Leaf: {Button: {${initial}, "clickEvents[0].handler": edited}}\n`, store);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const button = components(findNode(expandRoot(result.objects, 1, store), ['I', 'Leaf']))[0];
        expect(Array.isArray(button.clickEvents) && button.clickEvents.map(event => deref(event)?.handler)).toEqual(['edited']);
    });

    test('one indexed override without any other changes still grows the array', () => {
        const store = source('Leaf: {Button: {id: button}}');
        const result = decodeScene(`format: tscene
.: {name: Main}
B: {instance: db://assets/B.tprefab}
B/Leaf: {Button: {"clickEvents[0]": {handler: fire}}}
`, store);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const button = components(findNode(expandRoot(result.objects, 1, store), ['B', 'Leaf']))[0];
        expect(Array.isArray(button.clickEvents) && button.clickEvents.map(event => deref(event)?.handler)).toEqual(['fire']);
    });
});

test('missing references remain distinct and out of range after object allocation', () => {
    const result = tsceneToSceneJson(`format: tscene
.: {name: Main}
A: {Button: {target: {$ref: {missing: 1}}}}
B: {Button: {target: {$ref: {missing: 2}}}}
C: {Button: {target: {$ref: {missing: 1}}}}
`, { kind: 'scene' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ids = result.objects.filter(o => o.__type__ === 'cc.Button').map(o => (o._target as { __id__: number }).__id__);
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(id).toBeGreaterThanOrEqual(result.objects.length);
    expect(ids[0]).toBe(ids[2]);
    expect(ids[0]).not.toBe(ids[1]);

    const expanded = flattenLive([{ moved: new LiveDangling(0), preserved: new LiveDangling(1) }]);
    expect(expanded).toEqual([{ moved: { __id__: 2 }, preserved: { __id__: 1 } }]);
});
