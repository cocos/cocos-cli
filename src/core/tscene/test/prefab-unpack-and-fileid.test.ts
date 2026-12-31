import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as assetDbManagerModule from '@cocos/asset-db/dist/libs/manager';
import assetConfig from '../../assets/asset-config';
import {
    CONSUMED_FACTS_KEY,
    TSCENE_COMPILER_VERSION,
    compileTsceneSource,
    createTsceneStalenessCache,
    invalidateCompiledPrefabCache,
    invalidateLiveMetadata,
    isTsceneAssetStale,
} from '../../assets/asset-handler/assets/scene/tscene';
import { dropLiveAliasIndex, invalidateMetaAliasCache } from '../../assets/asset-handler/utils/resolve-asset-references';
import { isBlockingDiagnostic } from '../../builder/tscene-gate';
import { DiagnosticCode } from '../codes';
import { convertAssets } from '../convert';
import { tsceneToSceneJson } from '../decode';
import { derivedChainedNodeFileId } from '../encode';
import { clearProjectFormatModeCache, resolveProjectFormatMode, resolveProjectMaxUnpackedFoldChainLength } from '../format-registry';
import {
    derivedUnpackedFileId,
    enumerateUnpackedChains,
    foldUnpackedChainLeft,
    MAX_UNPACKED_FOLD_CHAIN_LENGTH,
    normalizeMaxUnpackedFoldChainLength,
} from '../unpacked-id';
import { validate } from '../validation';
import { compilePrefab, decodeScene, UUID_A, UUID_B, UUID_SCENE } from './prefab-test-helpers';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');
const SCENE_RUNTIME_DIR = resolve(__dirname, '../../../../dist/scene-runtime');

function makeProject(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    writeFileSync(
        join(dir, 'settings', 'cocos.config.json'),
        JSON.stringify({ sceneFormat: 'text' }, null, 2),
        'utf8',
    );
    return dir;
}

