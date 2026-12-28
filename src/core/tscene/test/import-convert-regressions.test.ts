import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { copyAssetSource, planAssetImportRemap, resetAssetImportPlans } from '../../assets/manager/asset-copy';
import utils from '../../base/utils';
import type { MetadataView } from '../../metadata';
import { buildAssetIndex } from '../asset-index';
import { editTextYamlAssetScalars, editTsceneAssets, replaceTsceneUuidScalars } from '../asset-paths';
import { assetFragment } from '../common';
import { convertAssets, rewriteAssetUrlReferences } from '../convert';
import { backfillTsceneAnchors, projectAnchoredAssetScalarEdits } from '../validation/surgical-fix';
import { parseYamlSubset } from '../yaml-subset';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');

function put(root: string, rel: string, body: string, meta?: object): string {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, 'utf8');
    if (meta) {
        writeFileSync(`${full}.meta`, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    }
    return full;
}

const SIMPLE_PREFAB_JSON = (name = 'Hero', fileId = 'heroRootFileId123456') =>
    `${JSON.stringify([
        { __type__: 'cc.Prefab', _name: name, data: { __id__: 1 } },
        {
            __type__: 'cc.Node',
            _name: name,
            _children: [],
            _components: [],
            _prefab: { __id__: 2 },
        },
        {
            __type__: 'cc.PrefabInfo',
            root: { __id__: 1 },
            asset: { __id__: 0 },
            fileId,
        },
    ], null, 2)}\n`;

