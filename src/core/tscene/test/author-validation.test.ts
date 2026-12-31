import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadFormatDefaults } from '../defaults';
import { validate } from '../validation';

const enginePath = resolve(__dirname, '../../../../packages/engine');

const p = (() => {
    let projectPath: string;
    beforeEach(() => {
        projectPath = mkdtempSync(join(tmpdir(), 'cli-author-validation-'));
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
    });
    afterEach(() => rmSync(projectPath, { recursive: true, force: true }));
    return {
        write(path: string, data: unknown) {
            const file = join(projectPath, path);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
            return file;
        },
        get projectPath() { return projectPath; },
        get options() { return { projectPath, enginePath }; },
    };
})();

function check(text: string, format = 'tscene', fix = false) {
    const file = p.write('assets/Test.' + format, text);
    const result = validate({ ...p.options, files: [file], fix });
    if (result.status === 'error') throw new Error(result.message);
    return result.files[0];
}

function addScript(name: string, uuid: string, body: string, imports = 'Component') {
    p.write(`assets/${name}.ts`, `import { ${imports}, _decorator } from 'cc';
const { ccclass, property, requireComponent } = _decorator;
${body}`);
    p.write(`assets/${name}.ts.meta`, { uuid, importer: 'typescript' });
}

test.each(['tscene', 'tprefab'])('unknown inline keys in %s point to the key even without suggestions', format => {
    const report = check(`format: ${format}
.: {name: Test}
Btn:
  Button:
    clickEvents:
      - handlr: go
        unrelated: 1
`, format);
    expect(report.diagnostics.filter(d => d.code === 'FIELD_UNKNOWN')).toMatchObject([
        { severity: 'error', line: 6, column: 9, candidates: ['handler'], pointer: '/Btn/Button/clickEvents/0/handlr' },
        { severity: 'error', line: 7, column: 9, pointer: '/Btn/Button/clickEvents/0/unrelated' },
    ]);
    expect(report.diagnostics[1].candidates).toBeUndefined();
});

test('unknown component fields are errors in text scenes', () => {
    const report = check(`format: tscene
.: {name: Test}
Light:
  DirectionalLight: {illuminence: 100}
Mesh:
  MeshRenderer: {recieveShadow: true}
`);
    expect(report.diagnostics.filter(d => d.code === 'FIELD_UNKNOWN')).toMatchObject([
        { severity: 'error', line: 4, column: 22 },
        { severity: 'error', line: 6, column: 18 },
    ]);
});

