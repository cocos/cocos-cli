import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as decode from '../decode';
import { convertAssets, rewriteAssetUrlReferences } from '../convert';
import { buildAssetIndex } from '../asset-index';
import { loadFormatDefaults } from '../defaults';
import { resolveProjectFormatMode } from '../format-registry';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');

const EMPTY_SCENE_JSON = (name = 'Main') =>
    `${JSON.stringify([
        { __type__: 'cc.SceneAsset', _name: name, scene: { __id__: 1 } },
        { __type__: 'cc.Scene', _name: name, _children: [], autoReleaseAssets: false },
    ], null, 2)}\n`;

const SIMPLE_PREFAB_JSON = (name = 'Enemy', fileId = 'enemyRootFileId123456') =>
    `${JSON.stringify([
        { __type__: 'cc.Prefab', _name: name, data: { __id__: 1 } },
        {
            __type__: 'cc.Node',
            _name: name,
            _children: [],
            _components: [],
            _prefab: { __id__: 2 },
        },
        {
            __type__: 'cc.PrefabInfo',
            root: { __id__: 1 },
            asset: { __id__: 0 },
            fileId,
        },
    ], null, 2)}\n`;

function createTempProject(config?: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), 'cocos-convert-reg-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    if (config !== undefined) {
        mkdirSync(join(dir, 'settings'), { recursive: true });
        writeFileSync(join(dir, 'settings/cocos.config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    }
    return dir;
}

describe('convertAssets migration regressions and safety invariants', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                // Ensure any chmod 444/555 files/dirs in tests can be removed cleanly
                chmodSync(dir, 0o755);
            } catch { /* ignore */ }
            rmSync(dir, { recursive: true, force: true });
        }
    });

    function projectWithScenes(unknown = false) {
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);
        for (const [i, name] of ['Main', 'Other'].entries()) {
            const scene = JSON.parse(EMPTY_SCENE_JSON(name));
            if (i && unknown) {
                scene[1]._components = [{ __id__: 2 }];
                scene.push({ __type__: 'abCDefghIJKlmnopQrStuvw', node: { __id__: 1 } });
            }
            const path = join(projectPath, 'assets', name + '.scene');
            writeFileSync(path, JSON.stringify(scene));
            writeFileSync(path + '.meta', JSON.stringify({ uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54' + i, importer: 'scene' }));
        }
        return { projectPath, enginePath: ENGINE_PATH };
    }

    function exportWithAlias() {
        const target = projectWithScenes();
        const image = join(target.projectPath, 'assets/hero.png');
        const uuid = '11111111-1111-4111-8111-111111111111';
        const frame = uuid + '@spriteFrame';
        writeFileSync(image, 'image');
        writeFileSync(image + '.meta', JSON.stringify({
            importer: 'image', uuid, userData: {},
            subMetas: { spriteFrame: { id: 'spriteFrame', name: 'spriteFrame', importer: 'sprite-frame', uuid: frame } },
        }));
        const scene = JSON.parse(EMPTY_SCENE_JSON());
        scene[1]._components = [{ __id__: 2 }];
        scene.push({ __type__: 'cc.Sprite', node: { __id__: 1 }, _spriteFrame: { __uuid__: frame } });
        writeFileSync(join(target.projectPath, 'assets/Main.scene'), JSON.stringify(scene));
        const out = join(target.projectPath, 'out/scenes');
        return { target, out, meta: image + '.meta', first: join(out, 'Main.tscene') };
    }

    test.each([false, true])('--out restores earlier output and leaves aliases untouched on a later write failure (overwrite %s)', overwrite => {
        const { target, out, meta, first } = exportWithAlias();
        const before = readFileSync(meta);
        const oldBytes = Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a]);
        const blocked = join(out, 'Other.tscene');
        mkdirSync(blocked, { recursive: true });
        if (overwrite) writeFileSync(first, oldBytes);

        const result = convertAssets(target, { target: 'assets', out });
        expect(result).toMatchObject({ status: 'error', committed: false, message: expect.stringMatching(/^Export failed:/) });
        expect(result).not.toHaveProperty('writtenFiles');
        if (overwrite) expect(readFileSync(first)).toEqual(oldBytes);
        else expect(existsSync(first)).toBe(false);
        expect(readFileSync(meta)).toEqual(before);
        expect(existsSync(blocked)).toBe(true);
    });

    test('--out rolls back a partially applied alias and removes only newly created output directories', () => {
        const { target, out, meta } = exportWithAlias();
        const before = readFileSync(meta);
        const fs = require('node:fs');
        const write = fs.writeFileSync;
        const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
            write(file, data, options);
            if (typeof file === 'number' && String(data).includes('"alias"')) throw new Error('alias write failed');
        });
        try {
            const result = convertAssets(target, { target: 'assets', out });
            expect(result).toMatchObject({ status: 'error', committed: false, message: 'Export failed: alias write failed' });
            expect(result).not.toHaveProperty('writtenFiles');
            expect(readFileSync(meta)).toEqual(before);
            expect(existsSync(join(target.projectPath, 'out'))).toBe(false);
        } finally {
            spy.mockRestore();
        }
    });

    test.each(['delete', 'ineffective delete', 'restore'])('--out reports only the output left by a failed rollback %s', failure => {
        const { target, out, meta, first } = exportWithAlias();
        const before = readFileSync(meta);
        mkdirSync(join(out, 'Other.tscene'), { recursive: true });
        const fs = require('node:fs');
        const remove = fs.rmSync;
        const write = fs.writeFileSync;
        if (failure === 'restore') writeFileSync(first, 'original');
        const spy = failure !== 'restore'
            ? jest.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
                if (file === first && failure === 'ineffective delete') return;
                if (file === first) throw new Error('cannot delete');
                return remove(file, options);
            })
            : jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
                if (file === first && Buffer.isBuffer(data)) throw new Error('cannot restore');
                return write(file, data, options);
            });
        try {
            expect(convertAssets(target, { target: 'assets', out })).toMatchObject({
                status: 'error', committed: false, message: expect.stringContaining('incomplete rollback'),
                writtenFiles: [first],
            });
            expect(readFileSync(first, 'utf8')).toContain('asset://hero');
            expect(readFileSync(meta)).toEqual(before);
        } finally {
            spy.mockRestore();
        }
    });

    test('strict migration and export leave mixed incomplete projects byte-identical and unlocked', () => {
        const target = projectWithScenes(true);
        const { projectPath } = target;
        const bytes = () => ['assets/Main.scene', 'assets/Other.scene', 'assets/Main.scene.meta', 'assets/Other.scene.meta',
            'settings/cocos.config.json'].map(path => readFileSync(join(projectPath, path)));
        const before = bytes();
        const args = { inPlace: true, requireComplete: true, quantize: true };
        const dry = convertAssets(target, { ...args, dryRun: true });
        expect(existsSync(join(projectPath, 'temp'))).toBe(false);
        const strict = convertAssets(target, args);
        expect(strict).toMatchObject({ status: 'incomplete', committed: false, migration: { dryRun: false }, diagnostics: dry.diagnostics });
        expect(strict.quantize).toEqual(dry.quantize);
        expect(strict.files.map(f => f.status).sort()).toEqual(['incomplete', 'ok']);
        expect(strict.files.map(f => f.from).sort()).toEqual(['assets/Main.scene', 'assets/Other.scene']);
        const out = join(projectPath, 'out');
        expect(convertAssets(target, { target: 'assets', out, requireComplete: true })).toMatchObject({ status: 'incomplete', committed: false });
        for (const path of ['temp', 'out', 'assets/Main.tscene', 'assets/Other.tscene']) expect(existsSync(join(projectPath, path))).toBe(false);
        expect(bytes()).toEqual(before);
        expect(convertAssets(target, { inPlace: true })).toMatchObject({ status: 'incomplete', committed: true });
    });

    test.each([true, false])('preflights every retained header before writing (with sources %s)', mixed => {
        const projectPath = mixed ? projectWithScenes().projectPath : createTempProject();
        if (!mixed) tempDirs.push(projectPath);
        const config = join(projectPath, 'settings/cocos.config.json');
        const before = existsSync(config) && readFileSync(config);
        const invalid = ['format: tscene\nx: [', '- item', 'x: 1', 'format: tprefab', 'format: tscene\nversion: 2', 'format: tscene'];
        const paths = invalid.map((_, i) => 'assets/' + i + '.tscene');
        invalid.forEach((text, i) => writeFileSync(join(projectPath, paths[i]), text));
        writeFileSync(join(projectPath, 'assets/valid.tscene'), '\uFEFFformat: tscene\nNode:\n  Unresolved: {}\n');
        const run = (dryRun: boolean) => convertAssets({ projectPath, enginePath: ENGINE_PATH }, { inPlace: true, requireComplete: true, dryRun });
        const fs = require('node:fs');
        const read = fs.readFileSync;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
            if (String(file).replace(/\\/g, '/').endsWith(paths[5])) throw new Error('permission denied');
            return read(file, ...rest);
        });
        try {
            const dry = run(true);
            expect(dry).toMatchObject({ committed: false, status: 'error' });
            expect(run(false)).toEqual(dry);
            expect(dry.diagnostics.map(d => d.file).sort()).toEqual(paths);
            expect(dry.files.map(f => f.from).sort()).toEqual(paths);
            expect(existsSync(join(projectPath, 'temp'))).toBe(false);
            expect(existsSync(config) && readFileSync(config)).toEqual(before);
        } finally {
            spy.mockRestore();
        }
        paths.forEach(path => rmSync(join(projectPath, path)));
        expect(run(false)).toMatchObject({ committed: true, status: 'ok' });
    });

    test.each(['rollback', 'cleanup', 'config-only'])('reports only surviving recovery paths after %s failure', failure => {
        const target = projectWithScenes();
        const fs = require('node:fs');
        const rename = fs.renameSync;
        const remove = fs.rmSync;
        if (failure === 'config-only') {
            remove(join(target.projectPath, 'assets'), { recursive: true });
            mkdirSync(join(target.projectPath, 'assets'));
        }
        const move = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (failure === 'rollback' && (/Other\.scene$/.test(String(from)) || String(from).includes('convert-backup'))) throw new Error('rename');
            return rename(from, to);
        });
        const cleanup = jest.spyOn(fs, 'rmSync').mockImplementation((path, opts) => {
            if (failure !== 'rollback' && /convert-(backup|journal)/.test(String(path))) throw new Error('cleanup');
            return remove(path, opts);
        });
        try {
            const result = convertAssets(target, { inPlace: true });
            expect(result.committed).toBe(failure !== 'rollback');
            expect(result.status).toBe(failure === 'rollback' ? 'error' : 'ok');
            expect(existsSync(result.journalPath!)).toBe(true);
            if (failure === 'config-only') expect(result.backupDir).toBeUndefined();
            else expect(existsSync(result.backupDir!)).toBe(true);
        } finally {
            move.mockRestore();
            cleanup.mockRestore();
        }
    });

    test.each(['scene', 'prefab'])('--out checks %s semantics before writing the destination', kind => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        const target = join(projectPath, 'assets', 'Main.' + kind);
        const out = join(projectPath, 'Main.t' + kind);
        writeFileSync(target, kind === 'scene' ? EMPTY_SCENE_JSON() : SIMPLE_PREFAB_JSON('Main'));
        const original = decode.tsceneToSceneJson;
        const decoder = jest.spyOn(decode, 'tsceneToSceneJson').mockImplementation((text, options) => {
            const result = original(text, options);
            if (result.ok) result.objects[1]._name = 'Corrupted';
            return result;
        });
        try {
            const result = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { target, out });
            expect(result.status).toBe('error');
            expect(result.files[0].message).toMatch(/differs semantically.*_name/);
            expect(existsSync(out)).toBe(false);
        } finally {
            decoder.mockRestore();
        }
    });

    test('rewriteAssetUrlReferences matches exact JSON/YAML tokens without corrupting prefix siblings or quoted spaces', () => {
        const renames: [string, string][] = [['db://assets/Main.scene', 'db://assets/Main.tscene']];

        const jsonInput = [
            '{',
            '  "db://assets/Main.scene": "keep-key",',
            '  "startScene": "db://assets/Main.scene",',
            '  "escaped": "db:\\/\\/assets\\/Main.scene",',
            '  "sub": "db://assets/Main.scene@sub1",',
            '  "prefixDir": "db://assets/Main.scene-extras/Bonus.tscene",',
            '  "spaceName": "db://assets/Main.scene bonus.png",',
            '  "cover": "db://assets/Main.scene-cover.png"',
            '}',
        ].join('\n');

        const jsonOut = rewriteAssetUrlReferences(jsonInput, '.json', renames);
        const parsed = JSON.parse(jsonOut);
        expect(parsed['db://assets/Main.scene']).toBe('keep-key');
        expect(parsed.startScene).toBe('db://assets/Main.tscene');
        expect(parsed.escaped).toBe('db://assets/Main.tscene');
        expect(parsed.sub).toBe('db://assets/Main.tscene@sub1');
        expect(parsed.prefixDir).toBe('db://assets/Main.scene-extras/Bonus.tscene');
        expect(parsed.spaceName).toBe('db://assets/Main.scene bonus.png');
        expect(parsed.cover).toBe('db://assets/Main.scene-cover.png');

        const yamlInput = [
            'format: tscene',
            'Canvas/Main.scene:',
            '  unquoted: db://assets/Main.scene # keep comment',
            '  sub: db://assets/Main.scene@sub1',
            '  quotedSpace: "db://assets/Main.scene bonus.png"',
            '  singleQuoted: \'db://assets/Main.scene\'',
            '  prefixSibling: db://assets/Main.scene-extras/Bonus.tscene',
            '  unquotedSpace: db://assets/Main.scene bonus.png',
            '  flow: {ref: db://assets/Main.scene, other: "db://assets/Main.scene,copy.png"}',
            '  list:',
            '    - db://assets/Main.scene',
            '    - "db://assets/Main.scene bonus.png"',
        ].join('\n');

        const yamlOut = rewriteAssetUrlReferences(yamlInput, '.tscene', renames);
        expect(yamlOut).toContain('Canvas/Main.scene:');
        expect(yamlOut).toContain('  unquoted: db://assets/Main.tscene # keep comment');
        expect(yamlOut).toContain('  sub: db://assets/Main.tscene@sub1');
        expect(yamlOut).toContain('  quotedSpace: "db://assets/Main.scene bonus.png"');
        expect(yamlOut).toContain('  singleQuoted: \'db://assets/Main.tscene\'');
        expect(yamlOut).toContain('  prefixSibling: db://assets/Main.scene-extras/Bonus.tscene');
        expect(yamlOut).toContain('  unquotedSpace: db://assets/Main.scene bonus.png');
        expect(yamlOut).toContain('  flow: {ref: db://assets/Main.tscene, other: "db://assets/Main.scene,copy.png"}');
        expect(yamlOut).toContain('    - db://assets/Main.tscene');
        expect(yamlOut).toContain('    - "db://assets/Main.scene bonus.png"');
    });

    test('whole-project conversion does not corrupt prefix-matching sibling paths in build-config.json', () => {
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);

        writeFileSync(join(projectPath, 'assets/Main.scene'), EMPTY_SCENE_JSON('Main'), 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Main.scene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54b', userData: {} }),
            'utf8',
        );
        mkdirSync(join(projectPath, 'assets/Main.scene-extras'), { recursive: true });
        writeFileSync(join(projectPath, 'assets/Main.scene-extras/Bonus.tscene'), 'format: tscene\n\n.:\n  name: Bonus\n', 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Main.scene-extras/Bonus.tscene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '11112222-0000-4000-8111-112233445566', userData: {} }),
            'utf8',
        );
        writeFileSync(
            join(projectPath, 'build-config.json'),
            JSON.stringify({
                startScene: 'db://assets/Main.scene',
                scenes: [
                    { url: 'db://assets/Main.scene' },
                    { url: 'db://assets/Main.scene-extras/Bonus.tscene' },
                ],
            }, null, 2),
            'utf8',
        );

        const res = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
        expect(res.status).toBe('ok');

        const buildCfg = JSON.parse(readFileSync(join(projectPath, 'build-config.json'), 'utf8'));
        expect(buildCfg.startScene).toBe('db://assets/Main.tscene');
        expect(buildCfg.scenes.map((s: { url: string }) => s.url)).toEqual([
            'db://assets/Main.tscene',
            'db://assets/Main.scene-extras/Bonus.tscene',
        ]);
        expect(existsSync(join(projectPath, 'assets/Main.scene-extras/Bonus.tscene'))).toBe(true);
    });

    test.each(['3d', 'quality', 'default'])('migrates a scene copied from the engine\'s %s template, which saves ambient values the engine does not load', (template) => {
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);
        const source = join(ENGINE_PATH, 'editor/assets/default_file_content/scene', `${template}.scene`);
        copyFileSync(source, join(projectPath, 'assets/Level.scene'));
        writeFileSync(
            join(projectPath, 'assets/Level.scene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '5a5a5a5a-1111-4111-8111-111111111111', userData: {} }),
            'utf8',
        );
        // The template writes `_skyColorHDR` / `_groundAlbedoHDR` under their current names only. The engine reads
        // these fields by their former names (`_skyColor`, `_groundAlbedo`), so loading the scene leaves the defaults.
        const ambient = JSON.parse(readFileSync(source, 'utf8')).find((object: any) => object.__type__ === 'cc.AmbientInfo');
        expect(ambient._skyColorHDR).toMatchObject({ x: 0.365754, y: 0.568107 });
        expect('_skyColor' in ambient || '_groundAlbedo' in ambient).toBe(false);

        const toText = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
        expect(toText.status).toBe('ok');
        const text = readFileSync(join(projectPath, 'assets/Level.tscene'), 'utf8');
        // Engines that declare @sceneProperty pair the two stored colors under one public field.
        if (loadFormatDefaults().classes.get('cc.AmbientInfo')?.byName.get('_skyColorLDR')?.projection === 'ldr') {
            expect(text).toContain('skyColor:');
            expect(text).toContain('ldr: [0.452588, 0.607642, 0.755699, 0]');
        } else {
            expect(text).toContain('_skyColorLDR: [0.452588, 0.607642, 0.755699, 0]');
        }
        expect(text).not.toContain('_skyColorHDR');
        expect(text).not.toContain('_groundAlbedoHDR');

        // Back in JSON the scene holds what the engine loaded from the template: the defaults, under both names.
        const toJson = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'json', inPlace: true });
        expect(toJson.status).toBe('ok');
        const loaded = JSON.parse(readFileSync(join(projectPath, 'assets/Level.scene'), 'utf8')).find((object: any) => object.__type__ === 'cc.AmbientInfo');
        expect(loaded._skyColorHDR).toEqual({ __type__: 'cc.Vec4', x: 0.2, y: 0.5, z: 0.8, w: 1 });
        expect(loaded._skyColor).toEqual(loaded._skyColorHDR);
        expect(loaded._groundAlbedoHDR).toEqual({ __type__: 'cc.Vec4', x: 0.2, y: 0.2, z: 0.2, w: 1 });
        expect(loaded._skyColorLDR).toEqual(ambient._skyColorLDR);
    });

    test('mid-loop write failure rolls back already-written settings/cocos.config.json cleanly', () => {
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);

        const sceneBefore = EMPTY_SCENE_JSON('Main');
        const metaBefore = JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54b', userData: {} });
        const configBefore = readFileSync(join(projectPath, 'settings/cocos.config.json'), 'utf8');
        const buildBefore = `${JSON.stringify({ startScene: 'db://assets/Main.scene' }, null, 2)}\n`;

        writeFileSync(join(projectPath, 'assets/Main.scene'), sceneBefore, 'utf8');
        writeFileSync(join(projectPath, 'assets/Main.scene.meta'), metaBefore, 'utf8');
        writeFileSync(join(projectPath, 'build-config.json'), buildBefore, 'utf8');
        chmodSync(join(projectPath, 'build-config.json'), 0o444);

        try {
            const res = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
            expect(res.status).toBe('error');
            expect(res.message).toContain('Nothing was changed');
        } finally {
            chmodSync(join(projectPath, 'build-config.json'), 0o644);
        }

        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(false);
        expect(readFileSync(join(projectPath, 'assets/Main.scene'), 'utf8')).toBe(sceneBefore);
        expect(readFileSync(join(projectPath, 'assets/Main.scene.meta'), 'utf8')).toBe(metaBefore);
        expect(readFileSync(join(projectPath, 'settings/cocos.config.json'), 'utf8')).toBe(configBefore);
        expect(readFileSync(join(projectPath, 'build-config.json'), 'utf8')).toBe(buildBefore);
        expect(resolveProjectFormatMode(projectPath)).toBe('json');
    });

    test('bidirectional whole-project conversion switches sceneFormat both ways, reconciles zero-source projects, and preserves mode on partial conversion', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);

        // Empty unconfigured project with no cocos.config.json: whole-project --to text creates canonical config
        const emptyToText = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
        expect(emptyToText.status).toBe('ok');
        expect(emptyToText.migration?.scope).toBe('project');
        expect(resolveProjectFormatMode(projectPath)).toBe('text');
        expect(JSON.parse(readFileSync(join(projectPath, 'settings/cocos.config.json'), 'utf8')).sceneFormat).toBe('text');

        // Add v2 project.json with explicit sceneFormat and a scene
        mkdirSync(join(projectPath, 'settings/v2/packages'), { recursive: true });
        writeFileSync(
            join(projectPath, 'settings/v2/packages/project.json'),
            JSON.stringify({ project: { sceneFormat: 'text' } }, null, 2),
            'utf8',
        );
        writeFileSync(join(projectPath, 'assets/Main.tscene'), 'format: tscene\n\n.:\n  name: Main\n', 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Main.tscene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54b', userData: {} }),
            'utf8',
        );
        writeFileSync(join(projectPath, 'assets/Sub.tscene'), 'format: tscene\n\n.:\n  name: Sub\n', 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Sub.tscene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54c', userData: {} }),
            'utf8',
        );

        // Partial conversion to JSON MUST preserve text project mode
        const partial = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { target: 'assets/Sub.tscene', to: 'json', inPlace: true });
        expect(partial.status).toBe('ok');
        expect(partial.migration?.scope).toBe('partial');
        expect(resolveProjectFormatMode(projectPath)).toBe('text');

        // Whole-project conversion to JSON switches BOTH configs back to json
        const backToJson = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'json', inPlace: true });
        expect(backToJson.status).toBe('ok');
        expect(backToJson.migration?.scope).toBe('project');
        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(false);
        expect(resolveProjectFormatMode(projectPath)).toBe('json');
        expect(JSON.parse(readFileSync(join(projectPath, 'settings/cocos.config.json'), 'utf8')).sceneFormat).toBe('json');
        expect(JSON.parse(readFileSync(join(projectPath, 'settings/v2/packages/project.json'), 'utf8')).project.sceneFormat).toBe('json');
    });

    test('reverse migration (--to json --in-place) rewrites db:// .tprefab refs in the same batch while preserving UUIDs', () => {
        const projectPath = createTempProject({ sceneFormat: 'text' });
        tempDirs.push(projectPath);

        const prefabUuid = 'aaaa1111-2222-4333-8444-555566667777';
        const sceneUuid = 'bbbb1111-2222-4333-8444-555566667777';
        writeFileSync(join(projectPath, 'assets/Enemy.tprefab'), 'format: tprefab\n\n.:\n  name: Enemy\n', 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Enemy.tprefab.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'prefab', uuid: prefabUuid, userData: {} }),
            'utf8',
        );
        writeFileSync(
            join(projectPath, 'assets/Level.tscene'),
            'format: tscene\n\n.:\n  name: Level\n\nEnemyInst:\n  instance: db://assets/Enemy.tprefab\n',
            'utf8',
        );
        writeFileSync(
            join(projectPath, 'assets/Level.tscene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: sceneUuid, userData: {} }),
            'utf8',
        );

        const res = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'json', inPlace: true });
        expect(res.status).toBe('ok');
        expect(existsSync(join(projectPath, 'assets/Enemy.prefab'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Level.scene'))).toBe(true);

        const sceneJson = JSON.parse(readFileSync(join(projectPath, 'assets/Level.scene'), 'utf8')) as Record<string, any>[];
        const prefabInfo = sceneJson.find(obj => obj.__type__ === 'cc.PrefabInfo' && obj.asset);
        expect(prefabInfo?.asset?.__uuid__).toBe(prefabUuid);
        expect(prefabInfo?.asset?.__path__).toBe('db://assets/Enemy.prefab');
    });

    test('preflight rejects malformed config, target outside assets/, unsupported explicit file, copied UUID, mutually exclusive options, and export collisions', () => {
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);

        writeFileSync(join(projectPath, 'assets/Main.scene'), EMPTY_SCENE_JSON('Main'), 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Main.scene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54b', userData: {} }),
            'utf8',
        );
        writeFileSync(join(projectPath, 'assets/notes.txt'), 'hello', 'utf8');

        // Mutually exclusive --out and --in-place
        const mutex = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { target: 'assets/Main.scene', out: 'tmp', inPlace: true });
        expect(mutex.status).toBe('error');
        expect(mutex.message).toContain('mutually exclusive');

        // Target outside assets/
        const outside = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { target: 'settings/cocos.config.json', inPlace: true });
        expect(outside.status).toBe('error');
        expect(outside.message).toContain('inside assets/');

        // Unsupported explicit file
        const unsupported = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { target: 'assets/notes.txt', inPlace: true });
        expect(unsupported.status).toBe('error');
        expect(unsupported.message).toContain('Not a scene or prefab');

        // Export destination aliasing input source
        const aliasOut = convertAssets(
            { projectPath, enginePath: ENGINE_PATH },
            { target: 'assets/Main.scene', out: join(projectPath, 'assets/Main.scene'), to: 'text' },
        );
        expect(aliasOut.status).toBe('error');
        expect(aliasOut.message).toContain('aliases an input source');

        // Duplicate export destinations (.scene + .fire)
        writeFileSync(join(projectPath, 'assets/Main.fire'), EMPTY_SCENE_JSON('Main'), 'utf8');
        const dupOut = convertAssets(
            { projectPath, enginePath: ENGINE_PATH },
            { target: 'assets', out: join(projectPath, 'exported'), to: 'text' },
        );
        expect(dupOut.status).toBe('error');
        expect(dupOut.message).toContain('same output destination');
        rmSync(join(projectPath, 'assets/Main.fire'));

        // Malformed cocos.config.json fails preflight before mutating scenes
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), '{ invalid json', 'utf8');
        const badCfg = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
        expect(badCfg.status).toBe('error');
        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(false);
    });

    test('mixed-format whole-project migration preserves prefab fileIds when pre-existing .tscene exists', () => {
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);

        const customFileId = 'customStableId_999888';
        writeFileSync(join(projectPath, 'assets/Enemy.prefab'), SIMPLE_PREFAB_JSON('Enemy', customFileId), 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Enemy.prefab.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'prefab', uuid: 'cccc1111-2222-4333-8444-555566667777', userData: {} }),
            'utf8',
        );
        writeFileSync(join(projectPath, 'assets/Existing.tscene'), 'format: tscene\n\n.:\n  name: Existing\n', 'utf8');
        writeFileSync(
            join(projectPath, 'assets/Existing.tscene.meta'),
            JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: 'dddd1111-2222-4333-8444-555566667777', userData: {} }),
            'utf8',
        );

        const res = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
        expect(res.status).toBe('ok');
        expect(res.migration?.scope).toBe('project');
        expect(res.migration?.rekeyed).toBe(false);
    });

    test('stale lock reclamation, same-PID lock protection, and unresolved journal guard', () => {
        const projectPath = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(projectPath);
        mkdirSync(join(projectPath, 'temp'), { recursive: true });

        // Same-PID active lock is rejected and NOT unlinked
        const lockFile = join(projectPath, 'temp/tscene-convert.lock');
        writeFileSync(lockFile, `${process.pid}:test-token`, 'utf8');
        const blockedBySelf = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
        expect(blockedBySelf.status).toBe('error');
        expect(blockedBySelf.message).toContain('already running');
        expect(existsSync(lockFile)).toBe(true);
        rmSync(lockFile);

        // Stale dead-PID lock is reclaimed cleanly
        writeFileSync(lockFile, '99999999:dead-token', 'utf8');
        const reclaimed = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'text', inPlace: true });
        expect(reclaimed.status).toBe('ok');
        expect(existsSync(lockFile)).toBe(false);

        // Unresolved journal blocks new in-place conversion
        const journal = join(projectPath, 'temp/tscene-convert-journal-999-1.json');
        writeFileSync(journal, JSON.stringify({ version: 1, status: 'pending' }), 'utf8');
        const blockedByJournal = convertAssets({ projectPath, enginePath: ENGINE_PATH }, { to: 'json', inPlace: true });
        expect(blockedByJournal).toMatchObject({ status: 'error', committed: false, journalPath: journal });
        expect(blockedByJournal.message).toContain('Unresolved conversion journal');
    });

    test('AssetIndex.lookupPath falls back to a unique named sub-asset by default importer', () => {
        const projectPath = createTempProject({ sceneFormat: 'text' });
        tempDirs.push(projectPath);
        writeFileSync(join(projectPath, 'assets/hero.png'), 'png', 'utf8');
        writeFileSync(
            join(projectPath, 'assets/hero.png.meta'),
            JSON.stringify({
                ver: '1.0.0',
                importer: 'image',
                uuid: '11111111-1111-4111-8111-111111111111',
                subMetas: {
                    abcde: {
                        id: 'abcde',
                        name: 'hero_icon',
                        importer: 'sprite-frame',
                        uuid: '11111111-1111-4111-8111-111111111111@abcde',
                    },
                },
            }, null, 2),
            'utf8',
        );

        const index = buildAssetIndex({ projectPath, enginePath: ENGINE_PATH, useCache: false });
        const resolved = index.lookupPath('db://assets/hero.png@spriteFrame');
        expect(resolved.status).toBe('found');
        if (resolved.status === 'found') {
            expect(resolved.entry.uuid).toBe('11111111-1111-4111-8111-111111111111@abcde');
        }
    });
});
