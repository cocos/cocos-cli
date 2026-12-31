import type { JsonObject } from '../common';
import { type EncodedNode, sceneJsonToTscene } from '../encode';
import { compilePrefab, decodeScene, makeLoader, UUID_B, UUID_SCENE } from './prefab-test-helpers';
import { checkTextEdit, patchTextDocument } from '../text-patch';
import { limitToScope, TEXT_TOOL_SCOPES } from '../text-tool-scope';
import { parseYamlSubset, plainValue } from '../yaml-subset';

const value = (text: string) => {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok) throw new Error(parsed.errors[0].message);
    return plainValue(parsed.value);
};

const SOURCE = `format: tscene # keep

# camera note
Camera:
  Camera:
    fov: 45 # an explicit default
    near: 1

LOD:
  LODGroup: {} # levels go here
  position: [1, 2, 3]

# tail comment
`;
const BEFORE = `format: tscene

.:
  _globals:
    ambient:
      noise: 1

Camera:
  Camera: {}

LOD:
  LODGroup: {}
  position: [1, 2, 3]
`;

describe('patchTextDocument', () => {
    test('writes a new block value and keeps every other line, comments and explicit defaults', () => {
        const after = BEFORE.replace('LODGroup: {}', 'LODGroup:\n    LODs:\n      - screenUsagePercentage: 0.25\n      - screenUsagePercentage: 0.1');
        const out = patchTextDocument(SOURCE, BEFORE, after);
        expect(out).toBe(SOURCE.replace('  LODGroup: {} # levels go here\n',
            '  LODGroup: # levels go here\n    LODs:\n      - screenUsagePercentage: 0.25\n      - screenUsagePercentage: 0.1\n'));
    });

    test('adds only the delta when the loader produced a block the author never wrote', () => {
        const after = BEFORE.replace('      noise: 1\n', '      noise: 1\n    baked: true\n');
        const out = patchTextDocument(SOURCE, BEFORE, after);
        expect(value(out)).toEqual({ ...(value(SOURCE) as object), '.': { _globals: { baked: true } } });
        expect(out).not.toContain('noise');
        expect(out.startsWith(SOURCE.trimEnd().split('# tail')[0].trimEnd())).toBe(true);
    });

    test('no change returns the source byte for byte', () => {
        expect(patchTextDocument(SOURCE, BEFORE, BEFORE)).toBe(SOURCE);
    });

    test('replaces an authored value that the canonical form had omitted as a default', () => {
        const out = patchTextDocument(SOURCE, BEFORE, BEFORE.replace('Camera: {}', 'Camera:\n    fov: 60'));
        expect(out).toBe(SOURCE.replace('fov: 45', 'fov: 60'));
    });

    test.each([
        ['scalar in a list item', 'a:\n  - x: 1 # one\n    y: 2\n  - x: 3\n', 'x: 3', 'x: 4'],
        ['flow list item', 'a: [1, 2, 3] # v\n', '2', '9'],
        ['flow map value', 'a: {x: 1, y: 2} # v\n', 'y: 2', 'y: 5'],
    ])('edits a %s in place', (_name, source, from, to) => {
        const next = source.replace(from, to);
        expect(patchTextDocument(source, source, next)).toBe(next);
    });

    test.each([
        ['block field', 'a:\n  x: 1\n  y: 2\nb: 1\n', 'a:\n  x: 1\nb: 1\n'],
        ['first block field', 'a:\n  x: 1\n  y: 2\nb: 1\n', 'a:\n  y: 2\nb: 1\n'],
        ['only block field', 'a:\n  x: 1\nb: 1\n', 'a: {}\nb: 1\n'],
        ['last flow field', 'a: {x: 1, y: 2}\n', 'a: {x: 1}\n'],
        ['first flow field', 'a: {x: 1, y: 2}\n', 'a: {y: 2}\n'],
        ['list that shrinks', 'a:\n  - x: 1\n  - x: 2\nb: 1\n', 'a:\n  - x: 1\nb: 1\n'],
        ['list that grows', 'a:\n  - x: 1\nb: 1\n', 'a:\n  - x: 1\n  - x: 2\nb: 1\n'],
        ['empty value', 'a:\nb: 1\n', 'a:\n  x: 1\nb: 1\n'],
        ['flow insert', 'a: {x: 1}\n', 'a: {x: 1, y: [1, 2]}\n'],
        ['quoted key', '"a b: c":\n  x: 1\n', '"a b: c":\n  x: [1, 2]\n'],
    ])('removes or adds a %s', (_name, source, next) => {
        const out = patchTextDocument(source, source, next);
        expect(value(out)).toEqual(value(next));
    });

    test('keeps CRLF line endings and a missing final newline', () => {
        const source = 'a:\r\n  x: 1\r\nb:\r\n  y: 2';
        const out = patchTextDocument(source, source, 'a:\n  x: 1\n  z:\n    - k: 1\nb:\n  y: 2\n  w: 3\n');
        expect(value(out)).toEqual({ a: { x: 1, z: [{ k: 1 }] }, b: { y: 2, w: 3 } });
        expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    });
});

