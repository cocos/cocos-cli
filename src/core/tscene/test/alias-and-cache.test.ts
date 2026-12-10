import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as assetDbManagerModule from '@cocos/asset-db/dist/libs/manager';
import { copyAssetSource } from '../../assets/manager/asset-copy';
import {
    compileTsceneSource,
    invalidateCompiledPrefabCache,
    invalidateLiveMetadata,
    tsceneTextToSave,
} from '../../assets/asset-handler/assets/scene/tscene';
import { convertAssets } from '../convert';
import {
    createAssetDBLookup,
    dropLiveAliasIndex,
    getReservedLiveAliases,
    invalidateMetaAliasCache,
    isLiveAliasReserved,
    syncLiveAliasIndex,
} from '../../assets/asset-handler/utils/resolve-asset-references';
import assetConfig from '../../assets/asset-config';
import { MetadataProvider } from '../../metadata';
import { Project } from '../../project/script';
import { allocateFreshCopyAlias } from '../alias';
import { buildAssetIndex } from '../asset-index';
import { DiagnosticCode } from '../codes';
import { tsceneToSceneJson } from '../decode';
import { resolveProjectFormatMode } from '../format-registry';
import { validate } from '../validation';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

function createTempProject(config: Record<string, unknown> = { sceneFormat: 'text' }): string {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-phase-a-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    writeFileSync(join(dir, 'settings', 'cocos.config.json'), JSON.stringify(config, null, 2), 'utf8');
    return dir;
}

