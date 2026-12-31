import { tsceneToSceneJson } from '../decode';
import { DefaultsTable, ensureFormatDefaults, FormatField, setFormatDefaultsForTesting } from '../defaults';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';

// The projections an engine declares with @sceneProperty. Applying them to the loaded
// defaults keeps these tests independent of whether the engine under test has the decorator.
const SCENE_PROPERTIES: Record<string, Record<string, Pick<FormatField, 'public' | 'projection'> & Partial<Pick<FormatField, 'kind'>>>> = {
    'cc.DirectionalLight': {
        _illuminanceHDR: { public: 'illuminance', projection: 'hdr' },
        _illuminanceLDR: { public: 'illuminance', projection: 'ldr' },
        _shadowEnabled: { public: 'shadowEnabled', projection: 'direct' },
    },
    'cc.Camera': { _projection: { public: 'projection', projection: 'direct' } },
    'cc.MeshRenderer': {
        _shadowReceivingMode: { public: 'receiveShadow', projection: 'direct', kind: { enum: { OFF: 0, ON: 1 } } },
    },
    'cc.AmbientInfo': {
        _skyColorHDR: { public: 'skyColor', projection: 'hdr' },
        _skyColorLDR: { public: 'skyColor', projection: 'ldr' },
        _skyIllumHDR: { public: 'skyIllum', projection: 'hdr' },
        _skyIllumLDR: { public: 'skyIllum', projection: 'ldr' },
        _groundAlbedoHDR: { public: 'groundAlbedo', projection: 'hdr' },
        _groundAlbedoLDR: { public: 'groundAlbedo', projection: 'ldr' },
    },
    'cc.ShadowsInfo': {
        _distance: { public: 'planeHeight', projection: 'direct' },
        _size: { public: 'shadowMapSize', projection: 'square' },
    },
};

beforeAll(() => {
    const loaded = ensureFormatDefaults();
    const table: DefaultsTable = {
        format: loaded.version,
        engineVersion: 'scene-property-fixture',
        valueTypes: loaded.valueTypes,
        classes: Object.fromEntries([...loaded.classes].map(([cid, info]) => [cid, {
            cid,
            short: info.short,
            kind: info.kind,
            base: info.base,
            constructible: info.constructible,
            ...(info.custom ? { custom: true } : {}),
            fields: info.fields.map(({ ldr: _ldr, ...field }) => ({ ...field, ...SCENE_PROPERTIES[cid]?.[field.name] })),
        }])),
    };
    setFormatDefaultsForTesting(table);
});

afterAll(() => setFormatDefaultsForTesting(undefined));

const scene = `format: tscene
.:
  name: Test
  _globals:
    ambient: { skyIllum: 21000, skyColor: [0.3, 0.4, 0.5, 1] }
    shadows: { planeHeight: 2, shadowMapSize: 512 }
Sun:
  DirectionalLight: { illuminance: 32500, shadowEnabled: true }
Box:
  MeshRenderer: { receiveShadow: OFF }
`;

test.each([true, false])('public fields preserve HDR and LDR (proportional %s)', proportional => {
    const result = tsceneToSceneJson(scene, { kind: 'scene' });
    if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
    const find = (cid: string) => result.objects.find(o => o.__type__ === 'cc.' + cid)!;
    expect(find('DirectionalLight')).toMatchObject({ _illuminanceHDR: 32500, _illuminanceLDR: 1.6927083333333335 / 2 });
    expect(find('MeshRenderer')).toMatchObject({ _shadowReceivingMode: 0 });
    expect(find('AmbientInfo')).toMatchObject({ _skyIllumHDR: 21000, _skyIllumLDR: 21000, _skyColorLDR: { x: 0.3 } });
    expect(find('ShadowsInfo')).toMatchObject({ _distance: 2, _size: { x: 512, y: 512 } });
    if (!proportional) find('DirectionalLight')._illuminanceLDR = 3;
    const { text } = sceneJsonToTscene(result.objects, { kind: 'scene' });
    expect(text).toContain('illuminance:');
    expect(text).toContain('receiveShadow: OFF');
    expect(text).not.toMatch(/_illuminance|_shadowReceivingMode|_skyIllum/);
    const back = tsceneToSceneJson(text, { kind: 'scene' });
    if (!back.ok) throw Error(JSON.stringify(back.diagnostics));
    expect(semanticDifferences(result.objects, back.objects)).toEqual([]);
});

test.each([
    ['DirectionalLight', '_illuminanceHDR', 'illuminance'],
    ['DirectionalLight', '_shadowEnabled', 'shadowEnabled'],
    ['Camera', '_projection', 'projection'],
    ['MeshRenderer', '_shadowReceivingMode', 'receiveShadow'],
])('%s rejects %s with its public spelling', (cid, field, name) => {
    const result = tsceneToSceneJson(`format: tscene\n.: {name: Test}\nNode:\n  ${cid}: {${field}: 1}\n`, { kind: 'scene' });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'FIELD_UNKNOWN', candidates: [name] }));
});

test('an instance override retains both light intensities', () => {
    const prefabUuid = '99999999-1111-4111-8111-111111111111';
    const asset = tsceneToSceneJson('format: tprefab\n.:\n  name: Sun\n  DirectionalLight: {}\n',
        { kind: 'prefab', sceneUuid: prefabUuid });
    if (!asset.ok) throw Error(JSON.stringify(asset.diagnostics));
    const prefabLoader = Object.assign(() => asset.objects, { identify: () => prefabUuid });
    const options = { kind: 'scene' as const, prefabLoader, resolveAlias: () => prefabUuid };
    const result = tsceneToSceneJson(`format: tscene
.: {name: Main}
Sun:
  instance: asset://Sun
  DirectionalLight: { illuminance: 30000 }
`, options);
    if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
    const { text } = sceneJsonToTscene(result.objects, options);
    expect(text).toContain('illuminance: 30000');
    const back = tsceneToSceneJson(text, options);
    if (!back.ok) throw Error(JSON.stringify(back.diagnostics));
    expect(semanticDifferences(result.objects, back.objects, { prefabLoader })).toEqual([]);
});