describe('emptying a block', () => {
    const before = 'P:\n  Probe:\n    cubemap: a\n    _probeId: 0\n';
    const after = 'P:\n  Probe:\n    _probeId: 0\n';
    test('keeps the comment on the key line and does not write values that only the loader added', () => {
        const source = 'P:\n  Probe: # baked below\n    cubemap: a\n\nQ: {}\n';
        expect(patchTextDocument(source, before, after)).toBe('P:\n  Probe: {} # baked below\n\nQ: {}\n');
    });
    test('works in flow style', () => {
        expect(value(patchTextDocument('P:\n  Probe: {cubemap: a}\n', before, after))).toEqual({ P: { Probe: {} } });
    });
});

describe('checkTextEdit', () => {
    const live = { before: BEFORE, after: BEFORE.replace('[1, 2, 3]', '[1, 2, 4]') };
    const file = 'LOD:\n  position: [1, 2, 3]\n';

    test('accepts the same edit even when loading added values of its own', () => {
        expect(checkTextEdit(live, { before: file, after: file.replace('3]', '4]') })).toEqual({ mismatches: [], changed: ['LOD/position'] });
    });

    test('reports a missing edit and an unrelated one', () => {
        expect(checkTextEdit(live, { before: file, after: file }).mismatches).toEqual(['/LOD/position/2']);
        expect(checkTextEdit(live, { before: file, after: 'LOD:\n  position: [1, 9, 4]\n' }).mismatches).toEqual(['/LOD/position/1']);
    });

    test('rejects collateral normalization even when it matches the live value', () => {
        const initial = 'A: {value: 1}\nB: {drift: 1.0000001, normalized: true}\n';
        const written = initial.replace('value: 1', 'value: 2');
        const before = initial.replace('1.0000001', '1').replace('true', 'false');
        expect(checkTextEdit({ before: initial, after: written }, { before, after: written }).mismatches)
            .toEqual(['/B/drift', '/B/normalized']);
    });

    test('opening or emptying a map reports its children only, even with different loader defaults', () => {
        const empty = 'A: {}\n';
        const full = 'A: {x: 1}\n';
        for (const [before, after] of [[empty, full], [full, empty]]) {
            const loaded = (text: string) => text.replace('{', '{default: true, ');
            expect(checkTextEdit({ before: loaded(before), after: loaded(after) }, { before, after }))
                .toEqual({ mismatches: [], changed: ['A/x'] });
        }
    });

    test('an empty component is a real edit, as is a literal key named "{}"', () => {
        const before = 'Box: {}\n';
        const after = 'Box: {LODGroup: {}}\n';
        expect(checkTextEdit({ before, after }, { before, after })).toEqual({ mismatches: [], changed: ['Box/LODGroup'] });
        expect(checkTextEdit({ before, after }, { before, after: before }).mismatches).toEqual(['/Box/LODGroup']);
        expect(checkTextEdit({ before, after: before }, { before, after }).mismatches).toEqual(['/Box/LODGroup']);
        expect(checkTextEdit({ before, after: before }, { before, after: 'Box: {"{}": true}\n' }).mismatches).toEqual(['/Box/{}']);
    });

    test('clearing the last component field cannot remove the component or vice versa', () => {
        const before = 'Box: {LODGroup: {size: 1}}\n';
        const empty = 'Box: {LODGroup: {}}\n';
        const removed = 'Box: {}\n';
        expect(checkTextEdit({ before, after: empty }, { before, after: removed }).mismatches).toEqual(['/Box/LODGroup']);
        expect(checkTextEdit({ before, after: removed }, { before, after: empty }).mismatches).toEqual(['/Box/LODGroup']);
    });
});

