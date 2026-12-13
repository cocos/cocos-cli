import { DiagnosticCode } from '../codes';
import { JsonObject } from '../common';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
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
    UUID_GEM,
    UUID_SCENE,
    UUID_SWORD,
} from './prefab-test-helpers';

describe('Inline localID anchor matrix: 3-layer complex overrides', () => {
    const B_RANDOM = `format: tprefab

.:
  name: PrefabB

Mid:
  id: rnd_mid_01
  Widget: {id: rnd_widget_01}

Mid/Leaf:
  id: rnd_leaf_01
  Label:
    id: rnd_label_01
    string: "fromB"
  Label~debug:
    id: rnd_dbg_01
    string: "dbg"
  BoxCollider:
    id: rnd_box_a
    size: [1, 1, 1]
  BoxCollider~2:
    id: rnd_box_b
    size: [2, 2, 2]
`;

    const A_SUGAR = `format: tprefab

.:
  name: PrefabA

InstB:
  instance: db://assets/B.tprefab
  id: rnd_inst_b1

InstB2:
  instance: db://assets/B.tprefab
  id: rnd_inst_b2
`;

    const SCENE_SUGAR = `format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab

InstA/InstB/Mid/Leaf:
  active: false
  -Components: [Label~debug]
  Label:
    string: "fromScene"
  BoxCollider:
    size: [10, 10, 10]
  BoxCollider~2:
    size: [20, 20, 20]

+InstA/InstB/Mid/Crown:
  position: [0, 5, 0]

Holder:
  Button:
    target: {$ref: {node: InstA/InstB/Mid/Leaf}}
`;

    const SWORD_WITH_GEM = `format: tprefab

.:
  name: Sword

Blade:
  id: rnd_blade_01
  Label:
    id: rnd_blade_lbl
    string: "steel"
  Widget: {id: rnd_blade_wgt}

GemInst:
  instance: db://assets/Gem.tprefab#${UUID_GEM}
  id: rnd_gem_inst
`;

    const GEM_PREFAB = `format: tprefab

.:
  name: Gem

Facet:
  id: rnd_facet_01
  Label:
    id: rnd_facet_lbl
    string: "gem"
`;

    function buildBaseStore(): Record<string, JsonObject[]> {
        const store: Record<string, JsonObject[]> = {
            [UUID_B]: compilePrefab(B_RANDOM, UUID_B, 'PrefabB'),
        };
        store[UUID_A] = compilePrefab(A_SUGAR, UUID_A, 'PrefabA', store);
        return store;
    }

    function buildAnchoredBaseline() {
        const store = buildBaseStore();
        const decS = decodeScene(SCENE_SUGAR, store);
        expect(decS.ok).toBe(true);
        if (!decS.ok) throw new Error('Scene decode failed');

        const anchoredSceneText = sceneJsonToTscene(decS.objects, {
            kind: 'scene',
            sceneUuid: UUID_SCENE,
            prefabLoader: makeLoader(store),
        }).text;
        const anchoredBText = sceneJsonToTscene(store[UUID_B], {
            kind: 'prefab',
            sceneUuid: UUID_B,
        }).text;
        return { store, sceneJson: decS.objects, anchoredSceneText, anchoredBText };
    }

    test('1. Authoring sugar encodes to compact inline localID chains, single-line empty components, parentId, -Components map, and $ref.id', () => {
        const { anchoredSceneText, anchoredBText } = buildAnchoredBaseline();
        expect(anchoredBText).toContain('  Widget: {id: rnd_widget_01}\n');
        expect(anchoredBText).toContain('  Label:\n    id: rnd_label_01\n');
        expect(anchoredSceneText).toMatch(/\nHolder:\n {2}Button:\n/);
        expect(anchoredSceneText).toContain('id: [rnd_inst_b1, rnd_leaf_01]');
        expect(anchoredSceneText).toContain('id: [rnd_inst_b1, rnd_label_01]');
        expect(anchoredSceneText).toContain('-Components:\n    Label~debug: [rnd_inst_b1, rnd_dbg_01]');
        expect(anchoredSceneText).toContain('+InstA/InstB/Mid/Crown:\n  parentId: [rnd_inst_b1, rnd_mid_01]');
        expect(anchoredSceneText).toContain('target: {$ref: {node: InstA/InstB/Mid/Leaf, id: [rnd_inst_b1, rnd_leaf_01]}}');
    });

    test('2. Deleting wrapper Mid and reparenting Leaf up to B root recovers losslessly in both JSON and anchored .tscene', () => {
        const { store, sceneJson, anchoredSceneText } = buildAnchoredBaseline();
        const B_UNWRAPPED = `format: tprefab

.:
  name: PrefabB

Leaf:
  id: rnd_leaf_01
  Label:
    id: rnd_label_01
    string: "fromB"
  Label~debug:
    id: rnd_dbg_01
    string: "dbg"
  BoxCollider:
    id: rnd_box_a
    size: [1, 1, 1]
  BoxCollider~2:
    id: rnd_box_b
    size: [2, 2, 2]
`;
        const newStore = { [UUID_B]: compilePrefab(B_UNWRAPPED, UUID_B, 'PrefabB'), [UUID_A]: store[UUID_A] };

        const rawLeaf = findNode(expandRoot(sceneJson, 1, newStore), ['InstA', 'InstB', 'Leaf']);
        expect(rawLeaf._active).toBe(false);
        expect(components(rawLeaf).find(c => c.__type__ === 'cc.Label')?._string).toBe('fromScene');

        // Isolate unwrap recovery from Crown, which was mounted on deleted Mid.
        const sceneWithoutCrown = anchoredSceneText.replace(/\+InstA\/InstB\/Mid\/Crown:[\s\S]*?(?=\nHolder:)/, '');
        const decText = decodeScene(sceneWithoutCrown, newStore);
        expect(decText.ok).toBe(true);
        expect(decText.diagnostics.every(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(true);

        const fixed = applyTextFixes(sceneWithoutCrown, decText.diagnostics);
        expect(fixed).toContain('InstA/InstB/Leaf:');
        expect(fixed).toContain('node: InstA/InstB/Leaf, id: [rnd_inst_b1, rnd_leaf_01]');
        const decFixed = decodeScene(fixed, newStore);
        expect(decFixed.ok).toBe(true);
        expect(decFixed.diagnostics).toHaveLength(0);
        if (!decFixed.ok) return;
        const textLeaf = findNode(expandRoot(decFixed.objects, 1, newStore), ['InstA', 'InstB', 'Leaf']);
        expect(textLeaf._active).toBe(false);
        expect(components(textLeaf).find(c => c.__type__ === 'cc.Label')?._string).toBe('fromScene');
    });

    test('3. Consecutive renames across B and intermediate InstB recover losslessly including mounted parentId', () => {
        const { anchoredSceneText } = buildAnchoredBaseline();

        const bFirstRename = B_RANDOM.replace(/^Mid:/m, 'MidRenamed:').replace(/^Mid\/Leaf:/m, 'MidRenamed/Leaf:');
        const aFirstRename = A_SUGAR.replace(/^InstB:/m, 'InstBRenamed:');
        const firstRenameStore: Record<string, JsonObject[]> = { [UUID_B]: compilePrefab(bFirstRename, UUID_B, 'PrefabB') };
        firstRenameStore[UUID_A] = compilePrefab(aFirstRename, UUID_A, 'PrefabA', firstRenameStore);

        const dec1 = decodeScene(anchoredSceneText, firstRenameStore);
        expect(dec1.ok).toBe(true);
        const fixed1 = applyTextFixes(anchoredSceneText, dec1.diagnostics);
        expect(fixed1).toContain('InstA/InstBRenamed/MidRenamed/Leaf:');
        expect(fixed1).toContain('+InstA/InstBRenamed/MidRenamed/Crown:');

        const bSecondRename = bFirstRename.replace(/^MidRenamed:/m, 'MidRegrouped:').replace(/^MidRenamed\/Leaf:/m, 'MidRegrouped/Leaf:');
        const aSecondRename = aFirstRename.replace(/^InstBRenamed:/m, 'InstBRegrouped:');
        const secondRenameStore: Record<string, JsonObject[]> = { [UUID_B]: compilePrefab(bSecondRename, UUID_B, 'PrefabB') };
        secondRenameStore[UUID_A] = compilePrefab(aSecondRename, UUID_A, 'PrefabA', secondRenameStore);

        const dec2 = decodeScene(fixed1, secondRenameStore);
        expect(dec2.ok).toBe(true);
        const fixed2 = applyTextFixes(fixed1, dec2.diagnostics);
        expect(fixed2).toContain('InstA/InstBRegrouped/MidRegrouped/Leaf:');
        expect(fixed2).toContain('+InstA/InstBRegrouped/MidRegrouped/Crown:');

        const decFinal = decodeScene(fixed2, secondRenameStore);
        expect(decFinal.ok).toBe(true);
        expect(decFinal.diagnostics).toHaveLength(0);
    });

    test('4. Moving old Leaf to Top/Title while creating a new Mid/Leaf blocks strictly and follows id tolerantly (native parity)', () => {
        const { store, sceneJson, anchoredSceneText } = buildAnchoredBaseline();
        const B_MOVED_AND_RECREATED = `format: tprefab

.:
  name: PrefabB

Mid:
  id: rnd_mid_01

Mid/Leaf:
  id: brand_new_leaf_999
  Label:
    id: brand_new_label_999
    string: "impostor"

Top:
  id: rnd_top_01

Top/Title:
  id: rnd_leaf_01
  Label:
    id: rnd_label_01
    string: "original"
  Label~debug:
    id: rnd_dbg_01
    string: "dbg"
  BoxCollider:
    id: rnd_box_a
    size: [1, 1, 1]
  BoxCollider~2:
    id: rnd_box_b
    size: [2, 2, 2]
`;
        const newStore = { [UUID_B]: compilePrefab(B_MOVED_AND_RECREATED, UUID_B, 'PrefabB'), [UUID_A]: store[UUID_A] };
        const decS = decodeScene(anchoredSceneText, newStore);
        expect(decS.ok).toBe(true);
        if (!decS.ok) return;
        expect(decS.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE && d.severity === 'warning')).toBe(true);
        expect(decS.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT)).toBe(false);
        expect(semanticDifferences(sceneJson, decS.objects, { prefabLoader: makeLoader(newStore) })).toEqual([]);

        const decTolerant = decodeScene(anchoredSceneText, newStore, { tolerantOverrides: true });
        expect(decTolerant.ok).toBe(true);
        if (!decTolerant.ok) return;
        expect(decTolerant.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE && d.severity === 'warning')).toBe(true);
        expect(semanticDifferences(sceneJson, decTolerant.objects, { prefabLoader: makeLoader(newStore) })).toEqual([]);
    });

    test('5. Replacing Label with a new id blocks both property override and -Components from targeting the new Label', () => {
        const { store, anchoredSceneText } = buildAnchoredBaseline();
        const B_REPLACED_LABELS = `format: tprefab

.:
  name: PrefabB

Mid:
  id: rnd_mid_01

Mid/Leaf:
  id: rnd_leaf_01
  Label:
    id: brand_new_label_id
    string: "freshLabel"
  Label~debug:
    id: brand_new_dbg_id
    string: "freshDbg"
  BoxCollider:
    id: rnd_box_a
    size: [1, 1, 1]
  BoxCollider~2:
    id: rnd_box_b
    size: [2, 2, 2]
`;
        const newStore = { [UUID_B]: compilePrefab(B_REPLACED_LABELS, UUID_B, 'PrefabB'), [UUID_A]: store[UUID_A] };

        const decStrict = decodeScene(anchoredSceneText, newStore);
        expect(decStrict.ok).toBe(false);
        expect(decStrict.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && d.message.includes('Label'))).toBe(true);

        const onlyRemovedBlock = anchoredSceneText.replace(/\n {2}Label:\n[\s\S]*?(?=\n {2}BoxCollider:)/, '');
        const decStrictRemoved = decodeScene(onlyRemovedBlock, newStore);
        expect(decStrictRemoved.ok).toBe(false);
        expect(decStrictRemoved.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && d.message.includes('-Components'))).toBe(true);

        const decTolerant = decodeScene(anchoredSceneText, newStore, { tolerantOverrides: true });
        expect(decTolerant.ok).toBe(true);
        expect(decTolerant.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING)).toHaveLength(2);
        if (!decTolerant.ok) return;
        const leaf = findNode(expandRoot(decTolerant.objects, 1, newStore), ['InstA', 'InstB', 'Mid', 'Leaf']);
        const labels = components(leaf).filter(c => c.__type__ === 'cc.Label');
        expect(labels.map(l => l._string)).toEqual(['freshLabel', 'freshDbg']);
    });

    test('6. Swapping two duplicate BoxColliders in source prefab follows each collider fileId', () => {
        const { store, anchoredSceneText } = buildAnchoredBaseline();
        const B_SWAPPED = `format: tprefab

.:
  name: PrefabB

Mid:
  id: rnd_mid_01

Mid/Leaf:
  id: rnd_leaf_01
  Label:
    id: rnd_label_01
    string: "fromB"
  Label~debug:
    id: rnd_dbg_01
    string: "dbg"
  BoxCollider:
    id: rnd_box_b
    size: [2, 2, 2]
  BoxCollider~2:
    id: rnd_box_a
    size: [1, 1, 1]
`;
        const newStore = { [UUID_B]: compilePrefab(B_SWAPPED, UUID_B, 'PrefabB'), [UUID_A]: store[UUID_A] };
        const decS = decodeScene(anchoredSceneText, newStore);
        expect(decS.ok).toBe(true);
        expect(decS.diagnostics.every(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(true);
        if (!decS.ok) return;

        const leaf = findNode(expandRoot(decS.objects, 1, newStore), ['InstA', 'InstB', 'Mid', 'Leaf']);
        const boxes = components(leaf).filter(c => c.__type__ === 'cc.BoxCollider');
        expect(boxes).toHaveLength(2);
        expect((boxes[0]._size as any).x).toBe(20);
        expect((boxes[1]._size as any).x).toBe(10);
    });

    test('7. Mounted nested prefab (containing its own nested prefab) and instance under mounted container round-trip with 0 semantic diffs', () => {
        const fullStore: Record<string, JsonObject[]> = {
            ...buildBaseStore(),
            [UUID_GEM]: compilePrefab(GEM_PREFAB, UUID_GEM, 'Gem'),
        };
        fullStore[UUID_SWORD] = compilePrefab(SWORD_WITH_GEM, UUID_SWORD, 'Sword', fullStore);

        const SCENE = `format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

+InstA/InstB/Mid/SwordInst:
  instance: db://assets/Sword.tprefab#${UUID_SWORD}

InstA/InstB/Mid/SwordInst/Blade:
  Label:
    string: "flame"
  -Components: [Widget]

InstA/InstB/Mid/SwordInst/GemInst/Facet:
  Label:
    string: "ruby"

+InstA/InstB/Mid/Container: {}

InstA/InstB/Mid/Container/SubSword:
  instance: db://assets/Sword.tprefab#${UUID_SWORD}

InstA/InstB/Mid/Container/SubSword/Blade:
  Label:
    string: "ice"

Holder:
  Button:
    target: {$ref: {node: InstA/InstB/Mid/SwordInst/Blade}}
`;
        const dec1 = decodeScene(SCENE, fullStore);
        expect(dec1.ok).toBe(true);
        if (!dec1.ok) return;

        const scenePrefab = dec1.objects[(dec1.objects[1]._prefab as { __id__: number }).__id__] as JsonObject;
        const nestedRoots = (scenePrefab.nestedPrefabInstanceRoots as { __id__: number }[]).map(
            ref => (dec1.objects[ref.__id__] as JsonObject)._name,
        );
        expect(nestedRoots).toEqual(expect.arrayContaining(['InstA', 'SwordInst', 'SubSword']));

        const enc = sceneJsonToTscene(dec1.objects, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(fullStore) });
        expect(enc.text).toContain('id: rnd_blade_01');
        expect(enc.text).toContain('id: [rnd_gem_inst, rnd_facet_01]');
        expect(enc.text).toContain('target: {$ref: {node: InstA/InstB/Mid/SwordInst/Blade, id: rnd_blade_01}}');

        const dec2 = decodeScene(enc.text, fullStore);
        expect(dec2.ok).toBe(true);
        expect(dec2.diagnostics).toEqual([]);
        if (!dec2.ok) return;

        expect(semanticDifferences(dec1.objects, dec2.objects)).toEqual([]);
        const expanded = expandRoot(dec2.objects, 1, fullStore);
        expect(components(findNode(expanded, ['InstA', 'InstB', 'Mid', 'SwordInst', 'GemInst', 'Facet'])).find(c => c.__type__ === 'cc.Label')?._string).toBe('ruby');
        expect(components(findNode(expanded, ['InstA', 'InstB', 'Mid', 'Container', 'SubSword', 'Blade'])).find(c => c.__type__ === 'cc.Label')?._string).toBe('ice');
    });

    test('8. Deleting parent of mounted subtree preserves child blocks under --fix and purges orphan virtuals of failed mounted instance', () => {
        const store = buildBaseStore();
        const newStore: Record<string, JsonObject[]> = {
            [UUID_B]: compilePrefab('format: tprefab\n\n.:\n  name: PrefabB\n', UUID_B, 'PrefabB'),
            [UUID_A]: store[UUID_A],
            [UUID_GEM]: compilePrefab(GEM_PREFAB, UUID_GEM, 'Gem'),
        };
        newStore[UUID_SWORD] = compilePrefab(SWORD_WITH_GEM, UUID_SWORD, 'Sword', newStore);

        const SCENE = `format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

+InstA/InstB/Mid/Extra:
  parentId: [rnd_inst_b1, rnd_mid_01]

InstA/InstB/Mid/Extra/Sub:
  position: [1, 2, 0]

InstA/InstB/Mid/Extra/Sub/Deep: {}

+InstA/InstB/Mid/SwordInst:
  instance: db://assets/Sword.tprefab#${UUID_SWORD}
  parentId: [rnd_inst_b1, rnd_mid_01]

InstA/InstB/Mid/SwordInst/Blade:
  id: rnd_blade_01
  position: [3, 4, 0]

Holder:
  Button:
    target: {$ref: {node: InstA/InstB/Mid/SwordInst/Blade, id: rnd_blade_01}}
`;
        const dec = decodeScene(SCENE, newStore, { tolerantOverrides: true });
        expect(dec.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING)).toBe(true);
        expect(dec.diagnostics.some(d => d.code === DiagnosticCode.REF_BROKEN)).toBe(true);

        const fixed = applyTextFixes(SCENE, dec.diagnostics);
        expect(fixed).toContain('+InstA/InstB/Mid/Extra:');
        expect(fixed).toContain('InstA/InstB/Mid/Extra/Sub:');
        expect(fixed).toContain('InstA/InstB/Mid/Extra/Sub/Deep:');
        expect(fixed).toContain('+InstA/InstB/Mid/SwordInst:');
        expect(fixed).toContain('InstA/InstB/Mid/SwordInst/Blade:');
    });

    test('9. Anchored component $ref, cross-type -Components conflict, same-layer -Components/+Comp, and InstA root TargetOverrideInfo', () => {
        const store = buildBaseStore();
        const B_TAG_REPLACED = `format: tprefab

.:
  name: PrefabB

Mid:
  id: rnd_mid_01

Mid/Leaf:
  id: rnd_leaf_01
  Label~title:
    id: brand_new_lbl
    string: "newTitle"
  BoxCollider:
    id: rnd_box_b
    size: [2, 2, 2]
  BoxCollider~2:
    id: rnd_box_a
    size: [1, 1, 1]
`;
        const swappedStore = { [UUID_B]: compilePrefab(B_TAG_REPLACED, UUID_B, 'PrefabB'), [UUID_A]: store[UUID_A] };

        const decTagRef = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

Holder:
  Button:
    target: {$ref: {node: InstA/InstB/Mid/Leaf, component: Label, id: [rnd_inst_b1, rnd_label_01]}}
`, swappedStore);
        expect(decTagRef.ok).toBe(false);
        expect(decTagRef.diagnostics.some(d => d.code === DiagnosticCode.REF_BROKEN)).toBe(true);

        // Map-form -Components rejects cross-type id mismatch rather than renaming to another component type.
        const decCrossTypeRemove = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/InstB/Mid/Leaf:
  -Components:
    Label: [rnd_inst_b1, rnd_box_a]
`, store);
        expect(decCrossTypeRemove.ok).toBe(false);
        expect(decCrossTypeRemove.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT)).toBe(true);

        const sceneSwapRef = `format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

Holder:
  Button:
    target: {$ref: {node: InstA/InstB/Mid/Leaf, component: BoxCollider, occurrence: 2, id: [rnd_inst_b1, rnd_box_b]}}
`;
        const decSwapRef = decodeScene(sceneSwapRef, swappedStore);
        expect(decSwapRef.ok).toBe(true);
        expect(decSwapRef.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(true);
        const fixedSwapRef = applyTextFixes(sceneSwapRef, decSwapRef.diagnostics);
        expect(fixedSwapRef).not.toContain('occurrence:');
        const decSwapRef2 = decodeScene(fixedSwapRef, swappedStore);
        expect(decSwapRef2.ok).toBe(true);
        expect(decSwapRef2.diagnostics).toEqual([]);

        const aRootFid = (store[UUID_A][(store[UUID_A][1]._prefab as any).__id__] as any).fileId as string;
        const decRR = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/InstB/Mid/Leaf:
  -Components: [Label, Label~debug]
  +Label:
    string: "localMounted"

Holder:
  Button:
    target: {$ref: {node: InstA/InstB/Mid/Leaf, component: Label}}
  Button~2:
    target: {$ref: {node: InstA, id: ${aRootFid}}}
`, store);
        expect(decRR.ok).toBe(true);
        if (!decRR.ok) return;

        const btns = components(findNode(expandRoot(decRR.objects, 1, store), ['Holder'])).filter(c => c.__type__ === 'cc.Button');
        expect((btns[0]._target as any)?.target?._string).toBe('localMounted');

        const encRR = sceneJsonToTscene(decRR.objects, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(store) });
        expect(encRR.text).toContain(`target: {$ref: {node: InstA, id: ${aRootFid}}}`);
        const decRR2 = decodeScene(encRR.text, store);
        expect(decRR2.ok).toBe(true);
        if (!decRR2.ok) return;
        expect(semanticDifferences(decRR.objects, decRR2.objects)).toEqual([]);
    });

    test('10. 0-ID -Components/+Comp salting, 1-segment scope isolation, legacy empty fileId, and @ccclass data struct cloning', () => {
        const bZeroObjs = compilePrefab(`format: tprefab

.:
  name: PrefabB

Mid: {}

Mid/Leaf:
  Label:
    string: "fromB"
`, UUID_B, 'PrefabB');
        const bLabelFid = (bZeroObjs.find(o => o.__type__ === 'cc.CompPrefabInfo') as any).fileId as string;

        const store0: Record<string, JsonObject[]> = { [UUID_B]: bZeroObjs };
        store0[UUID_A] = compilePrefab(`format: tprefab

.:
  name: PrefabA

InstB:
  instance: db://assets/B.tprefab#${UUID_B}
  id: rnd_inst_b1

InstB/Mid/Leaf:
  -Components: [Label]
  +Label:
    string: "fromA"
`, UUID_A, 'PrefabA', store0);
        const aMountedLabelFid = (store0[UUID_A].find(o => o.__type__ === 'cc.CompPrefabInfo') as any).fileId as string;
        expect(aMountedLabelFid).not.toBe(bLabelFid);

        const decHijack = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/InstB/Mid/Leaf:
  Label:
    id: [rnd_inst_b1, ${bLabelFid}]
    string: "hijack"
`, store0);
        expect(decHijack.ok).toBe(false);
        expect(decHijack.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING)).toBe(true);

        const store = buildBaseStore();
        const decCross = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/DeletedDirect:
  id: rnd_leaf_01
  position: [1, 0, 0]
