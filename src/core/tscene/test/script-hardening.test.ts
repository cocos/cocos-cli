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
import { validate } from '../validation';

const enginePath = resolve(__dirname, '../../../../packages/engine');
const staleCid = '22222EQERFBEYEREREREREQ';
const prefabUuid = '33333333-3333-4333-8333-333333333333';
const urls = ['db://assets/missing.png', 'asset://unresolved', 'uuid://literal'];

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
    @property(Vec3) offset = new Vec3();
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
