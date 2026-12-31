import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { dropLiveAliasIndex, isLiveAliasReserved, syncLiveAliasIndex } from '../../assets/asset-handler/utils/resolve-asset-references';
import { planAssetImportRemap, resetAssetImportPlans } from '../../assets/manager/asset-copy';
import { reconcileStaleTsceneAssets } from '../../assets/manager/asset-db';
import { runTsceneBuildGate } from '../../builder/tscene-gate';
import { MetadataProvider } from '../../metadata';
import { allocateFreshCopyAlias, computeDeterministicAliases } from '../alias';
import { buildAssetIndex } from '../asset-index';
import { DiagnosticCode } from '../codes';
import { convertAssets } from '../convert';
import { validate, validateStrict, ValidationResult } from '../validation';

const enginePath = resolve(__dirname, '../../../../packages/engine');
const mockProjectPaths = jest.fn();
jest.mock('../../assets/asset-handler/assets/scene/tscene', () => ({ resolveLiveProjectPaths: () => mockProjectPaths() }));
jest.mock('../../assets/manager/asset-db', () => ({ reconcileStaleTsceneAssets: jest.fn() }));
jest.mock('../../assets/manager/asset', () => ({ queryAssets: () => [], queryAsset: () => undefined }));
jest.mock('../../scripting', () => ({}));

test('deterministic and copy allocations reserve folded aliases and preserve original spelling', () => {
    const ui = { database: 'assets', url: 'db://assets/ui/Hall.tprefab', importer: 'prefab', uuid: randomUUID() };
    const bgm = { database: 'assets', url: 'db://assets/bgm/hall.png', importer: 'image', uuid: randomUUID() };
    const plan = computeDeterministicAliases([ui, bgm]);
    expect(plan).toEqual(new Map([[ui.url, 'ui/Hall'], [bgm.url, 'bgm/hall']]));
    expect(computeDeterministicAliases([bgm, ui])).toEqual(plan);
    expect(computeDeterministicAliases([{ ...bgm, alias: 'UI/HALL' }, ui])).toEqual(new Map([[ui.url, 'Hall_tprefab']]));
    expect(computeDeterministicAliases([ui], new Set(['hALL'])).get(ui.url)).toBe('ui/Hall');

    const reserved = new Set<string>();
    expect(allocateFreshCopyAlias(ui.url, ui.uuid, reserved)).toBe('Hall');
    expect(allocateFreshCopyAlias(bgm.url, bgm.uuid, reserved)).toBe('bgm/hall');
    expect(reserved).toEqual(new Set(['Hall', 'bgm/hall']));

    const a = { url: ui.url, meta: { userData: { alias: 'Hall' } } };
    const b = { url: bgm.url, meta: { userData: { alias: 'hall' } } };
    const db = { path2asset: new Map([[a.url, a]]) };
    const taken = (alias: string) => isLiveAliasReserved(db, alias);
    try {
        expect(taken('hall')).toBe(true);
        expect(allocateFreshCopyAlias(bgm.url, bgm.uuid, taken)).toBe('bgm/hall');
        db.path2asset.set(b.url, b);
        syncLiveAliasIndex(db, b, 'add');
        a.meta.userData.alias = 'Lobby';
        syncLiveAliasIndex(db, a, 'change');
        expect(taken('HALL')).toBe(true);
        expect(taken('lobby')).toBe(true);
        db.path2asset.delete(b.url);
        syncLiveAliasIndex(db, b, 'delete');
        expect(taken('Hall')).toBe(false);
    } finally {
        dropLiveAliasIndex(db);
    }
});