test('legacy JSON keeps warnings for unrelated keys and transpositions', () => {
    const report = check(JSON.stringify([
        { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
        { __type__: 'cc.Scene', unrelated: 1, _naem: 'Scene' },
    ]), 'scene');
    expect(report.diagnostics.filter(d => d.code === 'FIELD_UNKNOWN').map(d => d.severity)).toEqual(['warning', 'warning']);
});

test('declared user script fields remain valid', () => {
    p.write('assets/Mover.ts', `import { Component, _decorator } from 'cc';
const { ccclass, property } = _decorator;
@ccclass('Mover') export class Mover extends Component { @property speed = 1; }`);
    p.write('assets/Mover.ts.meta', { uuid: '22222222-2222-4222-8222-bbbbbbbbbbbb', importer: 'typescript' });
    const report = check('format: tscene\n.: {name: Test}\nMoving:\n  Mover: {speed: 3}\n');
    expect(report.status).toBe('valid');
    expect(report.diagnostics.filter(d => d.code === 'FIELD_UNKNOWN')).toEqual([]);
});

test('generated mesh defaults do not reduce authored scene coverage', () => {
    const report = check('format: tscene\n.: {name: Test}\nCam:\n  Camera: {}\nMesh:\n  MeshRenderer: {}\n');
    expect(report.diagnostics.filter(d => d.code === 'METADATA_INSUFFICIENT')).toEqual([]);
    expect(report.coverage.unchecked).toEqual([]);
    expect(report.status).toBe('valid');
});

function addRequiringScripts() {
    addScript('Base', '22222222-2222-4222-8222-bbbbbbbbbbb1',
        "@ccclass('Base') @requireComponent(Sprite) export class Base extends Component {}", 'Component, Sprite');
    addScript('Child', '22222222-2222-4222-8222-bbbbbbbbbbb2',
        "import { Base } from './Base';\n@ccclass('Child') @requireComponent(Sprite) export class Child extends Base {}", 'Sprite');
}

const missing = (text: string, format = 'tscene') => check(text, format).diagnostics.filter(d => d.code === 'COMPONENT_REQUIREMENT_MISSING');

test.each(['tscene', 'tprefab'])('a dependency declared by a class and its base is named once in %s', format => {
    addRequiringScripts();
    expect(missing(`format: ${format}\n.: {name: Test}\nA:\n  Child: {}\n`, format)).toMatchObject([{
        severity: 'error', line: 4, pointer: '/A/Child',
        message: 'Component Child on node "A" requires sibling component cc.Sprite on the same node.',
    }]);
});

test('two components missing the same dependency receive separate diagnostics', () => {
    addRequiringScripts();
    expect(missing('format: tscene\n.: {name: Test}\nA:\n  Child: {}\n  Base: {}\n')).toMatchObject([
        { pointer: '/A/Child', message: expect.stringContaining('cc.Sprite') },
        { pointer: '/A/Base', message: expect.stringContaining('cc.Sprite') },
    ]);
});

test('a sibling of the required class or of its subclass satisfies the dependency', () => {
    addRequiringScripts();
    addScript('Follower', '22222222-2222-4222-8222-bbbbbbbbbbb3',
        "import { Base } from './Base';\n@ccclass('Follower') @requireComponent(Base) export class Follower extends Component {}");
    expect(missing(`format: tscene
.: {name: Test}
A:
  Sprite: {}
  Child: {}
  Follower: {}
`)).toEqual([]);
    expect(missing('format: tscene\n.: {name: Test}\nA:\n  Follower: {}\n').map(d => d.message)).toEqual([
        'Component Follower on node "A" requires sibling component Base on the same node.',
        'Component Follower on node "A" requires sibling component cc.Sprite on the same node.',
    ]);
});

const material = 'db://assets/Stone.mtl';
const mesh = 'db://internal/primitives.fbx@box.mesh';

function addMaterial() {
    p.write('assets/Stone.mtl', { __type__: 'cc.Material' });
    p.write('assets/Stone.mtl.meta', { importer: 'material', uuid: '33333333-2222-4222-8222-bbbbbbbbbbbb' });
}

test.each(['tscene', 'tprefab'])('only project paths require pinning in %s', format => {
    addMaterial();
    const report = check(`format: ${format}
.: {name: Test}
Mesh:
  MeshRenderer:
    mesh: ${mesh}
    materials: [${material}]
`, format);
    expect(report.diagnostics.filter(d => d.code === 'UUID_UNPINNED')).toMatchObject([
        { severity: 'warning', message: expect.stringContaining('cocos validate --fix'), line: 6 },
    ]);
});

test.each([false, true])('reference-only fixes preserve all other bytes (YAML anchors %s)', anchored => {
    addMaterial();
    const text = `format: tscene
.: {name: Test}
Cam: {Camera: {}}

Mesh:
  position: [0.0, 1, 2]
  MeshRenderer: ${anchored ? '&renderer ' : ''}{mesh: ${mesh}, materials: [${material}]} # keep
${anchored ? 'Second:\n  MeshRenderer: *renderer\n' : ''}`.replace(/\n/g, '\r\n');
    const report = check(text, 'tscene', true);
    const alias = JSON.parse(readFileSync(join(p.projectPath, 'assets/Stone.mtl.meta'), 'utf8')).userData.alias;
    expect(alias).toBeTruthy();
    expect(readFileSync(join(p.projectPath, 'assets/Test.tscene'), 'utf8')).toBe(text.replace(material, 'asset://' + alias));
    expect(report.diagnostics.filter(d => d.code === 'UUID_UNPINNED')).toEqual([]);
});

test('reference-only fixes do not deduplicate unrelated UUID fragments when expanding YAML anchors', () => {
    addMaterial();
    const pinned = mesh + '#12Y9dMgWdJKJGmTiZyQR9H@';
    const text = `format: tscene
.: {name: Test}
Cam: {Camera: {}}
First:
  position: &pos [0.0, 1, 2]
  MeshRenderer: {mesh: ${pinned}, materials: [${material}]}
Second:
  position: *pos
  MeshRenderer: {mesh: ${pinned}}
`;
    check(text, 'tscene', true);
    expect(readFileSync(join(p.projectPath, 'assets/Test.tscene'), 'utf8')).toBe(text.replace(material, 'asset://Stone'));
});

// These spellings exist only on engines that declare @sceneProperty.
const projected = () => loadFormatDefaults().classes.get('cc.DirectionalLight')?.byName.get('_illuminanceLDR')?.projection === 'ldr';

test('paired and aliased render properties report type and asset diagnostics once with public pointers', () => {
    if (!projected()) return;
    const single = check(`format: tscene
.:
  name: Test
  _globals:
    skybox: { envmap: asset://absent_cube }
Cam: { Camera: {} }
Sun:
  DirectionalLight: { illuminance: "high" }
`);
    expect(single.diagnostics).toMatchObject([
        {
            code: 'UUID_MISSING', line: 5, column: 23,
            pointer: '/./_globals/skybox/envmap', field: 'envmap',
        },
        {
            code: 'TYPE_MISMATCH', line: 8, column: 36,
            pointer: '/Sun/DirectionalLight/illuminance', field: 'illuminance',
        },
    ]);
    const split = check(`format: tscene
.: { name: Test }
Cam: { Camera: {} }
Sun:
  DirectionalLight:
    illuminance: { hdr: 65000, ldr: "bad" }
`);
    expect(split.diagnostics).toMatchObject([{
        code: 'TYPE_MISMATCH', line: 6, column: 37,
        pointer: '/Sun/DirectionalLight/illuminance/ldr', field: 'illuminance',
    }]);
    const rejected = check(`format: tscene
.: { name: Test }
Cam: { Camera: { _near: 0.5 } }
Sun: { DirectionalLight: { _illuminanceHDR: 65000 } }
`);
    expect(rejected.diagnostics).toMatchObject([
        { code: 'FIELD_UNKNOWN', pointer: '/Cam/Camera/_near', field: '_near', candidates: ['near'] },
        { code: 'FIELD_UNKNOWN', pointer: '/Sun/DirectionalLight/_illuminanceHDR', field: '_illuminanceHDR', candidates: ['illuminance'] },
    ]);
});