describe('lists that grow and shrink', () => {
    const source = `Box:
  LODs:
    # near
    - size: 0.5 # tuned
      count: 0 # explicit default
    # far
    - size: 0.1 # last
  tail: 1
`;
    const canonical = (...sizes: number[]) => `Box:\n  LODs:\n${sizes.map(size => `    - size: ${size}\n`).join('')}  tail: 1\n`;

    test.each<[number[], (text: string) => string]>([
        [[0.5, 0.3, 0.1], text => text.replace('    # far', '    - size: 0.3\n    # far')],
        [[0.5, 0.1, 0.01], text => text.replace('  tail', '    - size: 0.01\n  tail')],
        [[0.9, 0.5, 0.1], text => text.replace('    # near', '    - size: 0.9\n    # near')],
        [[0.5], text => text.replace('    - size: 0.1 # last\n', '')],
        [[0.1], text => text.replace('    - size: 0.5 # tuned\n      count: 0 # explicit default\n', '')],
    ])('%j keeps the comments and explicit defaults of the other items', (sizes, edit) => {
        expect(patchTextDocument(source, canonical(0.5, 0.1), canonical(...sizes))).toBe(edit(source));
    });

    test.each([[[1, 5, 2, 3]], [[1, 2, 3, 4]], [[0, 1, 2, 3]], [[1, 3]], [[1, 2]], [[2, 3]], [[1]], [[3]]])('flow list becomes %j', items => {
        const out = patchTextDocument('a: [1, 2, 3,] # note\n', 'a: [1, 2, 3]\n', `a: [${items.join(', ')}]\n`);
        expect(value(out)).toEqual({ a: items });
        expect(out).toContain('# note');
    });

    test('refuses to delete comments it cannot keep', () => {
        expect(() => patchTextDocument('a:\n  - 1 # one\n', 'a: [1]\n', 'a: []\n')).toThrow('delete the comments');
    });

    test('keeps a map of defaults that the canonical form leaves out', () => {
        const text = 'a:\n  b:\n    c: 0 # default\n  z: 1\n';
        expect(patchTextDocument(text, 'a:\n  z: 1\n', 'a:\n  b:\n    d: 1\n  z: 1\n')).toBe('a:\n  b:\n    c: 0 # default\n    d: 1\n  z: 1\n');
    });

    test('a byte order mark does not count as indentation', () => {
        expect(patchTextDocument('\ufeffa: 1\n', 'a: 1\n', 'a: 1\nb: 2\n')).toBe('\ufeffa: 1\n\nb: 2\n');
    });
});

