import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MetadataProvider } from '../../metadata';
import { McpMiddleware } from '../../../mcp/mcp.middleware';
import { LIVE_SCENE_AUTHORING_TOOLS, shouldExposeDecoratorTool, shouldExposeTsceneCustomTool } from '../../../mcp/project-mode';
import { stabilizeAgainstBaseline } from '../baseline';
import { DiagnosticCode } from '../codes';
import { tsceneToSceneJson } from '../decode';
import { derivedChainedNodeFileId, sceneJsonToTscene } from '../encode';
import { validate } from '../validation';
import {
    createAssetDBLookup,
    dropLiveAliasIndex,
    syncLiveAliasIndex,
} from '../../assets/asset-handler/utils/resolve-asset-references';
import {
    clearAllLiveMetadataCaches,
    clearSavedDigestChains,
    compileTsceneSource,
    tsceneTextToSave,
} from '../../assets/asset-handler/assets/scene/tscene';
import assetConfig from '../../assets/asset-config';
import assetManager from '../../assets/manager/asset';
import * as assetDbManager from '@cocos/asset-db/dist/libs/manager';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

function createTempProject(config: Record<string, unknown> = { sceneFormat: 'text' }): string {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-codec-reg-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    writeFileSync(join(dir, 'settings/cocos.config.json'), JSON.stringify(config, null, 2), 'utf8');
    return dir;
}