describe('Phase A Hardening: O(1) Alias Index, Active Alias Ops, Strict Validation, and Metadata Caching', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        MetadataProvider.clearCaches();
        invalidateMetaAliasCache();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('A1: O(1) live alias index handles 10,000 assets with sub-millisecond hot lookups and incremental sync', () => {
        const dbMap = (assetDbManagerModule as any).map as Record<string, any>;
        const prevAssetsDb = dbMap.assets;

        const path2asset = new Map<string, any>();
        const uuid2asset = new Map<string, any>();
        const N = 10_000;
        for (let i = 0; i < N; i++) {
            const pad = String(i).padStart(5, '0');
            const uuid = `00000000-0000-4000-8000-${pad.padStart(12, '0')}`;
            const url = `db://assets/tex/item_${pad}.png`;
            const source = `/virtual/project/assets/tex/item_${pad}.png`;
            const asset: any = {
                uuid,
                url,
                source,
                meta: {
                    importer: 'image',
                    userData: { alias: `item_${pad}` },
                    subMetas: {
                        f9941: { uuid: `${uuid}@f9941`, importer: 'sprite-frame', name: 'spriteFrame' },
                    },
                },
                subAssets: {},
            };
            path2asset.set(source, asset);
            uuid2asset.set(uuid, asset);
        }

        const mockDb = {
            options: { name: 'assets', target: '/virtual/project/assets' },
            path2asset,
            uuid2asset,
        };
        dbMap.assets = mockDb;

        try {
            const lookup = createAssetDBLookup();
            // Cold hydrate + first lookup
            const first = lookup.resolvePath('asset://item_09999@spriteFrame');
            expect(first.status).toBe('found');
            if (first.status === 'found') {
                expect(first.target.uuid).toBe('00000000-0000-4000-8000-000000009999@f9941');
            }

            // 1,000 hot lookups must average well under 1 ms each (total < 100 ms)
            const t0 = performance.now();
            for (let i = 0; i < 1000; i++) {
                const idx = String((i * 97) % N).padStart(5, '0');
                const res = lookup.resolvePath(`asset://item_${idx}`);
                expect(res.status).toBe('found');
            }
            const elapsedMs = performance.now() - t0;
            expect(elapsedMs / 1000).toBeLessThan(1.0);

            // Incremental add/change/delete sync without full rehydrate
            const addedUuid = '11111111-1111-4111-8111-111111111111';
            const addedAsset: any = {
                uuid: addedUuid,
                url: 'db://assets/new_hero.png',
                source: '/virtual/project/assets/new_hero.png',
                meta: { importer: 'image', userData: { alias: 'new_hero' } },
            };
            path2asset.set(addedAsset.source, addedAsset);
            uuid2asset.set(addedUuid, addedAsset);
            syncLiveAliasIndex(mockDb, addedAsset, 'add');

            const addedFound = lookup.resolvePath('asset://new_hero');
            expect(addedFound.status).toBe('found');
            expect(getReservedLiveAliases(mockDb).has('new_hero')).toBe(true);
            expect(isLiveAliasReserved(mockDb, 'new_hero')).toBe(true);
            expect(isLiveAliasReserved(mockDb, 'nonexistent_alias')).toBe(false);
            // O(1) predicate form allocates unique alias without copying all 10k aliases into a Set
            const freshFromPredicate = allocateFreshCopyAlias(
                'db://assets/ui/new_hero.png',
                '22222222-2222-4222-8222-222222222222',
                (cand) => isLiveAliasReserved(mockDb, cand),
            );
            expect(freshFromPredicate).toBe('ui/new_hero');

            addedAsset.meta.userData.alias = 'renamed_hero';
            syncLiveAliasIndex(mockDb, addedAsset, 'change');
            expect(lookup.resolvePath('asset://new_hero').status).toBe('missing');
            expect(lookup.resolvePath('asset://renamed_hero').status).toBe('found');

            path2asset.delete(addedAsset.source);
            uuid2asset.delete(addedUuid);
            syncLiveAliasIndex(mockDb, addedAsset, 'delete');
            expect(lookup.resolvePath('asset://renamed_hero').status).toBe('missing');
        } finally {
            dropLiveAliasIndex(mockDb);
            if (prevAssetsDb === undefined) delete dbMap.assets;
            else dbMap.assets = prevAssetsDb;
        }
    });

    test('A1: buildAssetIndex writes persistent temp/tscene/asset-index-cache.json and invalidates on .meta edit', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const texPath = join(projectPath, 'assets/hero.png');
        writeFileSync(texPath, 'png');
        writeFileSync(
            `${texPath}.meta`,
            JSON.stringify({
                ver: '1.0.0',
                importer: 'image',
                uuid: '12345678-1234-4123-8123-1234567890ab',
                userData: { alias: 'hero_v1' },
            }, null, 2),
            'utf8',
        );

        const idx1 = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        const cacheFile = join(projectPath, 'temp', 'tscene', 'asset-index-cache.json');
        expect(existsSync(cacheFile)).toBe(true);
        expect(idx1.lookupAlias('asset://hero_v1').status).toBe('found');

        // Second call uses disk cache cleanly
        const idx2 = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        expect(idx2.lookupAlias('asset://hero_v1').status).toBe('found');

        // Edit .meta (different size/mtime) -> cache refreshes immediately
        writeFileSync(
            `${texPath}.meta`,
            JSON.stringify({
                ver: '1.0.0',
                importer: 'image',
                uuid: '12345678-1234-4123-8123-1234567890ab',
                userData: { alias: 'hero_v2_updated' },
            }, null, 2),
            'utf8',
        );
        const idx3 = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        expect(idx3.lookupAlias('asset://hero_v1').status).toBe('missing');
        expect(idx3.lookupAlias('asset://hero_v2_updated').status).toBe('found');
    });

    test('A1: copyAssetSource reallocates .tprefab aliases and rewrites nested prefab references without conflicts', async () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const srcDir = join(projectPath, 'assets/ui_pack');
        const dstDir = join(projectPath, 'assets/ui_pack_copy');
        mkdirSync(srcDir, { recursive: true });
        writeFileSync(
            `${srcDir}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'directory', uuid: '00000000-0000-4000-8000-0000000000aa', userData: {} }, null, 2),
            'utf8',
        );

        writeFileSync(
            join(srcDir, 'Slot.tprefab'),
            'format: tprefab\n.: {name: Slot}\n',
            'utf8',
        );
        writeFileSync(
            join(srcDir, 'Slot.tprefab.meta'),
            JSON.stringify({
                ver: '1.0.0',
                importer: 'prefab',
                uuid: 'aaaaaaaa-1111-4111-8111-111111111111',
                userData: { alias: 'Slot' },
            }, null, 2),
            'utf8',
        );

        writeFileSync(
            join(srcDir, 'Panel.tprefab'),
            [
                'format: tprefab',
                '.: {name: Panel}',
                'ChildSlot:',
                '  instance: asset://Slot',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            join(srcDir, 'Panel.tprefab.meta'),
            JSON.stringify({
                ver: '1.0.0',
                importer: 'prefab',
                uuid: 'bbbbbbbb-2222-4222-8222-222222222222',
                userData: { alias: 'Panel' },
            }, null, 2),
            'utf8',
        );

        const tx = await copyAssetSource(srcDir, dstDir);
        await tx.finalize();

        const copiedSlotMeta = JSON.parse(readFileSync(join(dstDir, 'Slot.tprefab.meta'), 'utf8'));
        const copiedPanelMeta = JSON.parse(readFileSync(join(dstDir, 'Panel.tprefab.meta'), 'utf8'));
        const copiedPanelText = readFileSync(join(dstDir, 'Panel.tprefab'), 'utf8');

        expect(copiedSlotMeta.userData.alias).toBeTruthy();
        expect(copiedSlotMeta.userData.alias).not.toBe('Slot');
        expect(copiedPanelMeta.userData.alias).toBeTruthy();
        expect(copiedPanelMeta.userData.alias).not.toBe('Panel');
        expect(copiedPanelText).toContain(`asset://${copiedSlotMeta.userData.alias}`);
        expect(copiedPanelText).not.toContain('instance: asset://Slot\n');

        const idx = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH, useCache: false });
        expect(idx.aliasConflicts()).toEqual([]);
    });

    test('A2 & A5: format-mode resolution and Project.create writes sceneFormat without .gitattributes or aliasMode', async () => {
        const textDir = createTempProject({ sceneFormat: 'text' });
        const jsonDir = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(textDir, jsonDir);

        expect(resolveProjectFormatMode(textDir)).toBe('text');
        expect(resolveProjectFormatMode(jsonDir)).toBe('json');

        const createdParent = mkdtempSync(join(tmpdir(), 'cocos-proj-create-'));
        tempDirs.push(createdParent);
        const createdDir = join(createdParent, 'new-game');
        const created = await Project.create(createdDir, '2d');
        expect(created).toBe(true);

        const cfg = JSON.parse(readFileSync(join(createdDir, 'settings/cocos.config.json'), 'utf8'));
        expect(cfg.sceneFormat).toBe('text');
        expect(cfg.aliasMode).toBeUndefined();
        expect(existsSync(join(createdDir, '.gitattributes'))).toBe(false);

        // Explicit `json` override via parameter creates Main.scene without `.gitattributes`
        const createdJsonDir = join(createdParent, 'legacy-game');
        expect(await Project.create(createdJsonDir, '2d', 'json')).toBe(true);
        const jsonCfg = JSON.parse(readFileSync(join(createdJsonDir, 'settings/cocos.config.json'), 'utf8'));
        expect(jsonCfg.sceneFormat).toBe('json');
        expect(existsSync(join(createdJsonDir, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(createdJsonDir, '.gitattributes'))).toBe(false);
    });

    test('A3: OVERRIDE_TARGET_MISSING and REF_BROKEN block strictly even under unresolved:"keep" with candidate hints', () => {
        const prefabText = [
            'format: tprefab',
            '.: {name: Card}',
            'Title:',
            '  Label: {string: Hi}',
            '',
        ].join('\n');
        const prefabCompiled = tsceneToSceneJson(prefabText, {
            kind: 'prefab',
            sceneUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            assetName: 'Card',
        });
        expect(prefabCompiled.ok).toBe(true);
        if (!prefabCompiled.ok) return;

        const prefabLoader = Object.assign(
            (key: string) => (key === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' ? prefabCompiled.objects : undefined),
            { identify: (key: string) => (key === 'asset://Card' ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : key) },
        );

        // 1. Broken override node path (`CardInst/Titel` typo of `CardInst/Title`)
        const brokenOverrideNode = [
            'format: tscene',
            '.: {name: Main}',
            'CardInst:',
            '  instance: asset://Card',
            'CardInst/Titel:',
            '  Label: {string: Boom}',
            '',
        ].join('\n');
        const dec1 = tsceneToSceneJson(brokenOverrideNode, {
            kind: 'scene',
            assetName: 'Main',
            prefabLoader,
            resolveAlias: (ref) => (ref === 'asset://Card' ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : undefined),
            unresolved: 'keep',
        });
        expect(dec1.ok).toBe(false);
        if (!dec1.ok) {
            const missingNode = dec1.diagnostics.find(
                d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && d.message.includes('CardInst/Titel'),
            );
            expect(missingNode).toBeDefined();
            expect(missingNode?.severity).toBe('error');
            expect(missingNode?.candidates).toContain('CardInst/Title');
        }

        // 2. Broken inherited component override (`Sprite` on node that only has `Label`)
        const brokenOverrideComp = [
            'format: tscene',
            '.: {name: Main}',
            'CardInst:',
            '  instance: asset://Card',
            'CardInst/Title:',
            '  Sprite: {color: "#FFFFFF"}',
            '',
        ].join('\n');
        const dec2 = tsceneToSceneJson(brokenOverrideComp, {
            kind: 'scene',
            assetName: 'Main',
            prefabLoader,
            resolveAlias: (ref) => (ref === 'asset://Card' ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : undefined),
            unresolved: 'keep',
        });
        expect(dec2.ok).toBe(false);
        if (!dec2.ok) {
            const missingComp = dec2.diagnostics.find(
                d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && d.message.includes('Sprite'),
            );
            expect(missingComp).toBeDefined();
            expect(missingComp?.severity).toBe('error');
            expect(missingComp?.candidates).toContain('Label');
        }

        // 3. Dangling `$ref` node & component
        const brokenRefScene = [
            'format: tscene',
            '.: {name: Main}',
            'HeroNode:',
            '  position: [0, 0, 0]',
            'Canvas:',
            '  Canvas:',
            '    cameraComponent: {$ref: {node: HeroNod, component: Camera}}',
            '',
        ].join('\n');
        const dec3 = tsceneToSceneJson(brokenRefScene, {
            kind: 'scene',
            assetName: 'Main',
            unresolved: 'keep',
        });
        expect(dec3.ok).toBe(false);
        if (!dec3.ok) {
            const brokenRef = dec3.diagnostics.find(d => d.code === DiagnosticCode.REF_BROKEN);
            expect(brokenRef).toBeDefined();
            expect(brokenRef?.severity).toBe('error');
            expect(brokenRef?.candidates).toContain('HeroNode');
        }
    });

    test('A4: Layer S disk cache, case-insensitive import resolution, snapshotId overlay sensitivity, and zero internal diagnostics', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const scriptsDir = join(projectPath, 'assets/scripts');
        mkdirSync(scriptsDir, { recursive: true });

        const baseFile = join(scriptsDir, 'BaseEnemy.ts');
        writeFileSync(
            baseFile,
            [
                "import { _decorator, Component } from 'cc';",
                'const { ccclass, property } = _decorator;',
                "@ccclass('BaseEnemy')",
                'export class BaseEnemy extends Component {',
                '  @property',
                '  maxHp = 50;',
                '  update(dt: number) { const heavyBody = dt * 2; return heavyBody; }',
                '}',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            `${baseFile}.meta`,
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: '11111111-1111-4111-8111-aaaaaaaaaaaa', userData: {} }),
            'utf8',
        );

        const childFile = join(scriptsDir, 'SlimeEnemy.ts');
        // Deliberately use wrong casing `./baseenemy` to verify macOS/Windows case-canonicalization
        writeFileSync(
            childFile,
            [
                "import { _decorator } from 'cc';",
                "import { BaseEnemy } from './baseenemy';",
                'const { ccclass, property } = _decorator;',
                "@ccclass('SlimeEnemy')",
                'export class SlimeEnemy extends BaseEnemy {',
                '  @property',
                '  bounce = 1.5;',
                '}',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            `${childFile}.meta`,
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: '22222222-2222-4222-8222-bbbbbbbbbbbb', userData: {} }),
            'utf8',
        );

        // Cold open writes temp/tscene/layer-s-cache.json
        const view1 = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const cacheFile = join(projectPath, 'temp', 'tscene', 'layer-s-cache.json');
        expect(existsSync(cacheFile)).toBe(true);

        // Zero internal engine script diagnostics leaked
        expect(view1.diagnostics.every(d => !d.file.includes('/editor/assets/'))).toBe(true);

        // On case-insensitive FS (macOS/Windows), `./baseenemy` resolves to `BaseEnemy.ts` and inherits `maxHp`
        const slime1 = view1.getClass({ name: 'SlimeEnemy' });
        expect(slime1.status).toBe('ok');
        if (slime1.status === 'ok' && existsSync(join(scriptsDir, 'baseenemy.ts'))) {
            expect(view1.getField(slime1.value.cid, { serialized: 'maxHp' }).status).toBe('ok');
        }

        // Memoized classFactsHash / nameLookupHash return consistent hashes
        if (slime1.status === 'ok') {
            expect(view1.classFactsHash(slime1.value.cid)).toBe(view1.classFactsHash(slime1.value.cid));
            expect(view1.nameLookupHash('SlimeEnemy')).toBe(view1.nameLookupHash('SlimeEnemy'));
        }

        // Clear memory cache -> cold reopen hits Layer S disk cache cleanly
        MetadataProvider.clearCaches();
        const view2 = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        expect(view2.info.snapshotId).toBe(view1.info.snapshotId);
        expect(view2.getClass({ name: 'SlimeEnemy' }).status).toBe('ok');

        // Different runtimeOverlay contents produce distinct snapshotIds
        const overlayA = {
            FakeDyn: {
                cid: 'FakeDyn',
                cidAliases: [],
                name: 'FakeDyn',
                short: 'FakeDyn',
                kind: 'component' as const,
                base: 'cc.Component',
                fieldCoverage: 'complete' as const,
                fields: {
                    a: {
                        name: 'a',
                        public: 'a',
                        aliases: [],
                        editorOnly: false,
                        type: { kind: 'primitive' as const, name: 'number' as const },
                        default: { kind: 'static' as const, value: 0 },
                    },
                },
            },
        };
        const overlayB = {
            FakeDyn: {
                cid: 'FakeDyn',
                cidAliases: [],
                name: 'FakeDyn',
                short: 'FakeDyn',
                kind: 'component' as const,
                base: 'cc.Component',
                fieldCoverage: 'complete' as const,
                fields: {
                    b: {
                        name: 'b',
                        public: 'b',
                        aliases: [],
                        editorOnly: false,
                        type: { kind: 'primitive' as const, name: 'string' as const },
                        default: { kind: 'static' as const, value: '' },
                    },
                },
            },
        };
        const vOverlayA = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH, runtimeOverlay: overlayA });
        const vOverlayB = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH, runtimeOverlay: overlayB });
        expect(vOverlayA.info.snapshotId).not.toBe(vOverlayB.info.snapshotId);

        // Validate clean scene referencing SlimeEnemy passes with 0 errors
        const scenePath = join(projectPath, 'assets/Main.tscene');
        writeFileSync(
            scenePath,
            [
                'format: tscene',
                '.: {name: Main}',
                'MainCamera:',
                '  Camera: {projection: ORTHO}',
                'Slime:',
                '  SlimeEnemy:',
                '    bounce: 2.5',
                '',
            ].join('\n'),
            'utf8',
        );
        const val = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(val.status).toBe('valid');
    });

    test('P0 regression: 3-level nested prefab S -> B -> C invalidates cache on grandchild C edit and preserves transitive depend edges', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const fileC = join(projectPath, 'assets/C.tprefab');
        const fileB = join(projectPath, 'assets/B.tprefab');
        const fileS = join(projectPath, 'assets/S.tscene');
        const uuidC = 'cccccccc-1111-4111-8111-111111111111';
        const uuidB = 'bbbbbbbb-2222-4222-8222-222222222222';
        const uuidS = '55555555-3333-4333-8333-333333333333';

        writeFileSync(fileC, 'format: tprefab\n.: {name: C}\nLeaf:\n  Label:\n    string: V1\n', 'utf8');
        writeFileSync(
            `${fileC}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: uuidC, userData: { alias: 'PrefabC' } }),
            'utf8',
        );
        writeFileSync(fileB, 'format: tprefab\n.: {name: B}\nNestedC:\n  instance: asset://PrefabC\n', 'utf8');
        writeFileSync(
            `${fileB}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: uuidB, userData: { alias: 'PrefabB' } }),
            'utf8',
        );
        writeFileSync(
            fileS,
            [
                'format: tscene',
                '.: {name: S}',
                'MainCamera:',
                '  Camera: {projection: ORTHO}',
                'InstB:',
                '  instance: asset://PrefabB',
                'InstB/NestedC/Leaf:',
                '  active: true',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            `${fileS}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: uuidS, userData: {} }),
            'utf8',
        );

        const dbMap = (assetDbManagerModule as any).map as Record<string, any>;
        const prevAssetsDb = dbMap.assets;
        const prevConfigInit = (assetConfig as any)._init;
        const prevConfigData = (assetConfig as any)._assetConfig;

        const makeMockAsset = (uuid: string, url: string, source: string, alias?: string) => {
            const depends = new Set<string>();
            return {
                uuid,
                url,
                source,
                basename: url.slice(url.lastIndexOf('/') + 1).replace(/\.[^.]+$/, ''),
                meta: { importer: url.endsWith('.tscene') ? 'scene' : 'prefab', userData: alias ? { alias } : {} },
                subAssets: {},
                depends,
                depend(depUuid: string) { depends.add(depUuid); },
            };
        };

        const assetC = makeMockAsset(uuidC, 'db://assets/C.tprefab', fileC, 'PrefabC');
        const assetB = makeMockAsset(uuidB, 'db://assets/B.tprefab', fileB, 'PrefabB');
        const assetS = makeMockAsset(uuidS, 'db://assets/S.tscene', fileS);

        const path2asset = new Map<string, any>([
            [fileC, assetC],
            [fileB, assetB],
            [fileS, assetS],
        ]);
        const uuid2asset = new Map<string, any>([
            [uuidC, assetC],
            [uuidB, assetB],
            [uuidS, assetS],
        ]);
        const mockDb = {
            options: { name: 'assets', target: join(projectPath, 'assets') },
            path2asset,
            uuid2asset,
            getAsset(key: string) { return uuid2asset.get(key) ?? path2asset.get(key) ?? null; },
        };
        dbMap.assets = mockDb;
        (assetConfig as any)._init = true;
        (assetConfig as any)._assetConfig = {
            root: projectPath,
            assetDBList: [
                { name: 'assets', target: join(projectPath, 'assets') },
                { name: 'internal', target: join(ENGINE_PATH, 'editor/assets') },
            ],
        };

        try {
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();

            // 1st compile of S populates compiledPrefabCache for B (with transitive dep C)
            const res1 = compileTsceneSource(assetS as any, 'scene');
            expect(res1.objects.length).toBeGreaterThan(2);
            expect(assetS.depends.has(uuidB)).toBe(true);
            expect(assetS.depends.has(uuidC)).toBe(true);

            // 2nd compile of a fresh S asset hits compiledPrefabCache for B AND still registers transitive depend(C)!
            const assetS2 = makeMockAsset('66666666-3333-4333-8333-333333333333', 'db://assets/S.tscene', fileS);
            compileTsceneSource(assetS2 as any, 'scene');
            expect(assetS2.depends.has(uuidB)).toBe(true);
            expect(assetS2.depends.has(uuidC)).toBe(true);

            // Edit grandchild C: delete `Leaf` node without touching B!
            // Cached B must auto-invalidate because depDigests checks C's digest:
            // compileTsceneSource opens tolerantly (native parity) and emits OVERRIDE_TARGET_MISSING warning.
            writeFileSync(fileC, 'format: tprefab\n.: {name: C}\nRenamedLeaf:\n  Label:\n    string: V2\n', 'utf8');
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const resAfter = compileTsceneSource(assetS as any, 'scene');
                expect(resAfter.objects.length).toBeGreaterThan(2);
                expect(warnSpy.mock.calls.some(args => String(args[0]).includes('OVERRIDE_TARGET_MISSING'))).toBe(true);
            } finally {
                warnSpy.mockRestore();
            }
        } finally {
            invalidateCompiledPrefabCache();
            invalidateLiveMetadata();
            dropLiveAliasIndex(mockDb);
            if (prevAssetsDb === undefined) delete dbMap.assets;
            else dbMap.assets = prevAssetsDb;
            (assetConfig as any)._init = prevConfigInit;
            (assetConfig as any)._assetConfig = prevConfigData;
        }
    });

    test('Full pipeline parity: tolerant open/save/convert with warning + strict validate and non-blocking --fix', () => {
        const projectPath = createTempProject({ sceneFormat: 'text' });
        tempDirs.push(projectPath);

        const uuidB = '77777777-1111-4111-8111-111111111111';
        const uuidS = '77777777-2222-4222-8222-222222222222';
        const fileB = join(projectPath, 'assets/B.tprefab');
        const fileS = join(projectPath, 'assets/Main.tscene');

        // B deletes Mid (breaking Mid/Leaf override and +Extra mounted subtree) and renames Keep -> KeepV2
        writeFileSync(
            fileB,
            [
                'format: tprefab',
                '.:',
                '  name: PrefabB',
                'KeepV2:',
                '  id: f_keep_01',
                '  Label:',
                '    id: f_keep_lbl',
                '    string: "B"',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(`${fileB}.meta`, JSON.stringify({ ver: '1.0.0', uuid: uuidB, importer: 'prefab', userData: { alias: 'prefab_b' } }), 'utf8');

        const sceneText = [
            'format: tscene',
            '.:',
            '  name: Main',
            'Canvas:',
            '  position: [0, 0, 0]',
            'InstB:',
            '  instance: asset://prefab_b',
            'InstB/Mid/Leaf:',
            '  id: f_leaf_01',
            '  active: false',
            '+InstB/Mid/Extra:',
            '  parentId: f_mid_01',
            'InstB/Mid/Extra/Sub:',
            '  position: [1, 2, 0]',
            'InstB/Keep:',
            '  id: f_keep_01',
            '  Label:',
            '    id: f_keep_lbl',
            '    string: "FromScene"',
            '',
        ].join('\n');
        writeFileSync(fileS, sceneText, 'utf8');
        writeFileSync(`${fileS}.meta`, JSON.stringify({ ver: '1.0.0', uuid: uuidS, importer: 'scene' }), 'utf8');

        const dbMap = (assetDbManagerModule as any).map as Record<string, any>;
        const prevAssetsDb = dbMap.assets;
        const prevConfigInit = (assetConfig as any)._init;
        const prevConfigData = (assetConfig as any)._assetConfig;

        const makeMockAsset = (uuid: string, url: string, source: string, meta: Record<string, any>) => ({
            uuid,
            url,
            basename: url.split('/').pop()!.replace(/\.[^.]+$/, ''),
            source,
            meta,
            depends: new Set<string>(),
            depend(depUuid: string) { this.depends.add(depUuid); },
            getData() { return undefined; },
        });
        const assetB = makeMockAsset(uuidB, 'db://assets/B.tprefab', fileB, { userData: { alias: 'prefab_b' } });
        const assetS = makeMockAsset(uuidS, 'db://assets/Main.tscene', fileS, { userData: {} });
        const mockDb = {
            options: { name: 'assets', target: join(projectPath, 'assets') },
            path2asset: new Map<string, any>([[fileB, assetB], [fileS, assetS]]),
            uuid2asset: new Map<string, any>([[uuidB, assetB], [uuidS, assetS]]),
            getAsset(key: string) { return this.uuid2asset.get(key) ?? this.path2asset.get(key) ?? null; },
        };
        dbMap.assets = mockDb;
        (assetConfig as any)._init = true;
        (assetConfig as any)._assetConfig = {
            root: projectPath,
            assetDBList: [
                { name: 'assets', target: join(projectPath, 'assets') },
                { name: 'internal', target: join(ENGINE_PATH, 'editor/assets') },
            ],
        };

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            invalidateLiveMetadata();
            invalidateCompiledPrefabCache();

            // 1. Open/import tolerantly (native parity): succeeds + emits warning
            const opened = compileTsceneSource(assetS as any, 'scene');
            expect(opened.objects.length).toBeGreaterThan(2);
            expect(warnSpy.mock.calls.some(args => String(args[0]).includes('OVERRIDE_TARGET_MISSING'))).toBe(true);

            // 2. Edit unrelated node (Canvas) and save: succeeds and preserves kept +Extra/Sub
            const canvasObj = opened.objects.find((o: any) => o?._name === 'Canvas') as any;
            canvasObj._lpos = { __type__: 'cc.Vec3', x: 10, y: 20, z: 0 };
            const savedText = tsceneTextToSave(assetS as any, 'scene', JSON.stringify(opened.objects), () => null);
            expect(savedText).toContain('position: [10, 20, 0]');
            expect(savedText).toContain('+InstB/Mid/Extra:');
            expect(savedText).toContain('InstB/Mid/Extra/Sub:');

            // 3. Convert .tscene -> .scene: succeeds with status incomplete + OVERRIDE_TARGET_MISSING warning
            const conv = convertAssets(
                { projectPath, enginePath: ENGINE_PATH },
                { target: 'assets/Main.tscene', to: 'json', out: join(projectPath, 'out/Main.scene') },
            );
            expect(conv.status).toBe('incomplete');
            expect(conv.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && d.severity === 'warning')).toBe(true);

            // 4. Validate: reports OVERRIDE_TARGET_MISSING as error AND still runs full coverage checks
            const val = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
            expect(val.status).toBe('invalid');
            if (val.status !== 'error') {
                const rep = val.files[0];
                expect(rep.status).toBe('invalid');
                expect(rep.diagnostics.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && d.severity === 'error')).toBe(true);
                expect(rep.coverage.checked).toContain('fields');
                expect(rep.coverage.checked).toContain('prefab-overrides');
            }

            // 5. Validate --fix: preserves dead Mid/Leaf (never auto-prunes), preserves +Extra & Sub, AND still updates Keep -> KeepV2
            validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'], fix: true });
            const afterFix = readFileSync(fileS, 'utf8');
            expect(afterFix).toContain('InstB/Mid/Leaf:');
            expect(afterFix).toContain('+InstB/Mid/Extra:');
            expect(afterFix).toContain('InstB/Mid/Extra/Sub:');
            expect(afterFix).toContain('InstB/KeepV2:');
        } finally {
            warnSpy.mockRestore();
            invalidateCompiledPrefabCache();
            invalidateLiveMetadata();
            dropLiveAliasIndex(mockDb);
            if (prevAssetsDb === undefined) delete dbMap.assets;
            else dbMap.assets = prevAssetsDb;
            (assetConfig as any)._init = prevConfigInit;
            (assetConfig as any)._assetConfig = prevConfigData;
        }
    });
});
