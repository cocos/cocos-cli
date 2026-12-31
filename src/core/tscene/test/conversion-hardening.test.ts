import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { convertAssets } from '../convert';
import { tsceneToSceneJson } from '../decode';
import { validate } from '../validation';
import * as dbManager from '@cocos/asset-db/dist/libs/manager';
import assetConfig from '../../assets/asset-config';
import { clearAllLiveMetadataCaches, clearSavedDigestChains, tsceneTextToSave } from '../../assets/asset-handler/assets/scene/tscene';
import { sceneJsonToTscene } from '../encode';
import { semanticDifferences } from '../equivalence';
import { keyText } from '../yaml-subset';
import { compilePrefab, decodeScene, makeLoader, UUID_A, UUID_B, UUID_SCENE } from './prefab-test-helpers';

const enginePath = resolve(__dirname, '../../../../packages/engine');

function decode(body: string) {
    return tsceneToSceneJson('format: tscene\n' + body + '\n', { kind: 'scene' });
}

describe('inline values and typed fields', () => {
    test.each([
        'scale: {x: 2, y: 3}',
        'scale: {$type: cc.Vec3, x: 2, y: 3}',
        'scale: {$inline: cc.Vec3, x: 2, y: 3}',
        'scale: {$Vec3: [2, 3, 1]}',
        'scale: {$ref: {object: scale}}',
        'scale: {$ref: {object: 0}}',
    ])('never emits a flat reference for %s', field => {
        const result = decode(`N: {${field}}\n$objects: {scale: {$type: cc.Vec3, x: 2, y: 3, z: 1}}`);
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        expect(result.objects.find(o => o._name === 'N')?._lscale).toEqual({ __type__: 'cc.Vec3', x: 2, y: 3, z: 1 });
    });

    test('fills array elements from the value class and scalar fields from their field defaults', () => {
        const result = decode(`N:
  position: {x: 5}
  UITransform: {contentSize: {height: 20}}
  PolygonCollider2D:
    points: [{x: 1, y: 2}, {x: 9}, [0, 12]]
  Camera: {visibility: UI_2D}
`);
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        const find = (cid: string) => result.objects.find(o => o.__type__ === cid);
        expect(find('cc.Node')?._lpos).toEqual({ __type__: 'cc.Vec3', x: 5, y: 0, z: 0 });
        expect(find('cc.UITransform')?._contentSize).toEqual({ __type__: 'cc.Size', width: 100, height: 20 });
        expect(find('cc.PolygonCollider2D')?._points).toEqual([
            { __type__: 'cc.Vec2', x: 1, y: 2 }, { __type__: 'cc.Vec2', x: 9, y: 0 }, { __type__: 'cc.Vec2', x: 0, y: 12 },
        ]);
        expect(find('cc.Camera')?._visibility).toBe(1 << 25);
    });

    test('uses the identity matrix defaults for an annotated Mat4 property', () => {
        const result = tsceneToSceneJson('format: tscene\nN: {Transform: {world: {m12: 7}}}\n', {
            kind: 'scene', typeCid: () => 'Transform',
            fieldClass: () => ({ status: 'class', cid: 'cc.Mat4', isArray: false }),
        });
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        const matrix = result.objects.find(o => o.__type__ === 'Transform')!.world;
        expect(matrix).toMatchObject({ __type__: 'cc.Mat4', m00: 1, m05: 1, m10: 1, m11: 0, m12: 7, m15: 1 });
        expect(Object.keys(matrix!)).toHaveLength(17);
    });

    test.each([
        'scale: null', 'scale: 2', 'scale: "bad"', 'scale: {z: "3"}', 'scale: {width: 2}',
        'scale: {$type: cc.Vec2, x: 2}', 'scale: {$ref: {node: N}}',
        'PolygonCollider2D: {points: [{x: 1, z: 2}]}', 'PolygonCollider2D: {points: [null]}',
        'active: "no"', 'Label: {fontSize: "40px"}', 'Label: {string: 99}',
        'Camera: {visibility: UI2D}', 'layer: UI2D',
    ])('rejects %s', field => {
        const result = decode(`N: {${field}}`);
        expect(result.ok).toBe(false);
        expect(result.diagnostics).toContainEqual(expect.objectContaining({
            severity: 'error', code: expect.stringMatching(/^(TYPE_MISMATCH|BITMASK_INVALID|ENUM_OUT_OF_RANGE)$/),
        }));
    });
});