describe('limitToScope', () => {
    const scene = (label: string, lod: string) => `Text:\n  position: ${label}\nInst:\n  instance: asset://B\n${lod}`;

    test('drops what layout, scripts and rendering changed', () => {
        const live = { before: scene('[0, 0, 0]', ''), after: scene('[1, 0, 0]', '  LODGroup:\n    id: x\n    LODs[1].size: 1\n') + 'Noise:\n  Label: {}\n' };
        const limited = limitToScope(live, live.before, TEXT_TOOL_SCOPES.lodGroup);
        expect(value(limited.after)).toEqual({ ...(value(live.before) as object), Inst: { instance: 'asset://B', LODGroup: { id: 'x', 'LODs[1].size': 1 } } });
    });

    test.each([
        ['LODGroup', TEXT_TOOL_SCOPES.lodGroup],
        ['ReflectionProbe', TEXT_TOOL_SCOPES.reflectionProbes],
        ['PolygonCollider2D', TEXT_TOOL_SCOPES.polygonCollider],
    ] as const)('never treats a node named %s or nested script data as a component', (type, scope) => {
        const before = `${type}:\n  Label: {string: old}\n  Script:\n    ${type}: {value: old}\n${type}/Label:\n  Label: {string: old}\n$objects:\n  ${type}: {value: old}\nBox:\n  ${type}: {value: 1}\n`;
        const after = before.replaceAll('old', 'new').replace('value: 1', 'value: 2');
        const limited = limitToScope({ before, after }, before, scope);
        expect(value(limited.after)).toEqual(value(before.replace('value: 1', 'value: 2')));
    });

    function encodeLive(text: string, store: Record<string, JsonObject[]> = {}) {
        const nodes: EncodedNode[] = [];
        const prefab = text.startsWith('format: tprefab');
        const result = prefab ? { ok: true as const, objects: compilePrefab(text, UUID_SCENE, 'Panel', store) } : decodeScene(text, store);
        if (!result.ok) throw new Error(result.diagnostics.map(item => item.message).join('\n'));
        const encoded = sceneJsonToTscene(result.objects, {
            kind: prefab ? 'prefab' : 'scene', sceneUuid: UUID_SCENE, prefabLoader: makeLoader(store), onNode: node => nodes.push(node),
        });
        return { before: encoded.text, nodes, assetName: prefab ? 'Panel' : 'MainScene' };
    }

    test('writes only the requested node and component even when another LODGroup also changes', () => {
        const live = encodeLive('format: tscene\nOther: {LODGroup: {objectSize: 4}}\nRoot: {}\nRoot/Box:\n  LODGroup: {objectSize: 2}\n  LODGroup~2: {objectSize: 3}\n');
        const { before } = live;
        const after = before.replace(/objectSize: \d/g, 'objectSize: 8');
        const edit = (componentPath: string) => {
            const limited = limitToScope({ ...live, after }, before, { ...TEXT_TOOL_SCOPES.lodGroup, componentPath });
            return patchTextDocument(before, limited.before, limited.after);
        };
        expect(edit('/Root/Box/cc.LODGroup')).toBe(before.replace('objectSize: 2', 'objectSize: 8'));
        expect(edit('Root/Box/LODGroup_001')).toBe(before.replace('objectSize: 3', 'objectSize: 8'));
        expect(edit('Unknown/cc.LODGroup')).toBe(before);
    });

    test('a prefab path includes its preview root while text addresses are root-relative', () => {
        const live = encodeLive('format: tprefab\n.: {name: Menu, PolygonCollider2D: {density: 3}}\nButton: {PolygonCollider2D: {density: 2}}\n');
        const after = live.before.replace(/density: \d/g, 'density: 9');
        const scope = { ...TEXT_TOOL_SCOPES.polygonCollider, componentPath: 'should_hide_in_hierarchy/Menu/Button/cc.PolygonCollider2D' };
        expect(value(limitToScope({ ...live, after }, live.before, scope).after)).toEqual(value(live.before.replace('density: 2', 'density: 9')));
    });

    test('duplicate node names use distinct editor paths while the text keeps sticky tags', () => {
        const live = encodeLive('format: tscene\nBox~front: {LODGroup: {objectSize: 3}}\nBox~back: {LODGroup: {objectSize: 2}}\n');
        const after = live.before.replace(/objectSize: \d/g, 'objectSize: 9');
        const scope = { ...TEXT_TOOL_SCOPES.lodGroup, componentPath: 'Box_001/cc.LODGroup' };
        expect(value(limitToScope({ ...live, after }, live.before, scope).after)).toEqual(value(live.before.replace('objectSize: 2', 'objectSize: 9')));
    });

    test('sparse overrides retain the editor ordinals of unmodified siblings and components', () => {
        const store = { [UUID_B]: compilePrefab(`format: tprefab
.: {name: B}
Box: {LODGroup: {}}
Box~2: {LODGroup: {}, LODGroup~2: {}}
`, UUID_B, 'B') };
        const scene = `format: tscene\nInst: {instance: db://#${UUID_B}}\n`;
        const empty = encodeLive(scene, store);
        const edited = encodeLive(scene + 'Inst/Box~2: {LODGroup~2: {objectSize: 8}}\n', store);
        expect(edited.before).toContain('Inst/Box~2:');
        expect(edited.before).toContain('LODGroup~2:');
        expect(edited.before).not.toMatch(/Inst\/Box:|\bLODGroup:/);
        for (const [live, after] of [[empty, edited.before], [edited, empty.before]] as const) {
            const edit = (componentPath: string) => value(limitToScope({ ...live, after }, live.before, { ...TEXT_TOOL_SCOPES.lodGroup, componentPath }).after);
            expect(edit('Inst/Box_001/cc.LODGroup_001')).toEqual(value(after));
            expect(edit('Inst/Box/cc.LODGroup')).toEqual(value(live.before));
            expect(edit('Inst/Box_001/cc.LODGroup')).toEqual(value(live.before));
        }
    });

    test('renamed instance children match their live component and probe paths under the original address', () => {
        const store = { [UUID_B]: compilePrefab('format: tprefab\n.: {name: B}\nChild: {ReflectionProbe: {}}\n', UUID_B, 'B') };
        const text = `format: tscene\nInst: {instance: db://#${UUID_B}}\nInst/Child:\n  name: Renamed\n`;
        const live = encodeLive(text, store);
        const after = encodeLive(text + '  ReflectionProbe: {enabled: false}\n', store).before;
        expect(after).toContain('Inst/Child:');
        expect(after).toContain('enabled: false');
        for (const target of [{ componentPaths: ['Inst/Renamed/cc.ReflectionProbe'] }, { targetNodePath: 'Inst/Renamed' }, { targetNodePaths: ['Inst/Renamed'] }]) {
            const limited = limitToScope({ ...live, after }, live.before, { ...TEXT_TOOL_SCOPES.reflectionProbes, ...target });
            expect(value(limited.after)).toEqual(value(after));
        }
        const old = { ...TEXT_TOOL_SCOPES.reflectionProbes, targetNodePath: 'Inst/Child' };
        expect(value(limitToScope({ ...live, after }, live.before, old).after)).toEqual(value(live.before));
    });

    test('a prefab with a nested instance and no explicit root name uses its asset basename', () => {
        const store = { [UUID_B]: compilePrefab('format: tprefab\n.: {name: B}\nChild: {LODGroup: {}}\n', UUID_B, 'B') };
        const before = `format: tprefab\nInst: {instance: db://#${UUID_B}}\n`;
        const { nodes, assetName } = encodeLive(before, store);
        // The nested hierarchy can expose the source name instead of the preview asset's name.
        nodes[0].name = 'B';
        const after = before + 'Inst/Child: {LODGroup: {objectSize: 8}}\n';
        const scope = { ...TEXT_TOOL_SCOPES.lodGroup, componentPath: 'Panel/Inst/Child/cc.LODGroup' };
        expect(value(limitToScope({ before, after, nodes, assetName }, before, scope).after)).toEqual(value(after));
    });

    test('a single probe follows the first matching sibling while a batch matches all display paths', () => {
        const live = encodeLive(`format: tscene
Box: {}
Box~2: {}
Box~2/Probe: {ReflectionProbe: {}}
`);
        const after = live.before.replace('ReflectionProbe: {}', 'ReflectionProbe: {enabled: false}');
        expect(after).toContain('enabled: false');
        const single = { ...TEXT_TOOL_SCOPES.reflectionProbes, targetNodePath: '/Box/Probe' };
        const batch = { ...TEXT_TOOL_SCOPES.reflectionProbes, targetNodePaths: ['Box/Probe'] };
        expect(value(limitToScope({ ...live, after }, live.before, single).after)).toEqual(value(live.before));
        expect(value(limitToScope({ ...live, after }, live.before, batch).after)).toEqual(value(after));
    });

    test('probe dependencies follow the selected nodes and never an unrelated id or probe', () => {
        const { nodes } = encodeLive('format: tscene\nprobeId: {Label: {}}\nA: {ReflectionProbe: {}}\nB: {ReflectionProbe: {}}\n');
        const before = 'probeId: {Label: {string: old}}\nA:\n  ReflectionProbe: {_probeId: 1}\nB:\n  ReflectionProbe: {_probeId: 2}\n';
        const file = before.replace(/\{_probeId: \d\}/g, '{}');
        const after = before.replace(/_probeId: \d/g, '$&, cubemap: baked').replace('old', 'new');
        for (const target of [{ targetNodePath: 'B' }, { targetNodePaths: ['B'] }, { componentPaths: ['B/cc.ReflectionProbe'] }]) {
            const limited = limitToScope({ before, after, nodes }, file, { ...TEXT_TOOL_SCOPES.reflectionProbes, ...target });
            const patched = patchTextDocument(file, limited.before, limited.after);
            expect(value(patched)).toEqual(value(file.replace('B:\n  ReflectionProbe: {}', 'B:\n  ReflectionProbe: {_probeId: 2, cubemap: baked}')));
            expect(checkTextEdit(limited, { before: file, after: patched }).mismatches).toEqual([]);
        }
        expect(value(limitToScope({ before, after, nodes }, file, { ...TEXT_TOOL_SCOPES.reflectionProbes, componentPaths: [] }).after)).toEqual(value(before));
    });

    test('bake fields are scoped to scene globals and the correct renderer', () => {
        const before = '.:\n  _globals: {bakedWithHighpLightmap: false}\nMesh:\n  MeshRenderer: {bakeSettings: {texture: old}}\n  Script: {bakeSettings: {texture: old}, bakedWithHighpLightmap: false}\n';
        const after = before.replaceAll('old', 'new').replaceAll('false', 'true');
        const limited = limitToScope({ before, after }, before, TEXT_TOOL_SCOPES.lightmap);
        expect(value(limited.after)).toEqual(value(before.replace('old', 'new').replace('false', 'true')));
    });

    test('writes and removes a whole block of an instance child together with its identity', () => {
        const block = 'Inst/Mesh:\n  id: n\n  MeshRenderer:\n    id: c\n    bakeSettings.texture: t\n';
        const other = 'Inst/Other:\n  id: o\n  active: false\n';
        expect(value(limitToScope({ before: 'a: 1\n', after: `a: 1\n${block}${other}` }, 'a: 1\n', TEXT_TOOL_SCOPES.lightmap).after)).toEqual(value(`a: 1\n${block}`));
        expect(value(limitToScope({ before: `a: 1\n${block}${other}`, after: 'a: 1\n' }, '', TEXT_TOOL_SCOPES.lightmap).after)).toEqual(value(`a: 1\n${other}`));
    });

    test('writes probe positions and tetrahedrons that loading computed but the file lacks', () => {
        const data = (coefficient: number) => `.:\n  _globals:\n    lightProbeInfo:\n      data:\n        _probes: [{position: [1, 2, 3], coefficient: ${coefficient}}]\n        _tetrahedrons: [1, 2]\n`;
        const file = '.:\n  name: Main\n';
        const live = limitToScope({ before: `${data(0)}  name: Main\n`, after: `${data(1)}  name: Main\n` }, file, TEXT_TOOL_SCOPES.lightProbes);
        const patched = patchTextDocument(file, live.before, live.after);
        expect(value(patched)).toEqual(value(`${data(1)}  name: Main\n`));
        expect(checkTextEdit(live, { before: file, after: patched }).mismatches).toEqual([]);
        const same = limitToScope({ before: data(1), after: data(1) }, file, TEXT_TOOL_SCOPES.lightProbes);
        expect(value(same.before)).toEqual(value(same.after));
    });
});
