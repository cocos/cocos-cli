import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
    EXPECTED_SEMANTICS_DIGEST,
    MetadataProvider,
    runIsolatedRuntimeExtraction,
} from '../index';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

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

describe('Zero-Baking MetadataProvider (Tier 0 + Layer S + Layer R)', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        MetadataProvider.clearCaches();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            rmSync(dir, { recursive: true, force: true });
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

    test('Layer R isolated runtime worker extracts real cocos4 builtins cleanly', async () => {
        const result = await runIsolatedRuntimeExtraction({
            enginePath: ENGINE_PATH,
            builtinOnly: true,
        });
        expect(result.semanticsDigest).toBe(EXPECTED_SEMANTICS_DIGEST);
        expect(Object.keys(result.builtinClasses).length).toBeGreaterThanOrEqual(350);
        expect(result.failedModules).toEqual([]);
        expect(result.builtinClasses['cc.Sprite']).toBeDefined();
    });
});
