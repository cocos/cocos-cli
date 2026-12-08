import { DiagnosticCode } from '../codes';
import { JsonObject } from '../common';
import { tsceneToSceneJson } from '../decode';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { buildInstanceLayout } from '../instances';
import { components } from '../prefab-tree';
import {
    applyTextFixes,
    compilePrefab,
    decodeScene,
    expandRoot,
    findNode,
    makeLoader,
    UUID_A,
    UUID_B,
    UUID_SCENE,
    UUID_SWORD,
} from './prefab-test-helpers';

describe('Nested prefab override safety & omitted-property invariants', () => {
    const B_CHAINED = `format: tprefab

.:
  name: PrefabB

Mid: {}

Mid/Leaf:
  Label:
    string: "fromB"
`;

    const SWORD_PREFAB = `format: tprefab

.:
  name: Sword

Blade:
  Label:
    string: "Steel"
`;

    test('cross-instance mounted child does not inherit _layer from overridden prefab parent on round-trip', () => {
        const LAYER_A = 1 << 25;
        const LAYER_B = 1 << 20;
        const bText = `format: tprefab

.:
  name: PrefabB
  layer: ${LAYER_A}

Mid:
  layer: ${LAYER_A}
`;
        const store = { [UUID_B]: compilePrefab(bText, UUID_B, 'PrefabB') };
        const sceneText = `format: tscene

.:
  name: MainScene

InstB:
  instance: db://assets/B.tprefab

InstB/Mid:
  layer: ${LAYER_B}

+InstB/Mid/MountedChild:
  layer: ${LAYER_B}
`;
        const dec1 = decodeScene(sceneText, store);
        expect(dec1.ok).toBe(true);
        if (!dec1.ok) return;

        const enc = sceneJsonToTscene(dec1.objects, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(store) });
        expect(enc.text).toContain('+InstB/Mid/MountedChild:');
        expect(enc.text).toMatch(/\+InstB\/Mid\/MountedChild:[\s\S]*layer:/);

        const dec2 = decodeScene(enc.text, store);
        expect(dec2.ok).toBe(true);
        if (!dec2.ok) return;
        const mounted = findNode(expandRoot(dec2.objects, 1, store), ['InstB', 'Mid', 'MountedChild']);
        expect(mounted._layer).toBe(LAYER_B);
    });

    test('dangling mountedChildren and mountedComponents emit warnings on encode instead of silent drop', () => {
        const store = { [UUID_B]: compilePrefab(B_CHAINED, UUID_B, 'PrefabB') };
        const sceneText = `format: tscene

.:
  name: MainScene

InstB:
  instance: db://assets/B.tprefab

InstB/Mid:
  +Widget: {}

+InstB/Mid/ExtraChild:
  Label:
    string: "keepMe"
`;
        const decScene = decodeScene(sceneText, store);
        expect(decScene.ok).toBe(true);
        if (!decScene.ok) return;

        const deletedStore = { [UUID_B]: compilePrefab('format: tprefab\n\n.:\n  name: PrefabB\n', UUID_B, 'PrefabB') };
        const layout = buildInstanceLayout(decScene.objects, 1, makeLoader(deletedStore));
        expect(layout.unresolved.some(m => m.includes('mounted children'))).toBe(true);
        expect(layout.unresolved.some(m => m.includes('mounted components'))).toBe(true);

        const enc = sceneJsonToTscene(decScene.objects, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(deletedStore) });
        expect(enc.issues.some(i => i.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && i.message.includes('mounted children'))).toBe(true);
        expect(enc.issues.some(i => i.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && i.message.includes('mounted components'))).toBe(true);
    });

    test('--fix protects mounted +Comp inside dead override block and prunes pure dead override subtrees without deadlock', () => {
        const store = { [UUID_B]: compilePrefab('format: tprefab\n\n.:\n  name: PrefabB\n', UUID_B, 'PrefabB') };

        const withMountedComp = `format: tscene

.:
  name: MainScene

InstB:
  instance: db://assets/B.tprefab

InstB/Mid:
  active: false
  +Widget: {}
`;
        const dec1 = decodeScene(withMountedComp, store);
        expect(dec1.ok).toBe(false);
        const midDiag = dec1.diagnostics.find(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING);
        expect(midDiag).toBeDefined();
        expect(midDiag?.fix).toBeUndefined();
        expect(midDiag?.message).toContain('mounted');

        const pureDeadSubtree = `format: tscene

.:
  name: MainScene

InstB:
  instance: db://assets/B.tprefab

InstB/Mid:
  active: false

InstB/Mid/Leaf:
  Label:
    string: "dead"
`;
        const dec2 = decodeScene(pureDeadSubtree, store);
        expect(dec2.ok).toBe(false);
        const missing = dec2.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING);
        expect(missing).toHaveLength(2);
        expect(missing.every(d => !d.fix)).toBe(true);

        const fixed = applyTextFixes(pureDeadSubtree, dec2.diagnostics);
        expect(fixed).toBe(pureDeadSubtree);
        expect(fixed).toContain('InstB/Mid:');
        expect(fixed).toContain('InstB/Mid/Leaf:');
    });

    test('duplicate nested prefab instances, intermediate instance rename, and mounted child under renamed node all resolve cleanly', () => {
        const b0 = compilePrefab(B_CHAINED, UUID_B, 'PrefabB');
        const encB = sceneJsonToTscene(b0, { kind: 'prefab', sceneUuid: UUID_B }).text;
        const bRenamed = compilePrefab(
            encB.replace(/^Mid:/m, 'MidRenamed:').replace(/^Mid\/Leaf:/m, 'MidRenamed/Leaf:'),
            UUID_B,
            'PrefabB',
        );

        const aTwoText = `format: tprefab

.:
  name: PrefabA

InstB1:
  instance: db://assets/B.tprefab

InstB2:
  instance: db://assets/B.tprefab
`;
        const store: Record<string, JsonObject[]> = { [UUID_B]: bRenamed };
        store[UUID_A] = compilePrefab(aTwoText, UUID_A, 'PrefabA', store);

        const sceneText = `format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab

InstA/InstB1/Mid:
  active: false

InstA/InstB1/Mid/Leaf:
  Label:
    string: "forB1"

+InstA/InstB1/Mid/Extra:
  Label:
    string: "extraChild"
`;
        const decScene = decodeScene(sceneText, store);
        expect(decScene.ok).toBe(true);
        expect(decScene.diagnostics.every(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE && d.severity === 'warning')).toBe(true);

        const fixedScene = applyTextFixes(sceneText, decScene.diagnostics);
        expect(fixedScene).toContain('InstA/InstB1/MidRenamed:');
        expect(fixedScene).toContain('InstA/InstB1/MidRenamed/Leaf:');
        expect(fixedScene).toContain('+InstA/InstB1/MidRenamed/Extra:');
        const recompiled = decodeScene(fixedScene, store);
        expect(recompiled.ok).toBe(true);
        expect(recompiled.diagnostics).toHaveLength(0);

        const encATwo = sceneJsonToTscene(store[UUID_A], { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: makeLoader(store) }).text;
        const storeRenamedInst = {
            [UUID_B]: bRenamed,
            [UUID_A]: compilePrefab(encATwo.replace(/^InstB1:/m, 'InstB1Renamed:'), UUID_A, 'PrefabA', { [UUID_B]: bRenamed }),
        };

        const sceneAfterInstRename = decodeScene(fixedScene, storeRenamedInst);
        expect(sceneAfterInstRename.ok).toBe(true);
        expect(sceneAfterInstRename.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(true);
        const fixedAfterInstRename = applyTextFixes(fixedScene, sceneAfterInstRename.diagnostics);
        expect(fixedAfterInstRename).toContain('InstA/InstB1Renamed/MidRenamed/Leaf:');
        expect(fixedAfterInstRename).toContain('+InstA/InstB1Renamed/MidRenamed/Extra:');
    });

    test('tolerantOverrides prevents upstream dead override from causing cascading PREFAB_UNEXPANDED blackout', () => {
        const bDeleted = compilePrefab('format: tprefab\n\n.:\n  name: PrefabB\n', UUID_B, 'PrefabB');
        const aWithDeadOverride = `format: tprefab

.:
  name: PrefabA

InstB:
  instance: db://assets/B.tprefab

InstB/Mid/Leaf:
  Label:
    string: "deadInA"
`;
        const strictA = tsceneToSceneJson(aWithDeadOverride, {
            kind: 'prefab',
            sceneUuid: UUID_A,
            assetName: 'PrefabA',
            prefabLoader: makeLoader({ [UUID_B]: bDeleted }),
        });
        expect(strictA.ok).toBe(false);

        const tolerantA = compilePrefab(aWithDeadOverride, UUID_A, 'PrefabA', { [UUID_B]: bDeleted }, {
            unresolved: 'keep',
            tolerantOverrides: true,
        });
        const sceneText = `format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab

InstA/InstB/Mid/Leaf:
  Label:
    string: "deadInScene"
`;
        const decScene = decodeScene(sceneText, { [UUID_B]: bDeleted, [UUID_A]: tolerantA });
        expect(decScene.ok).toBe(false);
        expect(decScene.diagnostics.some(d => d.code === DiagnosticCode.PREFAB_UNEXPANDED)).toBe(false);
        expect(decScene.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING)).toBe(true);
    });

    test('external Creator edits on custom components are not swallowed by stale explicitFields, and scale quantization preserves tiny non-zero scale', () => {
        const sceneJson: JsonObject[] = [
            { __type__: 'cc.SceneAsset', _name: 'Main', scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: 'Main', _children: [{ __id__: 2 }], _components: [], _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 }, _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 }, _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 }, _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 }, _layer: 1073741824, _active: true, autoReleaseAssets: false, _globals: { __id__: 4 } },
            { __type__: 'cc.Node', _name: 'Hero', _parent: { __id__: 1 }, _children: [], _components: [{ __id__: 3 }], _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 }, _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 }, _lscale: { __type__: 'cc.Vec3', x: 0.00004, y: 1, z: 1 }, _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 }, _layer: 1073741824, _active: true },
            {
                __type__: '11111ERERFBEYERERERERER',
                node: { __id__: 2 },
                _enabled: true,
                speed: 10,
                damage: 80,
                __editorExtras__: { tscene: { version: 1, explicitFields: ['speed'] } },
            },
            { __type__: 'cc.SceneGlobals' },
        ];

        const encoded = sceneJsonToTscene(sceneJson, {
            kind: 'scene',
            typeName: cid => (cid === '11111ERERFBEYERERERERER' ? 'HeroCtrl' : undefined),
            quantize: true,
        });
        expect(encoded.text).toContain('speed: 10');
        expect(encoded.text).toContain('damage: 80');
        expect(encoded.text).toContain('0.00004');
    });

    test('equivalence canonicalizes targetOverrides with dead sourceInfo and $ref respects component semantic tag', () => {
        const bText = `format: tprefab

.:
  name: PrefabB

Body:
  BoxCollider: {}
  BoxCollider~hurt: {}
`;
        const bObjs = compilePrefab(bText, UUID_B, 'PrefabB');
        const hurtComp = bObjs.find(
            o => o.__type__ === 'cc.BoxCollider' && (o.__editorExtras__ as any)?.tscene?.stickyTag === 'hurt',
        ) as JsonObject;
        const hurtFileId = (bObjs[(hurtComp.__prefab as { __id__: number }).__id__] as JsonObject).fileId as string;
        const store = { [UUID_B]: bObjs };

        const sceneText = `format: tscene

.:
  name: MainScene

InstB:
  instance: db://assets/B.tprefab

Holder:
  Button:
    target: {$ref: {node: InstB/Body, component: BoxCollider~hurt, id: ${hurtFileId}}}
`;
        const decS = decodeScene(sceneText, store);
        expect(decS.ok).toBe(true);
        expect(decS.diagnostics).toHaveLength(0);
        if (!decS.ok) return;

        const docWithDeadSource = JSON.parse(JSON.stringify(decS.objects)) as JsonObject[];
        const scenePrefabIdx = (docWithDeadSource[1]._prefab as { __id__: number }).__id__;
        const deadTargetInfoIdx = docWithDeadSource.length;
        docWithDeadSource.push({ __type__: 'cc.TargetInfo', localID: ['nonexistent_source_fid'] });
        const goodTargetInfoIdx = docWithDeadSource.length;
        docWithDeadSource.push({ __type__: 'cc.TargetInfo', localID: [hurtFileId] });
        const deadOverrideIdx = docWithDeadSource.length;
        const instNodeIdx = docWithDeadSource.findIndex(o => o.__type__ === 'cc.Node' && o._name === 'InstB');
        docWithDeadSource.push({
            __type__: 'cc.TargetOverrideInfo',
            source: { __id__: instNodeIdx },
            sourceInfo: { __id__: deadTargetInfoIdx },
            propertyPath: ['target'],
            target: { __id__: instNodeIdx },
            targetInfo: { __id__: goodTargetInfoIdx },
        });
        (docWithDeadSource[scenePrefabIdx].targetOverrides as unknown[]).push({ __id__: deadOverrideIdx });

        expect(semanticDifferences(docWithDeadSource, decS.objects, { prefabLoader: makeLoader(store) })).toEqual([]);
    });

    test('interleaved array .length hoist, root assetName fallback, tagged -Components/+Comp, and mounted nested prefab rename', () => {
        const bText = `format: tprefab

.: {}

Mid: {}

Mid/Leaf:
  Label~title:
    string: "titled"

Mid/MeshNode:
  MeshRenderer: {}
`;
        const swordObjs = compilePrefab(SWORD_PREFAB, UUID_SWORD, 'Sword');
        const b0 = compilePrefab(bText, UUID_B, 'PrefabB');
        expect((b0[1] as JsonObject)._name).toBe('PrefabB');
        const encB = sceneJsonToTscene(b0, { kind: 'prefab', sceneUuid: UUID_B }).text;
        const bRenamed = compilePrefab(
            encB.replace(/^Mid:/m, 'MidRenamed:').replace(/^Mid\/Leaf:/m, 'MidRenamed/Leaf:').replace(/^Mid\/MeshNode:/m, 'MidRenamed/MeshNode:'),
            UUID_B,
            'PrefabB',
        );

        const storeBase = { [UUID_B]: b0, [UUID_SWORD]: swordObjs };
        const sceneInterleaved = `format: tscene

.:
  name: MainScene

InstB:
  instance: db://assets/B.tprefab

InstB/Mid/Leaf:
  -Components: [Label~title]
  +Label:
    string: "fresh"

InstB/Mid/MeshNode:
  MeshRenderer:
    materials.0: db://assets/mat.mtl#aaaaaaaa-1111-4111-8111-111111111111
    enabled: false
    materials.length: 1
`;
        const decInterleaved = decodeScene(sceneInterleaved, storeBase);
        expect(decInterleaved.ok).toBe(true);
        if (!decInterleaved.ok) return;
        const instObj = decInterleaved.objects.find(o => o.__type__ === 'cc.PrefabInstance') as JsonObject;
        const overrides = (instObj.propertyOverrides as { __id__: number }[]).map(r => decInterleaved.objects[r.__id__] as JsonObject);
        const lenIdx = overrides.findIndex(o => JSON.stringify(o.propertyPath) === '["_materials","length"]');
        const elemIdx = overrides.findIndex(o => JSON.stringify(o.propertyPath) === '["_materials","0"]');
        expect(lenIdx).toBeGreaterThanOrEqual(0);
        expect(elemIdx).toBeGreaterThan(lenIdx);
        expect((overrides[elemIdx].value as JsonObject).__expectedType__).toBe('cc.Material');

        const mesh = components(findNode(expandRoot(decInterleaved.objects, 1, storeBase), ['InstB', 'Mid', 'MeshNode']))
            .find(c => c.__type__ === 'cc.MeshRenderer');
        expect((mesh?._materials as JsonObject[])[0].__uuid__).toBe('aaaaaaaa-1111-4111-8111-111111111111');

        const storeRenamed = { [UUID_B]: bRenamed, [UUID_SWORD]: swordObjs };
        const sceneMountedInst = `format: tscene

.:
  name: MainScene

InstB:
  instance: db://assets/B.tprefab

+InstB/Mid/SwordInst:
  instance: db://assets/Sword.tprefab

InstB/Mid/SwordInst/Blade:
  Label:
    string: "Mythril"
`;
        const decMountedRenamed = decodeScene(sceneMountedInst, storeRenamed);
        expect(decMountedRenamed.ok).toBe(true);
        const fixedMounted = applyTextFixes(sceneMountedInst, decMountedRenamed.diagnostics);
        expect(fixedMounted).toContain('+InstB/MidRenamed/SwordInst:');
        expect(fixedMounted).toContain('InstB/MidRenamed/SwordInst/Blade:');
        const decMountedFixed = decodeScene(fixedMounted, storeRenamed);
        expect(decMountedFixed.ok).toBe(true);
        expect(decMountedFixed.diagnostics).toHaveLength(0);
    });
});
