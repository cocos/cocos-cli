import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MetadataProvider } from '../../metadata';
import type { JsonObject } from '../common';
import { loadTsceneDocument, openTsceneProject, TsceneProject } from '../document-loader';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { needsRuntimeResolution, validate } from '../validation';

const enginePath = resolve(__dirname, '../../../../packages/engine');
const projectPath = mkdtempSync(join(tmpdir(), 'pipeline-scenes-'));
const file = join(projectPath, 'assets/Main.tscene');
const header = 'format: tscene\n.: {name: Main}\nCam:\n  Camera: {}\n';
const settings = header + '  BuiltinPipelineSettings:\n';
let project: TsceneProject;

beforeAll(async () => {
    mkdirSync(join(projectPath, 'assets'));
    await MetadataProvider.prepare({ enginePath });
    function asset(name: string, importer: string, uuid: string) {
        const path = join(projectPath, 'assets', name + (importer === 'texture' ? '.texture' : '.mtl'));
        writeFileSync(path, '{}');
        writeFileSync(path + '.meta', JSON.stringify({ uuid, importer, userData: { alias: name } }));
    }
    asset('pass', 'material', '11111111-1111-4111-8111-111111111111');
    asset('lut', 'texture', '22222222-2222-4222-8222-222222222222');
    const prefab = join(projectPath, 'assets/Rig.tprefab');
    writeFileSync(prefab, `format: tprefab
.:
  name: Rig
  Camera: {}
  BuiltinPipelineSettings:
    bloom: {material: asset://pass, intensity: 0.75}
`);
    writeFileSync(prefab + '.meta', JSON.stringify({ uuid: '33333333-3333-4333-8333-333333333333', importer: 'prefab', userData: { alias: 'rig' } }));
    project = openTsceneProject({ projectPath, enginePath });
});
afterAll(() => rmSync(projectPath, { recursive: true, force: true }));

function decode(text: string) {
    const result = loadTsceneDocument(file, text, project);
    if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
    return result.document;
}

function encode(objects: readonly JsonObject[]) {
    const { typeName, userFieldInfo, assetAlias } = project.lookups;
    return sceneJsonToTscene([...objects], { kind: 'scene', typeName, userField: userFieldInfo, assetAlias, prefabLoader: project.prefabLoader }).text;
}

function check(text: string, engine = enginePath) {
    writeFileSync(file, text);
    const result = validate({ projectPath, enginePath: engine, files: [file] });
    if (result.status === 'error') throw Error(result.message);
    expect(needsRuntimeResolution(result)).toBe(false);
    return result.files[0];
}

test('flattened camera settings round-trip with enums, typed assets and independent partial settings', () => {
    const text = settings + `    editorPreview: true
    msaa: {enabled: true, sampleCount: 4}
    enableShadingScale: true
    shadingScale: 0.75
    bloom: {enabled: true, type: KawaseDualFilter, material: asset://pass, threshold: 0.8, intensity: 1}
    toneMapping: {material: asset://pass}
    colorGrading: {enabled: true, material: asset://pass, colorGradingMap: asset://lut}
    fxaa: {enabled: true, material: asset://pass}
    fsr: {enabled: false, sharpness: 0.25}
Other:
  Camera: {}
  BuiltinPipelineSettings:
    bloom: {material: asset://pass, kawaseFilterMaterial: null, threshold: 0.2}
Plain:
  Camera: {}
`;
    expect(check(text)).toMatchObject({ status: 'valid', diagnostics: [] });
    const { objects, tscene } = decode(text);
    expect(tscene!.unknownFields).toEqual([]);
    const cameras = objects.filter(o => o.__type__ === 'cc.Camera');
    expect(cameras).toHaveLength(3);
    const components = objects.filter(o => o.__type__ === project.lookups.typeCid('BuiltinPipelineSettings'));
    expect(components).toHaveLength(2);
    expect(components[0]).toMatchObject({
        node: cameras[0].node, _editorPreview: true, _settings: {
            msaa: { enabled: true, sampleCount: 4 },
            bloom: { enabled: true, type: 0, material: { __expectedType__: 'cc.Material' } },
            colorGrading: { colorGradingMap: { __expectedType__: 'cc.Texture2D' } },
        },
    });
    expect(components[0]._settings).not.toHaveProperty('bloom.kawaseFilterMaterial');
    expect(components[1]).toMatchObject({ node: cameras[1].node, _settings: { bloom: { kawaseFilterMaterial: null, threshold: 0.2 } } });
    expect(components[1]._settings).not.toHaveProperty('fxaa');
    const canonical = encode(objects);
    expect(canonical).not.toMatch(/_settings:|_editorPreview:/);
    expect(canonical).toContain('kawaseFilterMaterial: null');
    expect(canonical).toContain('type: KawaseDualFilter');
    const reopened = decode(canonical);
    expect(semanticDifferences([...objects], [...reopened.objects])).toEqual([]);
    expect(encode(reopened.objects)).toBe(canonical);
});

