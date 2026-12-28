import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compressUUID } from '../../base/utils/uuid';
import { MetadataProvider } from '../../metadata';
import { needsRuntimeResolution, validate, validateStrict } from '../validation';

const enginePath = resolve(__dirname, '../../../../packages/engine');
const original = '11111111-1111-4111-8111-111111111111';
const regenerated = '22222222-2222-4222-8222-222222222222';
const another = '33333333-3333-4333-8333-333333333333';
const oldCid = compressUUID(original, false);
const newCid = compressUUID(regenerated, false);

describe('compressed $types bindings across script and metadata changes', () => {
    let projectPath: string;
    let scene: string;
    let script: string;

    function writeScript(file: string, name: string, uuid?: string) {
        writeFileSync(file, [
            "import { _decorator, Component } from 'cc';",
            'const { ccclass } = _decorator;',
            `@ccclass('${name}')`,
            `export class ${name} extends Component {}`,
        ].join('\n'));
        if (uuid) writeFileSync(file + '.meta', JSON.stringify({ importer: 'typescript', uuid }));
    }

    function writeScene(table = `$types: {Foo: ${oldCid}}`) {
        const text = ['format: tscene', '.: {name: Main}', 'Cam: {Camera: {}}', 'N: {Foo: {}}', table, ''].join('\n');
        writeFileSync(scene, text);
        return text;
    }

    function check(fix = false) {
        const result = validate({ projectPath, enginePath, files: [scene], fix, strictSurgical: true });
        if (result.status === 'error') throw new Error(result.message);
        return result;
    }

    function expectUnchanged(text: string) {
        for (let i = 0; i < 2; i++) {
            const result = check(true);
            expect(result.fixes).toEqual([]);
            expect(result.normalized).toBeUndefined();
            expect(readFileSync(scene, 'utf8')).toBe(text);
        }
    }

    beforeAll(async () => { await MetadataProvider.prepare({ enginePath }); });
    beforeEach(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'type-cid-'));
        mkdirSync(join(projectPath, 'assets'));
        mkdirSync(join(projectPath, 'settings'));
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
        scene = join(projectPath, 'assets/Main.tscene');
        script = join(projectPath, 'assets/Original.ts');
        writeScript(script, 'Foo', original);
        writeScene();
        expect(check().files[0].componentCounts).toHaveProperty(oldCid, 1);
    });
    afterEach(() => {
        MetadataProvider.clearCaches();
        rmSync(projectPath, { recursive: true, force: true });
    });

    test.each(['class', 'class with name reuse', 'file'])('a %s rename keeps the registered CID', change => {
        const text = readFileSync(scene, 'utf8');
        if (change === 'file') {
            const moved = join(projectPath, 'assets/Moved.ts');
            renameSync(script, moved);
            renameSync(script + '.meta', moved + '.meta');
        } else {
            writeScript(script, 'Bar');
            if (change === 'class with name reuse') writeScript(join(projectPath, 'assets/New.ts'), 'Foo', another);
        }
        const result = check();
        expect(result.status).toBe('valid');
        expect(result.files[0].diagnostics).toEqual([]);
        expect(result.files[0].componentCounts).toHaveProperty(oldCid, 1);
        expect(result.files[0].componentCounts).not.toHaveProperty(compressUUID(another, false));
        expect(MetadataProvider.open({ projectPath, enginePath }).typeName(oldCid)).toMatchObject({
            status: 'ok', name: change === 'file' ? 'Foo' : 'Bar',
        });
        expectUnchanged(text);
    });

    test.each([
        `$types:\n  Foo: ${oldCid}`,
        `$types: { Foo:  ${oldCid} }  # keep spacing`,
        `$types: &classes  # table\n  # script\n  Foo: &scriptId '${oldCid}'  # preserve quotes`,
        `$types: &classes { Foo: "${oldCid}" } # flow`,
    ])('regeneration replaces only the CID in %s', table => {
        const text = writeScene(table);
        rmSync(script + '.meta');
        writeScript(script, 'Foo', regenerated);
        const before = check();
        expect(before.status).toBe('valid');
        expect(before.files[0].diagnostics).toEqual([expect.objectContaining({
            code: 'TYPE_UNKNOWN', pointer: '/$types/Foo', severity: 'warning', fixable: true,
        })]);
        expect(readFileSync(scene, 'utf8')).toBe(text);
        const fixed = check(true);
        expect(fixed.fixes).toEqual([expect.objectContaining({ pointer: '/$types/Foo', kind: 'backfill-types' })]);
        expect(fixed.normalized).toBeUndefined();
        const expected = text.replace(oldCid, newCid);
        expect(readFileSync(scene, 'utf8')).toBe(expected);
        const after = check();
        expect(after.summary).toMatchObject({ warnings: 0, errors: 0 });
        expect(after.files[0].componentCounts).toHaveProperty(newCid, 1);
        expectUnchanged(expected);
    });

    test('two scripts taking the old name block repair and list both compressed IDs', () => {
        const text = readFileSync(scene, 'utf8');
        writeScript(script, 'Foo', regenerated);
        writeScript(join(projectPath, 'assets/Second.ts'), 'Foo', another);
        const result = check();
        expect(result.status).toBe('invalid');
        expect(result.files[0].diagnostics).toContainEqual(expect.objectContaining({
            code: 'TYPE_UNKNOWN', severity: 'error',
            candidates: expect.arrayContaining([expect.stringContaining(newCid), expect.stringContaining(compressUUID(another, false))]),
        }));
        expectUnchanged(text);
    });

    test('a renamed class with a regenerated CID offers fuzzy candidates without rebinding', () => {
        const text = readFileSync(scene, 'utf8');
        writeScript(script, 'FooV2', regenerated);
        const result = check();
        expect(result.status).toBe('invalid');
        expect(result.files[0].diagnostics).toContainEqual(expect.objectContaining({
            code: 'TYPE_UNKNOWN', severity: 'error', candidates: expect.arrayContaining(['FooV2']),
        }));
        expectUnchanged(text);
    });

    test('an open script roster never provisionally rebinds $types and escalates to runtime extraction', async () => {
        const text = readFileSync(scene, 'utf8');
        // Original.ts renames via an indirect decorator (rosterOpen: true), while New.ts reuses @ccclass('Foo').
        writeFileSync(script, [
            "import { _decorator, Component } from 'cc';",
            'const dec = _decorator.ccclass;',
            "@dec('Bar')",
            'export class Bar extends Component {}',
        ].join('\n'));
        const reused = join(projectPath, 'assets/NewFoo.ts');
        writeScript(reused, 'Foo', another);
        const result = check();
        expect(result.metadata.rosterOpen).toBe(true);
        expect(result.status).toBe('incomplete');
        expect(result.files[0].componentCounts).toHaveProperty(oldCid, 1);
        expect(result.files[0].componentCounts).not.toHaveProperty(compressUUID(another, false));
        expect(result.files[0].diagnostics).toContainEqual(expect.objectContaining({
            code: 'METADATA_INSUFFICIENT',
            coverageReason: 'roster-open',
        }));
        expect(needsRuntimeResolution(result)).toBe(true);
        expectUnchanged(text);

        // validateStrict escalates to runtime extraction and preserves origCid instead of hijacking to NewFoo.
        const extract = jest.fn(async () => ({
            userClasses: {
                [oldCid]: {
                    cid: oldCid,
                    cidAliases: [],
                    name: 'Bar',
                    base: 'cc.Component',
                    fields: {},
                    source: { path: 'db://assets/Original.ts', uuid: original },
                },
            },
            failedModules: [],
        }));
        const strict = await validateStrict(
            { projectPath, enginePath, files: [scene], runtimeContext: {} as any },
            extract as any,
        );
        expect(extract).toHaveBeenCalledTimes(1);
        expect(strict.status).toBe('valid');
        if (strict.status !== 'error') {
            expect(strict.runtimeResolved).toBe(true);
            expect(strict.files[0].componentCounts).toHaveProperty(oldCid, 1);
            expect(strict.files[0].componentCounts).not.toHaveProperty(compressUUID(another, false));
        }
    });
});
