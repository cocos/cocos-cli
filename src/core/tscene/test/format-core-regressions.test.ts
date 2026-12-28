import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as assetDbManager from '@cocos/asset-db/dist/libs/manager';
import {
    collectSubAssets,
    createAssetDBLookup,
    dropLiveAliasIndex,
    invalidateMetaAliasCache,
    isLiveAliasReserved,
    recordUnresolvedAliasDependents,
    resolveAssetReferencesForImporter,
} from '../../assets/asset-handler/utils/resolve-asset-references';
import { tsceneTextToSave } from '../../assets/asset-handler/assets/scene/tscene';
import assetManagerSingleton from '../../assets/manager/asset';
import assetConfig from '../../assets/asset-config';
import assetDBManagerSingleton from '../../assets/manager/asset-db';
import { Engine } from '../../engine';
import { GlobalPaths } from '../../../global';
import { MetadataProvider } from '../../metadata';
import { buildAssetIndex } from '../asset-index';
import { DiagnosticCode } from '../codes';
import { tsceneToSceneJson } from '../decode';
import { validate, validateStrict } from '../validation';

const enginePath = resolve(__dirname, '../../../../packages/engine');

describe('format-core regressions', () => {
    let projectPath: string;

    beforeAll(async () => {
        await MetadataProvider.prepare({ enginePath });
    });

    beforeEach(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'format-core-reg-'));
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
    });

    afterEach(() => {
        MetadataProvider.clearCaches();
        rmSync(projectPath, { recursive: true, force: true });
    });

    function writeAsset(
        relPath: string,
        meta: Record<string, unknown>,
        content = '',
    ): { file: string; metaFile: string; uuid: string } {
        const file = join(projectPath, 'assets', relPath);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
        const uuid = typeof meta.uuid === 'string' ? meta.uuid : randomUUID();
        const metaFile = `${file}.meta`;
        writeFileSync(metaFile, JSON.stringify({ ...meta, uuid }, null, 2));
        return { file, metaFile, uuid };
    }

    test('C-Fmt-9: suggestForAlias preserves @spriteFrame and @texture on unnamed default image sub-assets', () => {
        writeAsset('hero.png', {
            importer: 'image',
            userData: { alias: 'hero' },
            subMetas: {
                f9941: { importer: 'sprite-frame' },
                '6c48a': { importer: 'texture' },
            },
        });
        const index = buildAssetIndex({ projectPath, enginePath });

        const sf = index.lookupAlias('asset://Hero@spriteFrame');
        expect(sf.status).toBe('missing');
        if (sf.status === 'missing') {
            expect(sf.candidates[0]).toBe('asset://hero@spriteFrame');
            expect(sf.candidates).toContain('db://assets/hero.png@f9941');
        }

        const tex = index.lookupAlias('asset://Hero@texture');
        expect(tex.status).toBe('missing');
        if (tex.status === 'missing') {
            expect(tex.candidates[0]).toBe('asset://hero@texture');
            expect(tex.candidates).toContain('db://assets/hero.png@6c48a');
        }
    });

    test('NEW-11: db:// sub-asset lookup matches matchSubAsset (exact ID > unique name, no insertion-order first on duplicate names)', () => {
        const mainUuid = randomUUID();
        writeAsset('model.gltf', {
            uuid: mainUuid,
            importer: 'gltf',
            userData: { alias: 'model' },
            subMetas: {
                sub1: { importer: 'gltf-animation', name: 'Idle' },
                sub2: { importer: 'gltf-animation', name: 'Idle' },
                clash: { importer: 'gltf-mesh', name: 'Other' },
                otherId: { importer: 'gltf-mesh', name: 'clash' },
            },
        });
        const index = buildAssetIndex({ projectPath, enginePath });

        // Duplicate sub-asset names must NOT silently pick insertion-order first.
        expect(index.lookupPath('db://assets/model.gltf@Idle').status).toBe('subasset-missing');
        expect(index.lookupAlias('asset://model@Idle').status).toBe('subasset-missing');
        // Exact ID disambiguates.
        const byId = index.lookupPath('db://assets/model.gltf@sub2');
        expect(byId.status).toBe('found');
        if (byId.status === 'found') expect(byId.entry.uuid).toBe(`${mainUuid}@sub2`);
        // Exact ID takes precedence over subName (matching matchSubAsset).
        const idOverName = index.lookupPath('db://assets/model.gltf@clash');
        const aliasIdOverName = index.lookupAlias('asset://model@clash');
        expect(idOverName.status).toBe('found');
        expect(aliasIdOverName.status).toBe('found');
        if (idOverName.status === 'found' && aliasIdOverName.status === 'found') {
            expect(idOverName.entry.uuid).toBe(`${mainUuid}@clash`);
            expect(idOverName.entry.uuid).toBe(aliasIdOverName.entry.uuid);
        }

        // Verify live AssetDB lookup agrees identically.
        const prevMap = (assetDbManager as any).map;
        const fakeAsset = {
            uuid: mainUuid,
            url: 'db://assets/model.gltf',
            source: join(projectPath, 'assets/model.gltf'),
            meta: {
                importer: 'gltf',
                userData: { alias: 'model' },
                subMetas: {
                    sub1: { importer: 'gltf-animation', name: 'Idle', uuid: `${mainUuid}@sub1` },
                    sub2: { importer: 'gltf-animation', name: 'Idle', uuid: `${mainUuid}@sub2` },
                    clash: { importer: 'gltf-mesh', name: 'Other', uuid: `${mainUuid}@clash` },
                    otherId: { importer: 'gltf-mesh', name: 'clash', uuid: `${mainUuid}@otherId` },
                },
            },
        };
        const db = {
            options: { target: join(projectPath, 'assets') },
            path2asset: new Map([[fakeAsset.source, fakeAsset]]),
            uuid2asset: new Map([[mainUuid, fakeAsset]]),
            getAsset: (id: string) => (id === mainUuid ? fakeAsset : undefined),
        };
        (assetDbManager as any).map = { assets: db };
        try {
            const lookup = createAssetDBLookup();
            expect(lookup.resolvePath('db://assets/model.gltf@Idle').status).toBe('subasset-missing');
            const liveById = lookup.resolvePath('db://assets/model.gltf@sub2');
            expect(liveById.status).toBe('found');
            if (liveById.status === 'found') expect(liveById.target.uuid).toBe(`${mainUuid}@sub2`);
            const liveClash = lookup.resolvePath('db://assets/model.gltf@clash');
            expect(liveClash.status).toBe('found');
            if (liveClash.status === 'found') expect(liveClash.target.uuid).toBe(`${mainUuid}@clash`);
        } finally {
            dropLiveAliasIndex(db);
            (assetDbManager as any).map = prevMap;
        }
    });

    test('NEW-9: decodeAssetMapping lowercases only the UUID before @ and preserves case-sensitive sub-asset suffixes', () => {
        const upperUuid = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
        const tscene = [
            'format: tscene',
            '.: {name: Main}',
            'Cam: {Camera: {}}',
            `N: {Sprite: {spriteFrame: {__uuid__: "${upperUuid}@Red"}}}`,
            '',
        ].join('\n');
        const decoded = tsceneToSceneJson(tscene, { kind: 'scene', assetName: 'Main' });
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) return;
        const sprite = decoded.objects.find(o => o.__type__ === 'cc.Sprite') as Record<string, any>;
        expect(sprite._spriteFrame.__uuid__).toBe(`${upperUuid.toLowerCase()}@Red`);
    });

    test('C-Fmt-4: paired asset:// + conflicting UUID reports ASSET_REF_CONFLICT, bare asset:// in .mtl is fixed, and live .tscene importer keeps bare asset:// warning-free', () => {
        const hero = writeAsset('hero.png', {
            importer: 'image',
            userData: { alias: 'hero' },
            subMetas: {
                f9941: { importer: 'sprite-frame' },
                '6c48a': { importer: 'texture' },
            },
        });
        const villain = writeAsset('villain.png', {
            importer: 'image',
            userData: { alias: 'villain' },
            subMetas: {
                f9941: { importer: 'sprite-frame' },
                '6c48a': { importer: 'texture' },
            },
        });

        // (a) Bare asset:// in .mtl is flagged and fixed to db:// + __uuid__.
        const mtl = writeAsset('test.mtl', { importer: 'material' }, JSON.stringify({
            __type__: 'cc.Material',
            _props: [{ mainTexture: { __path__: 'asset://hero@texture' } }],
        }, null, 2));
        const beforeMtl = validate({ projectPath, enginePath, files: [mtl.file] });
        expect(beforeMtl.status).toBe('valid');
        if (beforeMtl.status !== 'error') {
            expect(beforeMtl.files[0].diagnostics).toContainEqual(expect.objectContaining({
                code: DiagnosticCode.UUID_UNPINNED,
            }));
        }
        const fixedMtl = validate({ projectPath, enginePath, files: [mtl.file], fix: true });
        expect(fixedMtl.status).toBe('valid');
        if (fixedMtl.status !== 'error') {
            expect(fixedMtl.fixes?.length).toBeGreaterThan(0);
            expect(fixedMtl.files[0].diagnostics).toEqual([]);
        }
        const parsedMtl = JSON.parse(readFileSync(mtl.file, 'utf8'));
        expect(parsedMtl._props[0].mainTexture).toEqual({
            __path__: 'db://assets/hero.png@6c48a',
            __uuid__: `${hero.uuid}@6c48a`,
        });

        // (b) Paired asset:// + wrong live UUID reports ASSET_REF_CONFLICT in both .mtl and .tscene.
        const conflictMtl = writeAsset('conflict.mtl', { importer: 'material' }, JSON.stringify({
            __type__: 'cc.Material',
            _props: [{ mainTexture: { __path__: 'asset://hero@texture', __uuid__: `${villain.uuid}@6c48a` } }],
        }, null, 2));
        const resConflictMtl = validate({ projectPath, enginePath, files: [conflictMtl.file] });
        expect(resConflictMtl.status).toBe('invalid');
        if (resConflictMtl.status !== 'error') {
            expect(resConflictMtl.files[0].diagnostics).toContainEqual(expect.objectContaining({
                code: DiagnosticCode.ASSET_REF_CONFLICT,
            }));
        }

        const conflictScene = writeAsset('Conflict.tscene', { importer: 'scene' }, [
            'format: tscene',
            '.: {name: Conflict}',
            'Cam: {Camera: {}}',
            `N: {Sprite: {spriteFrame: {path: asset://hero@spriteFrame, uuid: "${villain.uuid}@f9941"}}}`,
            '',
        ].join('\n'));
        const resConflictScene = validate({ projectPath, enginePath, files: [conflictScene.file] });
        expect(resConflictScene.status).toBe('invalid');
        if (resConflictScene.status !== 'error') {
            expect(resConflictScene.files[0].diagnostics).toContainEqual(expect.objectContaining({
                code: DiagnosticCode.ASSET_REF_CONFLICT,
            }));
        }

        // (c) Live .tscene importer (resolveAssetReferencesForImporter) does NOT pass requirePinnedUuidForAlias
        //     and leaves bare asset:// in .tscene completely warning-free!
        const prevMap = (assetDbManager as any).map;
        const fakeHero = {
            uuid: hero.uuid,
            url: 'db://assets/hero.png',
            source: hero.file,
            meta: {
                importer: 'image',
                userData: { alias: 'hero' },
                subMetas: { f9941: { importer: 'sprite-frame', uuid: `${hero.uuid}@f9941` } },
            },
        };
        const db = {
            options: { target: join(projectPath, 'assets') },
            path2asset: new Map([[fakeHero.source, fakeHero]]),
            uuid2asset: new Map([[hero.uuid, fakeHero]]),
            getAsset: (id: string) => (id === hero.uuid ? fakeHero : undefined),
        };
        (assetDbManager as any).map = { assets: db };
        try {
            const payload = [{ __type__: 'cc.Sprite', _spriteFrame: { __path__: 'asset://hero@spriteFrame' } }];
            const res = resolveAssetReferencesForImporter(
                { source: join(projectPath, 'assets/Main.tscene'), url: 'db://assets/Main.tscene' },
                payload,
            );
            expect(res.diagnostics).toEqual([]);
            expect((payload[0] as any)._spriteFrame.__uuid__).toBe(`${hero.uuid}@f9941`);
        } finally {
            dropLiveAliasIndex(db);
            (assetDbManager as any).map = prevMap;
        }
    });

    test('C-Fmt-5: no-arg invalidateMetaAliasCache preserves disk-written .meta aliases and unifies directory alias eligibility', () => {
        const hero = writeAsset('hero.png', { importer: 'image', userData: {} });
        const dirPath = join(projectPath, 'assets/ui');
        mkdirSync(dirPath, { recursive: true });
        writeFileSync(`${dirPath}.meta`, JSON.stringify({ uuid: randomUUID(), importer: 'directory', userData: { alias: 'ui_dir' } }));

        const prevMap = (assetDbManager as any).map;
        const fakeHero = {
            uuid: hero.uuid,
            url: 'db://assets/hero.png',
            source: hero.file,
            meta: { importer: 'image', userData: {} },
        };
        const fakeDir = {
            uuid: randomUUID(),
            url: 'db://assets/ui',
            source: dirPath,
            meta: { importer: 'directory', userData: { alias: 'ui_dir' } },
        };
        const db = {
            options: { target: join(projectPath, 'assets') },
            path2asset: new Map<string, any>([
                [fakeHero.source, fakeHero],
                [fakeDir.source, fakeDir],
            ]),
            uuid2asset: new Map<string, any>([
                [hero.uuid, fakeHero],
                [fakeDir.uuid, fakeDir],
            ]),
            getAsset: (id: string) => (id === hero.uuid ? fakeHero : id === fakeDir.uuid ? fakeDir : undefined),
        };
        (assetDbManager as any).map = { assets: db };
        try {
            const lookup = createAssetDBLookup();
            // Directory .meta alias is visible immediately in LiveAliasIndex (matching readLiveAssetAlias / AssetIndex).
            expect(isLiveAliasReserved(db, 'ui_dir')).toBe(true);
            expect(lookup.resolvePath('asset://hero').status).toBe('missing');

            // Write alias to disk .meta and invalidate that specific .meta file.
            writeFileSync(hero.metaFile, JSON.stringify({ uuid: hero.uuid, importer: 'image', userData: { alias: 'hero' } }));
            invalidateMetaAliasCache(hero.metaFile);
            expect(lookup.resolvePath('asset://hero').status).toBe('found');
            expect(isLiveAliasReserved(db, 'hero')).toBe(true);

            // No-arg invalidateMetaAliasCache() (called by reconcileStaleTsceneAssets) must NOT wipe disk-written alias!
            invalidateMetaAliasCache();
            expect(lookup.resolvePath('asset://hero').status).toBe('found');
            expect(isLiveAliasReserved(db, 'hero')).toBe(true);
            expect(isLiveAliasReserved(db, 'ui_dir')).toBe(true);
        } finally {
            dropLiveAliasIndex(db);
            (assetDbManager as any).map = prevMap;
        }
    });

    test('C-Fmt-6: createLiveAliasResolver skips duplicate aliases (no save crash), handles nested sub-assets, and _reconcileAfterAssetMutation reimports .tprefab alias dependents', () => {
        const u1 = randomUUID();
        const u2 = randomUUID();
        const nestedUuid = randomUUID();
        const aFile = writeAsset('a.wav', { uuid: u1, importer: 'audio-clip', userData: { alias: 'dup' } });
        const bFile = writeAsset('b.wav', { uuid: u2, importer: 'audio-clip', userData: { alias: 'dup' } });
        const modelFile = writeAsset('char.gltf', {
            uuid: nestedUuid,
            importer: 'gltf',
            userData: { alias: 'char' },
            subMetas: {
                outer: {
                    importer: 'gltf-scene',
                    name: 'Outer',
                    subMetas: {
                        inner: { importer: 'audio-clip', name: 'Inner' },
                    },
                },
            },
        });
        const sceneFile = writeAsset('Main.tscene', { importer: 'scene' }, 'format: tscene\n.: {name: Main}\nCam: {Camera: {}}\n');

        const fakeA = { uuid: u1, url: 'db://assets/a.wav', source: aFile.file, meta: { importer: 'audio-clip', userData: { alias: 'dup' } } };
        const fakeB = { uuid: u2, url: 'db://assets/b.wav', source: bFile.file, meta: { importer: 'audio-clip', userData: { alias: 'dup' } } };
        const fakeModel = {
            uuid: nestedUuid,
            url: 'db://assets/char.gltf',
            source: modelFile.file,
            meta: {
                importer: 'gltf',
                userData: { alias: 'char' },
                subMetas: {
                    outer: {
                        importer: 'gltf-scene',
                        name: 'Outer',
                        uuid: `${nestedUuid}@outer`,
                        subMetas: {
                            inner: { importer: 'audio-clip', name: 'Inner', uuid: `${nestedUuid}@outer@inner` },
                        },
                    },
                },
            },
        };

        // Nested sub-assets are collected recursively.
        const subs = collectSubAssets(fakeModel);
        expect(subs.map(s => s.subId)).toEqual(['outer', 'outer@inner']);

        const prevMap = (assetDbManager as any).map;
        const assetConfigSpy = jest.spyOn(assetConfig, 'data', 'get').mockReturnValue({ root: projectPath } as any);
        const engineInfoSpy = jest.spyOn(Engine, 'getInfo').mockReturnValue({ typescript: { path: enginePath } } as any);
        const enginePathSpy = jest.spyOn(GlobalPaths, 'enginePath', 'get').mockReturnValue(enginePath);
        const db = {
            options: { target: join(projectPath, 'assets') },
            path2asset: new Map<string, any>([
                [fakeA.source, fakeA],
                [fakeB.source, fakeB],
                [fakeModel.source, fakeModel],
            ]),
            uuid2asset: new Map<string, any>([
                [u1, fakeA],
                [u2, fakeB],
                [nestedUuid, fakeModel],
            ]),
            getAsset: (id: string) => db.uuid2asset.get(id),
        };
        (assetDbManager as any).map = { assets: db };
        try {
            const objects = [
                { __type__: 'cc.SceneAsset', _name: 'Main', scene: { __id__: 1 } },
                { __type__: 'cc.Scene', _name: 'Main', _children: [{ __id__: 2 }, { __id__: 4 }] },
                { __type__: 'cc.Node', _name: 'Audio', _parent: { __id__: 1 }, _components: [{ __id__: 3 }] },
                { __type__: 'cc.AudioSource', node: { __id__: 2 }, _clip: { __uuid__: u1 } },
                { __type__: 'cc.Node', _name: 'NestedAudio', _parent: { __id__: 1 }, _components: [{ __id__: 5 }] },
                { __type__: 'cc.AudioSource', node: { __id__: 4 }, _clip: { __uuid__: `${nestedUuid}@outer@inner` } },
            ];
            const saved = tsceneTextToSave(
                { uuid: sceneFile.uuid, url: 'db://assets/Main.tscene', source: sceneFile.file, basename: 'Main' } as any,
                'scene',
                JSON.stringify(objects),
                () => null,
            );
            // Must NOT emit ambiguous asset://dup (which would crash semantic equivalence); falls back to uuid://.
            expect(saved).not.toContain('asset://dup');
            expect(saved).toContain(`uuid://${u1}`);
            // Nested sub-asset resolves via recursive collectSubAssets to asset://char@Outer@Inner.
            expect(saved).toContain('asset://char@Outer@Inner');
        } finally {
            dropLiveAliasIndex(db);
            (assetDbManager as any).map = prevMap;
            assetConfigSpy.mockRestore();
            engineInfoSpy.mockRestore();
            enginePathSpy.mockRestore();
        }

        // Verify _reconcileAfterAssetMutation reimports .tprefab alias dependents instead of returning early.
        const weaponFile = writeAsset('Weapon.tprefab', { importer: 'prefab', userData: { alias: 'Weapon' } }, 'format: tprefab\n.: {name: Weapon}\n');
        const enemyFile = writeAsset('Enemy.tprefab', { importer: 'prefab', userData: { alias: 'Enemy' } }, 'format: tprefab\n.: {name: Enemy}\n');
        const reimportMock = jest.fn().mockResolvedValue(undefined);
        const enemyAsset = { uuid: enemyFile.uuid, url: 'db://assets/Enemy.tprefab', source: enemyFile.file, meta: { importer: 'prefab' } };
        const weaponAsset = { uuid: weaponFile.uuid, url: 'db://assets/Weapon.tprefab', source: weaponFile.file, meta: { importer: 'prefab', userData: { alias: 'Weapon' } } };
        const prevDbMap = assetDBManagerSingleton.assetDBMap;
        assetDBManagerSingleton.assetDBMap = {
            assets: {
                path2asset: new Map([[enemyFile.file, enemyAsset], [weaponFile.file, weaponAsset]]),
                reimport: reimportMock,
            },
        } as any;
        try {
            recordUnresolvedAliasDependents(enemyFile.file, ['Weapon']);
            (assetManagerSingleton as any)._reconcileAfterAssetMutation(weaponAsset);
            expect(reimportMock).toHaveBeenCalledWith(enemyFile.uuid);
        } finally {
            recordUnresolvedAliasDependents(enemyFile.file, []);
            assetDBManagerSingleton.assetDBMap = prevDbMap;
        }
    });

    test('C-Fmt-1: closed-roster project does NOT trigger extra runtime extraction in validateStrict', async () => {
        const scriptFile = join(projectPath, 'assets/Normal.ts');
        writeFileSync(scriptFile, [
            "import { _decorator, Component } from 'cc';",
            'const { ccclass } = _decorator;',
            "@ccclass('Normal')",
            'export class Normal extends Component {}',
        ].join('\n'));
        writeFileSync(`${scriptFile}.meta`, JSON.stringify({ importer: 'typescript', uuid: randomUUID() }));
        const sceneFile = writeAsset('Main.tscene', { importer: 'scene' }, [
            'format: tscene',
            '.: {name: Main}',
            'Cam: {Camera: {}}',
            'N: {Normal: {}}',
            '',
        ].join('\n'));
        const extract = jest.fn();
        const res = await validateStrict(
            { projectPath, enginePath, files: [sceneFile.file], runtimeContext: {} as any },
            extract as any,
        );
        expect(res.status).toBe('valid');
        expect(extract).not.toHaveBeenCalled();
    });
});