test('prefab overrides retain inherited siblings and can explicitly clear one material', () => {
    const text = header + `Rig:
  instance: asset://rig
  BuiltinPipelineSettings:
    bloom: {type: MipmapFilter, kawaseFilterMaterial: null}
    fxaa: {enabled: true, material: asset://pass}
`;
    const { objects } = decode(text);
    const changes = objects.filter(o => o.__type__ === 'CCPropertyOverrideInfo' && Array.isArray(o.propertyPath) && o.propertyPath[0] === '_settings');
    expect(changes).toMatchObject([
        { propertyPath: ['_settings', 'bloom', 'type'], value: 1 },
        { propertyPath: ['_settings', 'bloom', 'kawaseFilterMaterial'], value: null },
        { propertyPath: ['_settings', 'fxaa'], value: { enabled: true, material: { __expectedType__: 'cc.Material' } } },
    ]);
    const saved = encode(objects);
    expect(saved).not.toContain('_settings');
    expect(semanticDifferences([...objects], [...decode(saved).objects], { prefabLoader: project.prefabLoader })).toEqual([]);
    expect(check(text).diagnostics.filter(d => d.severity === 'error')).toEqual([]);
});

test.each([0, 1])('prefab group and leaf overrides merge once with the group at index %i', groupIndex => {
    const { objects } = decode(header + `Rig:
  instance: asset://rig
  BuiltinPipelineSettings:
    bloom: {type: MipmapFilter, enabled: true}
`);
    const changes = objects.filter(o => o.__type__ === 'CCPropertyOverrideInfo' && Array.isArray(o.propertyPath) && o.propertyPath[0] === '_settings');
    // A live editor can emit both paths even though text syntax only emits leaves for inherited bloom.
    Object.assign(changes[groupIndex], { propertyPath: ['_settings', 'bloom'], value: { type: 1, intensity: 0.5 } });
    Object.assign(changes[1 - groupIndex], { propertyPath: ['_settings', 'bloom', 'enabled'], value: true });
    const saved = encode(objects);
    expect(saved.match(/bloom:/g)).toHaveLength(1);
    expect(saved).toContain('type: MipmapFilter');
    const reopened = decode(saved).objects;
    expect(reopened).toEqual(expect.arrayContaining([
        expect.objectContaining({ propertyPath: ['_settings', 'bloom', 'intensity'], value: 0.5 }),
        expect.objectContaining({ propertyPath: ['_settings', 'bloom', 'enabled'], value: true }),
    ]));
    expect(encode(reopened)).toBe(saved);
});

test.each(['bloom: {type: MipmapFilter}, ', ''])('unknown settings retain their storage alongside "%s"', known => {
    const legacy = settings + '    _settings: {' + known + 'id: {custom: true}}\n';
    const { objects } = decode(legacy);
    const saved = encode(objects);
    if (known) expect(saved).toMatch(/^    bloom:/m);
    expect(saved).not.toMatch(/^    _settings:/m);
    expect(saved).toContain('$fields:');
    const reopened = decode(saved);
    expect(semanticDifferences([...objects], [...reopened.objects])).toEqual([]);
    expect(encode(reopened.objects)).toBe(saved);
    expect(check(saved).diagnostics).toMatchObject([{
        code: 'FIELD_UNKNOWN', pointer: '/Cam/BuiltinPipelineSettings/$fields/_settings/id',
    }]);
});

test('a prefab override of an unknown group keeps its group path without replacing inherited settings', () => {
    const text = header + `Rig:
  instance: asset://rig
  BuiltinPipelineSettings:
    _settings: {futureFeature: true}
`;
    const saved = encode(decode(text).objects);
    const reopened = decode(saved);
    expect(reopened.objects).toContainEqual(expect.objectContaining({ propertyPath: ['_settings', 'futureFeature'], value: true }));
    expect(check(saved).diagnostics).toMatchObject([{
        code: 'OVERRIDE_FIELD_INVALID', pointer: '/Rig/BuiltinPipelineSettings/$fields/_settings/futureFeature',
        line: saved.split('\n').findIndex(line => line.includes('futureFeature:')) + 1,
    }]);
    expect(encode(reopened.objects)).toBe(saved);
});

test('an extra settings group cannot duplicate a flattened group', () => {
    const text = settings + '    bloom: {enabled: true}\n    $fields:\n      _settings:\n        bloom: {intensity: 2}\n';
    expect(check(text).diagnostics).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_KEY', line: 9 }));
});

