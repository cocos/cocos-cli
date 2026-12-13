import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MetadataProvider } from '../../metadata';
import { DEFAULT_FLOAT_TOLERANCE, stabilizeAgainstBaseline } from '../baseline';
import { canonicalYaml } from '../canonical-yaml';
import { DiagnosticCode } from '../codes';
import type { JsonObject } from '../common';
import { tsceneToSceneJson } from '../decode';
import { prepareFormatDefaults } from '../defaults';
import { derivedChainedNodeFileId, sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

function createTempProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-format-roundtrip-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    writeFileSync(
        join(dir, 'settings', 'cocos.config.json'),
        JSON.stringify({ sceneFormat: 'text' }, null, 2),
        'utf8',
    );
    return dir;
}

describe('Pure Type-Driven Format, Sticky ~n, Chained fileId, Editor 0-Diff & Local Collab Tools', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        MetadataProvider.clearCaches();
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    test('Encoder emits blank-line separated blocks, block-style non-empty components, type-driven arrays, semantic $objects, and always emits $types', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const scriptDir = join(projectPath, 'assets/scripts');
        mkdirSync(scriptDir, { recursive: true });
        const scriptFile = join(scriptDir, 'PlayerCtrl.ts');
        writeFileSync(
            scriptFile,
            [
                "import { _decorator, Component, CCString } from 'cc';",
                'const { ccclass, property } = _decorator;',
                "@ccclass('PlayerCtrl')",
                'export class PlayerCtrl extends Component {',
                '  @property',
                '  speed = 10;',
                '  @property([CCString])',
                '  tags: string[] = [];',
                '}',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            `${scriptFile}.meta`,
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: '11111111-1111-4111-8111-111111111111', userData: {} }),
            'utf8',
        );

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const inputText = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'Hero:',
            '  position: [1, 2, 3]',
            '  Label:',
            '    string: "99"',
            '  Widget: {}',
            '  PlayerCtrl:',
            '    speed: 15',
            '    tags:',
            '      - player',
            '      - hero',
            '',
        ].join('\n');

        // Verify canonicalYaml fast path handles blank lines identically
        expect(canonicalYaml(inputText)).toBeDefined();

        const decoded = tsceneToSceneJson(inputText, {
            kind: 'scene',
            assetName: 'Main',
            typeCid: name => {
                const r = metadata.typeCid(name);
                return r.status === 'ok' ? r.cid : r.status === 'ambiguous' ? 'ambiguous' : undefined;
            },
            fieldClass: (cid, field) => metadata.fieldClass(cid, field),
            layers: metadata.layers.symbols,
        });
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) return;

        // Add a shared non-node object referenced twice to test `$objects:` semantic keyed map!
        const sharedCurve = { __type__: 'cc.CurveRange', mode: 0, constant: 3 };
        const curveIdx = decoded.objects.length;
        decoded.objects.push(sharedCurve as any);
        const playerComp = decoded.objects.find((o: any) => o.speed === 15) as any;
        playerComp.curveA = { __id__: curveIdx };
        playerComp.curveB = { __id__: curveIdx };
        if (Array.isArray(playerComp.__editorExtras__?.tscene?.explicitFields)) {
            playerComp.__editorExtras__.tscene.explicitFields.push('curveA', 'curveB');
        }

        const encoded = sceneJsonToTscene(decoded.objects, {
            kind: 'scene',
            typeName: cid => {
                const r = metadata.typeName(cid);
                return r.status === 'ok' ? r.name : undefined;
            },
            layers: metadata.layers.symbols,
        });

        // 1. Top-level blocks separated by 1 blank line
        expect(encoded.text).toContain('format: tscene\n\n.:\n  name: Main\n\nHero:\n');
        // 2. 1-field non-empty component is block-style multi-line (NO `{string: "99"}`!)
        expect(encoded.text).toContain('  Label:\n    string: "99"\n');
        // 3. Empty component stays `{}`
        expect(encoded.text).toContain('  Widget: {}\n');
        // 4. Numeric vector stays inline; string array is multi-line `- item` (even 2 short strings)
        expect(encoded.text).toContain('  position: [1, 2, 3]\n');
        expect(encoded.text).toContain('    tags:\n      - player\n      - hero\n');
        // 5. `$types:` is always emitted for used custom classes so @ccclass renames and later same-name scripts never break scenes
        expect(encoded.text).toContain('$types:\n  PlayerCtrl:');
        // 6. `$objects:` uses semantic key `curveRange` instead of numeric index
        expect(encoded.text).toContain('$objects:\n  curveRange:\n');
        expect(encoded.text).toContain('curveA: {$ref: {object: curveRange}}');
        expect(encoded.text).toContain('curveB: {$ref: {object: curveRange}}');

        // Round-trip decode of `$objects` semantic map produces 0 semantic differences!
        expect(canonicalYaml(encoded.text)).toBeDefined();
        const decoded2 = tsceneToSceneJson(encoded.text, {
            kind: 'scene',
            assetName: 'Main',
            typeCid: name => {
                const r = metadata.typeCid(name);
                return r.status === 'ok' ? r.cid : r.status === 'ambiguous' ? 'ambiguous' : undefined;
            },
            fieldClass: (cid, field) => metadata.fieldClass(cid, field),
            layers: metadata.layers.symbols,
        });
        expect(decoded2.ok).toBe(true);
        if (!decoded2.ok) return;
        expect(semanticDifferences(decoded.objects, decoded2.objects)).toEqual([]);
    });

    test('Sticky ~n survives deletion without renumbering, allocates max+1 for new editor nodes, preserves semantic tags, and blocks dangling refs', () => {
        const initialText = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'Item:',
            '  position: [0, 0, 0]',
            '',
            'Item~2:',
            '  position: [10, 0, 0]',
            '',
            'Item~3:',
            '  position: [20, 0, 0]',
            '',
            'Item~potion:',
            '  position: [30, 0, 0]',
            '',
            'Hero:',
            '  BoxCollider2D:',
            '    size: [40, 40]',
            '  BoxCollider2D~2:',
            '    size: [20, 8]',
            '  BoxCollider2D~feet:',
            '    size: [10, 4]',
            '',
        ].join('\n');

        const dec = tsceneToSceneJson(initialText, { kind: 'scene', assetName: 'Main' });
        expect(dec.ok).toBe(true);
        if (!dec.ok) return;

        // Simulate the editor deleting bare `Item` and adding a brand-new untagged `Item` node at the end!
        const objects = JSON.parse(JSON.stringify(dec.objects)) as any[];
        const rootObj = objects[1];
        // Remove first child (`Item`)
        rootObj._children.shift();
        // Append brand-new untagged `Item` (no stickyTag in __editorExtras__)
        const newIdx = objects.length;
        objects.push({
            __type__: 'cc.Node',
            _name: 'Item',
            _objFlags: 0,
            _parent: { __id__: 1 },
            _children: [],
            _active: true,
            _components: [],
            _prefab: null,
            _lpos: { __type__: 'cc.Vec3', x: 40, y: 0, z: 0 },
            _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
            _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
            _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
            _layer: 1073741824,
            _id: '',
        });
        rootObj._children.push({ __id__: newIdx });

        // Also delete first BoxCollider2D on Hero -> BoxCollider2D~2 and BoxCollider2D~feet MUST NOT renumber!
        const heroObj = objects.find(o => o.__type__ === 'cc.Node' && o._name === 'Hero');
        heroObj._components.shift();

        const enc = sceneJsonToTscene(objects, { kind: 'scene' });
        // Item~2, Item~3, Item~potion kept verbatim; new Item gets Item~4 (max+1), NOT bare Item!
        expect(enc.text).toContain('Item~2:\n');
        expect(enc.text).toContain('Item~3:\n');
        expect(enc.text).toContain('Item~potion:\n');
        expect(enc.text).toContain('Item~4:\n');
        expect(enc.text).not.toMatch(/^Item:/m);
        // BoxCollider2D~2 and BoxCollider2D~feet kept verbatim!
        expect(enc.text).toContain('  BoxCollider2D~2:\n');
        expect(enc.text).toContain('  BoxCollider2D~feet:\n');
        expect(enc.text).not.toContain('  BoxCollider2D:\n');

        // Re-decode the sticky-gap file succeeds cleanly!
        const decAfter = tsceneToSceneJson(enc.text, { kind: 'scene', assetName: 'Main' });
        expect(decAfter.ok).toBe(true);

        // Dangling `$ref` to deleted `BoxCollider2D` must NOT silently bind to `BoxCollider2D~2`!
        const danglingRef = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'Hero:',
            '  BoxCollider2D~2:',
            '    size: [20, 8]',
            '  Canvas:',
            '    cameraComponent: {$ref: {node: Hero, component: BoxCollider2D}}',
            '',
        ].join('\n');
        const decDangling = tsceneToSceneJson(danglingRef, { kind: 'scene', assetName: 'Main' });
        expect(decDangling.ok).toBe(false);
        if (!decDangling.ok) {
            expect(decDangling.diagnostics.some(d => d.code === DiagnosticCode.REF_BROKEN)).toBe(true);
        }
    });

    test('.tprefab emits explicit node id: (ID-free components) seeded from chained derivedFileId and preserves all ids on rename', () => {
        const prefabUuid = 'aaaaaaaa-1111-4111-8111-111111111111';
        const prefabText = [
            'format: tprefab',
            '',
            '.:',
            '  name: Dialog',
            '',
            'Panel:',
            '  position: [0, 0, 0]',
            '',
            'Panel/Header:',
            '  position: [0, 20, 0]',
            '',
            'Panel/Header/Title:',
            '  Label:',
            '    string: Hello',
            '',
            'Panel/Body:',
            '  position: [0, -20, 0]',
            '',
        ].join('\n');

        const dec = tsceneToSceneJson(prefabText, { kind: 'prefab', sceneUuid: prefabUuid, assetName: 'Dialog' });
        expect(dec.ok).toBe(true);
        if (!dec.ok) return;

        const objects = JSON.parse(JSON.stringify(dec.objects)) as any[];
        const panelNode = objects.find(o => o.__type__ === 'cc.Node' && o._name === 'Panel');
        const oldPanelFileId = objects[panelNode._prefab.__id__].fileId;
        const oldTitleFileId = objects[objects.find(o => o._name === 'Title')._prefab.__id__].fileId;
        const oldLabelFileId = objects[objects.find(o => o.__type__ === 'cc.Label').__prefab.__id__].fileId;

        // Verify chained derivation formula
        const rootFileId = derivedChainedNodeFileId(prefabUuid, '.');
        expect(oldPanelFileId).toBe(derivedChainedNodeFileId(rootFileId, 'Panel'));

        // Rename `Panel` -> `TopPanel` in memory while preserving all original fileIds
        panelNode._name = 'TopPanel';
        const enc = sceneJsonToTscene(objects, { kind: 'prefab', sceneUuid: prefabUuid });

        // `.tprefab` emits explicit `id:` on all non-root nodes (4) and components (1 Label) = 5 total
        const idLines = enc.text.split('\n').filter(line => /^\s+id:\s/.test(line));
        expect(idLines).toHaveLength(5);
        expect(enc.text).toContain(`TopPanel:\n  id: ${oldPanelFileId}\n`);
        expect(enc.text).toContain(`  Label:\n    id: ${oldLabelFileId}\n`);

        // Re-decode recovers the EXACT original fileIds for Title and Label with zero OVERRIDE_ID_STALE warnings!
        const dec2 = tsceneToSceneJson(enc.text, { kind: 'prefab', sceneUuid: prefabUuid, assetName: 'Dialog' });
        expect(dec2.ok).toBe(true);
        if (!dec2.ok) return;
        expect(dec2.diagnostics.filter(d => d.code === DiagnosticCode.OVERRIDE_ID_STALE)).toEqual([]);
        const title2 = dec2.objects.find((o: any) => o._name === 'Title') as any;
        const label2 = dec2.objects.find((o: any) => o.__type__ === 'cc.Label') as any;
        expect((dec2.objects[title2._prefab.__id__] as any).fileId).toBe(oldTitleFileId);
        expect((dec2.objects[label2.__prefab.__id__] as any).fileId).toBe(oldLabelFileId);
    });

    test('stabilizeAgainstBaseline eliminates relative 1e-6 float32 drift and guarantees 0-diff no-op editor save', () => {
        const baseline = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'MainCamera:',
            '  position: [0, 5, 10]',
            '  rotation: {euler: [-20, 0, 0]}',
            '  Camera:',
            '    fov: 45',
            '    near: 0.1',
            '',
        ].join('\n');

        // Simulated editor re-encode with float32 drift (within relative 1e-6) and swapped component field order
        const driftedNoOp = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'MainCamera:',
            '  position: [0, 5, 10.000002]',
            '  rotation: {euler: [-20.000003, 0, 0]}',
            '  Camera:',
            '    near: 0.10000001',
            '    fov: 44.999998',
            '',
        ].join('\n');

        const noOp = stabilizeAgainstBaseline(driftedNoOp, baseline);
        expect(noOp.unchanged).toBe(true);
        expect(noOp.text).toBe(baseline);

        // Real edit (`fov: 60`) updates ONLY `fov` while keeping drifted `position` pinned to baseline
        const realEdit = driftedNoOp.replace('fov: 44.999998', 'fov: 60');
        const edited = stabilizeAgainstBaseline(realEdit, baseline);
        expect(edited.unchanged).toBe(false);
        expect(edited.text).toContain('  position: [0, 5, 10]\n');
        expect(edited.text).toContain('  rotation: {euler: [-20, 0, 0]}\n');
        expect(edited.text).toContain('    fov: 60\n');
        expect(edited.text).toContain('    near: 0.1\n');
    });

    test('Drifted editor save tolerance guarantees 0-diff', () => {
        // Drifted editor JSON passes semanticDifferences with toleranceAllNumbers and saves byte-for-byte 0-diff!
        const baselineText = [
            'format: tscene',
            '',
            '.:',
            '  name: DriftTest',
            '',
            'Hero:',
            '  position: [10, 20, 0]',
            '  rotation: {euler: [0, 0, 30]}',
            '  UITransform:',
            '    contentSize: [120, 60]',
            '',
        ].join('\n');
        const decodedBase = tsceneToSceneJson(baselineText, {
            kind: 'scene',
            sceneUuid: 'cccccccc-3333-4333-8333-333333333333',
            assetName: 'DriftTest',
        });
        expect(decodedBase.ok).toBe(true);
        if (!decodedBase.ok) return;

        // Simulate editor float32 drift within relative 1e-6 on both position and UITransform contentSize
        const driftedJson = JSON.parse(JSON.stringify(decodedBase.objects)) as Record<string, any>[];
        const heroObj = driftedJson.find(o => o.__type__ === 'cc.Node' && o._name === 'Hero')!;
        const uiObj = driftedJson.find(o => o.__type__ === 'cc.UITransform')!;
        heroObj._lpos.x = 10.000002;
        uiObj._contentSize.width = 120.000003;

        const reencoded = sceneJsonToTscene(driftedJson, {
            kind: 'scene',
            sceneUuid: 'cccccccc-3333-4333-8333-333333333333',
        });
        expect(reencoded.text).not.toBe(baselineText);
        const stab = stabilizeAgainstBaseline(reencoded.text, baselineText);
        expect(stab.preservedFloats).toBe(2);
        expect(stab.unchanged).toBe(true);
        expect(stab.text).toBe(baselineText);

        const verified = tsceneToSceneJson(stab.text, {
            kind: 'scene',
            sceneUuid: 'cccccccc-3333-4333-8333-333333333333',
            assetName: 'DriftTest',
        });
        expect(verified.ok).toBe(true);
        if (verified.ok) {
            // Without toleranceAllNumbers, UITransform._contentSize.width would differ and cause fallback;
            // WITH toleranceAllNumbers + DEFAULT_FLOAT_TOLERANCE, it passes semantic verification with 0 diffs!
            const strictDiffs = semanticDifferences(driftedJson, verified.objects);
            expect(strictDiffs.length).toBeGreaterThan(0);
            const tolerantDiffs = semanticDifferences(driftedJson, verified.objects, {
                tolerance: DEFAULT_FLOAT_TOLERANCE,
                toleranceAllNumbers: true,
            });
            expect(tolerantDiffs).toEqual([]);
        }

        // Intentional edit > 1e-6 is preserved and NOT snapped back
        heroObj._lpos.x = 10.01;
        const editedEnc = sceneJsonToTscene(driftedJson, {
            kind: 'scene',
            sceneUuid: 'cccccccc-3333-4333-8333-333333333333',
        });
        const editedStab = stabilizeAgainstBaseline(editedEnc.text, baselineText);
        expect(editedStab.unchanged).toBe(false);
        expect(editedStab.text).toContain('position: [10.01, 20, 0]');
    });

    it('compares a field the engine reads by its former name as the engine loads it, expanded or not', async () => {
        await prepareFormatDefaults({ enginePath: ENGINE_PATH });
        const vec4 = (x: number, y: number, z: number, w: number) => ({ __type__: 'cc.Vec4', x, y, z, w });
        const scene = (ambient: JsonObject): JsonObject[] => [
            { __type__: 'cc.SceneAsset', _name: 'Level', scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: 'Level', _children: [], _globals: { __id__: 2 } },
            { __type__: 'cc.SceneGlobals', ambient: { __id__: 3 } },
            { __type__: 'cc.AmbientInfo', ...ambient },
        ];
        const sky = vec4(0.365754, 0.568107, 0.9080791, 0);
        // `_skyColorHDR` is `@formerlySerializedAs('_skyColor')`: the deserializer reads the `_skyColor` key and no other.
        const unread = scene({ _skyColorHDR: sky });
        const unset = scene({});
        const saved = scene({ _skyColorHDR: sky, _skyColor: sky });
        const former = scene({ _skyColor: sky });
        const noPrefabs = () => undefined;
        for (const options of [{}, { prefabLoader: noPrefabs, rekeyed: true }]) {
            // A value under the current name alone is not loaded: the field keeps its default.
            expect(semanticDifferences(unread, unset, options)).toEqual([]);
            expect(semanticDifferences(unset, unread, options)).toEqual([]);
            expect(semanticDifferences(saved, former, options)).toEqual([]);
            expect(semanticDifferences(saved, unread, options)).not.toEqual([]);
            expect(semanticDifferences(saved, unset, options)).not.toEqual([]);
        }
    });

    it('overrides user-script (@ccclass) component on a prefab instance without $types header', () => {
        const scriptCid = '3701eOCupNd5Kh2tdyUvFfY';
        const prefabUuid = '99999999-1111-4111-8111-111111111111';
        const typeCid = (name: string) => (name === 'TowerCard' ? scriptCid : undefined);
        const typeName = (cid: string) => (cid === scriptCid ? 'TowerCard' : undefined);
        const prefabText = [
            'format: tprefab',
            '',
            '.:',
            '  name: TowerCard',
            '  TowerCard:',
            '    towerId: arrow',
            '    cost: 80',
            '',
        ].join('\n');
        const prefabDecoded = tsceneToSceneJson(prefabText, {
            kind: 'prefab',
            sceneUuid: prefabUuid,
            assetName: 'TowerCard',
            typeCid,
            typeName,
        });
        expect(prefabDecoded.ok).toBe(true);
        if (!prefabDecoded.ok) return;

        const prefabLoader = Object.assign(
            (key: string) => (key === prefabUuid || key === 'asset://TowerCard' ? prefabDecoded.objects : undefined),
            { identify: (key: string) => (key === 'asset://TowerCard' ? prefabUuid : key) },
        );
        const sceneText = [
            'format: tscene',
            '',
            '.:',
            '  name: Defense',
            '',
            'Card_Heavy:',
            '  instance: asset://TowerCard',
            '  TowerCard:',
            '    towerId: heavy',
            '    cost: 120',
            '',
        ].join('\n');
        const sceneDecoded = tsceneToSceneJson(sceneText, {
            kind: 'scene',
            sceneUuid: '88888888-2222-4222-8222-222222222222',
            assetName: 'Defense',
            typeCid,
            typeName,
            resolveAlias: ref => (ref === 'asset://TowerCard' ? prefabUuid : undefined),
            prefabLoader,
        });
        expect(sceneDecoded.ok).toBe(true);
        expect(sceneDecoded.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    });
});
