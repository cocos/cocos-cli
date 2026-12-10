import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyAssetSource } from '../../assets/manager/asset-copy';
import { tsceneTextToSave, withoutTsceneExtras, computeSourceDigest } from '../../assets/asset-handler/assets/scene/tscene';
import { MetadataProvider } from '../../metadata';
import {
    buildAssetIndex,
    convertAssets,
    createSceneFile,
    DiagnosticCode,
    resolveProjectFormatMode,
    sceneJsonToTscene,
    semanticDifferences,
    toRuntimeSceneUrl,
    tsceneToSceneJson,
    validate,
} from '../index';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

function createTempProject(mode: 'text' | 'json' = 'text'): string {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-tscene-test-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    if (mode === 'text') {
        writeFileSync(
            join(dir, 'settings/cocos.config.json'),
            JSON.stringify({
                sceneFormat: 'text',
                project: {
                    general: {
                        designResolution: { width: 1280, height: 720 },
                        layer: [{ name: 'ENEMY', bit: 1 }],
                    },
                },
            }, null, 2),
            'utf8',
        );
    }
    return dir;
}

function writeImageWithMeta(
    projectPath: string,
    relPath: string,
    uuid: string,
    alias?: string,
): { file: string; meta: string; sfUuid: string; texUuid: string } {
    const file = join(projectPath, relPath);
    mkdirSync(resolve(file, '..'), { recursive: true });
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const meta = `${file}.meta`;
    const sfUuid = `${uuid}@f9941`;
    const texUuid = `${uuid}@6c48a`;
    writeFileSync(
        meta,
        JSON.stringify({
            ver: '1.0.21',
            importer: 'image',
            uuid,
            userData: alias ? { alias } : {},
            subMetas: {
                f9941: { id: 'f9941', name: 'spriteFrame', uuid: sfUuid, importer: 'sprite-frame', userData: {} },
                '6c48a': { id: '6c48a', name: 'texture', uuid: texUuid, importer: 'texture', userData: {} },
            },
        }, null, 2),
        'utf8',
    );
    return { file, meta, sfUuid, texUuid };
}