describe('Unpacked prefab IDs', () => {
    it('derivedUnpackedFileId matches Node SHA-256 golden vectors, separates domain, enumerates all fold orders, and stays Node-free in scene-runtime', () => {
        const refHash = (a: string, b: string) =>
            createHash('sha256')
                .update(`unpack\0${a}\0${b}`, 'utf8')
                .digest('base64')
                .slice(0, 22);

        const vectors: Array<[string, string]> = [
            ['instB', 'leaf01'],
            ['', ''],
            ['a'.repeat(64), 'b'.repeat(64)],
            ['prefix-' + 'x'.repeat(130), 'suffix-' + 'y'.repeat(130)],
            ['角色实例_🚀', '武器组件_🔥'],
            ['inst\0embedded', 'leaf'],
        ];
        for (const [instId, oldId] of vectors) {
            const actual = derivedUnpackedFileId(instId, oldId);
            expect(actual).toBe(refHash(instId, oldId));
            expect(actual).toHaveLength(22);
            expect(actual).toMatch(/^[A-Za-z0-9+/]{22}$/);
        }

        // Domain separation from derivedChainedNodeFileId
        expect(derivedUnpackedFileId('instB', 'leaf01')).not.toBe(derivedChainedNodeFileId('instB', 'leaf01'));

        // Adjacent-pair recursive reduction candidate counts & order coverage
        expect(enumerateUnpackedChains(['c0'])).toEqual([]);
        expect(enumerateUnpackedChains(['c0', 'c1'])).toEqual([
            [derivedUnpackedFileId('c0', 'c1')],
        ]);

        const len3 = enumerateUnpackedChains(['c0', 'c1', 'c2']);
        expect(len3).toHaveLength(5);
        const h01 = derivedUnpackedFileId('c0', 'c1');
        const h12 = derivedUnpackedFileId('c1', 'c2');
        const h01_2 = derivedUnpackedFileId(h01, 'c2');
        expect(len3).toContainEqual([h01, 'c2']); // partial top unpack
        expect(len3).toContainEqual(['c0', h12]); // intermediate-only unpack
        expect(len3).toContainEqual([h01_2]); // top-down full unpack
        expect(len3).toContainEqual([derivedUnpackedFileId('c0', h12)]); // bottom-up full unpack
        expect(len3).toContainEqual([h01, h01_2]); // removeNested=false cross-layer kept mount

        expect(MAX_UNPACKED_FOLD_CHAIN_LENGTH).toBe(8);
        // 7-level nested chain (length 8) folds via interval DP within budget and length 9 returns []
        const t0 = Date.now();
        const len8 = enumerateUnpackedChains(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
        expect(Date.now() - t0).toBeLessThan(5000);
        expect(len8).toContainEqual([foldUnpackedChainLeft(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'])]);
        expect(enumerateUnpackedChains(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'])).toEqual([]);

        expect(foldUnpackedChainLeft(['c0', 'c1', 'c2'])).toBe(h01_2);

        // Browser runtime bundle must not import node:crypto or crypto
        const bundleFile = join(SCENE_RUNTIME_DIR, 'scene-services.bundle.js');
        if (existsSync(bundleFile)) {
            const bundleText = readFileSync(bundleFile, 'utf8');
            expect(bundleText).not.toMatch(/require\(["'](?:node:)?crypto["']\)|from ["'](?:node:)?crypto["']/);
        }
    });

    const chain = Array.from({ length: 9 }, (_, i) => `part${i}`);
    const folded = foldUnpackedChainLeft(chain);
    const prefabText = `format: tprefab

.:
  name: A

Leaf:
  id: ${folded}
`;
    const scene = `format: tscene

.:
  name: Main

Hero:
  instance: uuid://${UUID_A}

Hero/Leaf:
  id: [${chain.join(', ')}]
  position: [3, 4, 5]
`;

    it('resolves a nine-part override only when the decoder allows the longer chain', () => {
        const store = { [UUID_A]: compilePrefab(prefabText, UUID_A, 'A') };
        const original = decodeScene(scene, store);
        expect(original.ok).toBe(false);
        expect(original.diagnostics.map(d => d.code)).toContain(DiagnosticCode.OVERRIDE_TARGET_MISSING);

        const expanded = decodeScene(scene, store, { maxUnpackedFoldChainLength: 10 });
        expect(expanded.ok).toBe(true);
        expect(expanded.diagnostics).toContainEqual(expect.objectContaining({
            code: DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
            message: expect.stringContaining(folded),
        }));
    });

    it('prunes long chains while retaining kept mounts and alternative fold orders', () => {
        const prefix = foldUnpackedChainLeft(chain.slice(0, -1));
        const right = chain.reduceRight((id, part) => derivedUnpackedFileId(part, id));
        const matches = enumerateUnpackedChains(chain, 10, (id, leaf) =>
            leaf ? id === folded || id === right : id === prefix);
        expect(matches).toHaveLength(3);
        expect(matches).toEqual(expect.arrayContaining([[folded], [right], [prefix, folded]]));
        expect(enumerateUnpackedChains(Array(17).fill('id'), 1000)).toEqual([]);
    });

    it('uses the project limit during validation and conversion to JSON', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-unpack-project-'));
        const target = 'assets/Main.tscene';
        const project = { projectPath, enginePath: ENGINE_PATH };
        try {
            mkdirSync(join(projectPath, 'settings'));
            mkdirSync(join(projectPath, 'assets'));
            writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({
                sceneFormat: 'text', tscene: { maxUnpackedFoldChainLength: 10 },
            }));
            writeFileSync(join(projectPath, 'assets/A.tprefab'), prefabText);
            writeFileSync(join(projectPath, 'assets/A.tprefab.meta'), JSON.stringify({ uuid: UUID_A, importer: 'prefab' }));
            writeFileSync(join(projectPath, target), scene);
            const result = validate({ ...project, files: [target] });
            if (result.status === 'error') throw new Error(result.message);
            expect(result.files[0].diagnostics.map(d => d.code)).toContain(DiagnosticCode.OVERRIDE_TARGET_UNPACKED);
            const exported = convertAssets(project, { target, to: 'json' });
            expect(exported.diagnostics.map(d => d.code)).toContain(DiagnosticCode.OVERRIDE_TARGET_UNPACKED);
            expect(JSON.parse(exported.text!)).toEqual(expect.any(Array));
        } finally {
            clearProjectFormatModeCache(projectPath);
            rmSync(projectPath, { recursive: true, force: true });
        }
    });

    it('reimports scenes and prefabs with the new limit when only project settings change', () => {
        const root = makeProject('cocos-unpack-import-');
        const target = join(root, 'assets');
        const dbs = assetDbManagerModule.map;
        const previous = dbs.assets;
        const config = assetConfig as any;
        const { _init, _assetConfig } = config;
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const asset = (uuid: string, name: string, text: string) => {
                const source = join(target, name);
                writeFileSync(source, text);
                return { uuid, source, url: `db://assets/${name}`, basename: name.split('.')[0], meta: { userData: {} } };
            };
            const a = asset(UUID_A, 'A.tprefab', prefabText);
            const b = asset(UUID_B, 'B.tprefab', scene.replace('format: tscene', 'format: tprefab'));
            const main = asset(UUID_SCENE, 'Main.tscene', scene);
            const uuid2asset = new Map([a, b, main].map(item => [item.uuid, item]));
            const path2asset = new Map([a, b, main].map(item => [item.source, item]));
            dbs.assets = {
                options: { name: 'assets', target }, uuid2asset, path2asset,
                getAsset: (key: string) => uuid2asset.get(key) ?? path2asset.get(key),
            } as any;
            config._init = true;
            config._assetConfig = { root, assetDBList: [{ name: 'internal', target: join(ENGINE_PATH, 'editor/assets') }] };
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();

            const original = compileTsceneSource(main as any, 'scene');
            const saved = { getData: (key: string) => key === CONSUMED_FACTS_KEY ? original.consumedFacts : undefined };
            expect(original.consumedFacts.maxUnpackedFoldChainLength).toBeUndefined();
            expect(original.consumedFacts.compilerVersion).toBe(TSCENE_COMPILER_VERSION);
            expect(isTsceneAssetStale(saved)).toBe(false);
            const { compilerVersion, ...legacy } = original.consumedFacts;
            expect(isTsceneAssetStale({ getData: () => legacy })).toBe(true);
            expect(isTsceneAssetStale({ getData: () => ({ ...legacy, compilerVersion: compilerVersion! + 1 }) })).toBe(true);
            writeFileSync(join(root, 'settings/cocos.config.json'), JSON.stringify({
                sceneFormat: 'text', tscene: { maxUnpackedFoldChainLength: 10 },
            }));
            expect(isTsceneAssetStale(saved, undefined, createTsceneStalenessCache())).toBe(true);
            const position = expect.objectContaining({ propertyPath: ['_lpos'], value: expect.objectContaining({ x: 3 }) });
            expect(original.objects).not.toContainEqual(position);
            for (const [source, kind] of [[main, 'scene'], [b, 'prefab']] as const) {
                const compiled = compileTsceneSource(source as any, kind);
                expect(compiled.consumedFacts.maxUnpackedFoldChainLength).toBe(10);
                expect(compiled.objects).toContainEqual(position);
            }
        } finally {
            warn.mockRestore();
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();
            clearProjectFormatModeCache(root);
            if (previous === undefined) delete dbs.assets;
            else dbs.assets = previous;
            Object.assign(config, { _init, _assetConfig });
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('accepts integers from 2 through 16 and defaults invalid limits to 8', () => {
        for (const value of [undefined, null, '10', NaN, Infinity, 1, -1, 3.5]) {
            expect(normalizeMaxUnpackedFoldChainLength(value)).toBe(8);
        }
        expect(normalizeMaxUnpackedFoldChainLength(2)).toBe(2);
        expect(normalizeMaxUnpackedFoldChainLength(16)).toBe(16);
        expect(normalizeMaxUnpackedFoldChainLength(1000)).toBe(16);
    });

    it('reads only the project tscene limit and preserves the JSON format default', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-unpack-limit-'));
        const config = join(projectPath, 'settings', 'cocos.config.json');
        try {
            expect(resolveProjectMaxUnpackedFoldChainLength(projectPath)).toBe(8);
            mkdirSync(join(projectPath, 'settings'));
            writeFileSync(config, '{ invalid');
            expect(resolveProjectMaxUnpackedFoldChainLength(projectPath)).toBe(8);
            for (const [value, expected] of [[undefined, 8], ['10', 8], [10, 10], [1000, 16]] as const) {
                writeFileSync(config, JSON.stringify({ tscene: { maxUnpackedFoldChainLength: value } }));
                expect(resolveProjectFormatMode(projectPath)).toBe('json');
                expect(resolveProjectMaxUnpackedFoldChainLength(projectPath)).toBe(expected);
            }
        } finally {
            clearProjectFormatModeCache(projectPath);
            rmSync(projectPath, { recursive: true, force: true });
        }
    });
});

describe('Deterministic unpack IDs, observedPrefabs staleness, neutral duplicate fileId', () => {
    it('resolves all 6 decoder lookup sites after nested Unpack (in-place + rename/move + 3 unpack orders), supports single-pass --fix, passes build gate, and detects multi-hit conflict', async () => {
        const projectPath = makeProject('cocos-unpack-lookup-sites-');
        try {
            const uuidA = '11111111-1111-4111-8111-111111111111';
            const uuidScene = '22222222-2222-4222-8222-222222222222';

            const fInstB = 'f_inst_b';
            const fInstC = 'f_inst_c';
            const fLeafNode = 'f_leaf_node';
            const fLeafSprite = 'f_leaf_sp';
            const fTitleNode = 'f_title_node';
            const fLeafLabel = 'f_leaf_lbl';
            const fLeafWidget = 'f_leaf_wdg';
            const fParentNode = 'f_parent_node';
            const fRefTargetNode = 'f_ref_target';
            const fRefTargetComp = 'f_ref_comp';

            const uLeafNode = derivedUnpackedFileId(fInstB, fLeafNode);
            const uLeafSprite = derivedUnpackedFileId(fInstB, fLeafSprite);
            const uTitleNode = derivedUnpackedFileId(fInstB, fTitleNode);
            const uLeafLabel = derivedUnpackedFileId(fInstB, fLeafLabel);
            const uLeafWidget = derivedUnpackedFileId(fInstB, fLeafWidget);
            const uParentNode = derivedUnpackedFileId(fInstB, fParentNode);
            const uRefTargetNode = derivedUnpackedFileId(fInstB, fRefTargetNode);
            const uRefTargetComp = derivedUnpackedFileId(fInstB, fRefTargetComp);

            // PrefabA AFTER InstB was unpacked (and ParentNode renamed to ParentMoved, RefTarget renamed to RefMoved)
            const prefabAPath = join(projectPath, 'assets', 'PrefabA.tprefab');
            writeFileSync(prefabAPath, [
                'format: tprefab',
                '',
                '.:',
                '  name: PrefabA',
                '  id: f_a_root',
                '',
                'InstB:',
                `  id: ${derivedUnpackedFileId(fInstB, 'f_b_root')}`,
                '',
                'InstB/Leaf:',
                `  id: ${uLeafNode}`,
                '  UITransform: {}',
                '  Sprite:',
                `    id: ${uLeafSprite}`,
                '  Widget:',
                `    id: ${uLeafWidget}`,
                '',
                'InstB/Title:',
                `  id: ${uTitleNode}`,
                '  UITransform: {}',
                '  Label:',
                `    id: ${uLeafLabel}`,
                '    string: original',
                '',
                'InstB/ParentMoved:',
                `  id: ${uParentNode}`,
                '',
                'InstB/RefMoved:',
                `  id: ${uRefTargetNode}`,
                '  UITransform: {}',
                '  Button:',
                `    id: ${uRefTargetComp}`,
                '',
            ].join('\n'), 'utf8');
            writeFileSync(
                `${prefabAPath}.meta`,
                JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: uuidA, userData: { alias: 'PrefabA' } }),
                'utf8',
            );

            // MainScene was authored BEFORE PrefabA unpacked InstB, using all 6 lookup sites:
            // 1. Node override (InstB/Leaf)
            // 2. Component override (Label with id: [fInstB, fLeafLabel])
            // 3. -Components map (Sprite) + replacement +Sprite (tests createComponentShells pre-pass!)
            // 4. -Components map emit (Widget)
            // 5. Mounted node with parentId: [fInstB, fParentNode] under old path InstB/ParentOld
            // 6. $ref targeting unpacked node (RefTarget -> RefMoved) & component (Button)
            const scenePath = join(projectPath, 'assets', 'MainScene.tscene');
            const initialSceneText = [
                'format: tscene',
                '',
                '.:',
                '  name: MainScene',
                '',
                'Cam:',
                '  Camera: {}',
                '',
                'Canvas:',
                '  UITransform: {}',
                '  Canvas: {}',
                '',
                'Canvas/Holder:',
                '  UITransform: {}',
                '  Button:',
                `    target: { $ref: { node: Canvas/Hero/InstB/RefTarget, id: [${fInstB}, ${fRefTargetNode}] } }`,
                '    clickEvents:',
                `      - { target: { $ref: { node: Canvas/Hero/InstB/RefTarget, id: [${fInstB}, ${fRefTargetNode}] } }, component: Button, handler: onClick }`,
                '',
                'Canvas/Hero:',
                '  instance: asset://PrefabA',
                '',
                'Canvas/Hero/InstB/Leaf:',
                `  id: [${fInstB}, ${fLeafNode}]`,
                '  position: [10, 20, 0]',
                '  -Components:',
                `    Sprite: [${fInstB}, ${fLeafSprite}]`,
                `    Widget: [${fInstB}, ${fLeafWidget}]`,
                '  +Sprite: {}',
                '',
                'Canvas/Hero/InstB/Title:',
                `  id: [${fInstB}, ${fTitleNode}]`,
                '  Label:',
                `    id: [${fInstB}, ${fLeafLabel}]`,
                '    string: overridden',
                '',
                '+Canvas/Hero/InstB/Leaf/InPlaceMount:',
                `  parentId: [${fInstB}, ${fLeafNode}]`,
                '  position: [4, 5, 6]',
                '',
                '+Canvas/Hero/InstB/ParentOld/MountedChild:',
                `  parentId: [${fInstB}, ${fParentNode}]`,
                '  position: [1, 2, 3]',
                '',
            ].join('\n');
            writeFileSync(scenePath, initialSceneText, 'utf8');
            writeFileSync(
                `${scenePath}.meta`,
                JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: uuidScene, userData: { alias: 'MainScene' } }),
                'utf8',
            );

            // 1) Validate BEFORE fix: 0 errors, warnings are OVERRIDE_TARGET_UNPACKED, no MOUNT_CONFLICT!
            const beforeVal = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/MainScene.tscene'] });
            if (beforeVal.status === 'error') throw new Error('unexpected error');
            const beforeDiags = beforeVal.files.flatMap(f => f.diagnostics);
            expect(beforeDiags.filter(d => d.severity === 'error')).toEqual([]);
            expect(beforeVal.status).toBe('valid');
            expect(beforeDiags.some(d => d.code === DiagnosticCode.MOUNT_CONFLICT)).toBe(false);
            const unpackedWarns = beforeDiags.filter(d => d.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED);
            expect(unpackedWarns.length).toBeGreaterThanOrEqual(5);

            // Build gate must NOT block on OVERRIDE_TARGET_UNPACKED
            expect(unpackedWarns.some(d => isBlockingDiagnostic(d))).toBe(false);

            // 2) Single-pass --fix updates all ids + stale paths cleanly, and 2nd --fix is a no-op!
            const fix1 = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/MainScene.tscene'], fix: true });
            expect(fix1.status).toBe('valid');
            if (fix1.status === 'error') throw new Error('unexpected error');
            expect((fix1.fixes ?? []).some(f => f.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED)).toBe(true);
            const fixedText = readFileSync(scenePath, 'utf8');
            expect(fixedText).toContain(uLeafNode);
            expect(fixedText).toContain(uTitleNode);
            expect(fixedText).toContain(uLeafSprite);
            expect(fixedText).toContain(uLeafLabel);
            expect(fixedText).toContain(uLeafWidget);
            expect(fixedText).toContain(uParentNode);
            expect(fixedText).toContain(uRefTargetNode);
            expect(fixedText).toContain('+Canvas/Hero/InstB/Leaf/InPlaceMount:');
            expect(fixedText).toContain('+Canvas/Hero/InstB/ParentMoved/MountedChild:');
            expect(fixedText).toContain('Canvas/Hero/InstB/RefMoved');
            expect(fixedText).not.toContain(fInstB);

            const fix2 = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/MainScene.tscene'], fix: true });
            expect(fix2.status).toBe('valid');
            if (fix2.status === 'error') throw new Error('unexpected error');
            expect(fix2.files.flatMap(f => f.diagnostics).filter(d => d.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED)).toEqual([]);
            expect(fix2.fixes ?? []).toEqual([]);
            expect(readFileSync(scenePath, 'utf8')).toBe(fixedText);

            const decodeOk = (text: string, opts: Parameters<typeof tsceneToSceneJson>[1]) => {
                const res = tsceneToSceneJson(text, opts);
                if (!res.ok) throw new Error(`decode failed: ${res.diagnostics.map(d => d.message).join('; ')}`);
                return res.objects;
            };

            // 3) Component $ref with folded id + multi-order 3-level chains (top-down, intermediate-only, bottom-up)
            const compRefDecode = tsceneToSceneJson([
                'format: tscene',
                '',
                '.:',
                '  name: S',
                '',
                'Hero:',
                `  instance: uuid://${uuidA}`,
                '',
                'User:',
                '  Layout:',
                '    $fields:',
                `      _customRef: { $ref: { node: Hero/InstB/RefTarget, component: Button, id: [${fInstB}, ${fRefTargetComp}] } }`,
                '',
            ].join('\n'), {
                kind: 'scene',
                prefabLoader: (k) => k === uuidA ? decodeOk(readFileSync(prefabAPath, 'utf8'), { kind: 'prefab' }) : undefined,
            });
            expect(compRefDecode.ok).toBe(true);
            expect(compRefDecode.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED)).toBe(true);
            expect(compRefDecode.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_PATH_STALE)).toBe(false);

            // 4) All 3 unpack orders for a 3-layer chain [fInstB, fInstC, fLeafNode]
            const makeSingleNodePrefab = (chainForLeaf: 'top-down' | 'intermediate' | 'bottom-up') => {
                if (chainForLeaf === 'top-down') {
                    return decodeOk([
                        'format: tprefab',
                        '',
                        '.:',
                        '  name: A',
                        '  id: a_root',
                        '',
                        'Leaf:',
                        `  id: ${derivedUnpackedFileId(derivedUnpackedFileId(fInstB, fInstC), fLeafNode)}`,
                    ].join('\n'), { kind: 'prefab' });
                }
                if (chainForLeaf === 'bottom-up') {
                    return decodeOk([
                        'format: tprefab',
                        '',
                        '.:',
                        '  name: A',
                        '  id: a_root',
                        '',
                        'Leaf:',
                        `  id: ${derivedUnpackedFileId(fInstB, derivedUnpackedFileId(fInstC, fLeafNode))}`,
                    ].join('\n'), { kind: 'prefab' });
                }
                // intermediate-only: PrefabB unpacked InstC -> Leaf in PrefabB has H(fInstC, fLeafNode),
                // while PrefabA still keeps InstB (fileId = fInstB)!
                const uuidB = '33333333-3333-4333-8333-333333333333';
                const prefabB = decodeOk([
                    'format: tprefab',
                    '',
                    '.:',
                    '  name: B',
                    '  id: b_root',
                    '',
                    'Leaf:',
                    `  id: ${derivedUnpackedFileId(fInstC, fLeafNode)}`,
                ].join('\n'), { kind: 'prefab' });
                return {
                    uuidB,
                    prefabB,
                    prefabA: decodeOk([
                        'format: tprefab',
                        '',
                        '.:',
                        '  name: A',
                        '  id: a_root',
                        '',
                        'InstB:',
                        `  instance: uuid://${uuidB}`,
                        `  id: ${fInstB}`,
                    ].join('\n'), {
                        kind: 'prefab',
                        prefabLoader: (k) => k === uuidB ? prefabB : undefined,
                    }),
                };
            };

            for (const order of ['top-down', 'bottom-up'] as const) {
                const prefabObjs = makeSingleNodePrefab(order) as any[];
                const res = tsceneToSceneJson([
                    'format: tscene',
                    '',
                    '.:',
                    '  name: S',
                    '',
                    'Hero:',
                    `  instance: uuid://${uuidA}`,
                    '',
                    'Hero/Leaf:',
                    `  id: [${fInstB}, ${fInstC}, ${fLeafNode}]`,
                    '  position: [3, 4, 5]',
                ].join('\n'), {
                    kind: 'scene',
                    prefabLoader: (k) => k === uuidA ? prefabObjs : undefined,
                });
                expect(res.ok).toBe(true);
                expect(res.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED)).toBe(true);
            }

            const inter = makeSingleNodePrefab('intermediate') as { uuidB: string; prefabB: any[]; prefabA: any[] };
            const interRes = tsceneToSceneJson([
                'format: tscene',
                '',
                '.:',
                '  name: S',
                '',
                'Hero:',
                `  instance: uuid://${uuidA}`,
                '',
                'Hero/InstB/Leaf:',
                `  id: [${fInstB}, ${fInstC}, ${fLeafNode}]`,
                '  position: [7, 8, 9]',
            ].join('\n'), {
                kind: 'scene',
                prefabLoader: (k) => (k === uuidA ? inter.prefabA : k === inter.uuidB ? inter.prefabB : undefined),
            });
            expect(interRes.ok).toBe(true);
            expect(interRes.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED)).toBe(true);

            // 5) Multi-hit ambiguity MUST fail with OVERRIDE_TARGET_CONFLICT
            const conflictPrefab = decodeOk([
                'format: tprefab',
                '',
                '.:',
                '  name: A',
                '  id: a_root',
                '',
                'NodeOne:',
                `  id: ${derivedUnpackedFileId(derivedUnpackedFileId(fInstB, fInstC), fLeafNode)}`,
                '',
                'NodeTwo:',
                `  id: ${derivedUnpackedFileId(fInstB, derivedUnpackedFileId(fInstC, fLeafNode))}`,
            ].join('\n'), { kind: 'prefab' });
            const conflictRes = tsceneToSceneJson([
                'format: tscene',
                '',
                '.:',
                '  name: S',
                '',
                'Hero:',
                `  instance: uuid://${uuidA}`,
                '',
                'Hero/NodeOne:',
                `  id: [${fInstB}, ${fInstC}, ${fLeafNode}]`,
                '  position: [1, 1, 1]',
            ].join('\n'), {
                kind: 'scene',
                prefabLoader: (k) => k === uuidA ? conflictPrefab : undefined,
            });
            expect(conflictRes.ok).toBe(false);
            expect(conflictRes.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT)).toBe(true);
        } finally {
            rmSync(projectPath, { recursive: true, force: true });
        }
    });

    it('tracks unified observedPrefabs (resolved .tprefab, glTF sub-asset, alias retargeting, legacy upgrade) and memoizes per-pass staleness checks', () => {
        const tmp = mkdtempSync(join(tmpdir(), 'cocos-prefab-staleness-'));
        const dbMap = (assetDbManagerModule as any).map as Record<string, any>;
        const prevDb = dbMap.assets;
        const prevInit = (assetConfig as any)._init;
        const prevCfg = (assetConfig as any)._assetConfig;

        try {
            const assetsDir = join(tmp, 'assets');
            const libDir = join(tmp, 'library');
            mkdirSync(assetsDir, { recursive: true });
            mkdirSync(libDir, { recursive: true });

            const UUID_P1 = 'aaaa1111-1111-4111-8111-111111111111';
            const UUID_P2 = 'aaaa2222-2222-4222-8222-222222222222';
            const UUID_MODEL = 'bbbb1111-1111-4111-8111-111111111111';
            const UUID_GLTF_SUB = `${UUID_MODEL}@d1932`;
            const UUID_S1 = 'cccc1111-1111-4111-8111-111111111111';
            const UUID_S2 = 'cccc2222-2222-4222-8222-222222222222';

            const p1File = join(assetsDir, 'P1.tprefab');
            const p2File = join(assetsDir, 'P2.tprefab');
            const modelFile = join(assetsDir, 'hero.gltf');
            const modelLibPrefix = join(libDir, UUID_GLTF_SUB.slice(0, 2), UUID_GLTF_SUB);
            mkdirSync(join(libDir, UUID_GLTF_SUB.slice(0, 2)), { recursive: true });
            const s1File = join(assetsDir, 'S1.tscene');
            const s2File = join(assetsDir, 'S2.tscene');

            writeFileSync(p1File, 'format: tprefab\n\n.:\n  name: P1\n  id: p1_root\n', 'utf8');
            writeFileSync(`${p1File}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: UUID_P1, userData: { alias: 'HeroPrefab' } }), 'utf8');
            writeFileSync(p2File, 'format: tprefab\n\n.:\n  name: P2\n  id: p2_root\n', 'utf8');
            writeFileSync(`${p2File}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: UUID_P2, userData: {} }), 'utf8');
            writeFileSync(modelFile, '{}', 'utf8');
            writeFileSync(`${modelFile}.meta`, JSON.stringify({
                ver: '1.0.0',
                importer: 'gltf',
                uuid: UUID_MODEL,
                userData: { alias: 'hero_gltf' },
                subMetas: { d1932: { importer: 'gltf-scene', uuid: UUID_GLTF_SUB, name: 'scene.prefab', userData: {} } },
            }), 'utf8');
            writeFileSync(`${modelLibPrefix}.json`, JSON.stringify([
                { __type__: 'cc.Prefab', _name: 'scene', data: { __id__: 1 } },
                { __type__: 'cc.Node', _name: 'MeshRoot', _children: [], _components: [], _prefab: { __id__: 2 } },
                { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, fileId: 'mesh_root_01' },
            ]), 'utf8');

            for (const [f, uuid, name] of [[s1File, UUID_S1, 'S1'], [s2File, UUID_S2, 'S2']] as const) {
                writeFileSync(f, [
                    'format: tscene',
                    '',
                    '.:',
                    `  name: ${name}`,
                    '',
                    'Hero:',
                    '  instance: asset://HeroPrefab',
                    '',
                    'Model:',
                    '  instance: asset://hero_gltf@scene.prefab',
                    '',
                ].join('\n'), 'utf8');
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

            const p1Asset = makeAsset(UUID_P1, 'db://assets/P1.tprefab', p1File, { userData: { alias: 'HeroPrefab' } });
            const p2Asset = makeAsset(UUID_P2, 'db://assets/P2.tprefab', p2File, { userData: {} });
            const modelAsset = makeAsset(UUID_MODEL, 'db://assets/hero.gltf', modelFile, JSON.parse(readFileSync(`${modelFile}.meta`, 'utf8')));
            const gltfSubAsset = makeAsset(UUID_GLTF_SUB, 'db://assets/hero.gltf@d1932', `${modelFile}@d1932`, { importer: 'gltf-scene', name: 'scene.prefab' }, modelLibPrefix);
            const s1Asset = makeAsset(UUID_S1, 'db://assets/S1.tscene', s1File, { userData: {} });
            const s2Asset = makeAsset(UUID_S2, 'db://assets/S2.tscene', s2File, { userData: {} });

            const path2asset = new Map<string, any>([
                [p1File, p1Asset],
                [p2File, p2Asset],
                [modelFile, modelAsset],
                [s1File, s1Asset],
                [s2File, s2Asset],
            ]);
            const uuid2asset = new Map<string, any>([
                [UUID_P1, p1Asset],
                [UUID_P2, p2Asset],
                [UUID_MODEL, modelAsset],
                [UUID_GLTF_SUB, gltfSubAsset],
                [UUID_S1, s1Asset],
                [UUID_S2, s2Asset],
            ]);
            const mockDb = {
                options: { name: 'assets', target: assetsDir },
                path2asset,
                uuid2asset,
                getAsset(key: string) { return this.uuid2asset.get(key) ?? this.path2asset.get(key) ?? null; },
            };
            dbMap.assets = mockDb;
            (assetConfig as any)._init = true;
            (assetConfig as any)._assetConfig = {
                root: tmp,
                assetDBList: [
                    { name: 'assets', target: assetsDir },
                    { name: 'internal', target: join(ENGINE_PATH, 'editor', 'assets') },
                ],
            };
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();
            invalidateMetaAliasCache();
            dropLiveAliasIndex(mockDb);

            const c1 = compileTsceneSource(s1Asset as any, 'scene');
            s1Asset.setData(CONSUMED_FACTS_KEY, c1.consumedFacts);
            const c2 = compileTsceneSource(s2Asset as any, 'scene');
            s2Asset.setData(CONSUMED_FACTS_KEY, c2.consumedFacts);

            expect(c1.consumedFacts.observedPrefabs?.some(f => f.key === UUID_P1)).toBe(true);
            expect(c1.consumedFacts.observedPrefabs?.some(f => f.key === 'asset://HeroPrefab')).toBe(true);
            expect(c1.consumedFacts.observedPrefabs?.some(f => f.key === UUID_GLTF_SUB)).toBe(true);

            // Per-pass memo cache deduplicates lookups across S1 and S2
            const cache = createTsceneStalenessCache();
            expect(isTsceneAssetStale(s1Asset, undefined, cache)).toBe(false);
            const entriesAfterS1 = cache.states.size;
            expect(entriesAfterS1).toBeGreaterThan(0);
            expect(isTsceneAssetStale(s2Asset, undefined, cache)).toBe(false);
            expect(cache.states.size).toBe(entriesAfterS1);

            // Legacy consumedFacts without observedPrefabs triggers one-time staleness upgrade
            const legacyFacts = { ...c1.consumedFacts };
            delete legacyFacts.observedPrefabs;
            s1Asset.setData(CONSUMED_FACTS_KEY, legacyFacts);
            expect(isTsceneAssetStale(s1Asset)).toBe(true);
            s1Asset.setData(CONSUMED_FACTS_KEY, c1.consumedFacts);

            // 1) Editing resolved .tprefab makes both scenes stale
            writeFileSync(p1File, 'format: tprefab\n\n.:\n  name: P1Edited\n  id: p1_root\n', 'utf8');
            expect(isTsceneAssetStale(s1Asset)).toBe(true);
            expect(isTsceneAssetStale(s2Asset)).toBe(true);
            writeFileSync(p1File, 'format: tprefab\n\n.:\n  name: P1\n  id: p1_root\n', 'utf8');
            expect(isTsceneAssetStale(s1Asset)).toBe(false);

            // 2) Editing glTF library/<subUuid>.json makes scene stale
            writeFileSync(`${modelLibPrefix}.json`, JSON.stringify([
                { __type__: 'cc.Prefab', _name: 'scene', data: { __id__: 1 } },
                { __type__: 'cc.Node', _name: 'MeshRootRenamed', _children: [], _components: [], _prefab: { __id__: 2 } },
                { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, fileId: 'mesh_root_01' },
            ]), 'utf8');
            expect(isTsceneAssetStale(s1Asset)).toBe(true);

            // Recompile S1 so it is fresh again
            const c1Fresh = compileTsceneSource(s1Asset as any, 'scene');
            s1Asset.setData(CONSUMED_FACTS_KEY, c1Fresh.consumedFacts);
            expect(isTsceneAssetStale(s1Asset)).toBe(false);

            // 3) Retargeting alias HeroPrefab from P1 -> P2 makes scene stale
            p1Asset.meta = { userData: {} };
            p2Asset.meta = { userData: { alias: 'HeroPrefab' } };
            dropLiveAliasIndex(mockDb);
            expect(isTsceneAssetStale(s1Asset)).toBe(true);
        } finally {
            dbMap.assets = prevDb;
            (assetConfig as any)._init = prevInit;
            (assetConfig as any)._assetConfig = prevCfg;
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();
            invalidateMetaAliasCache();
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('neutral multi-holder FILE_ID_DUPLICATE reports all 2-way & 3-way holders with line numbers regardless of paste order, with zero auto-fix', () => {
        const projectPath = makeProject('cocos-dup-file-id-');
        try {
            const dupId = 'shared_dup_id_01';

            // Paste ABOVE original AND 3-way duplicate
            const prefabPath = join(projectPath, 'assets', 'DupThree.tprefab');
            const text = [
                'format: tprefab',
                '',
                '.:',
                '  name: Root',
                '  id: root_01',
                '',
                'CopiedAbove:',
                `  id: ${dupId}`,
                '',
                'OriginalMiddle:',
                `  id: ${dupId}`,
                '',
                'CopiedBelow:',
                `  id: ${dupId}`,
                '',
            ].join('\n');
            writeFileSync(prefabPath, text, 'utf8');
            writeFileSync(
                `${prefabPath}.meta`,
                JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: 'dddd1111-1111-4111-8111-111111111111', userData: { alias: 'DupThree' } }),
                'utf8',
            );

            const decoded = tsceneToSceneJson(text, { kind: 'prefab' });
            expect(decoded.ok).toBe(false);
            const dupDiags = decoded.diagnostics.filter(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE);
            // Exactly ONE neutral diagnostic for the entire 3-way duplicate group!
            expect(dupDiags).toHaveLength(1);
            const diag = dupDiags[0];
            expect(diag.message).toContain('CopiedAbove (line 8)');
            expect(diag.message).toContain('OriginalMiddle (line 11)');
            expect(diag.message).toContain('CopiedBelow (line 14)');
            expect(diag.candidates).toEqual(['CopiedAbove', 'OriginalMiddle', 'CopiedBelow']);
            expect(diag.fix).toBeUndefined();

            // Order in message must be ascending line order (CopiedAbove < OriginalMiddle < CopiedBelow)
            expect(diag.message.indexOf('CopiedAbove')).toBeLessThan(diag.message.indexOf('OriginalMiddle'));
            expect(diag.message.indexOf('OriginalMiddle')).toBeLessThan(diag.message.indexOf('CopiedBelow'));

            // validate --fix must NOT mutate the file
            const val = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/DupThree.tprefab'], fix: true });
            expect(val.status).toBe('invalid');
            expect(readFileSync(prefabPath, 'utf8')).toBe(text);
        } finally {
            rmSync(projectPath, { recursive: true, force: true });
        }
    });

    it('prevents silent misbinding on same-path instance recreation, enforces $ref component type check, protects parentId address rekey & component renameKey duplicate keys, and resolves cross-layer kept mounts', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-unpack-misbind-'));
        try {
            mkdirSync(join(projectPath, 'assets'), { recursive: true });
            mkdirSync(join(projectPath, 'settings'), { recursive: true });
            writeFileSync(join(projectPath, 'settings', 'cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2));

            const uuidBtn = 'aaaa2222-2222-4222-8222-222222222222';
            const uuidPanel = 'bbbb2222-2222-4222-8222-222222222222';
            const uuidScene = 'cccc2222-2222-4222-8222-222222222222';

            const btnText = [
                'format: tprefab',
                '',
                '.:',
                '  name: Btn',
                '  id: f_btn_root',
                '',
                'Label:',
                '  id: f_btn_label',
                '  UITransform:',
                '    id: f_btn_ui',
                '  Sprite:',
                '    id: f_btn_sp1',
                '  Sprite~2:',
                '    id: f_btn_sp2',
                '',
            ].join('\n');
            writeFileSync(join(projectPath, 'assets', 'Btn.tprefab'), btnText, 'utf8');
            writeFileSync(
                join(projectPath, 'assets', 'Btn.tprefab.meta'),
                JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: uuidBtn, userData: { alias: 'Btn' } }),
            );

            // Step 1: Discover the implicit derived instance fileId for Panel/Btn BEFORE unpack
            const panelBeforeText = [
                'format: tprefab',
                '',
                '.:',
                '  name: Panel',
                '  id: f_panel_root',
                '',
                'Btn:',
                `  instance: uuid://${uuidBtn}`,
                '',
            ].join('\n');
            writeFileSync(join(projectPath, 'assets', 'Panel.tprefab'), panelBeforeText, 'utf8');
            writeFileSync(
                join(projectPath, 'assets', 'Panel.tprefab.meta'),
                JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: uuidPanel, userData: { alias: 'Panel' } }),
            );
            const btnRes = tsceneToSceneJson(btnText, { kind: 'prefab', sceneUuid: uuidBtn });
            expect(btnRes.ok).toBe(true);
            const btnJson = btnRes.ok ? btnRes.objects : [];
            const loaderBefore = (key: string) => (key === uuidBtn ? btnJson : undefined);
            const panelBeforeRes = tsceneToSceneJson(panelBeforeText, {
                kind: 'prefab',
                sceneUuid: uuidPanel,
                prefabLoader: loaderBefore,
            });
            expect(panelBeforeRes.ok).toBe(true);
            const panelBeforeJson = panelBeforeRes.ok ? panelBeforeRes.objects : [];
            const origInstObj = panelBeforeJson.find((o: any) => o?.__type__ === 'cc.PrefabInstance') as any;
            const fInstBtn = String(origInstObj.fileId);

            // --- Unpack Panel/Btn -> rename to OkBtn -> recreate new Panel/Btn WITHOUT explicit id ---
            // Decoder must auto-salt the new Btn instance so it does NOT reuse fInstBtn!
            const panelRecreatedText = [
                'format: tprefab',
                '',
                '.:',
                '  name: Panel',
                '  id: f_panel_root',
                '',
                'OkBtn:',
                `  id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_root')}`,
                '',
                'OkBtn/Label:',
                `  id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_label')}`,
                '  UITransform:',
                `    id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_ui')}`,
                '  Sprite:',
                `    id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_sp2')}`,
                '',
                'OkBtn/Badge:',
                '  id: f_existing_badge',
                '',
                'Btn:',
                `  instance: uuid://${uuidBtn}`,
                '',
            ].join('\n');
            const panelRecreatedRes = tsceneToSceneJson(panelRecreatedText, {
                kind: 'prefab',
                sceneUuid: uuidPanel,
                prefabLoader: loaderBefore,
            });
            expect(panelRecreatedRes.ok).toBe(true);
            const panelRecreatedJson = panelRecreatedRes.ok ? panelRecreatedRes.objects : [];
            const newInstObj = panelRecreatedJson.find((o: any) => o?.__type__ === 'cc.PrefabInstance') as any;
            expect(newInstObj.fileId).not.toBe(fInstBtn);

            // Downstream MainScene with old [fInstBtn, f_btn_label] must cleanly fold to OkBtn/Label (NOT new Btn!)
            const sceneText = [
                'format: tscene',
                '',
                '.:',
                '  name: S',
                '',
                'InstPanel:',
                `  instance: uuid://${uuidPanel}`,
                '',
                'InstPanel/Btn/Label:',
                `  id: [${fInstBtn}, f_btn_label]`,
                '  position: [7, 8, 0]',
                '',
            ].join('\n');
            const decAutoSalted = tsceneToSceneJson(sceneText, {
                kind: 'scene',
                sceneUuid: uuidScene,
                prefabLoader: k => (k === uuidBtn ? btnJson : k === uuidPanel ? panelRecreatedJson : undefined),
            });
            expect(decAutoSalted.ok).toBe(true);
            expect(decAutoSalted.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED && d.message.includes('InstPanel/OkBtn/Label'))).toBe(true);

            // --- Explicit id: fInstBtn on recreated Btn -> dual-hit OVERRIDE_TARGET_CONFLICT (no silent misbind!) ---
            const panelExplicitReuseText = panelRecreatedText.replace(
                `Btn:\n  instance: uuid://${uuidBtn}`,
                `Btn:\n  id: ${fInstBtn}\n  instance: uuid://${uuidBtn}`,
            );
            const panelExplicitReuseRes = tsceneToSceneJson(panelExplicitReuseText, {
                kind: 'prefab',
                sceneUuid: uuidPanel,
                prefabLoader: loaderBefore,
            });
            expect(panelExplicitReuseRes.ok).toBe(true);
            const panelExplicitReuseJson = panelExplicitReuseRes.ok ? panelExplicitReuseRes.objects : [];
            const decDualHit = tsceneToSceneJson(sceneText, {
                kind: 'scene',
                sceneUuid: uuidScene,
                prefabLoader: k => (k === uuidBtn ? btnJson : k === uuidPanel ? panelExplicitReuseJson : undefined),
            });
            expect(decDualHit.ok).toBe(false);
            expect(decDualHit.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT)).toBe(true);

            // --- $ref component type mismatch after unpack must report OVERRIDE_TARGET_CONFLICT and NOT rewrite component type on --fix ---
            const panelWrongTypeText = [
                'format: tprefab',
                '',
                '.:',
                '  name: Panel',
                '  id: f_panel_root',
                '',
                'OkBtn:',
                `  id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_root')}`,
                '',
                'OkBtn/Label:',
                `  id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_label')}`,
                '  UITransform:',
                `    id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_sp1')}`, // Sprite replaced by UITransform keeping old unpacked ID
                '',
            ].join('\n');
            writeFileSync(join(projectPath, 'assets', 'Panel.tprefab'), panelWrongTypeText, 'utf8');
            const refMismatchScene = [
                'format: tscene',
                '',
                '.:',
                '  name: RefMismatch',
                '',
                'InstPanel:',
                '  instance: asset://Panel',
                '',
                'Holder:',
                '  Camera:',
                `    targetTexture: { $ref: { node: InstPanel/Btn/Label, component: Sprite, id: [${fInstBtn}, f_btn_sp1] } }`,
                '',
            ].join('\n');
            writeFileSync(join(projectPath, 'assets', 'RefMismatch.tscene'), refMismatchScene, 'utf8');
            writeFileSync(
                join(projectPath, 'assets', 'RefMismatch.tscene.meta'),
                JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: uuidScene }),
            );
            const refMismatchVal = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/RefMismatch.tscene'], fix: true });
            expect(refMismatchVal.status).toBe('invalid');
            const refDiags = (refMismatchVal.files ?? []).flatMap(f => (typeof f === 'string' ? [] : f.diagnostics));
            expect(refDiags.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_CONFLICT)).toBe(true);
            // --fix must NOT have overwritten `component: Sprite` with `component: UITransform`!
            expect(readFileSync(join(projectPath, 'assets', 'RefMismatch.tscene'), 'utf8')).toContain('component: Sprite');

            // --- parentId folding into occupied virtual child & duplicate component key renameKey guard ---
            writeFileSync(join(projectPath, 'assets', 'Panel.tprefab'), panelRecreatedText.replace(`uuid://${uuidBtn}`, 'asset://Btn'), 'utf8');
            const parentAndCompScene = [
                'format: tscene',
                '',
                '.:',
                '  name: ParentAndComp',
                '',
                'InstPanel:',
                '  instance: asset://Panel',
                '',
                'InstPanel/Btn/Label:',
                `  id: [${fInstBtn}, f_btn_label]`,
                '  Sprite:',
                `    id: [${fInstBtn}, f_btn_sp1]`, // missing (deleted during unpack)
                '    enabled: false',
                '  Sprite~2:',
                `    id: [${fInstBtn}, f_btn_sp2]`, // unpacked -> now shifted to `Sprite` in Panel!
                '    enabled: false',
                '',
                '+InstPanel/Btn/Badge:',
                `  parentId: [${fInstBtn}, f_btn_root]`, // OkBtn ALREADY has virtual child `OkBtn/Badge`!
                '  position: [1, 2, 0]',
                '',
            ].join('\n');
            writeFileSync(join(projectPath, 'assets', 'ParentAndComp.tscene'), parentAndCompScene, 'utf8');
            writeFileSync(
                join(projectPath, 'assets', 'ParentAndComp.tscene.meta'),
                JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: 'dddd2222-2222-4222-8222-222222222222' }),
            );
            // Tolerant decode must succeed without overwriting OkBtn/Badge or dropping either node
            const decTolerant = tsceneToSceneJson(parentAndCompScene.replace('asset://Panel', `uuid://${uuidPanel}`), {
                kind: 'scene',
                tolerantOverrides: true,
                prefabLoader: k => (k === uuidBtn ? btnJson : k === uuidPanel ? panelRecreatedJson : undefined),
            });
            expect(decTolerant.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
            // validate --fix must NOT emit duplicate `Sprite:` key (which would trigger DUPLICATE_KEY rollback!)
            const fixRes = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/ParentAndComp.tscene'], fix: true });
            const fixedText = readFileSync(join(projectPath, 'assets', 'ParentAndComp.tscene'), 'utf8');
            const fixDiags = (fixRes.files ?? []).flatMap(f => (typeof f === 'string' ? [] : f.diagnostics));
            expect(fixDiags.some(d => d.code === DiagnosticCode.DUPLICATE_KEY)).toBe(false);
            // Both Sprite~2's id and +Badge's parentId were cleanly updated without reverting the file!
            expect(fixedText).toContain(`id: ${derivedUnpackedFileId(fInstBtn, 'f_btn_sp2')}`);
            expect(fixedText).toContain(`parentId: ${derivedUnpackedFileId(fInstBtn, 'f_btn_root')}`);
            // +InstPanel/Btn/Badge must NOT have been renamed to collide with virtual `InstPanel/OkBtn/Badge`!
            expect(fixedText).not.toContain('+InstPanel/OkBtn/Badge:');

            // --- Cross-layer mounted object under kept InstC matches downstream `[f_b, f_c, f_mp]` ---
            const uuidC = 'eeee2222-2222-4222-8222-222222222222';
            const uuidA = 'ffff2222-2222-4222-8222-222222222222';
            const cText = [
                'format: tprefab',
                '',
                '.:',
                '  name: C',
                '  id: f_c_root',
                '',
                'Slot:',
                '  id: f_c_slot',
                '',
            ].join('\n');
            const cRes = tsceneToSceneJson(cText, { kind: 'prefab', sceneUuid: uuidC });
            expect(cRes.ok).toBe(true);
            const cJson = cRes.ok ? cRes.objects : [];
            const newInstC = derivedUnpackedFileId('f_inst_b', 'f_inst_c');
            const newMountedPlain = derivedUnpackedFileId(newInstC, 'f_mp');
            const aAfterNonRecUnpack = [
                'format: tprefab',
                '',
                '.:',
                '  name: A',
                '  id: f_a_root',
                '',
                'InstC:',
                `  id: ${newInstC}`,
                `  instance: uuid://${uuidC}`,
                '',
                '+InstC/Slot/MountedPlain:',
                `  id: ${newMountedPlain}`,
                '  parentId: f_c_slot',
                '',
            ].join('\n');
            const aRes = tsceneToSceneJson(aAfterNonRecUnpack, {
                kind: 'prefab',
                sceneUuid: uuidA,
                prefabLoader: k => (k === uuidC ? cJson : undefined),
            });
            expect(aRes.ok).toBe(true);
            const aJson = aRes.ok ? aRes.objects : [];
            const crossMountScene = [
                'format: tscene',
                '',
                '.:',
                '  name: CrossMount',
                '',
                'InstA:',
                `  instance: uuid://${uuidA}`,
                '',
                'InstA/InstB/InstC/Slot/MountedPlain:',
                '  id: [f_inst_b, f_inst_c, f_mp]',
                '  position: [9, 9, 0]',
                '',
            ].join('\n');
            const decCross = tsceneToSceneJson(crossMountScene, {
                kind: 'scene',
                prefabLoader: k => (k === uuidC ? cJson : k === uuidA ? aJson : undefined),
            });
            expect(decCross.ok).toBe(true);
            expect(decCross.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_UNPACKED)).toBe(true);
        } finally {
            rmSync(projectPath, { recursive: true, force: true });
        }
    });
});