`, store);
        expect(decCross.ok).toBe(false);
        expect(decCross.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING)).toBe(true);
        expect(decCross.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(false);

        const renamedStore = {
            [UUID_B]: compilePrefab(B_RANDOM.replace('Mid:', 'MidNew:').replace('Mid/Leaf:', 'MidNew/Leaf:'), UUID_B, 'PrefabB'),
            [UUID_A]: store[UUID_A],
        };
        const decShortPid = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

+InstA/InstB/Mid/Crown:
  parentId: rnd_mid_01
`, renamedStore);
        expect(decShortPid.ok).toBe(true);
        expect(decShortPid.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(true);

        const legacyBObjects = JSON.parse(JSON.stringify(store[UUID_B])) as JsonObject[];
        const bRootInfo = legacyBObjects[(legacyBObjects[1]._prefab as any).__id__];
        if (bRootInfo) bRootInfo.fileId = '';
        const legacyStore: Record<string, JsonObject[]> = { [UUID_B]: legacyBObjects };
        legacyStore[UUID_A] = compilePrefab(A_SUGAR, UUID_A, 'PrefabA', legacyStore);

        const decLegacy = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/InstB:
  position: [5, 6, 0]
`, legacyStore);
        expect(decLegacy.ok).toBe(true);
        if (!decLegacy.ok) return;
        const encLegacy = sceneJsonToTscene(decLegacy.objects, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(legacyStore) });
        expect(encLegacy.text).not.toContain('""');
        expect(decodeScene(encLegacy.text, legacyStore).ok).toBe(true);

        const bStructObjects: JsonObject[] = JSON.parse(JSON.stringify(store[UUID_B]));
        const structObj: JsonObject = { __type__: 'BindSlot', node: { __id__: 1 }, tag: 'default' };
        const compObj: JsonObject = {
            __type__: 'CustomHolder',
            node: { __id__: 1 },
            _enabled: true,
            __prefab: { __id__: bStructObjects.length + 2 },
            slot: { __id__: bStructObjects.length },
        };
        const compPrefab: JsonObject = { __type__: 'cc.CompPrefabInfo', fileId: 'rnd_holder_comp' };
        bStructObjects.push(structObj, compObj, compPrefab);
        ((bStructObjects[1]._components as any[]) ??= []).push({ __id__: bStructObjects.length - 2 });
        const expandedA = expandRoot(store[UUID_A], 1, { [UUID_B]: bStructObjects, [UUID_A]: store[UUID_A] });
        const holder1 = components(findNode(expandedA, ['InstB'])).find(c => c.__type__ === 'CustomHolder');
        const holder2 = components(findNode(expandedA, ['InstB2'])).find(c => c.__type__ === 'CustomHolder');
        expect((holder1?.slot as any)?.target).toBeDefined();
        expect((holder2?.slot as any)?.target).toBeDefined();
        expect((holder1?.slot as any)?.target).not.toBe((holder2?.slot as any)?.target);
    });

    test('11. Additional regressions: array broken $ref, partial seq -Components, conflict no-prune, renamed block kept key', () => {
        const store = buildBaseStore();

        // 1) Partial broken $ref in array retains [validRef, null] at runtime and keeps source array on save
        const decArr = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

Holder:
  CustomArr:
    refs:
      - {$ref: {node: InstA/InstB/Mid/Leaf, id: [rnd_inst_b1, rnd_leaf_01]}}
      - {$ref: {node: InstA/InstB/Mid/MissingNode, id: [rnd_inst_b1, dead_node_99]}}
`, store, { tolerantOverrides: true, unresolved: 'keep' });
        expect(decArr.ok).toBe(true);
        if (!decArr.ok) return;
        const customComp = decArr.objects.find(o => o?.__type__ === 'CustomArr') as any;
        expect(Array.isArray(customComp?.refs)).toBe(true);
        expect(customComp.refs).toHaveLength(2);
        expect(customComp.refs[1]).toBeNull();
        const targetOverride = decArr.objects.find(
            o => o?.__type__ === 'cc.TargetOverrideInfo' && Array.isArray(o.propertyPath) && o.propertyPath.join('.') === 'refs.0',
        ) as any;
        expect(targetOverride).toBeDefined();
        expect((decArr.objects[targetOverride.targetInfo.__id__] as any)?.localID).toEqual(['rnd_inst_b1', 'rnd_leaf_01']);
        const encArr = sceneJsonToTscene(decArr.objects, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(store) });
        expect(encArr.text).toContain('MissingNode');

        // 2) Sequence -Components: [Label, Label~debug] still removes surviving Label when Label~debug is missing
        const bNoDebug = compilePrefab(
            B_RANDOM.replace(/ {2}Label~debug:\n {4}id: rnd_dbg_01\n {4}string: "dbg"\n/, ''),
            UUID_B,
            'PrefabB',
        );
        const noDebugStore = { [UUID_B]: bNoDebug, [UUID_A]: store[UUID_A] };
        const decSeqRemove = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/InstB/Mid/Leaf:
  -Components: [Label, Label~debug]
