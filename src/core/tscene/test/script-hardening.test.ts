import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MetadataProvider } from '../../metadata';
import type { JsonObject } from '../common';
import { convertAssets } from '../convert';
import { tsceneToSceneJson } from '../decode';
import { loadTsceneDocument, openTsceneProject, TsceneProject } from '../document-loader';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { compilePrefab, decodeScene, UUID_A, UUID_SCENE } from './prefab-test-helpers';
import { validate } from '../validation';

const enginePath = resolve(__dirname, '../../../../packages/engine');
const staleCid = '22222EQERFBEYEREREREREQ';
const prefabUuid = '33333333-3333-4333-8333-333333333333';
const urls = ['db://assets/missing.png', 'asset://unresolved', 'uuid://literal'];

beforeAll(async () => {
    await MetadataProvider.prepare({ enginePath });
});

describe('User script fields and class IDs in text scenes', () => {
    let projectPath: string;
    let project: TsceneProject;
    let cid: string;

    beforeAll(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'cocos-script-hardening-'));
        mkdirSync(join(projectPath, 'assets'));
        mkdirSync(join(projectPath, 'settings'));
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
        const script = join(projectPath, 'assets/Stats.ts');
        writeFileSync(script, `
import { _decorator, Component, Enum, BitMask, Vec3, CCString } from 'cc';
const { ccclass, property, formerlySerializedAs } = _decorator;
const MoveMode = Enum({ Walk: 0, Run: 1 });
const Mask = BitMask({ Air: 1, Water: 4 });
@ccclass('Detail')
export class Detail {
    @formerlySerializedAs('code') tag = '';
}
@ccclass('Stats')
export class Stats extends Component {
    @property(Detail) detail: Detail | null = null;
    @formerlySerializedAs('health') hp = 3;
    @property({ formerlySerializedAs: 'shield' }) _armor = 4;
    get armor() { return this._armor; }
    @property _rating = 0;
    @property(Number) get rating() { return this._rating; }
    @property(Vec3) offset = new Vec3();
    @property([Vec3]) trail: Vec3[] = [];
    @property({ type: MoveMode }) mode = MoveMode.Walk;
    @property({ type: Mask }) flags = Mask.Air;
    @property([CCString]) urls: string[] = [];
    @property snippets: string[] = [];
}`);
        writeFileSync(`${script}.meta`, JSON.stringify({ importer: 'typescript', uuid: '11111111-1111-4111-8111-111111111111' }));
        const prefab = join(projectPath, 'assets/Hero.tprefab');
        writeFileSync(prefab, 'format: tprefab\n.: {name: Hero, Stats: {urls: [], snippets: []}}\n');
        writeFileSync(`${prefab}.meta`, JSON.stringify({ importer: 'prefab', uuid: prefabUuid }));
        project = openTsceneProject({ projectPath, enginePath });
        const registered = project.lookups.typeCid('Stats');
        if (!registered || registered === 'ambiguous') throw new Error('Stats was not registered');
        cid = registered;
    });

    afterAll(() => {
        MetadataProvider.clearCaches();
        rmSync(projectPath, { recursive: true, force: true });
    });

    function load(body: string) {
        return loadTsceneDocument(join(projectPath, 'assets/Main.tscene'), `format: tscene\n.: {name: Main}\n${body}\n`, project);
    }

    function compile(body: string) {
        const result = load(body);
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        return result.document;
    }

    test.each(['hp: 73, armor: 50', 'health: 73, shield: 50', '$fields: {health: 73, armor: 50}'])(
        'writes both current and formerlySerializedAs keys for %s', fields => {
            const doc = compile(`N: {Stats: {${fields}}}`);
            expect(doc.objects.find(obj => obj.__type__ === cid)).toMatchObject({
                hp: 73, health: 73, _armor: 50, shield: 50,
                __editorExtras__: { tscene: { explicitFields: ['hp', '_armor'] } },
            });
        },
    );

    test('a decorated accessor never aliases the underscored field during load, validation or save', () => {
        const body = 'N: {Stats: {rating: 9}}';
        const invalid = compile(body).objects.find(o => o.__type__ === cid)!;
        expect(invalid.rating).toBe(9);
        expect(invalid).not.toHaveProperty('_rating');
        const file = join(projectPath, 'assets/Accessor.tscene');
        writeFileSync(file, 'format: tscene\n.: {name: Main}\nCam: {Camera: {}}\n' + body + '\n');
        const report = validate({ projectPath, enginePath, files: [file] });
        if (report.status === 'error') throw new Error(report.message);
        expect(report.files[0].diagnostics).toContainEqual(expect.objectContaining({
            code: 'FIELD_UNKNOWN', severity: 'error', line: 4, message: expect.stringMatching(/"rating".*accessor.*"_rating"/),
        }));
        const { typeName, userFieldInfo } = project.lookups;
        const { text } = sceneJsonToTscene([...compile('N: {Stats: {_rating: 7}}').objects], {
            kind: 'scene', typeName, userField: userFieldInfo,
        });
        expect(text).toContain('_rating: 7');
    });

    test('exports literal string arrays and a repaired class ID through the project converter', () => {
        const scene = join(projectPath, 'assets/Main.tscene');
        writeFileSync(scene, [
            'format: tscene',
            `$types: {Stats: ${staleCid}}`,
            `N: {Stats: {hp: 73, urls: ${JSON.stringify(urls)}, snippets: ${JSON.stringify(urls)}}}`,
        ].join('\n'));
        const out = join(projectPath, 'Main.scene');
        const result = convertAssets({ projectPath, enginePath }, { target: 'assets/Main.tscene', to: 'json', out, requireComplete: true });
        expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
        expect(result.status).toBe('ok');
        expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', message: expect.stringContaining(staleCid) }));
        const objects: JsonObject[] = JSON.parse(readFileSync(out, 'utf8'));
        expect(objects.find(obj => obj.__type__ === cid)).toMatchObject({ hp: 73, health: 73, urls, snippets: urls });
        const checked = validate({ projectPath, enginePath, files: [scene] });
        if (checked.status === 'error') throw new Error(checked.message);
        expect(checked.files[0].diagnostics).toContainEqual(expect.objectContaining({
            code: 'TYPE_UNKNOWN', severity: 'warning', message: expect.stringContaining(staleCid),
        }));
    });

    test('dual-written JSON re-encodes without duplicate YAML properties', () => {
        const doc = compile('N: {Stats: {hp: 73, armor: 50, detail: {$inline: Detail, tag: example}}}');
        const { text } = sceneJsonToTscene([...doc.objects], {
            kind: 'scene', typeName: project.lookups.typeName, userField: project.lookups.userFieldInfo,
        });
        const roundtrip = loadTsceneDocument(doc.file, text, project);
        if (!roundtrip.ok) throw new Error(JSON.stringify(roundtrip.diagnostics));
        expect(roundtrip.document.objects.find(obj => obj.__type__ === cid)).toMatchObject({
            hp: 73, health: 73, _armor: 50, shield: 50, detail: { tag: 'example', code: 'example' },
        });
    });

    test.each(['hp', 'health'])('accepts JSON with only the %s key before dual-write', key => {
        const { objects } = compile('N: {Stats: {hp: 73}}');
        const stats = objects.find(obj => obj.__type__ === cid)!;
        delete stats[key === 'hp' ? 'health' : 'hp'];
        const file = `Legacy-${key}`;
        writeFileSync(join(projectPath, 'assets', `${file}.scene`), JSON.stringify(objects));
        const out = join(projectPath, `${file}.tscene`);
        const result = convertAssets({ projectPath, enginePath }, { target: `assets/${file}.scene`, to: 'text', out });
        expect(result.files.filter(entry => entry.status !== 'ok')).toEqual([]);
        expect(readFileSync(out, 'utf8')).toContain('hp: 73');
    });

    test('preserves malformed vector elements, primitive arrays and non-integer masks with raw values', () => {
        const doc = compile('N: {Stats: {}}');
        const stats = doc.objects.find(obj => obj.__type__ === cid)!;
        const fields = {
            trail: [{ __type__: 'cc.Vec3', x: 1, y: 2, z: 3 }, null, { x: 'old' }],
            hp: [1, 2], flags: 1.5, mode: false,
        };
        Object.assign(stats, fields);
        const encoded = sceneJsonToTscene([...doc.objects], {
            kind: 'scene', typeName: project.lookups.typeName, userField: project.lookups.userFieldInfo,
        });
        expect(encoded.rawCount).toBe(5);
        const roundtrip = loadTsceneDocument(doc.file, encoded.text, project);
        if (!roundtrip.ok) throw new Error(JSON.stringify(roundtrip.diagnostics));
        expect(roundtrip.document.objects.find(obj => obj.__type__ === cid)).toMatchObject(fields);
    });

    test('conflicting old and new keys cannot pass as a redundant alias', () => {
        const objects = [...compile('N: {Stats: {hp: 73}}').objects];
        const stats = objects.find(obj => obj.__type__ === cid)!;
        const original = objects.map(obj => obj === stats ? { ...obj } : obj);
        delete stats.health;
        const userField = project.lookups.userFieldInfo;
        expect(semanticDifferences(objects, original, { userField })).toEqual([]);
        stats.hp = 42;
        expect(semanticDifferences(objects, original, { userField })).not.toEqual([]);
        stats.health = 73;
        expect(() => sceneJsonToTscene(objects, { kind: 'scene', userField })).toThrow(/Conflicting values/);
    });

    test.each([false, true])('normal components and instance overrides use the same metadata ($fields=%s)', raw => {
        const fields = `offset: [1, 2, 3], mode: Run, flags: [Air, Water], armor: 50, urls: ${JSON.stringify(urls)}`;
        const block = raw ? `$fields: {${fields}}` : fields;
        const doc = compile([
            `N: {Stats: {${block}}}`,
            'Hero:',
            `  instance: uuid://${prefabUuid}`,
            '  Stats:',
            `    ${raw ? '$fields: ' : ''}{${fields}, "snippets[0]": "uuid://literal"}`,
        ].join('\n'));
        const component = doc.objects.find(obj => obj.__type__ === cid);
        const expected = { offset: { __type__: 'cc.Vec3', x: 1, y: 2, z: 3 }, mode: 1, flags: 5, _armor: 50, urls };
        expect(component).toMatchObject(expected);
        const overrides = doc.objects.filter(obj => obj.__type__ === 'CCPropertyOverrideInfo');
        for (const [name, value] of Object.entries(expected)) {
            expect(overrides).toContainEqual(expect.objectContaining({ propertyPath: [name], value }));
        }
        expect(overrides).toContainEqual(expect.objectContaining({ propertyPath: ['snippets', '0'], value: 'uuid://literal' }));
    });

    test.each(['Label', 'cc.Label', 'MissingScript'])('rejects invalid $types entry for %s', name => {
        const result = load(`$types: {${name}: ${name === 'MissingScript' ? staleCid : cid}}\nN: {${name}: {}}`);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'TYPE_UNKNOWN', severity: 'error' }));
    });

    test('preserves registered IDs across class renames and accepts standalone $types without metadata', () => {
        const body = `$types: {BeforeRename: ${cid}, UnusedScript: ${staleCid}}\nN: {BeforeRename: {hp: 73}}`;
        const doc = compile(body);
        expect(doc.objects.find(obj => obj.__type__ === cid)).toMatchObject({ health: 73 });
        expect(doc.tscene!.diagnostics).toContainEqual(expect.objectContaining({
            code: 'TYPE_UNKNOWN', severity: 'warning', message: expect.stringContaining('UnusedScript'),
        }));
        expect(tsceneToSceneJson(`format: tscene\n${body}\n`, { kind: 'scene' }).ok).toBe(true);
    });
});