describe('Codec regressions', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        MetadataProvider.clearCaches();
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    test.each(['db://assets/icon.png', 'asset://icon'])('preserves a bare image UUID alongside a SpriteFrame for %s', ref => {
        const image = '11111111-1111-4111-8111-111111111111';
        const frame = `${image}@f9941`;
        const reference = (uuid: string) => uuid === frame ? `${ref}@spriteFrame` : ref;
        const { text } = sceneJsonToTscene([
            { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: 'Main', _components: [{ __id__: 2 }] },
            { __type__: 'cc.Button', node: { __id__: 1 }, _disabledSprite: { __uuid__: image }, _normalSprite: { __uuid__: frame } },
        ], { kind: 'scene', ...(ref.startsWith('db://') ? { assetUrl: reference } : { assetAlias: reference }) });

        expect(text).toContain(`disabledSprite: uuid://${image}`);
        expect(text).toContain(`normalSprite: ${ref}@spriteFrame`);
        const decoded = tsceneToSceneJson(text, {
            kind: 'scene',
            assetClass: path => path === ref ? 'cc.ImageAsset' : path === reference(frame) ? 'cc.SpriteFrame' : undefined,
            resolveAlias: path => path === ref ? image : path === reference(frame) ? frame : undefined,
        });
        if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics));
        expect(decoded.objects.find(obj => obj.__type__ === 'cc.Button')).toMatchObject({
            _disabledSprite: { __uuid__: image },
            _normalSprite: { __uuid__: frame },
        });
    });

    test('always-emitted $types survives @ccclass rename and same-name script addition; decodeTypedInto types non-Component @ccclass assets; componentByType & -Components & $ref consult Layer S / CID', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const scriptsDir = join(projectPath, 'assets/scripts');
        mkdirSync(scriptsDir, { recursive: true });

        // Image asset with spriteFrame sub-asset
        const iconPath = join(projectPath, 'assets/icon.png');
        writeFileSync(iconPath, 'png');
        writeFileSync(
            `${iconPath}.meta`,
            JSON.stringify({
                ver: '1.0.0',
                importer: 'image',
                uuid: '11111111-1111-4111-8111-111111111111',
                userData: { alias: 'icon' },
                subMetas: {
                    f9941: {
                        uuid: '11111111-1111-4111-8111-111111111111@f9941',
                        importer: 'sprite-frame',
                        name: 'spriteFrame',
                    },
                },
            }, null, 2),
            'utf8',
        );

        // Non-Component @ccclass('WaveConfig') + Component @ccclass('WaveSpawner')
        const scriptFile = join(scriptsDir, 'WaveSpawner.ts');
        writeFileSync(
            scriptFile,
            [
                "import { _decorator, Component, SpriteFrame, CCString } from 'cc';",
                'const { ccclass, property } = _decorator;',
                "@ccclass('WaveConfig')",
                'export class WaveConfig {',
                '  @property(SpriteFrame)',
                '  icon: SpriteFrame | null = null;',
                '  @property(CCString)',
                '  rawUrl = "";',
                '}',
                "@ccclass('WaveSpawner')",
                'export class WaveSpawner extends Component {',
                '  @property([WaveConfig])',
                '  waves: WaveConfig[] = [];',
                '  @property(WaveSpawner)',
                '  nextSpawner: WaveSpawner | null = null;',
                '}',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            `${scriptFile}.meta`,
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: '22222222-2222-4222-8222-222222222222', userData: {} }),
            'utf8',
        );

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const spawnerCid = (() => {
            const r = metadata.typeCid('WaveSpawner');
            return r.status === 'ok' ? r.cid : '';
        })();
        expect(spawnerCid).toBeTruthy();

        const typeCid = (name: string) => {
            const r = metadata.typeCid(name);
            return r.status === 'ok' ? r.cid : r.status === 'ambiguous' ? 'ambiguous' : undefined;
        };
        const typeName = (cid: string) => {
            const r = metadata.typeName(cid);
            return r.status === 'ok' ? r.name : undefined;
        };

        // 1. Hand-written scene WITHOUT `$types:` uses `$ref` to user script component AND non-Component `$inline: WaveConfig`
        const handWritten = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'SpawnerA:',
            '  WaveSpawner:',
            '    nextSpawner: {$ref: {node: SpawnerB, component: WaveSpawner}}',
            '    waves:',
            '      - $inline: WaveConfig',
            '        icon: asset://icon',
            '        rawUrl: asset://keep-as-string',
            '',
            'SpawnerB:',
            '  WaveSpawner: {}',
            '',
        ].join('\n');

        const decoded = tsceneToSceneJson(handWritten, {
            kind: 'scene',
            assetName: 'Main',
            typeCid,
            typeName,
            fieldClass: (cid, field) => metadata.fieldClass(cid, field),
            fieldIsPrimitive: (cid, field) => {
                const f = metadata.getField(cid, { serialized: field });
                const t = f.status === 'ok' ? f.value.field.type : undefined;
                return t?.kind === 'primitive' || t?.kind === 'enum' || t?.kind === 'bitmask';
            },
            assetClass: (ref) => {
                if (ref === 'asset://icon') return 'cc.ImageAsset';
                if (ref === 'asset://icon@spriteFrame') return 'cc.SpriteFrame';
                return undefined;
            },
            resolveAlias: (ref) => {
                if (ref === 'asset://icon') return '11111111-1111-4111-8111-111111111111';
                if (ref === 'asset://icon@spriteFrame') return '11111111-1111-4111-8111-111111111111@f9941';
                return undefined;
            },
        });
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) return;
        const spawnerA = decoded.objects.find((o: any) => o.__type__ === spawnerCid && Array.isArray(o.waves) && o.waves.length === 1) as any;
        expect(spawnerA).toBeDefined();
        // `$ref` resolved through Layer S via `componentByType`!
        expect(spawnerA.nextSpawner).toEqual({ __id__: expect.any(Number) });
        // `decodeTypedInto` promoted `asset://icon` -> `@spriteFrame` with `__expectedType__` AND kept `rawUrl` as string!
        expect(spawnerA.waves[0].icon).toMatchObject({
            __uuid__: '11111111-1111-4111-8111-111111111111@f9941',
            __expectedType__: 'cc.SpriteFrame',
        });
        expect(spawnerA.waves[0].rawUrl).toBe('asset://keep-as-string');

        // 2. Encoding ALWAYS emits `$types:` for `WaveSpawner`
        const encoded = sceneJsonToTscene(decoded.objects, { kind: 'scene', typeName });
        expect(encoded.text).toContain(`$types:\n  WaveSpawner: ${spawnerCid}`);

        // 3. Rename `@ccclass('WaveSpawner')` -> `@ccclass('RenamedWaveSpawner')` (same `.ts.meta` UUID) + add another `WaveSpawner` elsewhere:
        // Because `$types:` anchored `WaveSpawner: <cid>`, existing encoded scene STILL decodes cleanly!
        writeFileSync(scriptFile, readFileSync(scriptFile, 'utf8').replace("@ccclass('WaveSpawner')", "@ccclass('RenamedWaveSpawner')"), 'utf8');
        const otherScript = join(scriptsDir, 'OtherWaveSpawner.ts');
        writeFileSync(
            otherScript,
            "import { _decorator, Component } from 'cc';\nconst { ccclass } = _decorator;\n@ccclass('WaveSpawner')\nexport class WaveSpawner extends Component {}\n",
            'utf8',
        );
        writeFileSync(
            `${otherScript}.meta`,
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: '33333333-3333-4333-8333-333333333333', userData: {} }),
            'utf8',
        );
        MetadataProvider.clearCaches();
        const metadata2 = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const decodedAfterRename = tsceneToSceneJson(encoded.text, {
            kind: 'scene',
            assetName: 'Main',
            typeCid: (n) => {
                const r = metadata2.typeCid(n);
                return r.status === 'ok' ? r.cid : r.status === 'ambiguous' ? 'ambiguous' : undefined;
            },
            typeName: (c) => {
                const r = metadata2.typeName(c);
                return r.status === 'ok' ? r.name : undefined;
            },
        });
        expect(decodedAfterRename.ok).toBe(true);
        if (decodedAfterRename.ok) {
            expect(decodedAfterRename.objects.filter((o: any) => o.__type__ === spawnerCid)).toHaveLength(2);
        }

        // 4. Inherited `-Components` and `$ref` match renamed component by CID!
        const prefabUuid = '44444444-4444-4444-8444-444444444444';
        const prefabWithNewName = [
            'format: tprefab',
            '',
            '.:',
            '  name: SpawnerPrefab',
            '  RenamedWaveSpawner: {}',
            '',
            '$types:',
            `  RenamedWaveSpawner: ${spawnerCid}`,
            '',
        ].join('\n');
        const decPref = tsceneToSceneJson(prefabWithNewName, { kind: 'prefab', sceneUuid: prefabUuid, assetName: 'SpawnerPrefab' });
        expect(decPref.ok).toBe(true);
        if (!decPref.ok) return;
        const loader = Object.assign(
            (key: string) => (key === prefabUuid || key === 'asset://SpawnerPrefab' ? decPref.objects : undefined),
            { identify: (key: string) => (key === 'asset://SpawnerPrefab' ? prefabUuid : key) },
        );
        const sceneWithOldName = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'InstA:',
            '  instance: asset://SpawnerPrefab',
            '  -Components:',
            '    - WaveSpawner',
            '',
            'InstB:',
            '  instance: asset://SpawnerPrefab',
            '',
            'Holder:',
            '  WaveSpawner:',
            '    nextSpawner: {$ref: {node: InstB, component: WaveSpawner}}',
            '',
            '$types:',
            `  WaveSpawner: ${spawnerCid}`,
            '',
        ].join('\n');
        const decOldName = tsceneToSceneJson(sceneWithOldName, {
            kind: 'scene',
            assetName: 'Main',
            prefabLoader: loader,
            resolveAlias: (r) => (r === 'asset://SpawnerPrefab' ? prefabUuid : undefined),
        });
        expect(decOldName.ok).toBe(true);
        expect(decOldName.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    });

    test('stabilizeAgainstBaseline preserves sibling Z-order reorders and small non-zero edits (0.00001 -> 0.00002, 0 <-> 1e-5)', () => {
        const baseline = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'Canvas/Back:',
            '  position: [0, 0, 0]',
            '  Sprite:',
            '    bias: 0.00001',
            '    offset: 0',
            '',
            'Canvas/Front:',
            '  position: [0, 10, 0]',
            '',
        ].join('\n');

        // Reordering sibling blocks in the editor (Z-order change: Front before Back) MUST NOT be reverted!
        const reordered = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'Canvas/Front:',
            '  position: [0, 10, 0]',
            '',
            'Canvas/Back:',
            '  position: [0, 0, 0]',
            '  Sprite:',
            '    bias: 0.00001',
            '    offset: 0',
            '',
        ].join('\n');
        const reorderRes = stabilizeAgainstBaseline(reordered, baseline);
        expect(reorderRes.unchanged).toBe(false);
        expect(reorderRes.text.indexOf('Canvas/Front:')).toBeLessThan(reorderRes.text.indexOf('Canvas/Back:'));

        // Changing 0.00001 -> 0.00002 MUST NOT be swallowed as drift!
        const smallEdit = baseline.replace('bias: 0.00001', 'bias: 0.00002');
        const smallRes = stabilizeAgainstBaseline(smallEdit, baseline);
        expect(smallRes.unchanged).toBe(false);
        expect(smallRes.text).toContain('bias: 0.00002');

        // Changing 0 -> 1e-5 (or 1e-5 -> 0) MUST NOT be swallowed!
        const zeroEdit = baseline.replace('offset: 0', 'offset: 0.00001');
        const zeroRes = stabilizeAgainstBaseline(zeroEdit, baseline);
        expect(zeroRes.unchanged).toBe(false);
        expect(zeroRes.text).toContain('offset: 0.00001');
    });

    test('syncLiveAliasIndex invalidates urlIndexCache and uuidIndexCache on same-count rename/move', () => {
        const fakeDb: any = {
            options: { name: 'assets', target: '/fake/assets' },
            path2asset: new Map<string, any>(),
            uuid2asset: new Map<string, any>(),
        };
        const assetA = { uuid: 'uuid-a', url: 'db://assets/old.png', source: '/fake/assets/old.png', meta: { importer: 'image', userData: { alias: 'old' } } };
        fakeDb.path2asset.set(assetA.source, assetA);
        fakeDb.uuid2asset.set(assetA.uuid, assetA);

        const prevMap = (assetDbManager as any).map;
        (assetDbManager as any).map = { assets: fakeDb };
        try {
            const lookup = createAssetDBLookup();
            expect(lookup.resolvePath('db://assets/old.png').status).toBe('found');

            // Same-count rename: path2asset.size stays 1!
            fakeDb.path2asset.delete(assetA.source);
            assetA.source = '/fake/assets/new.png';
            assetA.url = 'db://assets/new.png';
            fakeDb.path2asset.set(assetA.source, assetA);
            syncLiveAliasIndex(fakeDb, assetA, 'change');

            expect(lookup.resolvePath('db://assets/old.png').status).toBe('missing');
            expect(lookup.resolvePath('db://assets/new.png').status).toBe('found');
        } finally {
            dropLiveAliasIndex(fakeDb);
            (assetDbManager as any).map = prevMap;
        }
    });

    test('.tprefab explicit node id:, collision salting on A->B+new A, blocking FILE_ID_DUPLICATE with no --fix guess, and --fix backfills $types/id & preserves dead overrides', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const prefabUuid = '55555555-5555-4555-8555-555555555555';
        const rootId = derivedChainedNodeFileId(prefabUuid, '.');
        const idOfA = derivedChainedNodeFileId(rootId, 'A');

        // 1. Collision salting: Node A was renamed to B keeping `id: idOfA`, and a brand-new un-ID'd `A` is added ABOVE `B`!
        const saltedPrefab = [
            'format: tprefab',
            '',
            '.:',
            '  name: Box',
            '',
            'A:',
            '  position: [1, 0, 0]',
            '',
            'B:',
            `  id: ${idOfA}`,
            '  position: [2, 0, 0]',
            '',
        ].join('\n');
        const decSalted = tsceneToSceneJson(saltedPrefab, { kind: 'prefab', sceneUuid: prefabUuid, assetName: 'Box' });
        expect(decSalted.ok).toBe(true);
        if (!decSalted.ok) return;
        const nodeA = decSalted.objects.find((o: any) => o._name === 'A') as any;
        const nodeB = decSalted.objects.find((o: any) => o._name === 'B') as any;
        const fileIdA = (decSalted.objects[nodeA._prefab.__id__] as any).fileId;
        const fileIdB = (decSalted.objects[nodeB._prefab.__id__] as any).fileId;
        expect(fileIdB).toBe(idOfA);
        expect(fileIdA).not.toBe(idOfA);

        // 2. Copy-pasted explicit duplicate `id:` blocks with FILE_ID_DUPLICATE and `--fix` MUST NOT pick a winner!
        const dupPrefabPath = join(projectPath, 'assets/Dup.tprefab');
        const dupPrefabText = [
            'format: tprefab',
            '',
            '.:',
            '  name: Dup',
            '',
            'Shield:',
            `  id: ${idOfA}`,
            '  position: [1, 0, 0]',
            '',
            'Weapon:',
            `  id: ${idOfA}`,
            '  position: [2, 0, 0]',
            '',
        ].join('\n');
        writeFileSync(dupPrefabPath, dupPrefabText, 'utf8');
        writeFileSync(`${dupPrefabPath}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: prefabUuid, userData: { alias: 'Dup' } }), 'utf8');

        const dupVal = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Dup.tprefab'], fix: true });
        expect(dupVal.status).toBe('invalid');
        if (dupVal.status !== 'error') {
            const diags = dupVal.files.flatMap(f => f.diagnostics);
            expect(diags.some(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE && d.message.includes('delete the "id:" line'))).toBe(true);
        }
        // File must remain untouched by `--fix` (no silent winner picking!)
        expect(readFileSync(dupPrefabPath, 'utf8')).toBe(dupPrefabText);

        // 3. `validate --fix` backfills missing `.tprefab` node `id:` + `$types:` while preserving dead `OVERRIDE_TARGET_MISSING` overrides!
        const scriptFile = join(projectPath, 'assets/HeroCtrl.ts');
        writeFileSync(scriptFile, "import { _decorator, Component } from 'cc';\nconst { ccclass } = _decorator;\n@ccclass('HeroCtrl')\nexport class HeroCtrl extends Component {}\n", 'utf8');
        writeFileSync(`${scriptFile}.meta`, JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: '66666666-6666-4666-8666-666666666666', userData: {} }), 'utf8');

        const cardPath = join(projectPath, 'assets/Card.tprefab');
        const cardUuid = '77777777-7777-4777-8777-777777777777';
        writeFileSync(
            cardPath,
            'format: tprefab\n\n.:\n  name: Card\n  HeroCtrl: {}\n\nTitle:\n  Label:\n    string: Hello\n',
            'utf8',
        );
        writeFileSync(`${cardPath}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'prefab', uuid: cardUuid, userData: { alias: 'Card' } }), 'utf8');

        const fixCard = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Card.tprefab'], fix: true });
        expect(fixCard.status).toBe('valid');
        const fixedCardText = readFileSync(cardPath, 'utf8');
        expect(fixedCardText).toContain('$types:\n  HeroCtrl:');
        expect(fixedCardText).toContain(`Title:\n  id: ${derivedChainedNodeFileId(derivedChainedNodeFileId(cardUuid, '.'), 'Title')}`);

        // Dead override in Main.tscene (referencing deleted `CardInst/RemovedNode`) is never auto-pruned by `validate --fix`.
        const scenePath = join(projectPath, 'assets/Main.tscene');
        writeFileSync(
            scenePath,
            [
                'format: tscene',
                '',
                '.:',
                '  name: Main',
                '',
                'Cam:',
                '  Camera:',
                '    projection: ORTHO',
                '',
                'CardInst:',
                '  instance: asset://Card',
                '',
                'CardInst/RemovedNode:',
                '  position: [1, 2, 0]',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(`${scenePath}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: '88888888-8888-4888-8888-888888888888', userData: {} }), 'utf8');

        const beforeFix = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(beforeFix.status).toBe('invalid');
        const afterFix = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'], fix: true });
        expect(afterFix.status).toBe('invalid');
        // validate --fix must never auto-prune dead override blocks.
        expect(readFileSync(scenePath, 'utf8')).toContain('CardInst/RemovedNode:');
    });

    test('non-text-authorable tools stay exposed in text mode; json mode hides tscene-*; McpMiddleware refreshes formatMode dynamically', () => {
        // Non-authoring utilities are NOT in LIVE_SCENE_AUTHORING_TOOLS
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-bake-lightmap')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-bake-reflection-probe')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-bake-light-probes')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-recalculate-lod-group-bounds')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-regenerate-polygon-2d-points')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('particle-play')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('reference-image-add')).toBe(false);

        // Authoring tools remain hidden in text mode
        expect(shouldExposeDecoratorTool('scene-create-node-by-type', 'text')).toBe(false);
        expect(shouldExposeDecoratorTool('scene-create-node-by-type', 'json')).toBe(true);
        expect(shouldExposeDecoratorTool('scene-bake-lightmap', 'text')).toBe(true);

        // Only an attached editor has a current scene to query.
        expect(LIVE_SCENE_AUTHORING_TOOLS.size).toBe(21);
        expect(shouldExposeDecoratorTool('scene-query-current', 'text')).toBe(false);
        expect(shouldExposeDecoratorTool('scene-query-current', 'text', true)).toBe(true);
        expect(shouldExposeDecoratorTool('scene-query-all-component', 'text')).toBe(true);

        // `tscene-validate` is exposed in `text` mode; `tscene-convert` is hidden from daily agents in both modes.
        expect(shouldExposeTsceneCustomTool('tscene-convert', 'json')).toBe(false);
        expect(shouldExposeTsceneCustomTool('tscene-validate', 'json')).toBe(false);
        expect(shouldExposeTsceneCustomTool('tscene-validate', 'text')).toBe(true);
        expect(shouldExposeTsceneCustomTool('tscene-convert', 'text')).toBe(false);

        // McpMiddleware reflects dynamic formatMode changes without restart
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);
        const mcp = new McpMiddleware(projectPath);
        expect(mcp.getFormatMode()).toBe('json');
        expect(mcp.getExposedToolNames()).not.toContain('tscene-validate');
        expect(mcp.getExposedToolNames()).not.toContain('tscene-convert');

        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');
        expect(mcp.getFormatMode()).toBe('text');
        expect(mcp.getExposedToolNames()).toContain('tscene-validate');
        expect(mcp.getExposedToolNames()).not.toContain('tscene-convert');
        expect(mcp.getExposedToolNames()).not.toContain('tscene-new');
        expect(mcp.getExposedToolNames()).not.toContain('tprefab-new');
    });

    test('2nd save in open session succeeds while external edit conflicts; _ensureEagerAlias syncs infoManager; rekey omits empty-UUID fileIds; scene save never mutates other .meta', () => {
        const projectPath = createTempProject({ sceneFormat: 'text' });
        tempDirs.push(projectPath);

        const scenePath = join(projectPath, 'assets/Main.tscene');
        const sceneUuid = '99999999-1111-4111-8111-111111111111';
        const initialText = [
            'format: tscene',
            '',
            '.:',
            '  name: Main',
            '',
            'Hero:',
            '  position: [1, 2, 0]',
            '',
        ].join('\n');
        writeFileSync(scenePath, initialText, 'utf8');
        writeFileSync(`${scenePath}.meta`, JSON.stringify({ ver: '1.0.0', importer: 'scene', uuid: sceneUuid, userData: {} }), 'utf8');

        const texPath = join(projectPath, 'assets/unaliased.png');
        writeFileSync(texPath, 'png');
        const texMetaPath = `${texPath}.meta`;
        writeFileSync(
            texMetaPath,
            JSON.stringify({ ver: '1.0.0', importer: 'image', uuid: 'aaaaaaaa-2222-4222-8222-222222222222', userData: {} }),
            'utf8',
        );

        const prevInit = (assetConfig as any)._init;
        const prevAssetConfig = (assetConfig as any)._assetConfig;
        const prevMap = (assetDbManager as any).map;
        const fakeDb: any = {
            options: { name: 'assets', target: join(projectPath, 'assets') },
            path2asset: new Map<string, any>(),
            uuid2asset: new Map<string, any>(),
            metaManager: { read: jest.fn() },
            infoManager: { add: jest.fn() },
        };
        const texAsset: any = {
            uuid: 'aaaaaaaa-2222-4222-8222-222222222222',
            url: 'db://assets/unaliased.png',
            source: texPath,
            meta: { importer: 'image', userData: {} },
            _assetDB: fakeDb,
            isDirectory: () => false,
        };
        fakeDb.path2asset.set(texPath, texAsset);
        fakeDb.uuid2asset.set(texAsset.uuid, texAsset);

        (assetConfig as any)._init = true;
        (assetConfig as any)._assetConfig = {
            root: projectPath,
            assetDBList: [{ name: 'internal', target: join(ENGINE_PATH, 'editor/assets') }],
        };
        (assetDbManager as any).map = { assets: fakeDb };
        clearAllLiveMetadataCaches();
        clearSavedDigestChains();
        try {
            // Open scene (embeds the initial sourceDigest), save #1, then save #2 STILL carrying the stale initial sourceDigest!
            const fakeSceneAsset: any = {
                uuid: sceneUuid,
                url: 'db://assets/Main.tscene',
                basename: 'Main',
                source: scenePath,
            };
            const opened = compileTsceneSource(fakeSceneAsset, 'scene');
            const firstSaveGraph = JSON.parse(JSON.stringify(opened.objects)) as any[];
            const hero1 = firstSaveGraph.find(o => o._name === 'Hero');
            hero1._lpos.x = 10;

            const firstSaved = tsceneTextToSave(fakeSceneAsset, 'scene', JSON.stringify(firstSaveGraph), () => null);
            expect(firstSaved).toContain('position: [10, 2, 0]');
            writeFileSync(scenePath, firstSaved, 'utf8');

            // 2nd save in same open session with in-memory graph STILL carrying the initial sourceDigest MUST succeed!
            const secondSaveGraph = JSON.parse(JSON.stringify(opened.objects)) as any[];
            const hero2 = secondSaveGraph.find(o => o._name === 'Hero');
            hero2._lpos.x = 25;
            const secondSaved = tsceneTextToSave(fakeSceneAsset, 'scene', JSON.stringify(secondSaveGraph), () => null);
            expect(secondSaved).toContain('position: [25, 2, 0]');
            writeFileSync(scenePath, secondSaved, 'utf8');

            // 4b: Saving a scene referencing an unaliased asset NEVER mutates that other asset's `.meta`!
            const beforeMeta = readFileSync(texMetaPath, 'utf8');
            const withTexScene = JSON.parse(JSON.stringify(opened.objects)) as any[];
            const hero3 = withTexScene.find(o => o._name === 'Hero');
            const compIdx = withTexScene.length;
            withTexScene.push({
                __type__: 'cc.Sprite',
                node: { __id__: withTexScene.indexOf(hero3) },
                _spriteFrame: { __uuid__: texAsset.uuid },
            });
            hero3._components = [{ __id__: compIdx }];
            const savedWithTex = tsceneTextToSave(fakeSceneAsset, 'scene', JSON.stringify(withTexScene), () => null);
            expect(savedWithTex).not.toContain('asset://unaliased');
            expect(readFileSync(texMetaPath, 'utf8')).toBe(beforeMeta);
            writeFileSync(scenePath, savedWithTex, 'utf8');

            // External disk edit throws Save conflict when checkConflict: true (opt-in),
            // and overwrites cleanly by default (last-write-wins) while preserving semantic equivalence.
            writeFileSync(scenePath, savedWithTex.replace('position: [1, 2, 0]', 'position: [999, 2, 0]'), 'utf8');
            expect(() => tsceneTextToSave(
                fakeSceneAsset,
                'scene',
                JSON.stringify(secondSaveGraph),
                () => null,
                { checkConflict: true },
            )).toThrow(/Save conflict/);

            const overwrittenDefault = tsceneTextToSave(fakeSceneAsset, 'scene', JSON.stringify(secondSaveGraph), () => null);
            expect(overwrittenDefault).toContain('position: [25, 2, 0]');
            writeFileSync(scenePath, overwrittenDefault, 'utf8');

            // After default overwrite updates the saved digest chain, subsequent opt-in checkConflict: true save succeeds
            const postOverwriteGraph = JSON.parse(JSON.stringify(opened.objects)) as any[];
            postOverwriteGraph.find(o => o._name === 'Hero')._lpos.x = 30;
            const savedAfterOverwrite = tsceneTextToSave(
                fakeSceneAsset,
                'scene',
                JSON.stringify(postOverwriteGraph),
                () => null,
                { checkConflict: true },
            );
            expect(savedAfterOverwrite).toContain('position: [30, 2, 0]');
            writeFileSync(scenePath, savedAfterOverwrite, 'utf8');

            // `rekey: true` when encoding a prefab template with `uuid: ''` emits zero baked `id:` lines!
            const prefabJson = tsceneToSceneJson('format: tprefab\n\n.:\n  name: Tpl\n\nChild:\n  position: [0, 0, 0]\n', {
                kind: 'prefab',
                sceneUuid: 'bbbbbbbb-3333-4333-8333-333333333333',
                assetName: 'Tpl',
            });
            expect(prefabJson.ok).toBe(true);
            if (prefabJson.ok) {
                const tplOut = tsceneTextToSave(
                    { uuid: '', url: 'db://assets/New.tprefab', basename: 'New' },
                    'prefab',
                    JSON.stringify(prefabJson.objects),
                    () => null,
                    { rekey: true },
                );
                expect(tplOut).not.toMatch(/^\s+id:/m);
            }

            // The import has finished in memory but its .meta is not saved yet: assigning the alias must not read the file back.
            texAsset.meta.imported = true;
            (assetManager as any)._ensureEagerAlias(texAsset);
            const updatedMeta = JSON.parse(readFileSync(texMetaPath, 'utf8'));
            expect(updatedMeta.userData.alias).toBe('unaliased');
            expect(texAsset.meta).toEqual({ importer: 'image', imported: true, userData: { alias: 'unaliased' } });
            expect(fakeDb.metaManager.read).not.toHaveBeenCalled();
            expect(fakeDb.infoManager.add).toHaveBeenCalledWith(texMetaPath, statSync(texMetaPath).mtimeMs);
        } finally {
            dropLiveAliasIndex(fakeDb);
            clearAllLiveMetadataCaches();
            clearSavedDigestChains();
            (assetConfig as any)._init = prevInit;
            (assetConfig as any)._assetConfig = prevAssetConfig;
            (assetDbManager as any).map = prevMap;
        }
    });

    it('validates typescript/javascript script asset references against cc.TypeScript, cc.JavaScript, and cc.Script', () => {
        const root = createTempProject();
        try {
            const scriptsDir = join(root, 'assets', 'scripts');
            mkdirSync(scriptsDir, { recursive: true });
            writeFileSync(join(scriptsDir, 'Holder.ts'), [
                "import { _decorator, Component, JavaScript, Script, TypeScript } from 'cc';",
                'const { ccclass, property } = _decorator;',
                "@ccclass('ScriptHolder')",
                'export class ScriptHolder extends Component {',
                '    @property(Script) anyScript: Script | null = null;',
                '    @property(TypeScript) tsScript: TypeScript | null = null;',
                '    @property(JavaScript) jsScript: JavaScript | null = null;',
                '}',
                '',
            ].join('\n'), 'utf8');
            writeFileSync(join(scriptsDir, 'Holder.ts.meta'), JSON.stringify({
                ver: '4.0.25',
                importer: 'typescript',
                uuid: '11111111-1111-4111-8111-111111111111',
                userData: { alias: 'holder_ts' },
            }, null, 2), 'utf8');
            writeFileSync(join(scriptsDir, 'Legacy.js'), 'export const legacy = true;\n', 'utf8');
            writeFileSync(join(scriptsDir, 'Legacy.js.meta'), JSON.stringify({
                ver: '4.0.25',
                importer: 'javascript',
                uuid: '22222222-2222-4222-8222-222222222222',
                userData: { alias: 'legacy_js' },
            }, null, 2), 'utf8');

            writeFileSync(join(root, 'assets', 'ValidScripts.tscene'), [
                'format: tscene',
                'HolderNode:',
                '  ScriptHolder:',
                '    anyScript: asset://holder_ts',
                '    tsScript: asset://holder_ts',
                '    jsScript: asset://legacy_js',
                '',
            ].join('\n'), 'utf8');

            writeFileSync(join(root, 'assets', 'MismatchScripts.tscene'), [
                'format: tscene',
                'HolderNode:',
                '  ScriptHolder:',
                '    jsScript: asset://holder_ts',
                '',
            ].join('\n'), 'utf8');

            const okRes = validate({ projectPath: root, enginePath: ENGINE_PATH, files: ['assets/ValidScripts.tscene'] });
            expect(okRes.status).toBe('valid');
            if (okRes.status !== 'error') {
                expect(okRes.files.flatMap(f => f.diagnostics).filter(d => d.severity === 'error')).toEqual([]);
            }

            const badRes = validate({ projectPath: root, enginePath: ENGINE_PATH, files: ['assets/MismatchScripts.tscene'] });
            expect(badRes.status).toBe('incomplete');
            if (badRes.status !== 'error') {
                expect(badRes.files.flatMap(f => f.diagnostics).some(d => d.code === DiagnosticCode.REFERENCE_UNDETERMINED)).toBe(true);
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