describe('case-sensitive asset references', () => {
    let projectPath: string;
    const code = DiagnosticCode.ASSET_ALIAS_CASE_COLLISION;

    beforeAll(async () => { await MetadataProvider.prepare({ enginePath }); });
    beforeEach(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'alias-case-'));
        mkdirSync(join(projectPath, 'settings'));
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
        mockProjectPaths.mockReturnValue({ projectPath, enginePath });
    });
    afterEach(() => {
        MetadataProvider.clearCaches();
        rmSync(projectPath, { recursive: true, force: true });
    });

    function asset(path: string, alias?: string, subMetas = {}, text = '', importer = 'audio-clip') {
        const file = join(projectPath, 'assets', path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
        writeFileSync(file + '.meta', JSON.stringify({ uuid: randomUUID(), importer, userData: { alias }, subMetas }));
        return file;
    }

    function warnings(result: ValidationResult) {
        if (result.status === 'error') throw new Error(result.message);
        expect(result.files.flatMap(f => f.diagnostics.filter(d => d.severity === 'error'))).toEqual([]);
        expect(result.status).toBe('valid');
        return result.files.flatMap(f => f.diagnostics.filter(d => d.code === code));
    }

    test('strict validation and build accept exact references, with one warning per file and no writes', async () => {
        const upper = asset('ui/Hall.wav', 'Hall');
        const lower = asset('bgm/hall.wav', 'hall');
        const scene = asset('Main.tscene', 'main', {}, [
            'format: tscene', '.: {name: Main}', 'Cam: {Camera: {}}',
            'A: {AudioSource: {clip: asset://Hall}}', 'B: {AudioSource: {clip: asset://hall}}',
            'C: {AudioSource: {clip: asset://Hall}}', '',
        ].join('\n'), 'scene');
        const prefab = asset('Bell.tprefab', 'Bell', {}, 'format: tprefab\n.: {name: Bell, AudioSource: {clip: asset://hall}}\n', 'prefab');
        const options = { projectPath, enginePath, files: [scene, prefab] };
        const files = [scene, prefab, upper + '.meta', lower + '.meta'];
        const bytes = () => files.map(file => readFileSync(file));
        const original = bytes();
        const onWrite = jest.fn();
        const fix = () => validate({ ...options, fix: true, strictSurgical: true, onWrite });
        for (const result of [validate(options), await validateStrict(options), validate({ projectPath, enginePath }), fix(), fix()]) {
            const items = warnings(result);
            expect(items.map(d => d.file).sort()).toEqual(['assets/Bell.tprefab', 'assets/Main.tscene']);
            for (const item of items) {
                expect(item.severity).toBe('warning');
                expect(item.fixable).toBeFalsy();
                expect(item.message).toContain('asset://Hall (db://assets/ui/Hall.wav)');
                expect(item.message).toContain('asset://hall (db://assets/bgm/hall.wav)');
            }
        }
        expect(onWrite).not.toHaveBeenCalled();
        expect(bytes()).toEqual(original);
        (await runTsceneBuildGate()).releaseOverlay();
        expect(reconcileStaleTsceneAssets).toHaveBeenCalled();
        const out = join(projectPath, 'Export.scene');
        const exported = convertAssets({ projectPath, enginePath }, { target: 'assets/Main.tscene', to: 'json', out });
        expect(exported.status).toBe('ok');
        expect(exported.diagnostics.some(d => d.code === code)).toBe(false);
        expect(warnings(validate({ projectPath, enginePath, files: [out] }))).toEqual([]);
    });

    test('an unreferenced group warns once on its meta only for a project scan', () => {
        asset('ui/Hall.wav', 'Hall');
        asset('bgm/hall.wav', 'hall');
        const file = asset('Main.tscene', 'main', {}, 'format: tscene\nCam: {Camera: {}}\n', 'scene');
        expect(warnings(validate({ projectPath, enginePath, files: [file] }))).toEqual([]);
        expect(warnings(validate({ projectPath, enginePath }))).toEqual([
            expect.objectContaining({ file: 'assets/ui/Hall.wav.meta', pointer: '/userData/alias', severity: 'warning' }),
        ]);
    });

    test('sibling selectors warn once per main asset without rewriting either spelling', () => {
        asset('sounds/bank.bin', 'bank', {
            aaaaa: { importer: 'audio-clip', name: 'Idle' },
            bbbbb: { importer: 'audio-clip', name: 'idle' },
        }, '', 'buffer');
        const text = 'format: tscene\nCam: {Camera: {}}\nA: {AudioSource: {clip: asset://bank@Idle}}\nB: {AudioSource: {clip: asset://bank@idle}}\n';
        const file = asset('Main.tscene', 'main', {}, text, 'scene');
        const options = { projectPath, enginePath, files: [file] };
        for (const fix of [false, true, true]) {
            const items = warnings(validate({ ...options, fix, strictSurgical: true }));
            expect(items).toHaveLength(1);
            expect(items[0].candidates).toEqual(['asset://bank@Idle', 'asset://bank@idle']);
            expect(items[0].message).toContain('db://assets/sounds/bank.bin@idle');
            expect(readFileSync(file, 'utf8')).toBe(text);
        }
    });

    test('the final text and newly minted alias are visible to the warning pass', () => {
        const bank = asset('sounds/bank.bin', undefined, {
            aaaaa: { importer: 'audio-clip', name: 'Idle' },
            bbbbb: { importer: 'audio-clip', name: 'idle' },
        }, '', 'buffer');
        const uuid = JSON.parse(readFileSync(bank + '.meta', 'utf8')).uuid;
        const scene = (name: string, ref: string) => asset(name + '.tscene', name, {},
            `format: tscene\nCam: {Camera: {}}\nA: {AudioSource: {clip: ${ref}}}\n`, 'scene');
        const first = scene('First', 'asset://bank@Idle');
        const second = scene('Second', `uuid://${uuid}@bbbbb`);
        const options = { projectPath, enginePath, files: [first, second], fix: true, strictSurgical: true };
        const result = validate(options);
        if (result.status === 'error') throw new Error(result.message);
        expect(result.files.map(f => f.diagnostics.filter(d => d.code === code).length)).toEqual([1, 1]);
        expect(readFileSync(second, 'utf8')).toContain('asset://bank@idle');
        const again = validate(options);
        expect(warnings(again)).toHaveLength(2);
        expect(again).toMatchObject({ fixes: [] });
    });

    test('cross-project import reserves existing spellings even when the source alias differs in case', async () => {
        asset('ui/Hall.wav', 'Hall');
        const sourceRoot = join(projectPath, 'import');
        mkdirSync(join(sourceRoot, 'bgm'), { recursive: true });
        const source = join(sourceRoot, 'bgm/hall.wav');
        writeFileSync(source, '');
        writeFileSync(source + '.meta', JSON.stringify({ uuid: randomUUID(), importer: 'audio-clip', userData: { alias: 'hall' } }));
        try {
            const result = await planAssetImportRemap({
                sourceRoot, assetsRoot: join(projectPath, 'assets'), selections: [{ source: 'bgm', target: 'bgm' }],
            });
            if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
            expect(result.plan.aliasMap.hall).toBe('bgm/hall');
        } finally {
            resetAssetImportPlans();
        }
    });

    test('a full alias match outranks six earlier leaf matches', () => {
        for (let i = 0; i < 6; i++) asset(`dir${i}/sound.wav`, `dir${i}/hall`);
        asset('bgm/hall.wav', 'hall');
        const index = buildAssetIndex({ projectPath, enginePath });
        expect(index.suggestForAlias('Hall')[0]).toBe('asset://hall');
        expect(index.lookupAlias('asset://Hall').status).toBe('missing');
    });

    test('subAssetCaseCollisions disambiguates duplicate sub-asset names with unique subIds and every candidate resolves to its UUID', () => {
        const bank = asset('sounds/bank.bin', 'bank', {
            id_upper: { importer: 'audio-clip', name: 'Idle' },
            id_lower_1: { importer: 'audio-clip', name: 'idle' },
            id_lower_2: { importer: 'audio-clip', name: 'idle' },
        }, '', 'buffer');
        const mainUuid = JSON.parse(readFileSync(bank + '.meta', 'utf8')).uuid;
        const text = 'format: tscene\nCam: {Camera: {}}\nA: {AudioSource: {clip: asset://bank@Idle}}\n';
        const file = asset('Main.tscene', 'main', {}, text, 'scene');
        const index = buildAssetIndex({ projectPath, enginePath });
        const items = warnings(validate({ projectPath, enginePath, files: [file] }));
        expect(items).toHaveLength(1);
        const candidates = items[0].candidates ?? [];
        expect(candidates).toEqual(['asset://bank@Idle', 'asset://bank@id_lower_1', 'asset://bank@id_lower_2']);
        const resolvedUuids = candidates.map(ref => {
            const lookup = index.lookupAlias(ref);
            expect(lookup.status).toBe('found');
            return lookup.status === 'found' ? lookup.entry.uuid : '';
        });
        expect(resolvedUuids).toEqual([
            `${mainUuid}@id_upper`,
            `${mainUuid}@id_lower_1`,
            `${mainUuid}@id_lower_2`,
        ]);
    });
});
