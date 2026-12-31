import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    clearBuiltinCaches,
    EXPECTED_SEMANTICS_DIGEST,
    loadBuiltinManifestSync,
    METADATA_SCHEMA_VERSION,
    MetadataProvider,
    prepareBuiltinManifest,
    resolveEngineIdentity,
    resolveFieldOnClass,
    runIsolatedRuntimeExtraction,
    sha256,
    stableJson,
} from '../index';
import * as runtimeHost from '../runtime/host';
import { projectedLdr } from '../scene-property';
import type { ClassInfo } from '../types';
import { indexChunkSources, normalizeSourceKey } from '../runtime/worker';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

beforeAll(async () => {
    await MetadataProvider.prepare({ enginePath: ENGINE_PATH });
});

function createTempProject(prefix = 'cocos-meta-test-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(dir, 'assets/scripts'), { recursive: true });
    mkdirSync(join(dir, 'settings'), { recursive: true });
    return dir;
}

function writeScript(projectPath: string, relPath: string, code: string, uuid?: string): string {
    const filePath = join(projectPath, relPath);
    mkdirSync(resolve(filePath, '..'), { recursive: true });
    writeFileSync(filePath, code, 'utf8');
    if (uuid) {
        writeFileSync(
            `${filePath}.meta`,
            JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid, userData: {} }, null, 2),
            'utf8',
        );
    }
    return filePath;
}