describe('declarative structure', () => {
    test.each([
        '.: {children: []}\nChild: {}', '.: {$fields: {_children: []}}\nChild: {}',
        'N: {_components: [], Camera: {}}', 'N: {components: [], Camera: {}}',
        'N: {parent: null}', 'N: {$fields: {_parent: null}}',
        'N: {id: nodeId, _prefab: null}', 'N: {Camera: {id: camId, __prefab: null}}',
        'N: {cc.Vec3: {}}', 'N: {Camera: {fov: 10, _fov: 85}}',
        'N: {Camera: {fov: 10, $fields: {_fov: 85}}}', 'N: {rotation: [0, 1, 2], _lrot: [0, 0, 0, 1]}',
        '$objects: {e: {$type: cc.ClickEvent, $object: {handler: fire}, component: Button}}',
        '$objects: {e: {$object: {}, $raw: {}}}',
        '$objects: {e: {$type: cc.ClickEvent, $raw: {__type__: cc.Color}}}',
        '$objects: {e: {$type: cc.ClickEvent, $raw: {}, handler: fire}}',
    ])('prevents silent data loss for %s', body => {
        const result = tsceneToSceneJson(`format: tprefab\n${body}\n`, { kind: 'prefab' });
        expect(result.ok).toBe(false);
        expect(result.diagnostics.some(d => d.severity === 'error')).toBe(true);
    });

    test.each(['Label: "Start"', '$fields: "bad"', 'Label: {$fields: "bad"}', 'Label:'])(
        'requires maps for instance override entries except empty components (%s)', field => {
            const prefab = compilePrefab('format: tprefab\nLeaf: {Label: {}}\n', UUID_A, 'A');
            const result = decodeScene(`format: tscene\nI: {instance: uuid://${UUID_A}}\nI/Leaf:\n  ${field}\n`, { [UUID_A]: prefab });
            expect(result.ok).toBe(field === 'Label:');
            if (field !== 'Label:') {
                expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'STRUCTURE', severity: 'error' }));
            }
        },
    );

    test('preserves the enclosing type on an opaque typed payload', () => {
        const result = decode('N: {Button: {clickEvents: [{$type: cc.ClickEvent, $raw: {handler: fire}}]}}');
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        expect(result.objects).toContainEqual({ __type__: 'cc.ClickEvent', handler: 'fire' });
    });
});

