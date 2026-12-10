import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isBlockingDiagnostic } from '../../builder/tscene-gate';
import { DiagnosticCode } from '../codes';
import { tsceneToSceneJson } from '../decode';
import { openTsceneProject } from '../document-loader';
import { derivedChainedNodeFileId, sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { clearProjectFormatModeCache, resolveProjectFormatMode } from '../format-registry';
import { buildAssetIndex } from '../asset-index';
import { applyTsceneFixes, validate } from '../validation';
import { compilePrefab, decodeScene, makeLoader, UUID_A, UUID_B, UUID_GEM as UUID_C, UUID_SCENE } from './prefab-test-helpers';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');

describe('v1 Prefab edge cases, non-pruning --fix, and format-mode cache', () => {
    const tempDirs: string[] = [];

    afterAll(() => {
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    beforeEach(() => {
        clearProjectFormatModeCache();
    });

    test('Test 2: twin mounted nodes (JSON round-trip, hand-authored override+mount, mounted nested instance, duplicate +mount error, inherited fileId collision tiering)', () => {
        const prefabB = compilePrefab(`format: tprefab

.:
  name: PrefabB

Foo:
  id: f_b_foo
  Label:
    id: f_b_lbl
    string: "fromB"
`, UUID_B, 'PrefabB');

        const prefabC = compilePrefab(`format: tprefab

.:
  name: PrefabC

Sub:
  id: f_c_sub
`, UUID_C, 'PrefabC');

        const store = { [UUID_B]: prefabB, [UUID_C]: prefabC };
        const loader = makeLoader(store);

        // (a) Hand-authored text with BOTH InstB/Foo (override) and +InstB/Foo (twin mount) + child Kid + $ref to Kid
        const handAuthored = `format: tprefab

.:
  name: PrefabA

Holder:
  id: f_holder
  Button:
    target: {$ref: {node: InstB/Foo/Kid}}

InstB:
  id: f_inst_b
  instance: db://assets/B.tprefab#${UUID_B}

InstB/Foo:
  id: f_b_foo
  Label:
    id: f_b_lbl
    string: "overrideB"

+InstB/Foo:
  position: [10, 20, 0]

InstB/Foo/Kid:
  position: [1, 2, 0]
`;
        const decStrict = tsceneToSceneJson(handAuthored, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(decStrict.ok).toBe(true);
        if (!decStrict.ok) return;
        expect(decStrict.diagnostics.some(d => d.code === DiagnosticCode.DUPLICATE_KEY)).toBe(false);
        expect(decStrict.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE && d.severity === 'warning')).toBe(true);

        // Mounted Foo keeps derived fileId from raw segment 'Foo' (not 'Foo~2') and stickyTag '2'.
        const mountedFoo = decStrict.objects.find((o: any) => o?.__type__ === 'cc.Node' && o._name === 'Foo' && o._lpos?.x === 10) as any;
        expect(mountedFoo).toBeDefined();
        expect(mountedFoo.__editorExtras__?.tscene?.stickyTag).toBe('2');
        const expectedRawFileId = derivedChainedNodeFileId('f_inst_b', 'Foo');
        const mountedFooInfo = decStrict.objects[mountedFoo._prefab.__id__] as any;
        expect(mountedFooInfo.fileId).toBe(expectedRawFileId);

        // Re-encode -> decode round-trip loses 0 nodes and has 0 semantic diffs.
        const encoded = sceneJsonToTscene(decStrict.objects, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(encoded.text).toContain('+InstB/Foo~2:');
        expect(encoded.text).toContain('InstB/Foo~2/Kid:');
        const decRoundTrip = tsceneToSceneJson(encoded.text, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(decRoundTrip.ok).toBe(true);
        if (!decRoundTrip.ok) return;
        expect(semanticDifferences(decStrict.objects, decRoundTrip.objects, { prefabLoader: loader })).toEqual([]);
        const encoded2 = sceneJsonToTscene(decRoundTrip.objects, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(encoded2.text).toBe(encoded.text);

        // (b) Mounted nested prefab instance colliding with source Foo expands completely without overwriting source Foo virtuals.
        const mountedNestedInst = `format: tscene

.:
  name: Main

InstB:
  instance: db://assets/B.tprefab#${UUID_B}

InstB/Foo:
  id: f_b_foo
  active: false

+InstB/Foo:
  instance: db://assets/Gem.tprefab#${UUID_C}

InstB/Foo/Sub:
  active: false
`;
        const decNested = decodeScene(mountedNestedInst, store);
        expect(decNested.ok).toBe(true);
        if (!decNested.ok) return;
        expect(decNested.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(true);
        const instBRecord = decNested.objects.find((o: any) => o?.__type__ === 'cc.PrefabInstance' && o.mountedChildren?.length > 0) as any;
        expect(instBRecord).toBeDefined();
        const nestedCInst = decNested.objects.find((o: any) => o?.__type__ === 'cc.PrefabInstance' && o !== instBRecord) as any;
        expect(nestedCInst).toBeDefined();
        expect(nestedCInst.propertyOverrides.some((ref: any) => (decNested.objects[ref.__id__] as any)?.value === false)).toBe(true);

        // (c) Duplicate +InstB/Foo in the same file is still a hard DUPLICATE_KEY error.
        const dupMount = `format: tscene

.:
  name: Main

InstB:
  instance: db://assets/B.tprefab#${UUID_B}

+InstB/Foo:
  position: [1, 0, 0]

+InstB/Foo:
  position: [2, 0, 0]
`;
        const decDup = decodeScene(dupMount, store);
        expect(decDup.ok).toBe(false);
        expect(decDup.diagnostics.some(d => d.code === DiagnosticCode.DUPLICATE_KEY && d.severity === 'error')).toBe(true);

        // (d) Mounted node explicit id colliding with inherited fileId: error in strict mode, warning in tolerant mode;
        // intra-file self-duplicate remains error in BOTH modes.
        const inheritedCollision = `format: tprefab

.:
  name: PrefabA

InstB:
  id: f_inst_b
  instance: db://assets/B.tprefab#${UUID_B}

+InstB/Added:
  id: f_b_foo
`;
        const decStrictCol = tsceneToSceneJson(inheritedCollision, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(decStrictCol.ok).toBe(false);
        expect(decStrictCol.diagnostics.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE && d.severity === 'error')).toBe(true);

        const decTolCol = tsceneToSceneJson(inheritedCollision, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader, tolerantOverrides: true });
        expect(decTolCol.ok).toBe(true);
        if (decTolCol.ok) {
            expect(decTolCol.diagnostics.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE && d.severity === 'warning')).toBe(true);
        }

        const selfDuplicate = `format: tprefab

.:
  name: PrefabA

Node1:
  id: f_same

Node2:
  id: f_same
`;
        const decSelfTol = tsceneToSceneJson(selfDuplicate, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader, tolerantOverrides: true });
        expect(decSelfTol.ok).toBe(false);
        expect(decSelfTol.diagnostics.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE && d.severity === 'error')).toBe(true);
    });

    test('Test 3: editor move + same-name recreate downgrades to OVERRIDE_PATH_STALE warning in strict & tolerant modes, with safeFix guards', () => {
        const prefabMoved = compilePrefab(`format: tprefab

.:
  name: PrefabB

Top:
  id: f_top

Top/MovedX:
  id: f_old_x
  Label:
    id: f_old_lbl
    string: "moved"

X:
  id: f_new_x
  Label:
    id: f_new_lbl
    string: "fresh"
`, UUID_B, 'PrefabB');
        const store = { [UUID_B]: prefabMoved };

        const sceneText = `format: tscene

.:
  name: Main

Holder:
  Button:
    target: {$ref: {node: InstB/X, id: f_old_x}}

InstB:
  instance: db://assets/B.tprefab#${UUID_B}

InstB/X:
  id: f_old_x
  Label:
    id: f_old_lbl
    string: "fromScene"
`;
        const decStrict = decodeScene(sceneText, store);
        expect(decStrict.ok).toBe(true);
        if (!decStrict.ok) return;
        expect(decStrict.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT)).toBe(false);
        const staleDiags = decStrict.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE);
        expect(staleDiags.length).toBeGreaterThanOrEqual(2);
        expect(staleDiags.every(d => d.severity === 'warning')).toBe(true);
        expect(staleDiags.every(d => !isBlockingDiagnostic({ ...d, file: 'Main.tscene', line: 1, column: 1, pointer: null }))).toBe(true);

        // When target address is already occupied by another block, warning carries no renameKey fix.
        const occupiedScene = `format: tscene

.:
  name: Main

InstB:
  instance: db://assets/B.tprefab#${UUID_B}

InstB/Top/MovedX:
  id: f_old_x
  active: false

InstB/X:
  id: f_old_x
  Label:
    id: f_old_lbl
    string: "dup"
`;
        const decOccupied = decodeScene(occupiedScene, store);
        const occStale = decOccupied.diagnostics.find(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE);
        expect(occStale).toBeDefined();
        expect(occStale?.fix).toBeUndefined();

        // Component id passed as node id still fails with OVERRIDE_TARGET_CONFLICT error.
        const crossKindScene = `format: tscene

.:
  name: Main

InstB:
  instance: db://assets/B.tprefab#${UUID_B}

InstB/X:
  id: f_old_lbl
  active: false
`;
        const decCross = decodeScene(crossKindScene, store);
        expect(decCross.ok).toBe(false);
        expect(decCross.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT && d.severity === 'error')).toBe(true);
    });

    test('Test 4: validate --fix never prunes dead override blocks across all 6 OVERRIDE_TARGET_MISSING paths while still applying safe OVERRIDE_PATH_STALE fixes', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-tscene-noprune-'));
        tempDirs.push(projectPath);
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');

        const prefabFile = join(projectPath, 'assets/B.tprefab');
        writeFileSync(prefabFile, `format: tprefab

.:
  name: B

KeepV2:
  id: f_keep
  Label:
    id: f_lbl_live
    string: "ok"

Other:
  id: f_other
  Label:
    id: f_lbl_fresh
    string: "fresh"
`, 'utf8');
        writeFileSync(`${prefabFile}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: UUID_B, userData: { alias: 'prefab_b' } }), 'utf8');

        // Single scene exercising all 6 OVERRIDE_TARGET_MISSING paths + 1 valid OVERRIDE_PATH_STALE (Keep -> KeepV2):
        // 1) :1096 checkExplicitId dead id on occupied path (Other with dead id)
        // 2) :1286 resolveStaleBlock dead node block (DeadNode)
        // 3) :1380 resolveInheritedComponent dead explicit id on existing literal (Other/Label dead id)
        // 4) :1409 resolveInheritedComponent missing component (Keep/Sprite)
        // 5) :2944 -Components map form missing id (Keep/-Components: {Sprite: f_dead})
        // 6) :2981 -Components list form missing selector (Other/-Components: [Widget])
        const sceneFile = join(projectPath, 'assets/Main.tscene');
        const originalText = `format: tscene

.:
  name: Main

InstB:
  instance: asset://prefab_b

InstB/Other:
  id: f_dead_other
  active: false

InstB/DeadNode:
  active: false

InstB/Keep:
  id: f_keep
  Label:
    id: f_dead_lbl
    string: "keepMe"
  Sprite:
    color: [255, 0, 0, 255]
  -Components:
    Button: f_dead_btn

InstB/Other:
  -Components: [Widget]
`;
        // Split case 6 into a second fixture to avoid duplicate block key InstB/Other.
        const fixture1 = originalText.replace(/\nInstB\/Other:\n  -Components: \[Widget\]\n$/, '\n');
        const fixture2 = `format: tscene

.:
  name: Main

InstB:
  instance: asset://prefab_b

InstB/Other:
  id: f_other
  Label:
    id: f_dead_lbl_on_other
    string: "stillKeep"
  -Components: [Widget]
`;
        writeFileSync(sceneFile, fixture1, 'utf8');
        writeFileSync(`${sceneFile}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: UUID_SCENE, userData: { alias: 'scene_main' } }), 'utf8');

        const assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        const project = openTsceneProject({ projectPath, enginePath: ENGINE_PATH, assets });

        const dec1 = tsceneToSceneJson(fixture1, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: project.prefabLoader, resolveAlias: project.lookups.assetUuid, tolerantOverrides: true });
        expect(dec1.ok).toBe(true);
        if (dec1.ok) {
            const missing1 = dec1.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING);
            expect(missing1.length).toBeGreaterThanOrEqual(4);
            expect(missing1.every(d => d.fix === undefined)).toBe(true);
            expect(missing1.every(d => !/run validate --fix to prune/i.test(d.message))).toBe(true);
        }

        const fixed1 = applyTsceneFixes(sceneFile, fixture1, 'assets/Main.tscene', assets, project);
        expect(fixed1.fixes.some(f => (f.kind as string) === 'prune-override')).toBe(false);
        // Dead blocks are preserved verbatim, while valid Keep -> KeepV2 path stale fix still applies!
        expect(fixed1.fixedText).toContain('InstB/Other:');
        expect(fixed1.fixedText).toContain('InstB/DeadNode:');
        expect(fixed1.fixedText).toContain('InstB/KeepV2:');
        expect(fixed1.fixedText).toContain('Sprite:');
        expect(fixed1.fixedText).toContain('Button: f_dead_btn');

        writeFileSync(sceneFile, fixture2, 'utf8');
        const dec2 = tsceneToSceneJson(fixture2, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: project.prefabLoader, resolveAlias: project.lookups.assetUuid, tolerantOverrides: true });
        expect(dec2.ok).toBe(true);
        if (dec2.ok) {
            const missing2 = dec2.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING);
            expect(missing2.length).toBe(2);
            expect(missing2.every(d => d.fix === undefined)).toBe(true);
        }
        const fixed2 = applyTsceneFixes(sceneFile, fixture2, 'assets/Main.tscene', assets, project);
        expect(fixed2.fixedText).toBe(fixture2);
        expect(fixed2.fixes).toEqual([]);
    });

    test('Item 6: resolveProjectFormatMode caches by config stat and defaults unconfigured projects (even with .tprefab) to json', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-fmt-cache-'));
        tempDirs.push(projectPath);
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        // Drop a .tprefab into an unconfigured legacy project: must STILL resolve to 'json'.
        writeFileSync(join(projectPath, 'assets/Stray.tprefab'), 'format: tprefab\n\n.:\n  name: Stray\n', 'utf8');

        expect(resolveProjectFormatMode(projectPath)).toBe('json');

        // Configure sceneFormat: text -> cache invalidates automatically on file creation.
        const cfgFile = join(projectPath, 'settings/cocos.config.json');
        writeFileSync(cfgFile, JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');
        expect(resolveProjectFormatMode(projectPath)).toBe('text');

        // Second call hits cache without re-reading config file.
        const readSpy = jest.spyOn(fs, 'readFileSync');
        try {
            expect(resolveProjectFormatMode(projectPath)).toBe('text');
            expect(readSpy).not.toHaveBeenCalled();
        } finally {
            readSpy.mockRestore();
        }

        // Modifying config content changes size/mtime -> invalidates cache cleanly.
        writeFileSync(cfgFile, JSON.stringify({ sceneFormat: 'json', extra: 1 }, null, 2), 'utf8');
        expect(resolveProjectFormatMode(projectPath)).toBe('json');
    });

    test('Edge cases 1.1: twin order independence (+before override), 3+ sibling skip (~3), mixed virtual/mounted subtree, tagged fallback, non-prefab twin error, and JSON-originated twin round-trip', () => {
        const prefabWithTwin = compilePrefab(`format: tprefab

.:
  name: PrefabB

Foo:
  id: f_b_foo
  Label:
    id: f_b_lbl
    string: "fromB"

Foo/SharedKid:
  id: f_b_shared_kid

Foo~2:
  id: f_b_foo2

Foo~hero:
  id: f_b_foo_hero
`, UUID_B, 'PrefabB');
        const store = { [UUID_B]: prefabWithTwin };
        const loader = makeLoader(store);

        // (a) +InstB/Foo declared BEFORE InstB/Foo, with Foo~2 already occupied -> skips to Foo~3!
        // Mixed children: SharedKid stays on source Foo, MountKid + GrandKid shift to Foo~3/...
        const reversedOrder = `format: tprefab

.:
  name: PrefabA

InstB:
  id: f_inst_b
  instance: db://assets/B.tprefab#${UUID_B}

+InstB/Foo:
  position: [3, 4, 5]

InstB/Foo/MountKid:
  position: [1, 1, 1]

InstB/Foo/MountKid/GrandKid:
  position: [2, 2, 2]

InstB/Foo:
  id: f_b_foo
  Label:
    id: f_b_lbl
    string: "overrideB"

InstB/Foo/SharedKid:
  id: f_b_shared_kid
  active: false
`;
        const dec = tsceneToSceneJson(reversedOrder, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(dec.ok).toBe(true);
        if (!dec.ok) return;
        expect(dec.diagnostics.some(d => d.code === DiagnosticCode.DUPLICATE_KEY)).toBe(false);
        expect(dec.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE && d.message.includes('+InstB/Foo~3'))).toBe(true);
        const reencoded = sceneJsonToTscene(dec.objects, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(reencoded.text).toContain('+InstB/Foo~3:');
        expect(reencoded.text).toContain('InstB/Foo~3/MountKid:');
        expect(reencoded.text).toContain('InstB/Foo~3/MountKid/GrandKid:');
        expect(reencoded.text).toContain('InstB/Foo/SharedKid:');

        // (b) Semantic-tagged twin +InstB/Foo~hero falls back to MOUNT_CONFLICT without clobbering override InstB/Foo~hero
        const taggedTwin = `format: tscene

.:
  name: Main

InstB:
  instance: db://assets/B.tprefab#${UUID_B}

InstB/Foo~hero:
  id: f_b_foo_hero
  active: false

+InstB/Foo~hero:
  position: [7, 8, 9]
`;
        const decTagStrict = decodeScene(taggedTwin, store);
        expect(decTagStrict.ok).toBe(false);
        expect(decTagStrict.diagnostics.some(d => d.code === DiagnosticCode.MOUNT_CONFLICT && d.severity === 'error')).toBe(true);
        const decTagTol = decodeScene(taggedTwin, store, { tolerantOverrides: true });
        expect(decTagTol.ok).toBe(true);
        if (decTagTol.ok) {
            expect(decTagTol.diagnostics.some(d => d.code === DiagnosticCode.MOUNT_CONFLICT && d.severity === 'warning')).toBe(true);
            const inst = decTagTol.objects.find((o: any) => o?.__type__ === 'cc.PrefabInstance') as any;
            expect(inst.propertyOverrides.some((ref: any) => (decTagTol.objects[ref.__id__] as any)?.value === false)).toBe(true);
        }

        // (c) Non-prefab Plain + +Plain is hard DUPLICATE_KEY error
        const nonPrefabTwin = `format: tscene

.:
  name: Main

Plain:
  position: [1, 0, 0]

+Plain:
  position: [2, 0, 0]
`;
        const decNonPrefab = decodeScene(nonPrefabTwin, store);
        expect(decNonPrefab.ok).toBe(false);
        expect(decNonPrefab.diagnostics.some(d => d.code === DiagnosticCode.DUPLICATE_KEY && d.severity === 'error')).toBe(true);

        // (d) JSON-originated twin mounted node encodes to ~3 and round-trips losslessly
        const redec = tsceneToSceneJson(reencoded.text, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(redec.ok).toBe(true);
        if (redec.ok) {
            expect(semanticDifferences(dec.objects, redec.objects, { prefabLoader: loader })).toEqual([]);
            const reencoded2 = sceneJsonToTscene(redec.objects, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
            expect(reencoded2.text).toBe(reencoded.text);
        }
    });

    test('Edge cases 1.2 & 1.3: mutual A<->B swap (no conflicting fix), move + collider swap single-pass idempotent --fix, and component $ref downgrade', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-swap-edge-'));
        tempDirs.push(projectPath);
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');

        // Mutual swap: A now holds f_b, B now holds f_a
        const swappedPrefab = compilePrefab(`format: tprefab

.:
  name: SwapB

A:
  id: f_b
  Label:
    id: f_lbl_b
    string: "originallyB"

B:
  id: f_a
  Label:
    id: f_lbl_a
    string: "originallyA"
`, UUID_B, 'SwapB');
        const store = { [UUID_B]: swappedPrefab };
        const swapScene = `format: tscene

.:
  name: Main

Holder:
  Button:
    target: {$ref: {node: InstB/A, component: Label, id: f_lbl_a}}

InstB:
  instance: db://assets/B.tprefab#${UUID_B}

InstB/A:
  id: f_a
  Label:
    id: f_lbl_a
    string: "overrideA"

InstB/B:
  id: f_b
  Label:
    id: f_lbl_b
    string: "overrideB"
`;
        const decSwap = decodeScene(swapScene, store);
        expect(decSwap.ok).toBe(true);
        if (!decSwap.ok) return;
        expect(decSwap.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT)).toBe(false);
        const swapStale = decSwap.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE);
        expect(swapStale.length).toBeGreaterThanOrEqual(3); // A, B, and component $ref
        // Both A and B node override target addresses are occupied -> neither emits a conflicting block-rename fix.
        const nodeBlockStale = swapStale.filter(d => d.message.includes('f_a') || d.message.includes('f_b'));
        const refStale = swapStale.filter(d => d.message.includes('f_lbl_a') || d.message.includes('$ref'));
        expect(nodeBlockStale).toHaveLength(2);
        expect(refStale).toHaveLength(1);
        expect(refStale[0].candidates).toEqual(expect.arrayContaining([expect.stringContaining('InstB/B')]));
        expect(swapStale.every(d => d.fix === undefined)).toBe(true);

        // Move + component swap idempotency via applyTsceneFixes
        const prefabMoveSwapFile = join(projectPath, 'assets/B.tprefab');
        writeFileSync(prefabMoveSwapFile, `format: tprefab

.:
  name: B

Top:
  id: f_top

Top/MovedLeaf:
  id: f_leaf
  BoxCollider:
    id: f_box_b
    size: [2, 2, 2]
  BoxCollider~2:
    id: f_box_a
    size: [1, 1, 1]

Leaf:
  id: f_impostor
  BoxCollider:
    id: f_imp_box
    size: [9, 9, 9]
`, 'utf8');
        writeFileSync(`${prefabMoveSwapFile}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: UUID_B, userData: { alias: 'prefab_b' } }), 'utf8');

        const sceneFile = join(projectPath, 'assets/Main.tscene');
        const sceneMoveSwap = `format: tscene

.:
  name: Main

InstB:
  instance: asset://prefab_b

InstB/Leaf:
  id: f_leaf
  BoxCollider:
    id: f_box_a
    size: [10, 10, 10]
  BoxCollider~2:
    id: f_box_b
    size: [20, 20, 20]

InstB/DeadBlock:
  active: false
`;
        writeFileSync(sceneFile, sceneMoveSwap, 'utf8');
        writeFileSync(`${sceneFile}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: UUID_SCENE, userData: { alias: 'scene_main' } }), 'utf8');

        const assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        const project = openTsceneProject({ projectPath, enginePath: ENGINE_PATH, assets });
        const pass1 = applyTsceneFixes(sceneFile, sceneMoveSwap, 'assets/Main.tscene', assets, project);
        expect(pass1.fixedText).toContain('InstB/Top/MovedLeaf:');
        expect(pass1.fixedText).toContain('InstB/DeadBlock:'); // dead block preserved
        const pass2 = applyTsceneFixes(sceneFile, pass1.fixedText, 'assets/Main.tscene', assets, project);
        expect(pass2.fixedText).toBe(pass1.fixedText);
        expect(pass2.fixes).toEqual([]);
    });

    test('Edge cases 1.4: mounted instance & component inherited fileId collision tiering, nested scope isolation, and inherited + self-duplicate error', () => {
        const prefabInner = compilePrefab(`format: tprefab

.:
  name: Inner

DeepNode:
  id: f_inner_only
`, UUID_C, 'Inner');

        const prefabOuter = compilePrefab(`format: tprefab

.:
  name: Outer

Leaf:
  id: f_outer_leaf
  Label:
    id: f_outer_lbl
    string: "outer"

InstInner:
  id: f_inst_inner
  instance: db://assets/Gem.tprefab#${UUID_C}
`, UUID_B, 'Outer', { [UUID_C]: prefabInner });

        const store = { [UUID_B]: prefabOuter, [UUID_C]: prefabInner };
        const loader = makeLoader(store);

        // (a) Mounted nested instance explicit id colliding with inherited f_outer_leaf: error in strict, warning in tolerant
        const instCollision = `format: tprefab

.:
  name: PrefabA

InstB:
  id: f_inst_b
  instance: db://assets/B.tprefab#${UUID_B}

+InstB/MountedInst:
  id: f_outer_leaf
  instance: db://assets/Gem.tprefab#${UUID_C}
`;
        expect(tsceneToSceneJson(instCollision, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader }).ok).toBe(false);
        const instTol = tsceneToSceneJson(instCollision, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader, tolerantOverrides: true });
        expect(instTol.ok).toBe(true);
        if (instTol.ok) {
            expect(instTol.diagnostics.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE && d.severity === 'warning')).toBe(true);
        }

        // (b) Mounted component explicit id colliding with inherited f_outer_lbl: error in strict, warning in tolerant
        const compCollision = `format: tprefab

.:
  name: PrefabA

InstB:
  id: f_inst_b
  instance: db://assets/B.tprefab#${UUID_B}

InstB/Leaf:
  id: f_outer_leaf
  +Sprite:
    id: f_outer_lbl
`;
        expect(tsceneToSceneJson(compCollision, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader }).ok).toBe(false);
        const compTol = tsceneToSceneJson(compCollision, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader, tolerantOverrides: true });
        expect(compTol.ok).toBe(true);
        if (compTol.ok) {
            expect(compTol.diagnostics.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE && d.severity === 'warning')).toBe(true);
        }

        // (c) Different nested scope isolation: mounted node under Outer root using f_inner_only (which lives in Inner scope) does NOT collide!
        const diffScope = `format: tprefab

.:
  name: PrefabA

InstB:
  id: f_inst_b
  instance: db://assets/B.tprefab#${UUID_B}

+InstB/Added:
  id: f_inner_only
`;
        const decDiffScope = tsceneToSceneJson(diffScope, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader });
        expect(decDiffScope.ok).toBe(true);
        expect(decDiffScope.diagnostics.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE)).toBe(false);

        // (d) Inherited collision + third intra-file duplicate STILL fails as error even in tolerant mode
        const inheritedPlusSelfDup = `format: tprefab

.:
  name: PrefabA

InstB:
  id: f_inst_b
  instance: db://assets/B.tprefab#${UUID_B}

+InstB/Added1:
  id: f_outer_leaf

OtherNode:
  id: f_outer_leaf
`;
        const decSelf = tsceneToSceneJson(inheritedPlusSelfDup, { kind: 'prefab', sceneUuid: UUID_A, prefabLoader: loader, tolerantOverrides: true });
        expect(decSelf.ok).toBe(false);
        expect(decSelf.diagnostics.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE && d.severity === 'error')).toBe(true);
    });

    test('Edge cases Item 6: config precedence, nested v2 project.json, corrupt JSON fallback, and scoped cache clear', () => {
        const proj1 = mkdtempSync(join(tmpdir(), 'cocos-fmt-p1-'));
        const proj2 = mkdtempSync(join(tmpdir(), 'cocos-fmt-p2-'));
        tempDirs.push(proj1, proj2);
        mkdirSync(join(proj1, 'settings/v2/packages'), { recursive: true });
        mkdirSync(join(proj2, 'settings'), { recursive: true });

        // Nested project.sceneFormat in v2 project.json works when cocos.config.json is absent
        writeFileSync(join(proj1, 'settings/v2/packages/project.json'), JSON.stringify({ project: { sceneFormat: 'text' } }), 'utf8');
        expect(resolveProjectFormatMode(proj1)).toBe('text');

        // cocos.config.json takes precedence over v2 project.json
        writeFileSync(join(proj1, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'json' }), 'utf8');
        expect(resolveProjectFormatMode(proj1)).toBe('json');

        // Corrupt JSON in cocos.config.json falls through cleanly to v2 project.json
        writeFileSync(join(proj1, 'settings/cocos.config.json'), '{not-valid-json', 'utf8');
        expect(resolveProjectFormatMode(proj1)).toBe('text');

        // Scoped cache clear only evicts target project
        writeFileSync(join(proj2, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }), 'utf8');
        expect(resolveProjectFormatMode(proj2)).toBe('text');
        clearProjectFormatModeCache(proj1);
        const readSpy = jest.spyOn(fs, 'readFileSync');
        try {
            expect(resolveProjectFormatMode(proj2)).toBe('text');
            expect(readSpy).not.toHaveBeenCalled();
            expect(resolveProjectFormatMode(proj1)).toBe('text');
            expect(readSpy).toHaveBeenCalled();
        } finally {
            readSpy.mockRestore();
        }
    });
});