describe('.tscene / .tprefab, Active Alias, Validation & Conversion', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        MetadataProvider.clearCaches();
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    test('scaffolds .tscene/.tprefab in text mode and .scene in legacy mode with collision guard', () => {
        const textProj = createTempProject('text');
        tempDirs.push(textProj);
        expect(resolveProjectFormatMode(textProj)).toBe('text');

        const s2d = createSceneFile(textProj, { file: 'assets/Main.tscene', template: '2d' });
        expect(s2d.ok).toBe(true);

        // Creating conflicting .scene alongside .tscene must fail with ASSET_FORMAT_COLLISION.
        const clash = createSceneFile(textProj, { file: 'assets/Main.scene', template: '2d' });
        expect(clash.ok).toBe(false);
        expect(clash.code).toBe('ASSET_FORMAT_COLLISION');

        const res = validate({ projectPath: textProj, enginePath: ENGINE_PATH });
        expect(res.status).toBe('valid');
        if (res.status !== 'error') {
            expect(res.summary.errors).toBe(0);
        }

        // Legacy project without sceneFormat defaults to JSON .scene
        const legacyProj = createTempProject('json');
        tempDirs.push(legacyProj);
        expect(resolveProjectFormatMode(legacyProj)).toBe('json');
        const legacyScene = createSceneFile(legacyProj, { file: 'assets/Legacy', template: '2d' });
        expect(legacyScene.ok).toBe(true);
        expect(legacyScene.file).toBe('assets/Legacy.scene');
    });

    test('enforces ASSET_FORMAT_COLLISION as error for text+json and warning for legacy .scene+.fire', () => {
        const projectPath = createTempProject('text');
        tempDirs.push(projectPath);

        const created = createSceneFile(projectPath, { file: 'assets/Level.tscene', template: 'empty' });
        expect(created.ok).toBe(true);
        // Manually drop conflicting Level.scene next to Level.tscene
        writeFileSync(
            join(projectPath, 'assets/Level.scene'),
            JSON.stringify([{ __type__: 'cc.SceneAsset', _name: 'Level', scene: { __id__: 1 } }, { __type__: 'cc.Scene', _name: 'Level', _children: [] }]),
            'utf8',
        );

        const res = validate({ projectPath, enginePath: ENGINE_PATH });
        expect(res.status).toBe('invalid');
        if (res.status !== 'error') {
            const collisions = res.files.flatMap(f => f.diagnostics).filter(d => d.code === DiagnosticCode.ASSET_FORMAT_COLLISION);
            expect(collisions.some(d => d.severity === 'error')).toBe(true);
        }

        // Legacy-only .scene + .fire stays warning-only
        const legacyProj = createTempProject('json');
        tempDirs.push(legacyProj);
        const minimalScene = JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Old', scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: 'Old', _children: [] },
        ]);
        writeFileSync(join(legacyProj, 'assets/Old.scene'), minimalScene, 'utf8');
        writeFileSync(join(legacyProj, 'assets/Old.fire'), minimalScene, 'utf8');

        const legacyRes = validate({ projectPath: legacyProj, enginePath: ENGINE_PATH });
        expect(legacyRes.status).not.toBe('error');
        if (legacyRes.status !== 'error') {
            const collisions = legacyRes.files.flatMap(f => f.diagnostics).filter(d => d.code === DiagnosticCode.ASSET_FORMAT_COLLISION);
            expect(collisions.length).toBeGreaterThan(0);
            expect(collisions.every(d => d.severity === 'warning')).toBe(true);
        }
    });

    test('type-first sub-asset promotion (scalar + array), custom layers, and lossless round-trip', () => {
        const projectPath = createTempProject('text');
        tempDirs.push(projectPath);

        writeImageWithMeta(projectPath, 'assets/hero.png', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'hero');
        mkdirSync(join(projectPath, 'assets/scripts'), { recursive: true });
        writeFileSync(
            join(projectPath, 'assets/scripts/Badge.ts'),
            `
import { _decorator, Component, SpriteFrame, Texture2D } from 'cc';
const { ccclass, property } = _decorator;

@ccclass('Badge')
export class Badge extends Component {
    @property(SpriteFrame)
    icon: SpriteFrame | null = null;

    @property([SpriteFrame])
    icons: (SpriteFrame | null)[] = [];

    @property(Texture2D)
    tex: Texture2D | null = null;
}
`,
            'utf8',
        );
        writeFileSync(
            join(projectPath, 'assets/scripts/Badge.ts.meta'),
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', userData: {} }),
            'utf8',
        );

        const metadata = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const assets = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH });
        const rawTscene = [
            'format: tscene',
            '.: {name: RoundTrip}',
            'Hero:',
            '  layer: ENEMY',
            '  Badge:',
            '    icon: asset://hero',
            '    icons: [asset://hero]',
            '    tex: asset://hero',
            '',
        ].join('\n');

        const resolveRef = (ref: string) => {
            const looked = ref.startsWith('asset://') ? assets.lookupAlias(ref) : assets.lookupPath(ref);
            return looked.status === 'found' ? looked.entry : undefined;
        };

        const decoded1 = tsceneToSceneJson(rawTscene, {
            kind: 'scene',
            assetName: 'RoundTrip',
            typeCid: (name) => {
                const r = metadata.typeCid(name);
                return r.status === 'ok' ? r.cid : r.status === 'ambiguous' ? 'ambiguous' : undefined;
            },
            fieldClass: (cid, field) => metadata.fieldClass(cid, field),
            assetClass: (ref) => resolveRef(ref)?.type ?? undefined,
            resolveAlias: (ref) => resolveRef(ref)?.uuid,
            layers: metadata.layers.symbols,
        });
        expect(decoded1.ok).toBe(true);
        if (!decoded1.ok) throw new Error('decoded1 failed');
        expect(decoded1.unknownFields).toEqual([]);

        const badgeCidRes = metadata.typeCid('Badge');
        expect(badgeCidRes.status).toBe('ok');
        if (badgeCidRes.status !== 'ok') return;
        const badgeObj = decoded1.objects.find((o: any) => o.__type__ === badgeCidRes.cid) as any;
        expect(badgeObj).toBeDefined();
        // Type-first promotion: scalar & 1D array promoted to @spriteFrame, Texture2D promoted to @texture!
        expect(badgeObj.icon.__path__).toBe('asset://hero@spriteFrame');
        expect(badgeObj.icons[0].__path__).toBe('asset://hero@spriteFrame');
        expect(badgeObj.tex.__path__).toBe('asset://hero@texture');

        // Re-encode and re-decode -> ZERO semantic differences!
        const encoded = sceneJsonToTscene(decoded1.objects, {
            kind: 'scene',
            typeName: (cid) => {
                const r = metadata.typeName(cid);
                return r.status === 'ok' ? r.name : undefined;
            },
            assetAlias: (uuid) => {
                const looked = assets.lookup(uuid);
                return looked.status === 'found' ? assets.ensureAlias(looked.entry, { persist: false }) : undefined;
            },
            layers: metadata.layers.symbols,
        });
        expect(encoded.text).toContain('layer: ENEMY');
        expect(encoded.text).toContain('asset://hero@spriteFrame');
        expect(encoded.text).toContain('asset://hero@texture');

        const decoded2 = tsceneToSceneJson(encoded.text, {
            kind: 'scene',
            assetName: 'RoundTrip',
            typeCid: (name) => {
                const r = metadata.typeCid(name);
                return r.status === 'ok' ? r.cid : r.status === 'ambiguous' ? 'ambiguous' : undefined;
            },
            fieldClass: (cid, field) => metadata.fieldClass(cid, field),
            assetClass: (ref) => resolveRef(ref)?.type ?? undefined,
            resolveAlias: (ref) => resolveRef(ref)?.uuid,
            layers: metadata.layers.symbols,
        });
        expect(decoded2.ok).toBe(true);
        if (!decoded2.ok) throw new Error('decoded2 failed');
        expect(semanticDifferences(decoded1.objects, decoded2.objects)).toEqual([]);
    });

    test('active alias lifecycle: validate --fix anchors db:// to asset://, survives OS mv, detects alias conflict & pending-import', () => {
        const projectPath = createTempProject('text');
        tempDirs.push(projectPath);

        const img = writeImageWithMeta(projectPath, 'assets/hero.png', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
        // Unimported asset (no .meta) -> must report PENDING_IMPORT, never a virtual UUID.
        writeFileSync(join(projectPath, 'assets/unimported.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        const scenePath = join(projectPath, 'assets/Main.tscene');
        writeFileSync(
            scenePath,
            [
                'format: tscene',
                '.: {name: Main}',
                'Canvas:',
                '  layer: UI_2D',
                '  UITransform: {contentSize: [1280, 720]}',
                '  Canvas: {cameraComponent: {$ref: {node: Canvas/Camera, component: Camera}}}',
                'Canvas/Camera:',
                '  position: [0, 0, 1000]',
                '  Camera: {projection: ORTHO, orthoHeight: 360, near: 0, far: 2000, visibility: [UI_2D, DEFAULT]}',
                'Canvas/Icon:',
                '  layer: UI_2D',
                '  UITransform: {contentSize: [100, 100]}',
                '  Sprite: {spriteFrame: db://assets/hero.png@spriteFrame}',
                '',
            ].join('\n'),
            'utf8',
        );

        // Fix allocates `.meta` userData.alias and anchors to `asset://hero@spriteFrame`
        const fixed = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'], fix: true });
        expect(fixed.status).toBe('valid');
        const updatedText = readFileSync(scenePath, 'utf8');
        expect(updatedText).toContain('asset://hero@spriteFrame');
        const updatedMeta = JSON.parse(readFileSync(img.meta, 'utf8'));
        expect(updatedMeta.userData.alias).toBe('hero');

        // OS `mv` hero.png -> assets/moved/knight.png (with its .meta): Main.tscene stays untouched & still valid!
        mkdirSync(join(projectPath, 'assets/moved'), { recursive: true });
        renameSync(img.file, join(projectPath, 'assets/moved/knight.png'));
        renameSync(img.meta, join(projectPath, 'assets/moved/knight.png.meta'));

        const afterMove = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(afterMove.status).toBe('valid');
        if (afterMove.status !== 'error') {
            expect(afterMove.summary.errors).toBe(0);
        }

        // Duplicate alias -> ASSET_ALIAS_CONFLICT
        writeImageWithMeta(projectPath, 'assets/other.png', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'hero');
        const conflict = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(conflict.status).toBe('invalid');
        if (conflict.status !== 'error') {
            expect(conflict.files.flatMap(f => f.diagnostics).some(d => d.code === DiagnosticCode.ASSET_ALIAS_CONFLICT)).toBe(true);
        }

        // Referencing unimported file without .meta -> PENDING_IMPORT
        const pendingScene = join(projectPath, 'assets/Pending.tscene');
        writeFileSync(
            pendingScene,
            [
                'format: tscene',
                '.: {name: Pending}',
                'Icon:',
                '  UITransform: {contentSize: [100, 100]}',
                '  Sprite: {spriteFrame: db://assets/unimported.png@spriteFrame}',
                '',
            ].join('\n'),
            'utf8',
        );
        const pendingRes = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Pending.tscene'] });
        expect(pendingRes.status).toBe('invalid');
        if (pendingRes.status !== 'error') {
            expect(pendingRes.files.flatMap(f => f.diagnostics).some(d => d.code === DiagnosticCode.PENDING_IMPORT)).toBe(true);
        }
    });

    test('asset-copy strips and remaps aliases on copied bundle without causing alias conflicts', async () => {
        const projectPath = createTempProject('text');
        tempDirs.push(projectPath);

        const srcDir = join(projectPath, 'assets/pack');
        mkdirSync(srcDir, { recursive: true });
        writeFileSync(
            `${srcDir}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'directory', uuid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', userData: {} }),
            'utf8',
        );
        writeImageWithMeta(projectPath, 'assets/pack/hero.png', 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'hero');
        writeFileSync(
            join(srcDir, 'Stage.tscene'),
            [
                'format: tscene',
                '.: {name: Stage}',
                'Canvas:',
                '  layer: UI_2D',
                '  UITransform: {contentSize: [1280, 720]}',
                '  Canvas: {cameraComponent: {$ref: {node: Canvas/Camera, component: Camera}}}',
                'Canvas/Camera:',
                '  position: [0, 0, 1000]',
                '  Camera: {projection: ORTHO, orthoHeight: 360, near: 0, far: 2000, visibility: [UI_2D, DEFAULT]}',
                'Canvas/Hero:',
                '  layer: UI_2D',
                '  UITransform: {contentSize: [100, 100]}',
                '  Sprite: {spriteFrame: asset://hero@spriteFrame}',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            join(srcDir, 'Stage.tscene.meta'),
            JSON.stringify({ ver: '1.2.0', importer: 'scene', uuid: '12345678-1234-4123-8123-1234567890ab', userData: {} }),
            'utf8',
        );

        const dstDir = join(projectPath, 'assets/pack_copy');
        const tx = await copyAssetSource(srcDir, dstDir);
        await tx.finalize();

        const copiedMeta = JSON.parse(readFileSync(join(dstDir, 'hero.png.meta'), 'utf8'));
        expect(copiedMeta.userData.alias).toBeDefined();
        expect(copiedMeta.userData.alias).not.toBe('hero');

        const copiedScene = readFileSync(join(dstDir, 'Stage.tscene'), 'utf8');
        expect(copiedScene).toContain(`asset://${copiedMeta.userData.alias}@spriteFrame`);
        expect(copiedScene).not.toContain('asset://hero@spriteFrame');

        // Entire project validates with ZERO alias conflicts!
        const res = validate({ projectPath, enginePath: ENGINE_PATH });
        expect(res.status).toBe('valid');
        if (res.status !== 'error') {
            expect(res.summary.errors).toBe(0);
        }
    });

    test('scoped vs whole-project convertAssets --in-place preserves UUIDs and updates project config', () => {
        const projectPath = createTempProject('json');
        tempDirs.push(projectPath);

        const sceneA = createSceneFile(projectPath, { file: 'assets/Main.scene', template: '2d' });
        const sceneB = createSceneFile(projectPath, { file: 'assets/Other.scene', template: 'empty' });
        expect(sceneA.ok && sceneB.ok).toBe(true);

        writeFileSync(
            join(projectPath, 'assets/Main.scene.meta'),
            JSON.stringify({ ver: '1.2.0', importer: 'scene', uuid: '99999999-1111-4111-8111-111111111111', userData: {} }),
            'utf8',
        );
        writeFileSync(
            join(projectPath, 'assets/Other.scene.meta'),
            JSON.stringify({ ver: '1.2.0', importer: 'scene', uuid: '99999999-2222-4222-8222-222222222222', userData: {} }),
            'utf8',
        );
        writeFileSync(
            join(projectPath, 'settings/cocos.config.json'),
            JSON.stringify({ project: { launchScene: 'db://assets/Main.scene' } }, null, 2),
            'utf8',
        );

        // 1. Scoped single-file convert: rekeyed=false, Main.scene -> Main.tscene with SAME UUID, Other.scene untouched
        const scoped = convertAssets(
            { projectPath, enginePath: ENGINE_PATH },
            { target: 'assets/Main.scene', to: 'text', inPlace: true },
        );
        expect(scoped.status).toBe('ok');
        expect(scoped.migration?.scope).toBe('partial');
        expect(scoped.migration?.rekeyed).toBe(false);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(false);
        expect(existsSync(join(projectPath, 'assets/Other.scene'))).toBe(true);
        const mainMeta = JSON.parse(readFileSync(join(projectPath, 'assets/Main.tscene.meta'), 'utf8'));
        expect(mainMeta.uuid).toBe('99999999-1111-4111-8111-111111111111');

        // 2. Whole-project convert: migrates remaining Other.scene -> Other.tscene and sets sceneFormat='text'
        const whole = convertAssets(
            { projectPath, enginePath: ENGINE_PATH },
            { to: 'text', inPlace: true },
        );
        expect(whole.status).toBe('ok');
        expect(whole.migration?.scope).toBe('project');
        expect(whole.migration?.rekeyed).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Other.tscene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Other.scene'))).toBe(false);
        const cfg = JSON.parse(readFileSync(join(projectPath, 'settings/cocos.config.json'), 'utf8'));
        expect(cfg.sceneFormat).toBe('text');
        expect(cfg.project.launchScene).toBe('db://assets/Main.tscene');
    });

    test('PinK save-back rejects stale sourceDigest conflicts and withoutTsceneExtras strips extras cleanly', () => {
        const projectPath = createTempProject('text');
        tempDirs.push(projectPath);

        const scenePath = join(projectPath, 'assets/Conflict.tscene');
        const original = 'format: tscene\nversion: 1\nscene:\n  name: Conflict\n';
        writeFileSync(scenePath, original, 'utf8');
        const oldDigest = computeSourceDigest(original);

        // Simulate external edit on disk before PinK saves
        writeFileSync(scenePath, 'format: tscene\nversion: 1\nscene:\n  name: ConflictEdited\n', 'utf8');

        const fakePinKJson = JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Conflict', scene: { __id__: 1 } },
            {
                __type__: 'cc.Scene',
                _name: 'Conflict',
                _children: [],
                __editorExtras__: { tscene: { sourceDigest: oldDigest } },
            },
        ]);

        // Even if the importer's own latest digest was already refreshed by a watcher to the new disk digest,
        // opt-in checkConflict: true still detects the external edit from the root's opened sourceDigest!
        const newDiskDigest = computeSourceDigest(readFileSync(scenePath, 'utf8'));
        expect(() =>
            tsceneTextToSave(
                {
                    uuid: '1234',
                    url: 'db://assets/Conflict.tscene',
                    basename: 'Conflict',
                    source: scenePath,
                    getData: (key: string) => (key === 'tsceneSourceDigest' ? newDiskDigest : undefined),
                },
                'scene',
                fakePinKJson,
                () => null,
                { checkConflict: true },
            ),
        ).toThrow(/Save conflict/);

        const withExtras = JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Legacy' },
            {
                __type__: 'CustomComp',
                __editorExtras__: { tscene: { explicitFields: ['speed'], sourceDigest: oldDigest }, other: 1 },
                ref: { __uuid__: 'keep-untouched' },
            },
        ], null, 2);
        const stripped = JSON.parse(withoutTsceneExtras(withExtras) as string);
        expect(stripped[1].__editorExtras__.tscene).toBeUndefined();
        expect(stripped[1].__editorExtras__.other).toBe(1);
        expect(stripped[1].ref).toEqual({ __uuid__: 'keep-untouched' });
    });

    test('asset-copy resolves true project assets root even with nested folder named "assets"', async () => {
        const projectPath = createTempProject('text');
        tempDirs.push(projectPath);

        // An existing top-level asset claims alias "hero"
        writeImageWithMeta(projectPath, 'assets/top/hero.png', '11112222-1111-4111-8111-111111111111', 'hero');

        // A nested folder literally named "assets" contains a copyable pack
        const nestedSrc = join(projectPath, 'assets/art/assets/pack');
        mkdirSync(nestedSrc, { recursive: true });
        writeFileSync(
            `${nestedSrc}.meta`,
            JSON.stringify({ ver: '1.0.0', importer: 'directory', uuid: '22223333-2222-4222-8222-222222222222', userData: {} }),
            'utf8',
        );
        writeImageWithMeta(projectPath, 'assets/art/assets/pack/hero.png', '33334444-3333-4333-8333-333333333333', 'nested_hero');
        writeFileSync(
            join(nestedSrc, 'Map.tscene'),
            [
                'format: tscene',
                '.: {name: Map}',
                'Canvas:',
                '  layer: UI_2D',
                '  UITransform: {contentSize: [1280, 720]}',
                '  Canvas: {cameraComponent: {$ref: {node: Canvas/Camera, component: Camera}}}',
                'Canvas/Camera:',
                '  position: [0, 0, 1000]',
                '  Camera: {projection: ORTHO, orthoHeight: 360, near: 0, far: 2000, visibility: [UI_2D, DEFAULT]}',
                'Canvas/Hero:',
                '  layer: UI_2D',
                '  UITransform: {contentSize: [100, 100]}',
                '  Sprite: {spriteFrame: asset://nested_hero@spriteFrame}',
                '',
            ].join('\n'),
            'utf8',
        );
        writeFileSync(
            join(nestedSrc, 'Map.tscene.meta'),
            JSON.stringify({ ver: '1.2.0', importer: 'scene', uuid: '44445555-4444-4444-8444-444444444444', userData: {} }),
            'utf8',
        );

        const nestedDst = join(projectPath, 'assets/art/assets/pack_copy');
        const tx = await copyAssetSource(nestedSrc, nestedDst);
        await tx.finalize();

        const copiedMeta = JSON.parse(readFileSync(join(nestedDst, 'hero.png.meta'), 'utf8'));
        // Must NOT collide with top-level "hero" or "nested_hero"
        expect(copiedMeta.userData.alias).toBeDefined();
        expect(copiedMeta.userData.alias).not.toBe('hero');
        expect(copiedMeta.userData.alias).not.toBe('nested_hero');

        const res = validate({ projectPath, enginePath: ENGINE_PATH });
        expect(res.status).toBe('valid');
    });

    test('toRuntimeSceneUrl normalizes .tscene to .scene while preserving legacy URLs and UUIDs', () => {
        expect(toRuntimeSceneUrl('db://assets/Main.tscene')).toBe('db://assets/Main.scene');
        expect(toRuntimeSceneUrl('db://assets/Sub/Level1.TSCENE')).toBe('db://assets/Sub/Level1.scene');
        expect(toRuntimeSceneUrl('db://assets/Main.scene')).toBe('db://assets/Main.scene');
        expect(toRuntimeSceneUrl('db://assets/Old.fire')).toBe('db://assets/Old.fire');
        expect(toRuntimeSceneUrl('f895c111-fd50-4ed6-b07c-f514972cfbd1')).toBe('f895c111-fd50-4ed6-b07c-f514972cfbd1');
        expect(toRuntimeSceneUrl('')).toBe('');
    });

    test('missing script .ts.meta emits PENDING_IMPORT in validate and blocks JSON conversion until imported', () => {
        const projectPath = createTempProject('text');
        tempDirs.push(projectPath);

        const scriptDir = join(projectPath, 'assets/scripts');
        mkdirSync(scriptDir, { recursive: true });
        const scriptPath = join(scriptDir, 'ProbeRoot.ts');
        writeFileSync(
            scriptPath,
            [
                "import { _decorator, Component } from 'cc';",
                'const { ccclass } = _decorator;',
                "@ccclass('ProbeRoot')",
                'export class ProbeRoot extends Component {}',
                '',
            ].join('\n'),
            'utf8',
        );

        const scenePath = join(projectPath, 'assets/Main.tscene');
        writeFileSync(
            scenePath,
            [
                'format: tscene',
                '.: {name: Main}',
                'MainCamera:',
                '  position: [0, 3, 10]',
                '  Camera: {projection: PERSPECTIVE, fov: 45, near: 0.1, far: 1000}',
                'GameRoot:',
                '  ProbeRoot: {}',
                '',
            ].join('\n'),
            'utf8',
        );

        const beforeMeta = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(beforeMeta.status).not.toBe('error');
        if (beforeMeta.status !== 'error') {
            const diags = beforeMeta.files.flatMap(f => f.diagnostics);
            expect(diags.some(d => d.code === DiagnosticCode.PENDING_IMPORT && d.message.includes('ProbeRoot'))).toBe(true);
        }

        const outPath = join(projectPath, 'assets/MainOut.scene');
        const blocked = convertAssets(
            { projectPath, enginePath: ENGINE_PATH },
            { target: 'assets/Main.tscene', to: 'json', out: outPath },
        );
        expect(blocked.status).toBe('error');
        expect(blocked.diagnostics.some(d => d.code === DiagnosticCode.PENDING_IMPORT && d.severity === 'error')).toBe(true);
        expect(existsSync(outPath)).toBe(false);

        writeFileSync(
            `${scriptPath}.meta`,
            JSON.stringify({ ver: '4.0.10', importer: 'typescript', uuid: 'eb26488a-9c6f-46f2-a2a6-ef470791054a', userData: {} }),
            'utf8',
        );

        const afterMeta = convertAssets(
            { projectPath, enginePath: ENGINE_PATH },
            { target: 'assets/Main.tscene', to: 'json', out: outPath },
        );
        expect(afterMeta.status).toBe('ok');
        expect(existsSync(outPath)).toBe(true);
        const compiledObjects = JSON.parse(readFileSync(outPath, 'utf8')) as Array<{ __type__?: string }>;
        expect(compiledObjects.some(o => o.__type__ === 'eb264iKnG9G8qKm70cHkQVK')).toBe(true);
        expect(compiledObjects.some(o => o.__type__ === 'ProbeRoot')).toBe(false);
    });
});