describe('export and migration validation', () => {
    let projectPath: string;
    beforeEach(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'tscene-export-'));
        mkdirSync(join(projectPath, 'assets'));
    });
    afterEach(() => rmSync(projectPath, { recursive: true, force: true }));

    function write(name: string, content: string, uuid = UUID_SCENE) {
        const file = join(projectPath, 'assets', name);
        writeFileSync(file, content);
        writeFileSync(file + '.meta', JSON.stringify({ uuid, importer: name.endsWith('prefab') ? 'prefab' : 'scene' }));
        return file;
    }

    test.each([
        ['fire', '_trs'], ['fire', '_opacity'], ['prefab', '_contentSize'], ['prefab', '_N$string'],
    ])('rejects unmigrated Creator 2.x %s with %s before writing', (ext, key) => {
        const data = [
            ext === 'fire' ? { __type__: 'cc.SceneAsset', scene: { __id__: 1 } } : { __type__: 'cc.Prefab', data: { __id__: 1 } },
            { __type__: ext === 'fire' ? 'cc.Scene' : 'cc.Node', _components: [{ __id__: 2 }] },
            { __type__: 'cc.Label', node: { __id__: 1 } },
        ];
        Object.assign(data[key.startsWith('_N$') ? 2 : 1], { [key]: 1 });
        const original = JSON.stringify(data);
        const file = write('Old.' + ext, original);
        for (const args of [{ target: file, out: join(projectPath, ext === 'fire' ? 'Old.tscene' : 'Old.tprefab') }, { inPlace: true }]) {
            const result = convertAssets({ projectPath, enginePath }, { ...args, to: 'text' });
            expect(result).toMatchObject({ status: 'error', committed: false });
            expect(result.files[0].message).toContain('Creator 2.x');
            expect(readFileSync(file, 'utf8')).toBe(original);
        }
    });

    test.each(['3d.scene', 'quality.scene', 'modern.fire'])('accepts current templates and modern schemas in %s', name => {
        const template = join(enginePath, 'editor/assets/default_file_content/scene', name.endsWith('.fire') ? '3d.scene' : name);
        const file = write(name, readFileSync(template, 'utf8'));
        const result = convertAssets({ projectPath, enginePath }, { target: file, to: 'text', out: join(projectPath, 'Template.tscene') });
        expect(result).toMatchObject({ status: 'ok', committed: true });
    });

    test('allows opening a misspelled node field but blocks validation and both export paths', () => {
        const text = 'format: tscene\nHero: {positon: [100, 0, 0]}\n';
        const opened = tsceneToSceneJson(text, { kind: 'scene' });
        expect(opened.ok).toBe(true);
        expect(opened.diagnostics).toContainEqual(expect.objectContaining({ code: 'FIELD_UNKNOWN', severity: 'warning' }));
        const file = write('Main.tscene', text);
        const checked = validate({ projectPath, enginePath, files: [file] });
        if (checked.status === 'error') throw new Error(checked.message);
        const error = expect.objectContaining({ code: 'FIELD_UNKNOWN', severity: 'error' });
        expect(checked.files[0].diagnostics).toContainEqual(error);
        for (const args of [{ target: file, out: join(projectPath, 'Main.scene') }, { inPlace: true }]) {
            const result = convertAssets({ projectPath, enginePath }, { ...args, to: 'json' });
            expect(result).toMatchObject({ status: 'error', committed: false });
            expect(result.diagnostics).toContainEqual(error);
            expect(readFileSync(file, 'utf8')).toBe(text);
        }
    });

    test.each(['scene', 'prefab'] as const)('round-trips reserved node names in %s', kind => {
        const rootType = kind === 'scene' ? 'cc.Scene' : 'cc.Node';
        const data = [
            kind === 'scene' ? { __type__: 'cc.SceneAsset', scene: { __id__: 1 } } : { __type__: 'cc.Prefab', data: { __id__: 1 } },
            { __type__: rootType, _name: 'Root', _children: [2, 3, 4].map(__id__ => ({ __id__ })) },
            { __type__: 'cc.Node', _name: 'version', _parent: { __id__: 1 }, _children: [{ __id__: 5 }] },
            ...['format', '<<', '<<'].map((_name, i) => ({ __type__: 'cc.Node', _name, _parent: { __id__: i === 2 ? 2 : 1 } })),
        ];
        const file = write('Root.' + kind, JSON.stringify(data));
        const target = { projectPath, enginePath };
        const converted = convertAssets(target, { inPlace: true, to: 'text' });
        if (converted.status !== 'ok') throw new Error(JSON.stringify(converted));
        expect(converted.committed).toBe(true);
        expect(keyText('<<')).toBe('"<<"');
        expect(keyText('<<', true)).toBe('"<<"');
        expect(convertAssets(target, { inPlace: true, to: 'json' })).toMatchObject({ status: 'ok', committed: true });
        const objects: any[] = JSON.parse(readFileSync(file, 'utf8'));
        expect(objects.filter(obj => obj.__type__ === 'cc.Node').map(obj => obj._name).sort())
            .toEqual(['version', 'format', '<<', '<<', ...kind === 'prefab' ? ['Root'] : []].sort());
    });

    test.each(['New Node', undefined])('preserves prefab root default name (%s) independently of filename', name => {
        const file = write('Foo.prefab', JSON.stringify([
            { __type__: 'cc.Prefab', data: { __id__: 1 } }, { __type__: 'cc.Node', _name: name },
        ]));
        for (const to of ['text', 'json'] as const) {
            expect(convertAssets({ projectPath, enginePath }, { inPlace: true, to })).toMatchObject({ status: 'ok', committed: true });
        }
        expect(JSON.parse(readFileSync(file, 'utf8'))[1]._name).toBe('New Node');
    });

    test.each(['scene', 'prefab'] as const)('drops only null slots in %s with and without instances, including live saves', kind => {
        const dep = compilePrefab('format: tprefab\n.: {name: A}\nLeaf: {}\n', UUID_A, 'A');
        const source = write('A.prefab', JSON.stringify(dep), UUID_A);
        const asset = { uuid: UUID_A, url: 'db://assets/A.prefab', source, basename: 'A', isDirectory: () => false };
        const assets = join(projectPath, 'assets');
        const db = {
            options: { name: 'assets', target: assets },
            path2asset: new Map([[source, asset]]), uuid2asset: new Map([[UUID_A, asset]]),
            getAsset: (key: string) => key === UUID_A || key === source ? asset : null,
        };
        const config = assetConfig as any;
        const previous = { _init: config._init, _assetConfig: config._assetConfig };
        const map = (dbManager as any).map;
        const old = map.assets;
        map.assets = db;
        Object.assign(config, { _init: true, _assetConfig: {
            root: projectPath, assetDBList: [db.options, { name: 'internal', target: join(enginePath, 'editor/assets') }],
        } });
        clearAllLiveMetadataCaches();
        try {
            for (const expanded of [false, true]) {
                const prefabLoader = makeLoader({ [UUID_A]: dep, 'asset://A': dep, 'db://assets/A.prefab': dep });
                const options = { kind, sceneUuid: UUID_SCENE, assetName: 'Main', prefabLoader, resolveAlias: () => UUID_A };
                const compiled = tsceneToSceneJson(`format: t${kind}\n.: {name: Main, Camera: {}}\nChild: {}\n`
                    + (expanded ? `I: {instance: uuid://${UUID_A}}\n` : ''), options);
                if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
                const objects = compiled.objects;
                const root = objects[1];
                (root._children as any[]).unshift(null);
                (root._components as any[]).push(null);
                const target = write('Main.' + kind, JSON.stringify(objects));
                const result = convertAssets({ projectPath, enginePath }, { target, to: 'text', out: join(projectPath, 'Main.t' + kind) });
                expect(result.files).toEqual([expect.objectContaining({ status: 'ok' })]);
                expect(result.diagnostics.filter(d => d.code === 'STRUCTURE' && d.severity === 'warning')).toHaveLength(2);
                const text = tsceneTextToSave({ uuid: UUID_SCENE, url: 'db://assets/Main.t' + kind, basename: 'Main' },
                    kind, JSON.stringify(objects), () => null);
                const decoded = tsceneToSceneJson(text, options);
                if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics));
                expect(semanticDifferences(objects, decoded.objects, { prefabLoader, assetUuid: () => UUID_A })).toEqual([]);
                (root._components as any[]).push(42);
                expect(() => sceneJsonToTscene(objects, options)).toThrow(/Invalid component reference/);
            }
        } finally {
            if (old) map.assets = old;
            else delete map.assets;
            Object.assign(config, previous);
            clearAllLiveMetadataCaches();
            clearSavedDigestChains();
        }
    });

    test('marks a dropped property override incomplete and refuses complete-only exports', () => {
        const dep = compilePrefab('format: tprefab\nLeaf: {id: leaf}\n', UUID_A, 'A');
        write('A.prefab', JSON.stringify(dep), UUID_A);
        const result = decodeScene(`format: tscene\nI: {instance: uuid://${UUID_A}}\nI/Leaf: {active: false}\n`, { [UUID_A]: dep });
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        const override = result.objects.find(obj => obj.__type__ === 'CCPropertyOverrideInfo' && (obj.propertyPath as string[])[0] === '_active')!;
        result.objects[(override.targetInfo as any).__id__].localID = ['gone'];
        const target = write('Main.scene', JSON.stringify(result.objects));
        for (const args of [{ target, out: join(projectPath, 'Main.tscene') }, { inPlace: true }]) {
            const converted = convertAssets({ projectPath, enginePath }, { ...args, to: 'text', requireComplete: true });
            expect(converted).toMatchObject({ status: 'incomplete', committed: false });
            expect(converted.diagnostics).toContainEqual(expect.objectContaining({ code: 'OVERRIDE_TARGET_MISSING' }));
        }
    });

    test.each([
        ['Label: {strng: ignored}', 'FIELD_UNKNOWN'],
        ['Button: {target: {$ref: {missing: 1}}}', 'OBJECT_REFERENCE_BROKEN'],
        ['Sprite: {spriteFrame: uuid://bad}', 'UUID_MISSING'],
        ['Button: {target: {$ref: {node: N, component: Button}}}', 'TYPE_MISMATCH'],
        ['Camera: {fov: {$raw: bad}}', 'TYPE_MISMATCH'],
    ])('blocks writes on both paths for %s', (body, code) => {
        const original = `format: tscene\nN: {${body}}\n`;
        const file = write('Test.tscene', original);
        const out = join(projectPath, 'Result.scene');
        for (const args of [{ target: file, out }, { inPlace: true }]) {
            const result = convertAssets({ projectPath, enginePath }, { ...args, to: 'json' });
            expect(result).toMatchObject({ committed: false, status: 'error' });
            expect(result.diagnostics).toContainEqual(expect.objectContaining({ code, severity: 'error' }));
            expect(readFileSync(file, 'utf8')).toBe(original);
            expect(existsSync(join(projectPath, 'assets/Test.scene'))).toBe(false);
            expect(existsSync(out)).toBe(false);
        }
    });

    test.each(['Camera', 'Widget'])('checks the declared field against a virtual %s target even when its id matches', component => {
        write('B.tprefab', `format: tprefab\nLeaf: {${component}: {id: ca}}\n`, UUID_B);
        const file = write('Main.tscene', `format: tscene
I: {instance: db://assets/B.tprefab}
U: {Canvas: {cameraComponent: {$ref: {node: I/Leaf, component: ${component}, id: ca}}}}
`);
        const result = convertAssets({ projectPath, enginePath }, { target: file, to: 'json' });
        if (component === 'Camera') expect(result.status).toBe('ok');
        else {
            expect(result).toMatchObject({ committed: false, status: 'error' });
            expect(result.diagnostics).toContainEqual(expect.objectContaining({
                code: 'OVERRIDE_FIELD_INVALID', severity: 'error', message: expect.stringMatching(/cc.Camera.*cc.Widget/),
            }));
        }
    });

    test('a mounted fileId collision cannot become a successful export in tolerant mode', () => {
        write('B.tprefab', 'format: tprefab\nLeaf: {id: leaf}\nOther: {Camera: {id: occupied}}\n', UUID_B);
        const file = write('A.tprefab', 'format: tprefab\nI: {instance: db://assets/B.tprefab}\nI/Leaf: {+Camera: {id: occupied}}\n', UUID_A);
        const result = convertAssets({ projectPath, enginePath }, { target: file, to: 'json', requireComplete: true });
        expect(result).toMatchObject({ committed: false, status: 'error' });
        expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'FILE_ID_DUPLICATE', severity: 'error' }));
    });

    test('exporting only the scene still rejects a duplicate fileId in a nested dependency', () => {
        write('B.tprefab', 'format: tprefab\nLeaf: {Camera: {id: ca, fov: 56}}\nOther: {}\n', UUID_B);
        write('A.tprefab', 'format: tprefab\nI: {instance: db://assets/B.tprefab, id: i}\nI/Other: {+Camera: {id: ca, fov: 60}}\n', UUID_A);
        const file = write('Main.tscene', 'format: tscene\nA: {instance: db://assets/A.tprefab}\nA/I/Leaf: {Camera: {fov: 80}}\n');
        const out = join(projectPath, 'Result.scene');
        const result = convertAssets({ projectPath, enginePath }, { target: file, to: 'json', out });
        expect(result).toMatchObject({ committed: false, status: 'error' });
        expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'FILE_ID_DUPLICATE', severity: 'error' }));
        expect(existsSync(out)).toBe(false);
    });

    test('an unavailable instance keeps the incomplete diagnosis and never replaces the source with a placeholder', () => {
        const text = 'format: tscene\nI: {instance: db://assets/Missing.tprefab, position: [3, 2, 1]}\n';
        const file = write('Test.tscene', text);
        const out = join(projectPath, 'Result.scene');
        for (const args of [{ target: file, out }, { inPlace: true }]) {
            const result = convertAssets({ projectPath, enginePath }, { ...args, to: 'json' });
            expect(result).toMatchObject({ committed: false, status: 'incomplete' });
            expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'PREFAB_UNEXPANDED', severity: 'warning' }));
            expect(readFileSync(file, 'utf8')).toBe(text);
            expect(existsSync(out)).toBe(false);
            expect(existsSync(join(projectPath, 'assets/Test.scene'))).toBe(false);
        }
    });

    test.each([null, { __id__: 2 }, { x: 2, y: 2, z: 1 }, { __type__: 'cc.Vec3', x: 2, y: 2 }])(
        'rejects malformed serialized value fields (%j)', value => {
            const path = write('Test.scene', JSON.stringify([
                { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
                { __type__: 'cc.Scene', _lscale: value },
                { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
            ]));
            const report = validate({ projectPath, enginePath, files: [path] });
            if (report.status === 'error') throw new Error(report.message);
            expect(report.files[0].diagnostics).toContainEqual(expect.objectContaining({ code: 'TYPE_MISMATCH', severity: 'error', field: '_lscale' }));
        },
    );
});
