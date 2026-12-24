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

    test('writes and removes a whole block of an instance child together with its identity', () => {
        const block = 'Inst/Mesh:\n  id: n\n  MeshRenderer:\n    id: c\n    bakeSettings.texture: t\n';
        const other = 'Inst/Other:\n  id: o\n  active: false\n';
        expect(value(limitToScope({ before: 'a: 1\n', after: `a: 1\n${block}${other}` }, 'a: 1\n', TEXT_TOOL_SCOPES.lightmap).after)).toEqual(value(`a: 1\n${block}`));
        expect(value(limitToScope({ before: `a: 1\n${block}${other}`, after: 'a: 1\n' }, '', TEXT_TOOL_SCOPES.lightmap).after)).toEqual(value(`a: 1\n${other}`));
    });

    test('writes tetrahedrons that loading computed but the file lacks', () => {
        const data = (coefficient: number) => `.:\n  _globals:\n    lightProbeInfo:\n      data:\n        _probes: [${coefficient}]\n        _tetrahedrons: [1, 2]\n`;
        const file = '.:\n  name: Main\n';
        const live = limitToScope({ before: `${data(0)}  name: Main\n`, after: `${data(1)}  name: Main\n` }, file, TEXT_TOOL_SCOPES.lightProbes);
        expect(value(patchTextDocument(file, live.before, live.after))).toEqual(value(`${data(1)}  name: Main\n`));
        const same = limitToScope({ before: data(1), after: data(1) }, file, TEXT_TOOL_SCOPES.lightProbes);
        expect(value(same.before)).toEqual(value(same.after));
    });
});