`, noDebugStore, { tolerantOverrides: true });
        expect(decSeqRemove.ok).toBe(true);
        if (!decSeqRemove.ok) return;
        const instA = decSeqRemove.objects.find(o => o?.__type__ === 'cc.PrefabInstance') as any;
        expect(instA.removedComponents).toHaveLength(1);
        expect(decSeqRemove.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING)).toBe(true);

        // 3) Conflicted block (id names Mid while path names Mid/Leaf) emits no destructive prune fix inside it
        const decConflict = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/InstB/Mid/Leaf:
  id: [rnd_inst_b1, rnd_mid_01]
  Label:
    id: [rnd_inst_b1, rnd_label_01]
    string: "shouldNotPrune"
`, store, { tolerantOverrides: true, unresolved: 'keep' });
        expect(decConflict.ok).toBe(true);
        if (!decConflict.ok) return;
        const staleDiag = decConflict.diagnostics.find(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE);
        expect(staleDiag?.severity).toBe('warning');
        // Component mismatch (Label does not exist on Mid) suppresses automatic renameKey fix.
        expect(staleDiag?.fix).toBeUndefined();
        expect(decConflict.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING).every(d => !d.fix)).toBe(true);

        // 4) Renamed block with dead component override records emittedBlockKey so save produces no duplicate/ghost block
        const bRenamed = compilePrefab(
            B_RANDOM.replace('Mid/Leaf:', 'Mid/LeafRenamed:').replace(/ {2}Label~debug:\n {4}id: rnd_dbg_01\n {4}string: "dbg"\n/, ''),
            UUID_B,
            'PrefabB',
        );
        const renamedStore = { [UUID_B]: bRenamed, [UUID_A]: store[UUID_A] };
        const decRenamed = decodeScene(`format: tscene

.:
  name: MainScene

InstA:
  instance: db://assets/A.tprefab#${UUID_A}

InstA/InstB/Mid/Leaf:
  id: [rnd_inst_b1, rnd_leaf_01]
  active: false
  Label~debug:
    id: [rnd_inst_b1, rnd_dbg_01]
    string: "deadKeep"
`, renamedStore, { tolerantOverrides: true, unresolved: 'keep' });
        expect(decRenamed.ok).toBe(true);
        if (!decRenamed.ok) return;
        const encRenamed = sceneJsonToTscene(decRenamed.objects, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(renamedStore) });
        expect(encRenamed.text).toContain('InstA/InstB/Mid/LeafRenamed:');
        expect(encRenamed.text).not.toContain('InstA/InstB/Mid/Leaf:');
        expect(encRenamed.text).toContain('deadKeep');
    });
});
