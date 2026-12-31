import type { JsonObject } from '../common';
import { semanticDifferences } from '../equivalence';
import { sceneJsonToTscene } from '../encode';
import { buildSceneTree } from '../document/tree';
import { compilePrefab, decodeScene, makeLoader, UUID_A, UUID_B, UUID_SCENE } from './prefab-test-helpers';

const inner = () => compilePrefab(`format: tprefab

.:
  name: B
  LODGroup:
    id: lod
    LODs:
      - screenUsagePercentage: 0.5
      - screenUsagePercentage: 0.1
`, UUID_B, 'B');

function objectsOf(text: string, store: Record<string, JsonObject[]>): JsonObject[] {
    const result = decodeScene(text, store);
    if (!result.ok) throw new Error(result.diagnostics.map(item => item.message).join('\n'));
    return result.objects;
}

test('an override left behind for a removed list element is not encoded', () => {
    const store = { [UUID_B]: inner() };
    const objects = objectsOf(`format: tscene

.:
  name: Main

Inst:
  instance: db://#${UUID_B}
  LODGroup:
    LODs.length: 3
    LODs[2]: {screenUsagePercentage: 0.05}
`, store);
    const length = objects.find(object => object.__type__ === 'CCPropertyOverrideInfo' && (object.propertyPath as string[]).at(-1) === 'length')!;
    length.value = 2;
    const { text } = sceneJsonToTscene(objects, { kind: 'scene', sceneUuid: UUID_SCENE, assetName: 'Main', prefabLoader: makeLoader(store) } as any);
    expect(text).not.toContain('LODs[2]');
    const again = objectsOf(text, store);
    expect(semanticDifferences(objects, again, { prefabLoader: makeLoader(store) })).toEqual([]);
    const other = structuredClone(again);
    other.find(object => object.__type__ === 'CCPropertyOverrideInfo' && (object.propertyPath as string[]).at(-1) === 'length')!.value = 1;
    expect(semanticDifferences(objects, other, { prefabLoader: makeLoader(store) })).not.toEqual([]);
});

test('a node mounted on a nested instance is not reported as detached', () => {
    const store: Record<string, JsonObject[]> = { [UUID_B]: inner() };
    store[UUID_A] = compilePrefab(`format: tprefab\n\n.:\n  name: A\n\nInner:\n  instance: db://#${UUID_B}\n`, UUID_A, 'A', store);
    const objects = objectsOf(`format: tscene\n\n.:\n  name: Main\n\nInst:\n  instance: db://#${UUID_A}\n\n+Inst/Inner/Extra: {}\n`, store);
    const treeOf = (list: JsonObject[]) => buildSceneTree({
        objects: list, rootIndex: list.findIndex(object => object.__type__ === 'cc.Scene'), sourcePointer: () => '',
        json: { memberRange: () => undefined, itemRange: () => undefined, rangeOf: () => undefined },
    } as any);
    expect(objects.some(object => object._name === 'Extra')).toBe(true);
    expect(treeOf(objects).issues).toEqual([]);
    // A node that really is detached is still reported.
    const lost = [...objects, { __type__: 'cc.Node', _name: 'Lost', _parent: { __id__: objects.findIndex(object => object.__type__ === 'cc.Scene') } } as JsonObject];
    expect(treeOf(lost).issues.map(issue => issue.message)).toEqual(['The parent named by _parent does not list this node in _children']);
});