describe('MetadataProvider (Tier 0 + Layer S + Layer R)', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        MetadataProvider.clearCaches();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('does not read bundled metadata when a project engine is unregistered', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        const selection = { type: 'custom', version: '4.0.0', dirName: 'unregistered-engine' };
        writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ engineSdk: { selection } }));
        const env = jest.replaceProperty(process, 'env', { ...process.env, COCOS_ENGINE_STORE: projectPath });
        try {
            expect(() => resolveEngineIdentity({ projectPath })).toThrow(expect.objectContaining({ code: 'ENGINE_NOT_REGISTERED' }));
        } finally {
            env.restore();
        }
    });

    test('loads Tier 0 builtin manifest from real cocos4 with matching semanticsDigest', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        const view = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        expect(view.info.tier0Status).toBe('ok');
        expect(view.info.semanticsMatched).toBe(true);
        expect(view.info.builtinClassCount).toBeGreaterThanOrEqual(350);

        const sprite = view.getClass({ cid: 'cc.Sprite' });
        expect(sprite.status).toBe('ok');
        const sf = view.fieldClass('cc.Sprite', '_spriteFrame');
        expect(sf).toEqual({ status: 'class', cid: 'cc.SpriteFrame', isArray: false });

        const label = view.getField('cc.Label', { serialized: '_string' });
        expect(label.status).toBe('ok');
    });

    test('runtime and internal accessor hints do not add fields or aliases', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        const view = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const targets = [
            ['cc.Widget', 'isAlignTop', 'alignFlags'],
            ['cc.Widget', 'editorLeft', 'left'],
            ['cc.Widget', 'isAbsoluteRight', '_isAbsRight'],
            ['cc.MeshRenderer', 'sharedMaterials', 'materials'],
            ['cc.SkinnedMeshRenderer', 'receiveShadowForInspector', '_shadowReceivingMode'],
            ['cc.LabelOutline', 'color', 'cc.Label.outlineColor'],
            ['cc.LabelShadow', 'offset', 'cc.Label.shadowOffset'],
            ['cc.TiledMap', 'tmxAsset', '_tmxFile'],
            ['cc.EditBox', 'placeholder', 'placeholderLabel'],
            ['cc.Billboard', 'technique', '_techIndex'],
            ['BuiltinDepthOfFieldPass', 'dofMaterial', '_material'],
            ['BuiltinPipelineSettings', 'bloomEnable', 'bloom.enabled'],
            ['BuiltinPipelineSettings', 'fxaaMaterial', 'fxaa.material'],
        ];
        for (const [name, accessor, target] of targets) {
            const found = view.getClass({ name });
            if (found.status !== 'ok') throw new Error(`Missing ${name}`);
            expect(found.value.editorAccessors?.[accessor]?.target).toBe(target);
            expect(resolveFieldOnClass(found.value, { serialized: accessor })).toEqual([]);
            expect(resolveFieldOnClass(found.value, { public: accessor })).toEqual([]);
            expect(resolveFieldOnClass(found.value, { alias: accessor })).toEqual([]);
        }
        expect(view.classes['cc.TiledTile'].editorAccessors?.grid.hint).toContain('setTileGIDAt');
        expect(view.classes['cc.TiledObjectGroup'].editorAccessors?.premultiplyAlpha.hint).toContain('runtime');
    });

    test('Layer S extracts decorator matrix, divergent fields, inheritance, enums, and CID linker accurately', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        writeScript(
            projectPath,
            'assets/scripts/BaseActor.ts',
            `
import { _decorator, Component, SpriteFrame } from 'cc';
const { ccclass, property } = _decorator;

@ccclass('BaseActor')
export class BaseActor extends Component {
    @property
    baseHp = 100;

    @property(SpriteFrame)
    baseIcon: SpriteFrame | null = null;

    @property
    _level = 0;

    get level(): number { return this._level; }
    @property(Number)
    set level(value: number) { this._level = value; }
}
`,
            '11111111-1111-4111-8111-111111111111',
        );

        writeScript(
            projectPath,
            'assets/scripts/HeroCtrl.ts',
            `
import { _decorator, Component, Enum, BitMask, Node, Label, Texture2D } from 'cc';
import { BaseActor } from './BaseActor';
const { ccclass, property, visible } = _decorator;

enum MoveMode {
    Walk = 0,
    Run = 1,
}
const MoveModeEnum = Enum(MoveMode);

enum Flags {
    None = 0,
    Air = 1 << 0,
    Water = 1 << 2,
}
const FlagsMask = BitMask(Flags);

enum BareEnum {
    A = 0,
    B = 1,
}

@ccclass('HeroCtrl')
export class HeroCtrl extends BaseActor {
    @property(0)
    speed = 5;

    @property('')
    heroName = 'Hero';

    @property(false)
    activeFlag = true;

    @property({ type: [Texture2D], formerlySerializedAs: 'oldTextures' })
    textures: Texture2D[] = [];

    @property({ serializable: false })
    runtimeOnly = 42;

    @visible(true)
    visibleWithoutProperty = 7;

    @property
    @visible(true)
    divergentProp = 10;

    @property({ notify() {} })
    notifiedProp = 1;

    @property({ type: MoveModeEnum })
    mode = MoveMode.Walk;

    @property({ type: FlagsMask })
    flags = Flags.Air;

    @property({ type: BareEnum })
    bare = BareEnum.A;

    @property(Node)
    mismatched: Label | null = null;

    @property(Number)
    get computed(): number { return 1; }
    set computed(v: number) {}

    get plainGetter(): number { return 1; }

    @property(Number)
    set writeOnly(value: number) {}
}
`,
            '22222222-2222-4222-8222-222222222222',
        );

        const view = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        const heroRes = view.getClass({ name: 'HeroCtrl' });
        expect(heroRes.status).toBe('ok');
        if (heroRes.status !== 'ok') return;

        // Inherited fields from BaseActor
        expect(view.getField(heroRes.value.cid, { serialized: 'baseHp' }).status).toBe('ok');
        expect(view.fieldClass(heroRes.value.cid, 'baseIcon')).toEqual({
            status: 'class',
            cid: 'cc.SpriteFrame',
            isArray: false,
        });

        // Array + formerlySerializedAs
        expect(view.fieldClass(heroRes.value.cid, 'textures')).toEqual({
            status: 'class',
            cid: 'cc.Texture2D',
            isArray: true,
        });
        expect(view.getField(heroRes.value.cid, { serialized: 'oldTextures' }).status).toBe('ok');

        // serializable: false & @visible alone must not serialize
        const runtimeOnly = view.getField(heroRes.value.cid, { serialized: 'runtimeOnly' });
        expect(runtimeOnly.status).toBe('not-found');
        const visibleAlone = view.getField(heroRes.value.cid, { serialized: 'visibleWithoutProperty' });
        expect(visibleAlone.status).toBe('not-found');
        expect(heroRes.value.editorAccessors).toMatchObject({ level: { target: '_level' }, computed: {}, writeOnly: {} });
        expect(heroRes.value.editorAccessors).not.toHaveProperty('plainGetter');
        expect(heroRes.value.editorAccessors).not.toHaveProperty('runtimeOnly');
        for (const name of ['level', 'computed', 'writeOnly']) {
            expect(view.getField(heroRes.value.cid, { public: name }).status).toBe('not-found');
        }

        // @property + @visible -> divergent (never not-found!) + PROPERTY_SERIALIZATION_DROPPED
        const divergent = view.getField(heroRes.value.cid, { serialized: 'divergentProp' });
        expect(divergent.status).toBe('ok');
        if (divergent.status === 'ok') {
            expect(divergent.value.field.serialization).toBe('divergent');
        }
        expect(view.diagnostics.some(d => d.code === 'PROPERTY_SERIALIZATION_DROPPED' && d.field === 'divergentProp')).toBe(true);
        expect(view.diagnostics.some(d => d.code === 'NOTIFY_DEV_UNSUPPORTED' && d.field === 'notifiedProp')).toBe(true);
        expect(view.diagnostics.some(d => d.code === 'BARE_TS_ENUM' && d.field === 'bare')).toBe(true);
        expect(view.diagnostics.some(d => d.code === 'TS_TYPE_MISMATCH' && d.field === 'mismatched')).toBe(true);

        // Enum & BitMask bitwise constant evaluation
        const flagsField = view.getField(heroRes.value.cid, { serialized: 'flags' });
        expect(flagsField.status).toBe('ok');
        if (flagsField.status === 'ok' && flagsField.value.field.type.kind === 'bitmask') {
            expect(flagsField.value.field.type.symbols.Air).toBe(1);
            expect(flagsField.value.field.type.symbols.Water).toBe(4);
        }
    });

    test('Component-first CID linking, duplicate component diagnostic, and whitelist-closed roster-open', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        writeScript(
            projectPath,
            'assets/scripts/BareComp.ts',
            `
import { _decorator, Component } from 'cc';
const { ccclass, property } = _decorator;

@ccclass
export class HelperData {
    @property
    tag = 'x';
}

@ccclass
export class BareComp extends Component {
    @property
    count = 3;
}
`,
            '33333333-3333-4333-8333-333333333333',
        );

        writeScript(
            projectPath,
            'assets/scripts/DupComp.ts',
            `
import { _decorator, Component } from 'cc';
const { ccclass } = _decorator;

@ccclass
export class CompA extends Component {}

@ccclass
export class CompB extends Component {}
`,
            '44444444-4444-4444-8444-444444444444',
        );

        const view1 = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        expect(view1.info.rosterOpen).toBe(false);
        const bare = view1.getClass({ name: 'BareComp' });
        expect(bare.status).toBe('ok');
        if (bare.status === 'ok') {
            // Component gets the file-UUID-based CID even though HelperData appeared earlier.
            expect(bare.value.cid).not.toBe('BareComp');
            expect(bare.value.cid.length).toBeGreaterThan(10);
        }
        expect(view1.diagnostics.some(d => d.code === 'DUPLICATE_COMPONENT')).toBe(true);

        // Adding non-whitelisted _decorator indirection must mark rosterOpen = true.
        writeScript(
            projectPath,
            'assets/scripts/DynamicDec.ts',
            `
import { _decorator, Component } from 'cc';
const myClass = _decorator.ccclass;
@myClass('DynamicComp')
export class DynamicComp extends Component {}
`,
            '55555555-5555-4555-8555-555555555555',
        );

        const view2 = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        expect(view2.info.rosterOpen).toBe(true);

        // Layer R overlay with failedModules must keep rosterOpen = true.
        const incompleteOverlay = MetadataProvider.open({
            projectPath,
            enginePath: ENGINE_PATH,
            runtimeOverlay: {},
            runtimeOverlayIncomplete: true,
        });
        expect(incompleteOverlay.info.rosterOpen).toBe(true);
    });

    test('applies live custom project Layers overlay and invalidates racilyClean same-ms edits', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        writeFileSync(
            join(projectPath, 'settings/cocos.config.json'),
            JSON.stringify({
                sceneFormat: 'text',
                project: {
                    general: {
                        layer: [
                            { name: 'ENEMY', bit: 1 },
                            { name: 'BULLET', bit: 2 },
                        ],
                    },
                },
            }, null, 2),
            'utf8',
        );

        const scriptFile = writeScript(
            projectPath,
            'assets/scripts/Weapon.ts',
            `
import { _decorator, Component } from 'cc';
const { ccclass, property } = _decorator;
@ccclass('Weapon')
export class Weapon extends Component {
    @property
    damage = 10;
}
`,
            '66666666-6666-4666-8666-666666666666',
        );

        const first = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        expect(first.layers.symbols.ENEMY).toBe(1 << 1);
        expect(first.layers.symbols.BULLET).toBe(1 << 2);
        const weaponCidRes = first.typeCid('Weapon');
        expect(weaponCidRes.status).toBe('ok');
        if (weaponCidRes.status !== 'ok') return;
        expect(first.getField(weaponCidRes.cid, { serialized: 'damage' }).status).toBe('ok');
        expect(first.getField(weaponCidRes.cid, { serialized: 'range' }).status).toBe('not-found');

        // Overwrite with same mtime (racilyClean scenario) and ensure cache invalidates.
        const st = statSync(scriptFile);
        writeFileSync(
            scriptFile,
            `
import { _decorator, Component } from 'cc';
const { ccclass, property } = _decorator;
@ccclass('Weapon')
export class Weapon extends Component {
    @property
    damage = 10;
    @property
    range = 25;
}
`,
            'utf8',
        );
        utimesSync(scriptFile, st.atime, st.mtime);

        const second = MetadataProvider.open({ projectPath, enginePath: ENGINE_PATH });
        expect(second.getField(weaponCidRes.cid, { serialized: 'range' }).status).toBe('ok');
    });

    test('engine identity ignores the SDK revision and never depends on file timestamps', () => {
        const engine = mkdtempSync(join(tmpdir(), 'cocos-meta-engine-'));
        tempDirs.push(engine);
        writeFileSync(join(engine, 'package.json'), JSON.stringify({ version: '4.0.0-test' }));
        const bundled = join(engine, 'bin/.cache/dev-cli/editor/bundled');
        mkdirSync(bundled, { recursive: true });
        const chunk = join(bundled, 'index.js');
        writeFileSync(chunk, 'export const value = 1;');
        writeFileSync(join(engine, 'bin/.cache/dev-cli/editor/partial-import-map.json'), '{}');

        const source = resolveEngineIdentity({ enginePath: engine });

        const past = new Date(Date.now() - 86_400_000);
        utimesSync(chunk, past, past);
        expect(resolveEngineIdentity({ enginePath: engine }).identity).toEqual(source.identity);

        writeFileSync(join(engine, 'engine-sdk.json'), JSON.stringify({ schemaVersion: 1, revision: `sha256:${'a'.repeat(64)}` }));
        const packed = resolveEngineIdentity({ enginePath: engine });
        expect(packed.revision).toBe(`sha256:${'a'.repeat(64)}`);
        expect(packed.identity).toEqual(source.identity);
        expect(packed.identityKey).toBe(source.identityKey);

        writeFileSync(chunk, 'export const value = 2;');
        expect(resolveEngineIdentity({ enginePath: engine }).identity.engineBuild).not.toBe(source.identity.engineBuild);

        writeFileSync(join(engine, 'bin/.cache/dev-cli/node-build.json'), JSON.stringify({ artifacts: 'digest-a' }));
        const withNodeBuild = resolveEngineIdentity({ enginePath: engine });
        expect(withNodeBuild.identity.engineBuild).not.toBe(source.identity.engineBuild);
        writeFileSync(chunk, 'export const value = 3;');
        expect(resolveEngineIdentity({ enginePath: engine }).identity).toEqual(withNodeBuild.identity);
    });

    test('built-in manifest records the serialized instance snapshot of constructible classes', () => {
        const loaded = loadBuiltinManifestSync(resolveEngineIdentity({ enginePath: ENGINE_PATH }));
        expect(loaded).toBeDefined();
        const classes = loaded!.manifest.classes;
        expect(loaded!.manifest.schemaVersion).toBe(METADATA_SCHEMA_VERSION);

        const node = classes['cc.Node'].instance!;
        expect(node.constructible).toBe(true);
        expect(node.fields.find(field => field.name === '_lpos')).toEqual({
            name: '_lpos',
            public: 'position',
            default: { kind: 'static', json: '{"__type__":"cc.Vec3","x":0,"y":0,"z":0}' },
        });
        expect(classes['cc.Node'].fields._lpos.default).toEqual({ kind: 'factory' });

        expect(classes['cc.Prefab'].fieldCoverage).toBe('reference-only');
        expect(classes['cc.Prefab'].instance!.fields.map(field => field.name)).toContain('data');
        expect(classes['cc.SpriteFrame'].instance).toBeUndefined();
        expect(classes['cc.RealCurve'].instance).toMatchObject({ constructible: true, customSerialization: true });
        expect(classes['sp.Skeleton'].instance!.constructible).toBe(false);
        expect(Object.values(classes).filter(cls => cls.instance && !cls.instance.constructible).map(cls => cls.cid).sort()).toEqual([
            'cc.animation.SingleChannelTrack',
            'sp.Skeleton',
        ]);
    });

    test('a manifest file is trusted only when its payloadHash matches, also after losing the cache write to another process', async () => {
        const engine = mkdtempSync(join(tmpdir(), 'cocos-meta-engine-'));
        const cache = mkdtempSync(join(tmpdir(), 'cocos-meta-cache-'));
        tempDirs.push(engine, cache);
        writeFileSync(join(engine, 'package.json'), JSON.stringify({ version: '4.0.0-test' }));
        mkdirSync(join(engine, 'bin/.cache/dev-cli'), { recursive: true });
        writeFileSync(join(engine, 'bin/.cache/dev-cli/node-build.json'), JSON.stringify({ artifacts: `hash-${Date.now()}-${Math.random()}` }));
        const resolved = resolveEngineIdentity({ enginePath: engine });
        const payload = { schemaVersion: METADATA_SCHEMA_VERSION, identity: resolved.identity, semanticsDigest: EXPECTED_SEMANTICS_DIGEST, classes: {} };
        const valid = { ...payload, payloadHash: sha256(stableJson(payload)) };
        const otherPayload = { ...payload, semanticsDigest: sha256('other') };
        const other = { ...otherPayload, payloadHash: sha256(stableJson(otherPayload)) };

        const bundled = join(engine, 'bin/components.builtin.manifest.json');
        const load = (manifest: object) => {
            writeFileSync(bundled, JSON.stringify(manifest));
            clearBuiltinCaches();
            return loadBuiltinManifestSync(resolved);
        };
        expect(load(valid)?.source).toBe('bundled');
        expect(load({ ...valid, payloadHash: other.payloadHash })).toBeUndefined();
        expect(load(payload)).toBeUndefined();
        rmSync(bundled);

        const cached = join(cache, 'builtin-manifest', `builtin-s${METADATA_SCHEMA_VERSION}-${resolved.identityKey.slice(0, 24)}.json`);
        const env = { COCOS_CACHE_DIR: process.env.COCOS_CACHE_DIR, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
        process.env.COCOS_CACHE_DIR = cache;
        delete process.env.XDG_CACHE_HOME;
        jest.spyOn(require('node:os'), 'homedir').mockReturnValue(join(cache, 'home'));
        jest.spyOn(require('node:os'), 'tmpdir').mockReturnValue(join(cache, 'tmp'));
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        jest.spyOn(require('node:fs'), 'renameSync').mockImplementation(() => {
            throw Object.assign(new Error('destination exists'), { code: 'EEXIST' });
        });
        const prepareWhileAnotherProcessWrites = (manifest: object) => {
            clearBuiltinCaches();
            jest.spyOn(runtimeHost, 'runIsolatedRuntimeExtraction').mockImplementationOnce(async () => {
                mkdirSync(dirname(cached), { recursive: true });
                writeFileSync(cached, JSON.stringify(manifest));
                return { builtinClasses: {}, userClasses: {}, semanticsDigest: EXPECTED_SEMANTICS_DIGEST, failedModules: [], peakMemoryBytes: 0 };
            });
            return prepareBuiltinManifest({ enginePath: engine });
        };
        try {
            expect(await prepareWhileAnotherProcessWrites(payload)).toMatchObject({ source: 'memory', filePath: undefined });
            expect(await prepareWhileAnotherProcessWrites(other)).toMatchObject({ source: 'memory', filePath: undefined });
            expect(await prepareWhileAnotherProcessWrites(valid)).toMatchObject({ source: 'user-cache', filePath: cached });
        } finally {
            jest.restoreAllMocks();
            for (const [key, value] of Object.entries(env)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    test('compiled chunks are indexed by the module map key, so Windows path casing cannot detach a script from its classes', () => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
            const script = resolve(tmpdir(), 'Project/assets/Hero.ts');
            const chunks = indexChunkSources(
                { [pathToFileURL(script).href]: './Chunks/ab/hero.js', cc: './cc.js', 'file:///ignored.ts': 1 },
                resolve(tmpdir(), 'Project/Temp/programming'),
            );
            expect([...chunks.keys()]).toEqual([resolve(tmpdir(), 'Project/Temp/programming/Chunks/ab/hero.js').toLowerCase()]);
            expect(chunks.get(normalizeSourceKey(resolve(tmpdir(), 'project/temp/PROGRAMMING/chunks/AB/hero.js')))).toBe(script);
        } finally {
            Object.defineProperty(process, 'platform', platform);
        }
    });

    test('Layer R isolated runtime worker extracts real cocos4 builtins cleanly', async () => {
        const result = await runIsolatedRuntimeExtraction({
            enginePath: ENGINE_PATH,
            builtinOnly: true,
        });
        expect(result.semanticsDigest).toBe(EXPECTED_SEMANTICS_DIGEST);
        expect(Object.keys(result.builtinClasses).length).toBeGreaterThanOrEqual(350);
        expect(result.failedModules).toEqual([]);
        expect(result.builtinClasses['cc.Sprite']).toBeDefined();
        // Declared with a bare @serializable: a baked scene that uses them could not be built without a type.
        for (const [cid, field, type] of [
            ['cc.ModelBakeSettings', 'texture', 'cc.Texture2D'], ['cc.TerrainBlockLightmapInfo', 'texture', 'cc.Texture2D'],
            ['cc.TerrainLayer', 'normalMap', 'cc.Texture2D'], ['cc.RichText', '_userDefinedFont', 'cc.TTFFont'],
        ]) expect(result.builtinClasses[cid].fields[field].type).toEqual({ kind: 'class', cid: type });
    });
});

describe('@sceneProperty public projection', () => {
    test('a public name shared by paired HDR and LDR storage resolves to the HDR field', () => {
        const field = (name: string) => ({
            public: name, aliases: [], editorOnly: false,
            type: { kind: 'primitive' as const, name: 'number' as const },
            default: { kind: 'static' as const, value: 1 },
        });
        const cls: ClassInfo = {
            cid: 'cc.Lamp', cidAliases: [], name: 'cc.Lamp', short: 'Lamp', kind: 'component', base: 'cc.Component',
            fieldCoverage: 'complete',
            fields: { _powerLDR: field('power'), _powerHDR: field('power'), _range: field('range') },
            instance: {
                constructible: true,
                fields: [
                    { name: '_powerLDR', public: 'power', projection: 'ldr', default: { kind: 'static', json: '2' } },
                    { name: '_powerHDR', public: 'power', projection: 'hdr', default: { kind: 'static', json: '1000' } },
                    { name: '_range', public: 'range', projection: 'direct', default: { kind: 'static', json: '1' } },
                ],
            },
        };
        expect(resolveFieldOnClass(cls, { public: 'power' }).map(item => item.serialized)).toEqual(['_powerHDR']);
        expect(resolveFieldOnClass(cls, { public: 'range' }).map(item => item.serialized)).toEqual(['_range']);
        expect(resolveFieldOnClass({ ...cls, instance: undefined }, { public: 'power' }).map(item => item.serialized))
            .toEqual(['_powerLDR', '_powerHDR']);
    });

    test('an HDR number converts to LDR by the ratio of the two engine defaults', () => {
        expect(projectedLdr(32500, 65000, 1.5)).toBe(0.75);
        expect(projectedLdr(21000, 20000, 20000)).toBe(21000);
        expect(projectedLdr(5, 0, 1)).toBe(5);
        const color = { x: 0.3, y: 0.4, z: 0.5, w: 1 };
        expect(projectedLdr(color, color, color)).toBe(color);
        expect(projectedLdr(null, null, null)).toBeNull();
    });
});