describe('import / copy / convert / surgical-fix regressions (11 items)', () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        resetAssetImportPlans();
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    // 1. llsansun #1: partial import alias hijacking prevention + final ownership check
    it('[llsansun #1] reserves unselected external aliases and preserves both resolved UUIDs after import', async () => {
        const root = makeTempDir('reg-llsansun-1-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');
        put(root, 'settings/cocos.config.json', '{"sceneFormat":"text"}');

        const hallSceneUuid = '10000000-0000-4000-8000-000000000001';
        const bgmHallUuid = '20000000-0000-4000-8000-000000000002';
        const externalWavUuid = '30000000-0000-4000-8000-000000000003';
        const targetExistingHallUuid = '40000000-0000-4000-8000-000000000004';
        const bgmDirUuid = '50000000-0000-4000-8000-000000000005';

        // Source project: bgm/Hall.tscene references both internal asset://hall (bgm/hall.wav)
        // and unselected external asset://bgm/hall (external.wav, ONLY in source).
        mkdirSync(join(sourceRoot, 'bgm'), { recursive: true });
        writeFileSync(join(sourceRoot, 'bgm.meta'), `${JSON.stringify({ uuid: bgmDirUuid, importer: 'directory' }, null, 2)}\n`, 'utf8');
        put(sourceRoot, 'bgm/Hall.tscene', [
            'format: tscene',
            'version: 2',
            '.:',
            '  name: Hall',
            'A:',
            '  AudioSource:',
            '    clip: asset://hall',
            'B:',
            '  AudioSource:',
            '    clip: asset://bgm/hall',
            '',
        ].join('\n'), { uuid: hallSceneUuid, importer: 'scene', userData: { alias: 'HallScene' } });
        put(sourceRoot, 'bgm/hall.wav', 'RIFF-bgm', { uuid: bgmHallUuid, importer: 'audio-clip', userData: { alias: 'hall' } });
        put(sourceRoot, 'external.wav', 'RIFF-ext', { uuid: externalWavUuid, importer: 'audio-clip', userData: { alias: 'bgm/hall' } });

        // Target project already has existing_hall.wav with alias "Hall" (case-insensitively colliding with "hall"),
        // and does NOT have external.wav pre-installed.
        put(assetsRoot, 'existing_hall.wav', 'RIFF-target-hall', {
            uuid: targetExistingHallUuid,
            importer: 'audio-clip',
            userData: { alias: 'Hall' },
        });

        // Partial import: select only bgm/ with checkProjectFormat: true, leaving external.wav unselected.
        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            selections: [{ source: 'bgm', target: 'bgm' }],
            checkProjectFormat: true,
        });
        expect(preflight.ok).toBe(true);
        if (!preflight.ok) return;

        // bgm/hall.wav must NOT be allocated alias "bgm/hall" (which belongs to unselected external.wav).
        const remappedAlias = preflight.plan.aliasMap['hall'];
        expect(remappedAlias).toBeDefined();
        expect(remappedAlias.toLowerCase()).not.toBe('bgm/hall');
        expect(remappedAlias.toLowerCase()).not.toBe('hall');
        expect(preflight.plan.externalRefs).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    target: 'bgm/Hall.tscene',
                    ref: 'asset://bgm/hall',
                    sourceOwner: 'external.wav',
                    sourceUuid: externalWavUuid,
                }),
            ]),
        );

        const applied = await preflight.plan.apply();
        expect(applied.ok).toBe(true);

        // Verify A resolves to bgm/hall.wav's new UUID and B remains unresolved (missing), NOT hijacked to A's clip.
        const index = buildAssetIndex({ projectPath: root, enginePath: ENGINE_PATH });
        const importedScene = readFileSync(join(assetsRoot, 'bgm/Hall.tscene'), 'utf8');
        expect(importedScene).toContain(`clip: asset://${remappedAlias}`);
        expect(importedScene).toContain('clip: asset://bgm/hall');

        const resolvedA = index.lookupAlias(`asset://${remappedAlias}`);
        const resolvedB = index.lookupAlias('asset://bgm/hall');
        expect(resolvedA.status).toBe('found');
        if (resolvedA.status === 'found') {
            expect(resolvedA.entry.uuid).toBe(preflight.plan.uuidMap[bgmHallUuid]);
        }
        expect(resolvedB.status).toBe('missing');
    });

    it('[llsansun #1] case-typo external ref asset://HERO does not evict a selected asset own hero alias', async () => {
        const root = makeTempDir('reg-llsansun-1-casetypo-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');
        mkdirSync(assetsRoot, { recursive: true });

        const heroUuid = '10000000-0000-4000-8000-000000000021';
        const sceneUuid = '10000000-0000-4000-8000-000000000022';

        put(sourceRoot, 'hero.wav', 'RIFF', { uuid: heroUuid, importer: 'audio-clip', userData: { alias: 'hero' } });
        put(sourceRoot, 'Main.tscene', [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            '    clip: asset://HERO',
            '',
        ].join('\n'), { uuid: sceneUuid, importer: 'scene' });

        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            selections: [
                { source: 'hero.wav', target: 'hero.wav' },
                { source: 'Main.tscene', target: 'Main.tscene' },
            ],
        });
        expect(preflight.ok).toBe(true);
        if (!preflight.ok) return;
        expect(preflight.plan.aliasMap['hero']).toBe('hero');
    });

    it('[llsansun #1] rejects overwrite plan when preserved destination alias would hijack an unselected external alias ref', async () => {
        const root = makeTempDir('reg-llsansun-1-overwrite-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');

        const hallSceneUuid = '10000000-0000-4000-8000-000000000011';
        const bgmHallUuid = '20000000-0000-4000-8000-000000000012';
        const externalWavUuid = '30000000-0000-4000-8000-000000000013';
        const dstWavUuid = '40000000-0000-4000-8000-000000000014';

        put(sourceRoot, 'Hall.tscene', [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            '    clip: asset://hall',
            'B:',
            '  AudioSource:',
            '    clip: asset://bgm/hall',
            '',
        ].join('\n'), { uuid: hallSceneUuid, importer: 'scene' });
        put(sourceRoot, 'bgm/hall.wav', 'RIFF-bgm', { uuid: bgmHallUuid, importer: 'audio-clip', userData: { alias: 'hall' } });
        put(sourceRoot, 'external.wav', 'RIFF-ext', { uuid: externalWavUuid, importer: 'audio-clip', userData: { alias: 'bgm/hall' } });

        // Target file being overwritten already owns alias "bgm/hall" with a different UUID.
        put(assetsRoot, 'bgm/hall.wav', 'RIFF-old', { uuid: dstWavUuid, importer: 'audio-clip', userData: { alias: 'bgm/hall' } });

        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            overwrite: true,
            selections: [
                { source: 'Hall.tscene', target: 'Hall.tscene' },
                { source: 'bgm/hall.wav', target: 'bgm/hall.wav' },
            ],
        });
        expect(preflight.ok).toBe(false);
        if (!preflight.ok) {
            expect(preflight.conflicts).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ code: 'AMBIGUOUS_REFERENCE', path: 'Hall.tscene' }),
                ]),
            );
        }
    });

    // 2. C-Fmt-8: copyAssetSource(..., { overwrite: true }) preserves destination .meta alias
    it('[C-Fmt-8] copyAssetSource with overwrite:true preserves existing destination .meta alias', async () => {
        const root = makeTempDir('reg-cfmt-8-');
        const assetsRoot = join(root, 'assets');
        put(root, 'settings/cocos.config.json', '{"sceneFormat":"text"}');

        const srcPath = put(assetsRoot, 'Src.tprefab', 'format: tprefab\nversion: 2\n.:\n  name: Src\n', {
            uuid: '11111111-1111-4111-8111-111111111111',
            importer: 'prefab',
            userData: { alias: 'Src' },
        });
        const dstPath = put(assetsRoot, 'Dst.tprefab', 'format: tprefab\nversion: 2\n.:\n  name: Dst\n', {
            uuid: '22222222-2222-4222-8222-222222222222',
            importer: 'prefab',
            userData: { alias: 'Dst' },
        });

        const tx = await copyAssetSource(srcPath, dstPath, { overwrite: true });
        await tx.finalize();

        const dstMeta = JSON.parse(readFileSync(`${dstPath}.meta`, 'utf8'));
        expect(dstMeta.userData?.alias).toBe('Dst');
    });

    // 3. NEW-2: JSON import rewritePayload remaps __path__ (db:// and asset://) alongside UUIDs
    it('[NEW-2] JSON import remaps __path__ db:// and asset:// strings alongside UUID replacement', async () => {
        const root = makeTempDir('reg-new-2-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');

        const texUuid = '11111111-2222-4333-8444-555555555551';
        const mtlUuid = '11111111-2222-4333-8444-555555555552';
        const existingTexUuid = '11111111-2222-4333-8444-555555555553';

        put(assetsRoot, 'existing.png', 'png', { uuid: existingTexUuid, importer: 'image', userData: { alias: 'heroTex' } });
        put(sourceRoot, 'old/hero.png', 'png-src', {
            uuid: texUuid,
            importer: 'image',
            userData: { alias: 'heroTex' },
            subMetas: { f9941: { id: 'f9941', uuid: `${texUuid}@f9941` } },
        });
        put(sourceRoot, 'old/mat.mtl', JSON.stringify({
            __type__: 'cc.Material',
            _props: [
                {
                    mainTexture: {
                        __uuid__: `${texUuid}@f9941`,
                        __path__: 'db://assets/old/hero.png@f9941',
                    },
                    aliasTexture: {
                        __uuid__: texUuid,
                        __path__: 'asset://heroTex@spriteFrame',
                    },
                    literalLabel: 'db://assets/old/hero.png',
                },
            ],
        }, null, 2), { uuid: mtlUuid, importer: 'material' });

        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            selections: [{ source: 'old', target: 'imported' }],
        });
        expect(preflight.ok).toBe(true);
        if (!preflight.ok) return;

        const applied = await preflight.plan.apply();
        expect(applied.ok).toBe(true);

        const newTexUuid = preflight.plan.uuidMap[texUuid];
        const newAlias = preflight.plan.aliasMap['heroTex'];
        const rewrittenMtl = JSON.parse(readFileSync(join(assetsRoot, 'imported/mat.mtl'), 'utf8'));
        expect(rewrittenMtl._props[0].mainTexture.__uuid__).toBe(`${newTexUuid}@f9941`);
        expect(rewrittenMtl._props[0].mainTexture.__path__).toBe('db://assets/imported/hero.png@f9941');
        expect(rewrittenMtl._props[0].aliasTexture.__uuid__).toBe(newTexUuid);
        expect(rewrittenMtl._props[0].aliasTexture.__path__).toBe(`asset://${newAlias}@spriteFrame`);
        // Non-__path__ literal strings should remain untouched.
        expect(rewrittenMtl._props[0].literalLabel).toBe('db://assets/old/hero.png');
    });

    // 4. NEW-3: Normalize uppercase and compressed uuid:// references in .tscene
    it('[NEW-3] remaps uppercase and compressed uuid:// refs in .tscene without misclassifying as external', async () => {
        const root = makeTempDir('reg-new-3-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');
        mkdirSync(assetsRoot, { recursive: true });

        const clipUuid = 'abcdef12-3456-4789-abcd-ef1234567890';
        const sceneUuid = '12345678-1234-4123-8123-1234567890ab';
        const upperUuid = clipUuid.toUpperCase();
        const compressedUuid = utils.UUID.compressUUID(clipUuid, true);

        put(sourceRoot, 'pkg/bgm.wav', 'RIFF', {
            uuid: clipUuid,
            importer: 'audio-clip',
            subMetas: { f9941: { id: 'f9941', uuid: `${clipUuid}@f9941` } },
        });
        put(sourceRoot, 'pkg/Main.tscene', [
            'format: tscene',
            'version: 2',
            'A:',
            `  upper: uuid://${upperUuid}`,
            `  upperSub: uuid://${upperUuid}@f9941`,
            `  compressed: uuid://${compressedUuid}`,
            `  compressedSub: uuid://${compressedUuid}@f9941`,
            '',
        ].join('\n'), { uuid: sceneUuid, importer: 'scene' });

        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            selections: [{ source: 'pkg', target: 'dest' }],
        });
        expect(preflight.ok).toBe(true);
        if (!preflight.ok) return;

        expect(preflight.plan.externalRefs).toEqual([]);
        const applied = await preflight.plan.apply();
        expect(applied.ok).toBe(true);

        const newClipUuid = preflight.plan.uuidMap[clipUuid];
        const rewritten = readFileSync(join(assetsRoot, 'dest/Main.tscene'), 'utf8');
        expect(rewritten).toContain(`upper: uuid://${newClipUuid}`);
        expect(rewritten).toContain(`upperSub: uuid://${newClipUuid}@f9941`);
        expect(rewritten).toContain(`compressed: uuid://${newClipUuid}`);
        expect(rewritten).toContain(`compressedSub: uuid://${newClipUuid}@f9941`);
    });

    // 5. NEW-4: Scan and remap YAML mapping-form asset references ({__uuid__: ...})
    it('[NEW-4] scans and remaps YAML mapping-form asset refs ({__uuid__: ...}) during text import', async () => {
        const root = makeTempDir('reg-new-4-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');
        mkdirSync(assetsRoot, { recursive: true });

        const selectedUuid = 'aaaaaaaa-1111-4111-8111-111111111111';
        const externalUuid = 'bbbbbbbb-2222-4222-8222-222222222222';
        const sceneUuid = 'cccccccc-3333-4333-8333-333333333333';

        put(sourceRoot, 'pkg/bgm.wav', 'RIFF', { uuid: selectedUuid, importer: 'audio-clip' });
        put(sourceRoot, 'unselected.wav', 'RIFF-ext', { uuid: externalUuid, importer: 'audio-clip' });
        put(sourceRoot, 'pkg/Main.tscene', [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            `    clip: {__uuid__: ${selectedUuid}}`,
            'B:',
            '  AudioSource:',
            '    clip:',
            `      __uuid__: ${selectedUuid}`,
            '      __expectedType__: cc.AudioClip',
            'C:',
            '  AudioSource:',
            `    clip: {__uuid__: ${externalUuid}}`,
            '',
        ].join('\n'), { uuid: sceneUuid, importer: 'scene' });

        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            selections: [{ source: 'pkg', target: 'dest' }],
        });
        expect(preflight.ok).toBe(true);
        if (!preflight.ok) return;

        // External mapping-form ref must be detected and reported in externalRefs.
        expect(preflight.plan.externalRefs).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    target: 'dest/Main.tscene',
                    ref: `uuid://${externalUuid}`,
                    sourceOwner: 'unselected.wav',
                    sourceUuid: externalUuid,
                }),
            ]),
        );

        const applied = await preflight.plan.apply();
        expect(applied.ok).toBe(true);

        const newSelectedUuid = preflight.plan.uuidMap[selectedUuid];
        const rewritten = readFileSync(join(assetsRoot, 'dest/Main.tscene'), 'utf8');
        expect(rewritten).not.toContain(selectedUuid);
        expect(rewritten).toContain(`clip: {__uuid__: ${newSelectedUuid}}`);
        expect(rewritten).toContain(`__uuid__: ${newSelectedUuid}`);
        // External ref stays unchanged.
        expect(rewritten).toContain(`clip: {__uuid__: ${externalUuid}}`);
    });

    // 6. NEW-5: selectedPath() boundary check + slash sub-asset selectors with #frag@f9941
    it('[NEW-5] avoids treating unselected A.png@foo.png as sub-asset of A.png and remaps slash sub-asset selectors cleanly', async () => {
        const root = makeTempDir('reg-new-5-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');
        mkdirSync(assetsRoot, { recursive: true });

        const aUuid = '11111111-aaaa-4aaa-8aaa-111111111111';
        const otherUuid = '22222222-bbbb-4bbb-8bbb-222222222222';
        const sceneUuid = '33333333-cccc-4ccc-8ccc-333333333333';
        const slashFrag = assetFragment('db://assets/A.png/spriteFrame', `${aUuid}@f9941`)!;

        put(sourceRoot, 'A.png', 'png-a', {
            uuid: aUuid,
            importer: 'image',
            subMetas: { f9941: { id: 'f9941', uuid: `${aUuid}@f9941` } },
        });
        put(sourceRoot, 'A.png@foo.png', 'png-other', {
            uuid: otherUuid,
            importer: 'image',
        });
        put(sourceRoot, 'Main.tscene', [
            'format: tscene',
            'version: 2',
            'A:',
            `  slashPinned: db://assets/A.png/spriteFrame#${slashFrag}`,
            '  slashPlain: db://assets/A.png/texture',
            '  unselectedFile: db://assets/A.png@foo.png',
            '',
        ].join('\n'), { uuid: sceneUuid, importer: 'scene' });

        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            selections: [
                { source: 'A.png', target: 'B.png' },
                { source: 'Main.tscene', target: 'Main.tscene' },
            ],
        });
        expect(preflight.ok).toBe(true);
        if (!preflight.ok) return;

        // Unselected A.png@foo.png must be classified as external, NOT rewritten to B.png@foo.png.
        expect(preflight.plan.externalRefs).toEqual([
            expect.objectContaining({
                target: 'Main.tscene',
                ref: 'db://assets/A.png@foo.png',
                sourceOwner: 'A.png@foo.png',
                sourceUuid: otherUuid,
            }),
        ]);

        const applied = await preflight.plan.apply();
        expect(applied.ok).toBe(true);

        const newAUuid = preflight.plan.uuidMap[aUuid];
        const expectedNewFrag = assetFragment('db://assets/B.png/spriteFrame', `${newAUuid}@f9941`)!;
        const rewritten = readFileSync(join(assetsRoot, 'Main.tscene'), 'utf8');
        expect(rewritten).toContain(`slashPinned: db://assets/B.png/spriteFrame#${expectedNewFrag}`);
        expect(rewritten).toContain('slashPlain: db://assets/B.png/texture');
        expect(rewritten).toContain('unselectedFile: db://assets/A.png@foo.png');
        expect(rewritten).not.toContain('B.png@foo.png');
    });

    // 7. NEW-7: copyAssetSource() remaps .ts script CIDs in copied .tscene/.tprefab
    it('[NEW-7] copyAssetSource remaps regenerated .ts script CIDs in copied .tscene files', async () => {
        const root = makeTempDir('reg-new-7-');
        const assetsRoot = join(root, 'assets');
        put(root, 'settings/cocos.config.json', '{"sceneFormat":"text"}');

        const scriptUuid = '44444444-1111-4111-8111-111111111111';
        const oldCid = utils.UUID.compressUUID(scriptUuid, true);
        const sceneUuid = '55555555-2222-4222-8222-222222222222';
        const dirUuid = '66666666-3333-4333-8333-333333333333';

        mkdirSync(join(assetsRoot, 'orig'), { recursive: true });
        writeFileSync(join(assetsRoot, 'orig.meta'), `${JSON.stringify({ uuid: dirUuid, importer: 'directory' }, null, 2)}\n`, 'utf8');
        put(assetsRoot, 'orig/Hero.ts', 'export class Hero {}', {
            uuid: scriptUuid,
            importer: 'typescript',
        });
        put(assetsRoot, 'orig/Main.tscene', [
            'format: tscene',
            'version: 2',
            'Hero:',
            '  HeroComp: {}',
            '$types:',
            `  HeroComp: ${oldCid}`,
            '',
        ].join('\n'), { uuid: sceneUuid, importer: 'scene' });

        const tx = await copyAssetSource(join(assetsRoot, 'orig'), join(assetsRoot, 'copied'));
        await tx.finalize();

        const copiedScriptMeta = JSON.parse(readFileSync(join(assetsRoot, 'copied/Hero.ts.meta'), 'utf8'));
        expect(copiedScriptMeta.uuid).not.toBe(scriptUuid);
        const expectedNewCid = utils.UUID.compressUUID(copiedScriptMeta.uuid, true);

        const copiedScene = readFileSync(join(assetsRoot, 'copied/Main.tscene'), 'utf8');
        expect(copiedScene).toContain(`HeroComp: ${expectedNewCid}`);
        expect(copiedScene).not.toContain(oldCid);
    });

    it('[NEW-7 / JSON] copyAssetSource keeps copied JSON .scene script __type__ compressed (22-char CID)', async () => {
        const root = makeTempDir('reg-new-7-json-');
        const assetsRoot = join(root, 'assets');
        put(root, 'settings/cocos.config.json', '{"sceneFormat":"json"}');

        const playerUuid = '77777777-1111-4111-8111-111111111111';
        const oldCompressedCid = utils.UUID.compressUUID(playerUuid, true);
        const sceneUuid = '88888888-2222-4222-8222-222222222222';
        const dirUuid = '99999999-3333-4333-8333-333333333333';

        mkdirSync(join(assetsRoot, 'orig'), { recursive: true });
        writeFileSync(join(assetsRoot, 'orig.meta'), `${JSON.stringify({ uuid: dirUuid, importer: 'directory' }, null, 2)}\n`, 'utf8');
        put(assetsRoot, 'orig/Player.ts', 'export class Player {}', {
            uuid: playerUuid,
            importer: 'typescript',
        });
        put(assetsRoot, 'orig/Main.scene', JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Main', scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: 'Main', _children: [], _components: [{ __id__: 2 }] },
            { __type__: oldCompressedCid, node: { __id__: 1 } },
        ], null, 2), { uuid: sceneUuid, importer: 'scene' });

        const tx = await copyAssetSource(join(assetsRoot, 'orig'), join(assetsRoot, 'copied'));
        await tx.finalize();

        const copiedPlayerMeta = JSON.parse(readFileSync(join(assetsRoot, 'copied/Player.ts.meta'), 'utf8'));
        expect(copiedPlayerMeta.uuid).not.toBe(playerUuid);
        const expectedNewCompressedCid = utils.UUID.compressUUID(copiedPlayerMeta.uuid, true);

        const copiedScene = JSON.parse(readFileSync(join(assetsRoot, 'copied/Main.scene'), 'utf8'));
        expect(copiedScene[2].__type__).toBe(expectedNewCompressedCid);
        expect(copiedScene[2].__type__).toHaveLength(22);
        expect(copiedScene[2].__type__).not.toBe(copiedPlayerMeta.uuid);
    });

    // 8. NEW-12: Rewriting YAML block-scalar (>- / |-) asset refs preserves trailing newline
    it('[NEW-12] preserves trailing newline when rewriting YAML block-scalar asset refs', () => {
        const blockDb = [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            '    clip: >-',
            '      db://assets/bgm.wav',
            '    volume: 0.5',
            '',
        ].join('\n');

        const edited = editTsceneAssets(blockDb, (p) => (p === 'db://assets/bgm.wav' ? { path: 'db://assets/new.wav' } : undefined));
        expect(edited).toBeDefined();
        expect(edited!.text).toContain('clip: db://assets/new.wav\n    volume: 0.5');
        expect(parseYamlSubset(edited!.text).ok).toBe(true);

        const scalarEdited = editTextYamlAssetScalars(blockDb, (occ) =>
            occ.value === 'db://assets/bgm.wav' ? 'db://assets/new.wav' : undefined,
        );
        expect(scalarEdited).toBeDefined();
        expect(scalarEdited!.text).toContain('clip: db://assets/new.wav\n    volume: 0.5');
        expect(parseYamlSubset(scalarEdited!.text).ok).toBe(true);

        const blockUuid = [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            '    clip: |-',
            '      uuid://11111111-1111-4111-8111-111111111111',
            '    volume: 0.5',
            '',
        ].join('\n');
        const uuidEdited = replaceTsceneUuidScalars(blockUuid, () => 'uuid://22222222-2222-4222-8222-222222222222');
        expect(uuidEdited).toBeDefined();
        expect(uuidEdited!.text).toContain('clip: uuid://22222222-2222-4222-8222-222222222222\n    volume: 0.5');
        expect(parseYamlSubset(uuidEdited!.text).ok).toBe(true);
    });

    // 9. C-Fmt-2: projectAnchoredAssetScalarEdits preserves *c when &c updates #<newFrag>
    it('[C-Fmt-2] projectAnchoredAssetScalarEdits lets *c inherit updated #<newFrag> instead of injecting stale #<oldFrag>', async () => {
        const oldUuid = '11111111-1111-4111-8111-111111111111';
        const newUuid = '22222222-2222-4222-8222-222222222222';
        const oldFrag = assetFragment('db://assets/bgm.wav', oldUuid)!;
        const newFrag = assetFragment('db://assets/bgm.wav', newUuid)!;

        // Direct unit check on projectAnchoredAssetScalarEdits
        const anchored = [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            `    clip: &c db://assets/bgm.wav#${oldFrag}`,
            'B:',
            '  AudioSource:',
            '    clip: *c',
            '',
        ].join('\n');
        const expandedBefore = [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            `    clip: db://assets/bgm.wav#${oldFrag}`,
            'B:',
            '  AudioSource:',
            '    clip: db://assets/bgm.wav',
            '',
        ].join('\n');
        const expandedAfter = [
            'format: tscene',
            'version: 2',
            'A:',
            '  AudioSource:',
            `    clip: db://assets/bgm.wav#${newFrag}`,
            'B:',
            '  AudioSource:',
            '    clip: db://assets/bgm.wav',
            '',
        ].join('\n');

        const projected = projectAnchoredAssetScalarEdits(anchored, expandedBefore, expandedAfter);
        expect(projected).toBeDefined();
        expect(projected).toContain(`clip: &c db://assets/bgm.wav#${newFrag}`);
        expect(projected).toContain('clip: *c');
        expect(projected).not.toContain(oldFrag);

        // End-to-end check via planAssetImportRemap
        const root = makeTempDir('reg-cfmt-2-');
        const sourceRoot = join(root, 'src');
        const assetsRoot = join(root, 'assets');
        mkdirSync(assetsRoot, { recursive: true });
        put(sourceRoot, 'bgm.wav', 'RIFF', { uuid: oldUuid, importer: 'audio-clip' });
        put(sourceRoot, 'Main.tscene', anchored, { uuid: '33333333-3333-4333-8333-333333333333', importer: 'scene' });

        const preflight = await planAssetImportRemap({
            sourceRoot,
            assetsRoot,
            selections: [
                { source: 'bgm.wav', target: 'bgm.wav' },
                { source: 'Main.tscene', target: 'Main.tscene' },
            ],
        });
        expect(preflight.ok).toBe(true);
        if (!preflight.ok) return;
        const applied = await preflight.plan.apply();
        expect(applied.ok).toBe(true);

        const importedNewUuid = preflight.plan.uuidMap[oldUuid];
        const importedNewFrag = assetFragment('db://assets/bgm.wav', importedNewUuid)!;
        const importedScene = readFileSync(join(assetsRoot, 'Main.tscene'), 'utf8');
        expect(importedScene).toContain(`clip: &c db://assets/bgm.wav#${importedNewFrag}`);
        expect(importedScene).toContain('clip: *c');
        expect(importedScene).not.toContain(oldFrag);
    });

    // 10. C-Fmt-7a: Do not skip dotted @ccclass('Game.Player') during $types backfill
    it('[C-Fmt-7a] backfills $types for dotted @ccclass("Game.Player") while skipping dotted node fields', () => {
        const playerCid = 'abCDefghIJKlmnopQrStuv';
        const mockMetadata = {
            info: { rosterOpen: false },
            typeCid(name: string) {
                if (name === 'Game.Player') return { status: 'ok' as const, cid: playerCid };
                return { status: 'not-found' as const };
            },
        } as unknown as MetadataView;

        const text = [
            'format: tscene',
            'version: 2',
            '.:',
            '  name: Main',
            'Hero:',
            '  position.x: 10',
            '  Game.Player: {}',
            '',
        ].join('\n');

        const res = backfillTsceneAnchors('/tmp/Main.tscene', text, 'assets/Main.tscene', mockMetadata, {
            strictSurgical: true,
        });
        expect(res.fellBack).toBeFalsy();
        expect(res.fixes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    pointer: '/$types/Game.Player',
                    kind: 'backfill-types',
                }),
            ]),
        );
        expect(res.text).toContain(`Game.Player: ${playerCid}`);
        expect(res.text.slice(res.text.indexOf('$types:'))).not.toContain('position.x');
        // Original position.x on Hero must still be intact.
        expect(res.text).toContain('  position.x: 10');
    });

    // 11. C-Fmt-3: convertAssets --in-place rewrites #fragment, anchored (&p), and multiline-flow db:// URLs
    it('[C-Fmt-3] rewrites db://#fragment, anchored (&p/*p), and multiline-flow URLs in retained .tscene files', () => {
        const heroUuid = '11111111-1111-4111-8111-111111111111';
        const heroFrag = assetFragment('db://assets/Hero.prefab', heroUuid)!;
        const renames: [string, string][] = [['db://assets/Hero.prefab', 'db://assets/Hero.tprefab']];

        const yamlInput = [
            'format: tscene',
            'version: 2',
            'H1:',
            `  instance: &p db://assets/Hero.prefab#${heroFrag}`,
            'H2:',
            '  instance: *p',
            'H3: {',
            '  instance: db://assets/Hero.prefab,',
            '  active: true',
            '}',
            '',
        ].join('\n');

        const rewritten = rewriteAssetUrlReferences(yamlInput, '.tscene', renames);
        expect(rewritten).toContain(`instance: &p db://assets/Hero.tprefab#${heroFrag}`);
        expect(rewritten).toContain('instance: *p');
        expect(rewritten).toContain('instance: db://assets/Hero.tprefab,');
        expect(rewritten).not.toContain('Hero.prefab');
        expect(parseYamlSubset(rewritten).ok).toBe(true);

        // End-to-end convertAssets --in-place check
        const projectPath = makeTempDir('reg-cfmt-3-');
        put(projectPath, 'settings/cocos.config.json', '{"sceneFormat":"text"}');
        put(projectPath, 'assets/Hero.prefab', SIMPLE_PREFAB_JSON('Hero'), {
            uuid: heroUuid,
            importer: 'prefab',
        });
        put(projectPath, 'assets/Main.tscene', [
            'format: tscene',
            'version: 2',
            '.:',
            '  name: Main',
            'H1:',
            `  instance: &p db://assets/Hero.prefab#${heroFrag}`,
            'H2:',
            '  instance: *p',
            'H3: {',
            '  instance: db://assets/Hero.prefab,',
            '  active: true',
            '}',
            '',
        ].join('\n'), {
            uuid: '22222222-2222-4222-8222-222222222222',
            importer: 'scene',
        });

        const result = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { inPlace: true, to: 'text' });
        expect(result.status).toBe('ok');
        expect(result.committed).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Hero.tprefab'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Hero.prefab'))).toBe(false);

        const mainAfter = readFileSync(join(projectPath, 'assets/Main.tscene'), 'utf8');
        expect(mainAfter).toContain(`instance: &p db://assets/Hero.tprefab#${heroFrag}`);
        expect(mainAfter).toContain('instance: *p');
        expect(mainAfter).toContain('instance: db://assets/Hero.tprefab,');
        expect(mainAfter).not.toContain('Hero.prefab');
    });
});