test('legacy settings warn and flatten on save, and cannot be mixed with flattened groups', () => {
    const legacy = settings + '    _settings: {bloom: {intensity: 3}}\n    editorPreview: false\n';
    expect(check(legacy)).toMatchObject({ status: 'valid', diagnostics: [{ code: 'PIPELINE_SETTINGS_LEGACY', severity: 'warning' }] });
    const normalized = encode(decode(legacy).objects);
    expect(normalized).toContain('bloom:');
    expect(normalized).not.toContain('_settings:');
    const reopened = decode(normalized);
    expect(reopened.objects.find(o => o._settings)?._settings).toEqual({ bloom: { intensity: 3 } });
    expect(semanticDifferences([...reopened.objects], [...decode(legacy).objects])).toEqual([]);
    expect(check(legacy + '    fxaa: {enabled: false}\n').diagnostics).toContainEqual(expect.objectContaining({
        severity: 'error', message: expect.stringContaining('cannot mix'),
    }));
});

test('materialized makePipelineSettings defaults match empty and partial settings on save', () => {
    const { typeCid, userFieldInfo } = project.lookups;
    const cid = typeCid('BuiltinPipelineSettings')!;
    const defaults = userFieldInfo(cid, '_settings')!.fieldDefault as JsonObject;
    expect(defaults.bloom).toMatchObject({ material: null, kawaseFilterMaterial: null });
    const empty = [...decode(header + '  BuiltinPipelineSettings: {}\n').objects];
    expect(empty.find(o => o.__type__ === cid)).not.toHaveProperty('_settings');
    const materialized = empty.map(o => o.__type__ === cid ? { ...o, _settings: defaults } : o);
    const options = { userField: userFieldInfo };
    expect(semanticDifferences(materialized, empty, options)).toEqual([]);
    const partial = [...decode(settings + '    bloom: {threshold: 0.9}\n').objects];
    const full = partial.map(o => o.__type__ === cid
        ? { ...o, _settings: { ...defaults, bloom: { ...defaults.bloom as JsonObject, threshold: 0.9 } } } : o);
    expect(semanticDifferences(partial, full, options)).toEqual([]);
    expect(semanticDifferences(partial, empty, options)).not.toEqual([]);
});

test('equivalence fills engine scalar defaults but distinguishes missing and explicitly cleared materials', () => {
    const from = (bloom: string) => [...decode(settings + '    bloom: {' + bloom + '}\n').objects];
    const options = { userField: project.lookups.userFieldInfo };
    const base = from('material: asset://pass');
    expect(semanticDifferences(base, from('material: asset://pass, iterations: 3'), options)).toEqual([]);
    expect(semanticDifferences(base, from('material: asset://pass, kawaseFilterMaterial: null'), options)).not.toEqual([]);
});

test.each(['asset://pass', '{$ref: {node: Cam}}'])('a reference in place of a settings group is a type error (%s)', value => {
    expect(check(settings + '    bloom: ' + value + '\n').diagnostics).toMatchObject([{
        code: 'TYPE_MISMATCH', line: 6, pointer: '/Cam/BuiltinPipelineSettings/bloom',
        message: expect.stringContaining('Expected an inline object'),
    }]);
});

test('nested prefab typos point to the authored line for both inherited and newly assigned groups', () => {
    const result = check(header + `Rig:
  instance: asset://rig
  BuiltinPipelineSettings:
    bloom:
      threshlod: 0.9
    fxaa:
      enabeld: true
`);
    expect(result.diagnostics).toMatchObject([
        { code: 'OVERRIDE_FIELD_INVALID', line: 9, pointer: '/Rig/BuiltinPipelineSettings/bloom/threshlod' },
        { code: 'OVERRIDE_FIELD_INVALID', line: 11, pointer: '/Rig/BuiltinPipelineSettings/fxaa/enabeld' },
    ]);
});

test('nested diagnostics retain the authored line, pointer, suggestion and selected engine constraints', () => {
    const result = check(settings + `    bloom:
      threshlod: 2
      iterations: 7
      threshold: -0.1
      enabled: 1
    colrGrading: {}
    colorGrading:
      material: asset://lut
      colorGradingMap: asset://pass
    shadingScale: 5
    msaa: {sampleCount: 8}
    fsr: {sharpness: 1.2}
`);
    expect(result.status).toBe('invalid');
    expect(result.diagnostics).toMatchObject([
        { code: 'FIELD_UNKNOWN', line: 7, candidates: ['threshold'], pointer: '/Cam/BuiltinPipelineSettings/bloom/threshlod' },
        { code: 'TYPE_MISMATCH', line: 8, message: expect.stringContaining('iterations') },
        { code: 'TYPE_MISMATCH', line: 9, message: expect.stringContaining('threshold') },
        { code: 'TYPE_MISMATCH', line: 10, message: expect.stringContaining('boolean') },
        { code: 'FIELD_UNKNOWN', line: 11, candidates: ['colorGrading'] },
        { code: 'TYPE_MISMATCH', line: 13, message: expect.stringContaining('Expected cc.Material') },
        { code: 'TYPE_MISMATCH', line: 14, message: expect.stringContaining('Expected cc.Texture2D') },
        { code: 'TYPE_MISMATCH', line: 15, message: expect.stringContaining('shadingScale') },
        { code: 'TYPE_MISMATCH', line: 16, message: expect.stringContaining('msaa.sampleCount') },
        { code: 'TYPE_MISMATCH', line: 17, message: expect.stringContaining('fsr.sharpness') },
    ]);
});