describe('script schema drift in scenes and prefab overrides', () => {
    let projectPath: string;
    beforeEach(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'script-drift-'));
        mkdirSync(join(projectPath, 'assets'));
    });
    afterEach(() => {
        MetadataProvider.clearCaches();
        rmSync(projectPath, { recursive: true, force: true });
    });

    test.each([false, true])('keeps old serialized values and warns only on export (inPlace=%s)', inPlace => {
        const target = { projectPath, enginePath };
        const assets = join(projectPath, 'assets');
        const script = join(assets, 'Player.ts');
        writeFileSync(script, `
import { _decorator, Component, Enum, Vec3 } from 'cc';
const { ccclass, property } = _decorator;
const Mode = Enum({ Walk: 0, Run: 1 });
@ccclass('Player')
export class Player extends Component {
    @property speed = 2;
    @property title = '';
    @property(Vec3) offset = new Vec3();
    @property({ type: Mode }) mode = Mode.Walk;
}`);
        writeFileSync(script + '.meta', JSON.stringify({ uuid: prefabUuid, importer: 'typescript' }));
        const player = openTsceneProject(target).lookups.typeCid('Player');
        if (!player || player === 'ambiguous') throw new Error('Missing Player');
        const typeCid = () => player;
        const prefab = compilePrefab('format: tprefab\n.: {name: Hero, Player: {id: player}}\n', UUID_A, 'Hero', undefined, { typeCid });
        const source = join(assets, 'Hero.prefab');
        writeFileSync(source, JSON.stringify(prefab));
        writeFileSync(source + '.meta', JSON.stringify({ uuid: UUID_A, importer: 'prefab' }));
        const fields = { oldSpeed: 5, mode: 7, speed: '10', title: null, offset: null };
        const body = 'Player: {oldSpeed: 5, mode: 7, speed: "10", title: null, offset: null}';
        const opened = decodeScene(`format: tscene\nN: {${body}}\nI: {instance: uuid://${UUID_A}, ${body}}\n`, { [UUID_A]: prefab }, { typeCid });
        if (!opened.ok) throw new Error(JSON.stringify(opened.diagnostics));
        const json = join(assets, 'Main.scene');
        const text = join(assets, 'Main.tscene');
        writeFileSync(json, JSON.stringify(opened.objects));
        writeFileSync(json + '.meta', JSON.stringify({ uuid: UUID_SCENE, importer: 'scene' }));

        const forward = convertAssets(target, { to: 'text', requireComplete: true,
            ...inPlace ? { inPlace } : { target: json, out: join(projectPath, 'Main.tscene') } });
        if (forward.status !== 'ok') throw new Error(JSON.stringify(forward));
        if (!inPlace) {
            writeFileSync(text, readFileSync(join(projectPath, 'Main.tscene')));
            writeFileSync(text + '.meta', readFileSync(json + '.meta'));
            rmSync(json);
            rmSync(json + '.meta');
        }
        expect(readFileSync(text, 'utf8').match(/\$raw/g)?.length).toBeGreaterThanOrEqual(6);
        const checked = validate({ ...target, files: [text] });
        if (checked.status === 'error') throw new Error(checked.message);
        expect(checked.files[0].diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', code: 'TYPE_MISMATCH' }));
        const out = join(projectPath, 'Main.scene');
        const back = convertAssets(target, { to: 'json', requireComplete: true, ...inPlace ? { inPlace } : { target: text, out } });
        if (back.status !== 'ok') throw new Error(JSON.stringify(back));
        expect(back.committed).toBe(true);
        for (const code of ['FIELD_UNKNOWN', 'ENUM_OUT_OF_RANGE', 'TYPE_MISMATCH', 'OVERRIDE_FIELD_INVALID']) {
            expect(back.diagnostics).toContainEqual(expect.objectContaining({ code, severity: 'warning' }));
        }
        const objects: JsonObject[] = JSON.parse(readFileSync(inPlace ? json : out, 'utf8'));
        expect(objects.find(obj => obj.__type__ === player)).toMatchObject(fields);
        const overrides = objects.filter(obj => obj.__type__ === 'CCPropertyOverrideInfo');
        for (const [key, value] of Object.entries(fields)) {
            expect(overrides).toContainEqual(expect.objectContaining({ propertyPath: [key], value }));
        }
    });
});
