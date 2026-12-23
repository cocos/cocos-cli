import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { convertAssets } from '../convert';
import { tsceneToSceneJson } from '../decode';
import { validate } from '../validation';
import { UUID_A, UUID_B, UUID_SCENE } from './prefab-test-helpers';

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
        writeFileSync(file + '.meta', JSON.stringify({ uuid, importer: name.endsWith('tprefab') ? 'prefab' : 'scene' }));
        return file;
    }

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
