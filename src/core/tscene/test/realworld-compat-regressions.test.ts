import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as assetDbManagerModule from '@cocos/asset-db/dist/libs/manager';
import assetConfig from '../../assets/asset-config';
import {
    compileTsceneSource,
    CONSUMED_FACTS_KEY,
    invalidateCompiledPrefabCache,
    invalidateLiveMetadata,
    isTsceneAssetStale,
} from '../../assets/asset-handler/assets/scene/tscene';
import { dropLiveAliasIndex, invalidateMetaAliasCache } from '../../assets/asset-handler/utils/resolve-asset-references';
import { MetadataProvider } from '../../metadata';
import { DiagnosticCode } from '../codes';
import { JsonObject } from '../common';
import { tsceneToSceneJson } from '../decode';
import { openTsceneProject } from '../document-loader';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { deref, normalizeDeserializedAliases, PrefabExpander, PrefabLoader, toLive } from '../prefab-tree';
import { validate } from '../validation';
import { decode as decodeCanonicalValue, resolveFieldType } from '../values';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');
const UUID_PREFAB = '11111111-1111-4111-8111-111111111111';
const UUID_MODEL = '6c6e8b79-828d-4a90-9d1e-26d92e9db900';
const UUID_GLTF_SCENE = `${UUID_MODEL}@d1932`;
const UUID_SCENE = '22222222-2222-4222-8222-222222222222';
const UUID_SCENE_2 = '33333333-3333-4333-8333-333333333333';
const UUID_CHILD_PREFAB = '44444444-4444-4444-8444-444444444444';

function makePrefabLoader(map: Record<string, JsonObject[]>) {
    const loader = (key: string) => map[key];
    loader.identify = (key: string) => (map[key] ? key : undefined);
    return loader;
}

function expandLive(doc: JsonObject[], loader: PrefabLoader) {
    const live = toLive(doc);
    const head = live[0];
    const root = deref(head.scene) ?? deref(head.data)!;
    normalizeDeserializedAliases(head);
    const expander = new PrefabExpander(loader);
    expander.expandDocument(root);
    return root;
}