test.each(['bloom', 'colorGrading', 'fxaa', 'fsr'])('enabled %s without a material warns without blocking', group => {
    const result = check(settings + '    ' + group + ': {enabled: true}\n');
    expect(result.status).toBe('valid');
    expect(result.diagnostics).toMatchObject([{
        code: 'PIPELINE_MATERIAL_MISSING', severity: 'warning', line: 6, message: expect.stringContaining(group + '.material'),
    }]);
});

test('DoF asset and focus position are fully typed even after a runtime overlay', () => {
    const text = settings + '    bloom: {enabled: true, kawaseFilterMaterial: asset://pass}\n'
        + '  BuiltinDepthOfFieldPass: {_material: asset://pass, _focusPos: [1, 2, 3]}\n';
    expect(check(text)).toMatchObject({ status: 'valid', diagnostics: [] });
    const dof = decode(text).objects.find(o => o.__type__ === project.lookups.typeCid('BuiltinDepthOfFieldPass'))!;
    expect(dof).toMatchObject({ _focusPos: { __type__: 'cc.Vec3', x: 1, y: 2, z: 3 }, _material: { __expectedType__: 'cc.Material' } });
    const classes = Object.values(project.lookups.metadata.classes).filter(c => ['BuiltinPipelineSettings', 'BuiltinDepthOfFieldPass'].includes(c.name));
    const runtimeOverlay = Object.fromEntries(classes.map(cls => [cls.cid, { ...cls, fields: {} }]));
    const metadata = MetadataProvider.open({ projectPath, enginePath, runtimeOverlay });
    const result = validate({ projectPath, enginePath, metadata, files: [file] });
    if (result.status === 'error') throw Error(result.message);
    expect(result.files[0].diagnostics).toEqual([]);
});

test('a selected engine missing its settings schema only rejects flattened settings', () => {
    const engine = join(projectPath, 'mock-engine');
    const dir = 'editor/assets/default_renderpipeline';
    mkdirSync(join(engine, dir), { recursive: true });
    for (const name of ['package.json', 'bin']) symlinkSync(join(enginePath, name), join(engine, name));
    for (const name of ['builtin-pipeline-settings.ts', 'builtin-pipeline-settings.ts.meta']) {
        copyFileSync(join(enginePath, dir, name), join(engine, dir, name));
    }
    expect(check(header, engine)).toMatchObject({ status: 'valid', diagnostics: [] });
    const legacy = settings + '    _settings: {bloom: {threshold: 0.8}}\n    editorPreview: true\n';
    const componentOnly = settings + '    enabled: false\n    editorPreview: true\n';
    for (const text of [header + '  BuiltinPipelineSettings: {}\n', componentOnly, legacy]) {
        expect(check(text, engine)).toMatchObject({
            status: 'valid', diagnostics: [{ code: 'PIPELINE_SETTINGS_UNAVAILABLE', severity: 'warning' }],
        });
    }
    const loaded = loadTsceneDocument(file, legacy, openTsceneProject({ projectPath, enginePath: engine }));
    expect(loaded.ok && loaded.document.objects.find(o => o._settings)).toMatchObject({
        _settings: { bloom: { threshold: 0.8 } }, _editorPreview: true,
    });
    expect(check(settings + '    bloom: {enabled: true}\n', engine)).toMatchObject({
        status: 'invalid', diagnostics: [{ code: 'PIPELINE_SETTINGS_UNAVAILABLE', severity: 'error',
            message: expect.stringContaining('builtin-pipeline-types.ts') }],
    });
});

test('JSON validation keeps its original field coverage without text syntax or range diagnostics', () => {
    const jsonFile = join(projectPath, 'assets/Legacy.scene');
    const objects = decode(settings + '    bloom: {enabled: true, iterations: 99}\n').objects;
    writeFileSync(jsonFile, JSON.stringify(objects));
    const result = validate({ projectPath, enginePath, files: [jsonFile] });
    if (result.status === 'error') throw Error(result.message);
    const report = result.files[0];
    expect(report.diagnostics.filter(d => d.severity === 'error' || d.code.startsWith('PIPELINE_'))).toEqual([]);
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: 'METADATA_INSUFFICIENT', field: '_settings' }));
});