describe('Real-world Cocos 4.0 test-cases compatibility regressions', () => {
    test('keeps @formerlySerializedAs override (startSize) inert while preserving runtime startSizeX, name/_name order, and rotation/_lrot order', () => {
        const prefabJson: JsonObject[] = [
            { __type__: 'cc.Prefab', _name: 'role01', _objFlags: 0, _native: '', data: { __id__: 1 } },
            {
                __type__: 'cc.Node',
                _name: 'role01',
                _objFlags: 0,
                _parent: null,
                _children: [],
                _active: true,
                _components: [{ __id__: 2 }],
                _prefab: { __id__: 3 },
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
            },
            {
                __type__: 'cc.ParticleSystem',
                _name: '',
                _objFlags: 0,
                node: { __id__: 1 },
                _enabled: true,
                __prefab: { __id__: 4 },
                startSizeX: { __type__: 'cc.CurveRange', mode: 0, constant: 1, multiplier: 1 },
                startSize: { __type__: 'cc.CurveRange', mode: 0, constant: 1, multiplier: 1 },
            },
            { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'root_fid_1' },
            { __type__: 'cc.CompPrefabInfo', fileId: 'ps_fid_1' },
        ];

        const qA = { __type__: 'cc.Quat', x: 0, y: 0.7071068, z: 0, w: 0.7071068 };
        const qB = { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 };
        const sceneJson: JsonObject[] = [
            { __type__: 'cc.SceneAsset', _name: 'Main', _objFlags: 0, _native: '', scene: { __id__: 1 } },
            {
                __type__: 'cc.Scene',
                _name: 'Main',
                _objFlags: 0,
                _parent: null,
                _children: [{ __id__: 2 }],
                _active: true,
                _components: [],
                _prefab: { __id__: 15 },
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
                autoReleaseAssets: false,
                _globals: { __id__: 16 },
            },
            { __type__: 'cc.Node', _objFlags: 0, _parent: { __id__: 1 }, _prefab: { __id__: 3 } },
            { __type__: 'cc.PrefabInfo', root: { __id__: 2 }, asset: { __uuid__: UUID_PREFAB }, fileId: 'root_fid_1', instance: { __id__: 4 } },
            {
                __type__: 'cc.PrefabInstance',
                fileId: 'inst_fid_1',
                prefabRootNode: null,
                mountedChildren: [],
                mountedComponents: [],
                propertyOverrides: [
                    { __id__: 5 }, // name -> role01
                    { __id__: 6 }, // _name -> role02
                    { __id__: 7 }, // name -> role03 (must win over _name=role02!)
                    { __id__: 8 }, // rotation -> qA
                    { __id__: 9 }, // _lrot -> qB (must win over rotation=qA, no stray $fields.rotation!)
                    { __id__: 10 }, // _euler -> [0, 0, 0]
                    { __id__: 11 }, // startSizeX -> 2 (active runtime curve)
                    { __id__: 12 }, // startSize -> 5 (inert @formerlySerializedAs legacy override)
                ],
                removedComponents: [],
            },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 13 }, propertyPath: ['name'], value: 'role01' },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 13 }, propertyPath: ['_name'], value: 'role02' },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 13 }, propertyPath: ['name'], value: 'role03' },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 13 }, propertyPath: ['rotation'], value: qA },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 13 }, propertyPath: ['_lrot'], value: qB },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 13 }, propertyPath: ['_euler'], value: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 } },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 14 }, propertyPath: ['startSizeX'], value: { __id__: 17 } },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 14 }, propertyPath: ['startSize'], value: { __id__: 18 } },
            { __type__: 'cc.TargetInfo', localID: ['root_fid_1'] },
            { __type__: 'cc.TargetInfo', localID: ['ps_fid_1'] },
            { __type__: 'cc.PrefabInfo', root: null, asset: null, fileId: '', nestedPrefabInstanceRoots: [{ __id__: 2 }] },
            { __type__: 'cc.SceneGlobals' },
            { __type__: 'cc.CurveRange', mode: 0, constant: 2, multiplier: 1 },
            { __type__: 'cc.CurveRange', mode: 0, constant: 5, multiplier: 1 },
        ];

        const prefabLoader = makePrefabLoader({ [UUID_PREFAB]: prefabJson });
        const enc = sceneJsonToTscene(sceneJson, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader });
        expect(enc.text).toContain('role03:');
        expect(enc.text).not.toContain('name: role02');
        expect(enc.text).not.toMatch(/\$fields:[\s\S]*rotation:/);
        // `startSize` must stay in `$fields` as a literal inert override, never overwriting `startSizeX`.
        expect(enc.text).toContain('startSizeX:');
        expect(enc.text).toContain('$fields:');

        const dec = tsceneToSceneJson(enc.text, { kind: 'scene', sceneUuid: UUID_SCENE, assetName: 'Main', prefabLoader });
        expect(dec.ok).toBe(true);
        if (!dec.ok) return;

        // Independently verify expanded runtime values (not just semanticDifferences).
        const expandedRight = expandLive(dec.objects, prefabLoader);
        const instNode = deref((expandedRight._children as any[])[0])!;
        expect(instNode._name).toBe('role03');
        expect((instNode._lrot as any).y).toBe(0);
        expect((instNode._lrot as any).w).toBe(1);
        const psComp = deref((instNode._components as any[])[0])!;
        expect((deref(psComp.startSizeX) as any)?.constant).toBe(2);

        expect(semanticDifferences(sceneJson, dec.objects, { prefabLoader })).toEqual([]);
    });

    test('preserves sibling vector components on alias-only HingeConstraint (axisA) with nested axis.x override', () => {
        const hingePrefab: JsonObject[] = [
            { __type__: 'cc.Prefab', _name: 'Door', _objFlags: 0, _native: '', data: { __id__: 1 } },
            {
                __type__: 'cc.Node',
                _name: 'Door',
                _objFlags: 0,
                _parent: null,
                _children: [],
                _active: true,
                _components: [{ __id__: 2 }],
                _prefab: { __id__: 3 },
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
            },
            {
                __type__: 'cc.HingeConstraint',
                _name: '',
                _objFlags: 0,
                node: { __id__: 1 },
                _enabled: true,
                __prefab: { __id__: 4 },
                // Saved ONLY under @formerlySerializedAs('axisA') with non-default y=7, z=9
                axisA: { __type__: 'cc.Vec3', x: 0, y: 7, z: 9 },
            },
            { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'door_root_fid' },
            { __type__: 'cc.CompPrefabInfo', fileId: 'hinge_fid' },
        ];

        const sceneJson: JsonObject[] = [
            { __type__: 'cc.SceneAsset', _name: 'HingeScene', _objFlags: 0, _native: '', scene: { __id__: 1 } },
            {
                __type__: 'cc.Scene',
                _name: 'HingeScene',
                _objFlags: 0,
                _parent: null,
                _children: [{ __id__: 2 }],
                _active: true,
                _components: [],
                _prefab: { __id__: 8 },
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
                autoReleaseAssets: false,
                _globals: { __id__: 9 },
            },
            { __type__: 'cc.Node', _objFlags: 0, _parent: { __id__: 1 }, _prefab: { __id__: 3 } },
            { __type__: 'cc.PrefabInfo', root: { __id__: 2 }, asset: { __uuid__: UUID_PREFAB }, fileId: 'door_root_fid', instance: { __id__: 4 } },
            {
                __type__: 'cc.PrefabInstance',
                fileId: 'inst_door_1',
                prefabRootNode: null,
                mountedChildren: [],
                mountedComponents: [],
                propertyOverrides: [{ __id__: 5 }],
                removedComponents: [],
            },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 6 }, propertyPath: ['axis', 'x'], value: 3 },
            { __type__: 'cc.TargetInfo', localID: ['hinge_fid'] },
            { __type__: 'cc.TargetInfo', localID: ['door_root_fid'] },
            { __type__: 'cc.PrefabInfo', root: null, asset: null, fileId: '', nestedPrefabInstanceRoots: [{ __id__: 2 }] },
            { __type__: 'cc.SceneGlobals' },
        ];

        const loader = makePrefabLoader({ [UUID_PREFAB]: hingePrefab });
        const root = expandLive(sceneJson, loader);
        const hinge = deref((deref((root._children as any[])[0])!._components as any[])[0])!;
        expect(hinge._axis).toEqual({ __type__: 'cc.Vec3', x: 3, y: 7, z: 9 });
    });

    test('normalizes aliases, materializes omitted object/array defaults, folds verified root TargetOverrideInfo, and rejects lost decoded references', () => {
        // Legacy 3.x SkinnedMeshRenderer prefab omitting both bakeSettings (object) and _materials (array)
        const legacyPrefab: JsonObject[] = [
            { __type__: 'cc.Prefab', _name: 'Player', _objFlags: 0, _native: '', data: { __id__: 1 } },
            {
                __type__: 'cc.Node',
                _name: 'Player',
                _objFlags: 0,
                _parent: null,
                _children: [],
                _active: true,
                _components: [{ __id__: 2 }],
                _prefab: { __id__: 3 },
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
            },
            {
                __type__: 'cc.SkinnedMeshRenderer',
                _name: '',
                _objFlags: 0,
                node: { __id__: 1 },
                _enabled: true,
                __prefab: { __id__: 4 },
            },
            { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'player_root_fid' },
            { __type__: 'cc.CompPrefabInfo', fileId: 'smr_fid' },
        ];

        const sceneJson: JsonObject[] = [
            { __type__: 'cc.SceneAsset', _name: 'Sponza', _objFlags: 0, _native: '', scene: { __id__: 1 } },
            {
                __type__: 'cc.Scene',
                _name: 'Sponza',
                _objFlags: 0,
                _parent: null,
                _children: [{ __id__: 2 }, { __id__: 13 }],
                _active: true,
                _components: [],
                _prefab: { __id__: 11 },
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
                autoReleaseAssets: false,
                _globals: { __id__: 12 },
            },
            { __type__: 'cc.Node', _objFlags: 0, _parent: { __id__: 1 }, _prefab: { __id__: 3 } },
            { __type__: 'cc.PrefabInfo', root: { __id__: 2 }, asset: { __uuid__: UUID_PREFAB }, fileId: 'player_root_fid', instance: { __id__: 4 } },
            {
                __type__: 'cc.PrefabInstance',
                fileId: 'inst_player_1',
                prefabRootNode: null,
                mountedChildren: [],
                mountedComponents: [],
                propertyOverrides: [{ __id__: 5 }, { __id__: 6 }, { __id__: 15 }, { __id__: 16 }],
                removedComponents: [],
            },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 7 }, propertyPath: ['position'], value: { __type__: 'cc.Vec3', x: 3, y: 4, z: 5 } },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 8 }, propertyPath: ['bakeSettings', '_useLightProbe'], value: true },
            { __type__: 'cc.TargetInfo', localID: ['player_root_fid'] },
            { __type__: 'cc.TargetInfo', localID: ['smr_fid'] },
            {
                __type__: 'cc.TargetOverrideInfo',
                source: { __id__: 2 },
                sourceInfo: { __id__: 8 },
                propertyPath: ['_skinningRoot'],
                target: { __id__: 2 },
                targetInfo: { __id__: 7 },
            },
            {
                __type__: 'cc.TargetOverrideInfo',
                source: { __id__: 14 },
                sourceInfo: null,
                propertyPath: ['_target'],
                target: { __id__: 2 },
                targetInfo: { __id__: 7 },
            },
            {
                __type__: 'cc.PrefabInfo',
                root: null,
                asset: null,
                fileId: '',
                targetOverrides: [{ __id__: 9 }, { __id__: 10 }],
                nestedPrefabInstanceRoots: [{ __id__: 2 }],
            },
            { __type__: 'cc.SceneGlobals' },
            {
                __type__: 'cc.Node',
                _name: 'BtnNode',
                _objFlags: 0,
                _parent: { __id__: 1 },
                _children: [],
                _active: true,
                _components: [{ __id__: 14 }],
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
            },
            { __type__: 'cc.Button', _name: '', _objFlags: 0, node: { __id__: 13 }, _enabled: true, _target: null },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 8 }, propertyPath: ['_materials', 'length'], value: 1 },
            { __type__: 'CCPropertyOverrideInfo', targetInfo: { __id__: 8 }, propertyPath: ['_materials', '0'], value: { __uuid__: 'aaaaaaaa-1111-4111-8111-111111111111', __expectedType__: 'cc.Material' } },
        ];

        const rawLoader = makePrefabLoader({ [UUID_PREFAB]: legacyPrefab });
        const encPref = sceneJsonToTscene(legacyPrefab, { kind: 'prefab', sceneUuid: UUID_PREFAB, rekey: true });
        const decPref = tsceneToSceneJson(encPref.text, { kind: 'prefab', sceneUuid: UUID_PREFAB, assetName: 'Player' });
        expect(decPref.ok).toBe(true);
        if (!decPref.ok) return;
        const migratedLoader = makePrefabLoader({ [UUID_PREFAB]: decPref.objects });

        const encScene = sceneJsonToTscene(sceneJson, { kind: 'scene', sceneUuid: UUID_SCENE, prefabLoader: rawLoader, rekey: true });
        const decScene = tsceneToSceneJson(encScene.text, { kind: 'scene', sceneUuid: UUID_SCENE, assetName: 'Sponza', prefabLoader: migratedLoader });
        expect(decScene.ok).toBe(true);
        if (!decScene.ok) return;

        // Omitted `_materials` array default materialized cleanly for resize + index write
        const expanded = expandLive(decScene.objects, migratedLoader);
        const smr = deref((deref((expanded._children as any[])[0])!._components as any[])[0])!;
        expect((smr._materials as any[])?.length).toBe(1);
        expect((smr._materials as any[])?.[0]?.__uuid__).toBe('aaaaaaaa-1111-4111-8111-111111111111');

        expect(
            semanticDifferences(sceneJson, decScene.objects, { prefabLoader: [rawLoader, migratedLoader], rekeyed: true }),
        ).toEqual([]);

        // Negative test: dropping the decoded plain-node Button._target reference MUST fail semanticDifferences.
        const brokenDecoded = JSON.parse(JSON.stringify(decScene.objects)) as JsonObject[];
        const btn = brokenDecoded.find(o => o.__type__ === 'cc.Button')!;
        btn._target = null;
        const negDiffs = semanticDifferences(sceneJson, brokenDecoded, { prefabLoader: [rawLoader, migratedLoader], rekeyed: true });
        expect(negDiffs.length).toBeGreaterThan(0);
    });

    test('validates layer bitmasks strictly, rejects invalid array .length, aligns values.ts bitmask codec, and blocks library path traversal', () => {
        const tmp = mkdtempSync(join(tmpdir(), 'tscene-realworld-compat-'));
        try {
            mkdirSync(join(tmp, 'assets'), { recursive: true });
            mkdirSync(join(tmp, 'library', '6c'), { recursive: true });
            writeFileSync(join(tmp, 'secret.json'), JSON.stringify([{ __type__: 'cc.Prefab', _name: 'secret' }]), 'utf8');

            writeFileSync(join(tmp, 'assets', 'scene.gltf'), '{}', 'utf8');
            writeFileSync(join(tmp, 'assets', 'scene.gltf.meta'), JSON.stringify({
                ver: '2.0.0',
                importer: 'gltf',
                uuid: UUID_MODEL,
                subMetas: {
                    d1932: { importer: 'gltf-scene', uuid: UUID_GLTF_SCENE, id: 'd1932', name: 'scene.prefab' },
                },
            }, null, 2), 'utf8');

            // Malicious meta attempting path traversal outside library/
            writeFileSync(join(tmp, 'assets', 'evil.gltf'), '{}', 'utf8');
            writeFileSync(join(tmp, 'assets', 'evil.gltf.meta'), JSON.stringify({
                ver: '2.0.0',
                importer: 'gltf',
                uuid: '99999999-9999-4999-8999-999999999999',
                subMetas: {
                    bad: { importer: 'gltf-scene', uuid: '../../secret', id: 'bad', name: 'evil.prefab' },
                },
            }, null, 2), 'utf8');

            const gltfPrefabJson: JsonObject[] = [
                { __type__: 'cc.Prefab', _name: 'scene', _objFlags: 0, _native: '', data: { __id__: 1 } },
                {
                    __type__: 'cc.Node',
                    _name: 'scene',
                    _objFlags: 0,
                    _parent: null,
                    _children: [],
                    _active: true,
                    _components: [{ __id__: 2 }],
                    _prefab: { __id__: 3 },
                    _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                    _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                    _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                    _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                    _layer: 1073741824,
                },
                { __type__: 'cc.MeshRenderer', _name: '', _objFlags: 0, node: { __id__: 1 }, _enabled: true, __prefab: { __id__: 4 }, _materials: [] },
                { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'gltf_root_fid' },
                { __type__: 'cc.CompPrefabInfo', fileId: 'gltf_mr_fid' },
            ];
            writeFileSync(join(tmp, 'library', '6c', `${UUID_GLTF_SCENE}.json`), JSON.stringify(gltfPrefabJson), 'utf8');

            const proj = openTsceneProject({ projectPath: tmp, enginePath: ENGINE_PATH });
            const loader = proj.prefabLoader;
            expect(loader(UUID_GLTF_SCENE)).toBeDefined();
            expect(loader.identify?.('db://assets/scene.gltf@scene.prefab')).toBe(UUID_GLTF_SCENE);
            // Traversal attempt via db:// sub-asset lookup must be rejected
            expect(loader('db://assets/evil.gltf@evil.prefab')).toBeUndefined();

            // values.ts bitmask codec accepts scalar DEFAULT, composite array, unnamed bit, and ALL (-1)
            const metadata = MetadataProvider.open({ projectPath: tmp, enginePath: ENGINE_PATH });
            const layerType = resolveFieldType('cc.Node', '_layer', metadata);
            expect(decodeCanonicalValue('DEFAULT', layerType)).toBe(1073741824);
            expect(decodeCanonicalValue(['DEFAULT', 'UI_3D'], layerType)).toBe(1082130432);
            expect(decodeCanonicalValue(4, layerType)).toBe(4);
            expect(decodeCanonicalValue(-1, layerType)).toBe(-1);

            // Valid scene
            const okPath = join(tmp, 'assets', 'Valid.tscene');
            writeFileSync(okPath, `format: tscene

.:
  name: Valid

NodeComposite:
  layer: 1082130432

NodeCustomBit:
  layer: 4

NodeAll:
  layer: -1

ModelInst:
  instance: db://assets/scene.gltf@scene.prefab
  MeshRenderer:
    materials.length: 1
`, 'utf8');
            writeFileSync(`${okPath}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: UUID_SCENE }), 'utf8');

            const okRes = validate({ projectPath: tmp, enginePath: ENGINE_PATH, files: [okPath] });
            expect(okRes.status).not.toBe('error');
            if (okRes.status === 'error') return;
            expect(okRes.files[0].diagnostics.filter(d => d.severity === 'error')).toEqual([]);

            // Invalid scene: reserved undefined layer bit (1 << 26), negative non-ALL layer (-5), and invalid array lengths (-1, 1.5, 4294967296)
            const badPath = join(tmp, 'assets', 'Invalid.tscene');
            writeFileSync(badPath, `format: tscene

.:
  name: Invalid

BadLayerBit:
  layer: 67108864

BadLayerNeg:
  layer: -5

BadLenNeg:
  instance: db://assets/scene.gltf@scene.prefab
  MeshRenderer:
    materials.length: -1

BadLenFloat:
  instance: db://assets/scene.gltf@scene.prefab
  MeshRenderer:
    materials.length: 1.5

BadLenHuge:
  instance: db://assets/scene.gltf@scene.prefab
  MeshRenderer:
    materials.length: 4294967296
`, 'utf8');
            writeFileSync(`${badPath}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: UUID_SCENE_2 }), 'utf8');

            const badRes = validate({ projectPath: tmp, enginePath: ENGINE_PATH, files: [badPath] });
            expect(badRes.status).not.toBe('error');
            if (badRes.status === 'error') return;
            const badDiags = badRes.files[0].diagnostics;
            expect(badDiags.filter(d => d.code === DiagnosticCode.BITMASK_INVALID)).toHaveLength(2);
            expect(badDiags.filter(d => d.code === DiagnosticCode.OVERRIDE_FIELD_INVALID)).toHaveLength(3);

            // Expander must NOT throw RangeError on negative/float/huge array length overrides
            const decBad = tsceneToSceneJson(`format: tscene\n\n.:\n  name: Bad\n\nM:\n  instance: db://assets/scene.gltf@scene.prefab\n  MeshRenderer:\n    materials.length: -1\n`, {
                kind: 'scene',
                sceneUuid: UUID_SCENE_2,
                assetName: 'Bad',
                prefabLoader: loader,
                tolerantOverrides: true,
            });
            expect(decBad.ok).toBe(true);
            if (decBad.ok) {
                expect(() => expandLive(decBad.objects, loader)).not.toThrow();
            }
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    test('live AssetDB tscene.ts converges on corrupt library JSON and reconciles two sibling scenes sharing an initially-incomplete nested prefab', () => {
        const tmp = mkdtempSync(join(tmpdir(), 'tscene-live-assetdb-'));
        const dbMap = (assetDbManagerModule as any).map as Record<string, any>;
        const prevAssetsDb = dbMap.assets;
        const prevConfigInit = (assetConfig as any)._init;
        const prevConfigData = (assetConfig as any)._assetConfig;
        try {
            mkdirSync(join(tmp, 'assets'), { recursive: true });
            mkdirSync(join(tmp, 'library', '6c'), { recursive: true });

            const modelFile = join(tmp, 'assets', 'scene.gltf');
            const modelLibPrefix = join(tmp, 'library', '6c', UUID_GLTF_SCENE);
            const modelLibJson = `${modelLibPrefix}.json`;
            const childFile = join(tmp, 'assets', 'Child.tprefab');
            const s1File = join(tmp, 'assets', 'Scene1.tscene');
            const s2File = join(tmp, 'assets', 'Scene2.tscene');

            writeFileSync(modelFile, '{}', 'utf8');
            writeFileSync(`${modelFile}.meta`, JSON.stringify({
                ver: '2.0.0',
                importer: 'gltf',
                uuid: UUID_MODEL,
                userData: { alias: 'scene_gltf' },
                subMetas: { d1932: { importer: 'gltf-scene', uuid: UUID_GLTF_SCENE, id: 'd1932', name: 'scene.prefab' } },
            }), 'utf8');

            writeFileSync(childFile, `format: tprefab

.:
  name: Child

Model:
  instance: asset://scene_gltf@scene.prefab
`, 'utf8');
            writeFileSync(`${childFile}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: UUID_CHILD_PREFAB, userData: { alias: 'Child' } }), 'utf8');

            for (const [f, uuid, name] of [[s1File, UUID_SCENE, 'Scene1'], [s2File, UUID_SCENE_2, 'Scene2']] as const) {
                writeFileSync(f, `format: tscene\n\n.:\n  name: ${name}\n\nInst:\n  instance: asset://Child\n`, 'utf8');
                writeFileSync(`${f}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid, userData: {} }), 'utf8');
            }

            const makeAsset = (uuid: string, url: string, source: string, meta: any, library?: string) => {
                const data: Record<string, any> = {};
                return {
                    uuid,
                    url,
                    source,
                    basename: url.split('/').pop()!.replace(/\.[^.]+$/, ''),
                    meta,
                    library,
                    depend: () => undefined,
                    getData: (k: string) => data[k],
                    setData: (k: string, v: any) => { data[k] = v; },
                };
            };

            const modelAsset = makeAsset(UUID_MODEL, 'db://assets/scene.gltf', modelFile, JSON.parse(require('node:fs').readFileSync(`${modelFile}.meta`, 'utf8')));
            // VirtualAsset mirrors @cocos/asset-db: `source` is `<parent.source>@<id>`, NOT a real disk file.
            const virtualModelPrefab = makeAsset(UUID_GLTF_SCENE, 'db://assets/scene.gltf@d1932', `${modelFile}@d1932`, { importer: 'gltf-scene', name: 'scene.prefab' }, modelLibPrefix);
            const childAsset = makeAsset(UUID_CHILD_PREFAB, 'db://assets/Child.tprefab', childFile, { userData: { alias: 'Child' } });
            const s1Asset = makeAsset(UUID_SCENE, 'db://assets/Scene1.tscene', s1File, { userData: {} });
            const s2Asset = makeAsset(UUID_SCENE_2, 'db://assets/Scene2.tscene', s2File, { userData: {} });

            const path2asset = new Map<string, any>([
                [modelFile, modelAsset],
                [childFile, childAsset],
                [s1File, s1Asset],
                [s2File, s2Asset],
            ]);
            const uuid2asset = new Map<string, any>([
                [UUID_MODEL, modelAsset],
                [UUID_GLTF_SCENE, virtualModelPrefab],
                [UUID_CHILD_PREFAB, childAsset],
                [UUID_SCENE, s1Asset],
                [UUID_SCENE_2, s2Asset],
            ]);
            const mockDb = {
                options: { name: 'assets', target: join(tmp, 'assets') },
                path2asset,
                uuid2asset,
                getAsset(key: string) { return this.uuid2asset.get(key) ?? this.path2asset.get(key) ?? null; },
            };
            dbMap.assets = mockDb;
            (assetConfig as any)._init = true;
            (assetConfig as any)._assetConfig = {
                root: tmp,
                assetDBList: [
                    { name: 'assets', target: join(tmp, 'assets') },
                    { name: 'internal', target: join(ENGINE_PATH, 'editor', 'assets') },
                ],
            };
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();
            invalidateMetaAliasCache();
            dropLiveAliasIndex(mockDb);

            // 1. Model library JSON does not exist yet: compile BOTH Scene1 and Scene2.
            const c1 = compileTsceneSource(s1Asset as any, 'scene');
            s1Asset.setData(CONSUMED_FACTS_KEY, c1.consumedFacts);
            const c2 = compileTsceneSource(s2Asset as any, 'scene');
            s2Asset.setData(CONSUMED_FACTS_KEY, c2.consumedFacts);

            // Both scenes must record the unresolved model prefab (incomplete Child was NOT cached as complete).
            expect(c1.consumedFacts.observedPrefabs?.some(u => u.key === UUID_GLTF_SCENE && u.state === 'missing')).toBe(true);
            expect(c2.consumedFacts.observedPrefabs?.some(u => u.key === UUID_GLTF_SCENE && u.state === 'missing')).toBe(true);
            // While still missing, neither is stale.
            expect(isTsceneAssetStale(s1Asset)).toBe(false);
            expect(isTsceneAssetStale(s2Asset)).toBe(false);

            // 2. Write a CORRUPT library JSON: both transition missing -> corrupt digest, so both become stale once.
            writeFileSync(modelLibJson, '{not-valid-json', 'utf8');
            expect(isTsceneAssetStale(s1Asset)).toBe(true);
            expect(isTsceneAssetStale(s2Asset)).toBe(true);

            // Recompile against unchanged corrupt file: must record the corrupt digest and CONVERGE (stale === false)!
            const c1Corrupt = compileTsceneSource(s1Asset as any, 'scene');
            s1Asset.setData(CONSUMED_FACTS_KEY, c1Corrupt.consumedFacts);
            expect(isTsceneAssetStale(s1Asset)).toBe(false);

            // 3. Repair library JSON with valid prefab array: digest changes -> stale becomes true -> recompile succeeds with 0 unresolved!
            const validModelPrefab: JsonObject[] = [
                { __type__: 'cc.Prefab', _name: 'scene', _objFlags: 0, _native: '', data: { __id__: 1 } },
                {
                    __type__: 'cc.Node',
                    _name: 'scene',
                    _objFlags: 0,
                    _parent: null,
                    _children: [],
                    _active: true,
                    _components: [],
                    _prefab: { __id__: 2 },
                    _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                    _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                    _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                    _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                    _layer: 1073741824,
                },
                { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'gltf_root_fid' },
            ];
            writeFileSync(modelLibJson, JSON.stringify(validModelPrefab), 'utf8');
            expect(isTsceneAssetStale(s1Asset)).toBe(true);
            expect(isTsceneAssetStale(s2Asset)).toBe(true);

            const c1Fixed = compileTsceneSource(s1Asset as any, 'scene');
            const c2Fixed = compileTsceneSource(s2Asset as any, 'scene');
            s1Asset.setData(CONSUMED_FACTS_KEY, c1Fixed.consumedFacts);
            s2Asset.setData(CONSUMED_FACTS_KEY, c2Fixed.consumedFacts);
            expect(c1Fixed.consumedFacts.observedPrefabs?.some(u => u.key === UUID_GLTF_SCENE && u.state !== 'missing')).toBe(true);
            expect(c2Fixed.consumedFacts.observedPrefabs?.some(u => u.key === UUID_GLTF_SCENE && u.state !== 'missing')).toBe(true);
            expect(isTsceneAssetStale(s1Asset)).toBe(false);
            expect(isTsceneAssetStale(s2Asset)).toBe(false);
        } finally {
            dbMap.assets = prevAssetsDb;
            (assetConfig as any)._init = prevConfigInit;
            (assetConfig as any)._assetConfig = prevConfigData;
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();
            invalidateMetaAliasCache();
            if (dbMap.assets) dropLiveAliasIndex(dbMap.assets);
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
