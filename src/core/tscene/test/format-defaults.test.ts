import { inspectProjectFormatConfig, resolveFreshProjectFormatMode } from '../format-registry';
import { ConfigurationManager } from '../../configuration/script/manager';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { clearBuiltinCaches, loadBuiltinManifestSync, resolveEngineIdentity } from '../../metadata';
import * as runtimeHost from '../../metadata/runtime/host';
import {
    clearFormatDefaultsCache,
    DefaultsTable,
    deriveDefaultsTable,
    deriveFormatDefaults,
    ensureFormatDefaults,
    loadFormatDefaults,
    prepareFormatDefaults,
    setFormatDefaultsForTesting,
    TSCENE_METADATA_NOT_READY,
} from '../defaults';

const CLI_ROOT = resolve(__dirname, '../../../..');
const ENGINE_PATH = resolve(CLI_ROOT, 'packages/engine');

function realManifest() {
    const loaded = loadBuiltinManifestSync(resolveEngineIdentity({ enginePath: ENGINE_PATH }));
    if (!loaded) throw new Error('Run "npm run build:component-manifest" against a compiled engine before this suite');
    return loaded.manifest;
}

describe('FormatDefaults derived from the engine built-in manifest', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        clearFormatDefaultsCache();
        clearBuiltinCaches();
        while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    test('derives value types, declaration order, instance defaults and class flags', () => {
        const table = deriveDefaultsTable(realManifest());
        expect(table.format).toBe(1);
        expect(table.valueTypes).toEqual({
            'cc.Vec2': ['x', 'y'],
            'cc.Vec3': ['x', 'y', 'z'],
            'cc.Vec4': ['x', 'y', 'z', 'w'],
            'cc.Quat': ['x', 'y', 'z', 'w'],
            'cc.Size': ['width', 'height'],
            'cc.Rect': ['x', 'y', 'width', 'height'],
            'cc.Color': ['r', 'g', 'b', 'a'],
        });

        const node = table.classes['cc.Node'];
        expect(node.kind).toBe('node');
        expect(node.fields.map(field => field.name).slice(0, 7)).toEqual([
            '_name', '_objFlags', '__editorExtras__', '_parent', '_children', '_active', '_components',
        ]);
        const nodeField = (name: string) => node.fields.find(field => field.name === name)!;
        expect(nodeField('_lrot')).toEqual({
            name: '_lrot',
            public: 'rotation',
            default: { value: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 } },
            kind: { value: 'cc.Quat' },
        });
        expect(JSON.stringify(nodeField('_lrot').default)).toBe('{"value":{"__type__":"cc.Quat","x":0,"y":0,"z":0,"w":1}}');
        expect(nodeField('_children')).toMatchObject({ public: 'children', default: { value: [] }, kind: { arrayOfObject: 'cc.Node' } });
        expect(nodeField('_layer').kind).toMatchObject({ open: true });

        const transform = table.classes['cc.UITransform'];
        expect(transform.constructible).toBe(true);
        expect(transform.fields.find(field => field.name === '_contentSize')).toEqual({
            name: '_contentSize',
            public: 'contentSize',
            default: { value: { __type__: 'cc.Size', width: 100, height: 100 } },
            kind: { value: 'cc.Size' },
        });

        expect(table.classes['cc.Prefab'].fields.map(field => field.name)).toEqual(
            expect.arrayContaining(['_name', 'data', 'optimizationPolicy', 'persistent']),
        );
        expect(table.classes['cc.RealCurve']).toMatchObject({ custom: true, constructible: true });
        expect(table.classes['cc.RealCurve'].fields.map(field => field.name)).toEqual(['_times', '_values', 'preExtrapolation', 'postExtrapolation']);
        expect(table.classes['cc.Sprite'].custom).toBeUndefined();

        const skeleton = table.classes['sp.Skeleton'];
        expect(skeleton.constructible).toBe(false);
        expect(skeleton.fields.find(field => field.name === '_enabled')!.default).toEqual({ value: true });
        expect(skeleton.fields.find(field => field.name === '_color')!.default).toEqual({
            value: { __type__: 'cc.Color', r: 255, g: 255, b: 255, a: 255 },
        });

        const light = table.classes['cc.PointLight'].fields.find(field => field.name === '_luminanceHDR')!;
        expect(light.alias).toBe('_luminance');
        expect(table.classes['cc.PrefabInfo'].fields.find(field => field.name === 'targetOverrides')!.kind).toEqual({
            arrayOfObject: 'cc.TargetOverrideInfo',
        });
    });

    test('hash is the canonical digest of the derived table', () => {
        const manifest = realManifest();
        const first = deriveFormatDefaults(manifest);
        expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
        expect(deriveFormatDefaults(manifest)).toBe(first);

        const changed = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
        const active = changed.classes['cc.Node'].instance!.fields.find(field => field.name === '_active')!;
        active.default = { kind: 'static', json: 'false' };
        const second = deriveFormatDefaults(changed);
        expect(second.hash).not.toBe(first.hash);
        expect(second.classes.get('cc.Node')!.byName.get('_active')!.default).toEqual({ value: false });
        expect(deriveFormatDefaults(JSON.parse(JSON.stringify(manifest))).hash).toBe(first.hash);
    });

    test('registry: synchronous fallback, async prepare and test injection', async () => {
        const fromDisk = loadFormatDefaults();
        expect(fromDisk.byShort.get('Sprite')).toBe('cc.Sprite');
        expect(loadFormatDefaults()).toBe(fromDisk);

        const fixture: DefaultsTable = {
            format: 1,
            engineVersion: 'fixture',
            valueTypes: { 'cc.Vec2': ['x', 'y'] },
            classes: {
                'cc.Fixture': {
                    cid: 'cc.Fixture',
                    short: 'Fixture',
                    kind: 'component',
                    base: null,
                    constructible: true,
                    fields: [{ name: '_value', public: 'value', default: { value: 1 }, kind: null, alias: '_old' }],
                },
            },
        };
        setFormatDefaultsForTesting(fixture);
        const injected = loadFormatDefaults();
        expect([...injected.classes.keys()]).toEqual(['cc.Fixture']);
        expect(injected.classes.get('cc.Fixture')!.byAlias.get('_old')!.name).toBe('_value');
        expect(ensureFormatDefaults({ enginePath: ENGINE_PATH })).toBe(injected);

        setFormatDefaultsForTesting(undefined);
        expect(loadFormatDefaults().hash).toBe(fromDisk.hash);

        clearFormatDefaultsCache();
        const prepared = await prepareFormatDefaults({ enginePath: ENGINE_PATH });
        expect(prepared.hash).toBe(fromDisk.hash);
        expect(loadFormatDefaults()).toBe(prepared);
    });

    test('a failed preparation stays cached until retryFailed asks for another attempt', async () => {
        const engine = mkdtempSync(join(tmpdir(), 'cocos-defaults-engine-'));
        const cache = mkdtempSync(join(tmpdir(), 'cocos-defaults-cache-'));
        tempDirs.push(engine, cache);
        writeFileSync(join(engine, 'package.json'), JSON.stringify({ version: '9.9.9' }));
        mkdirSync(join(engine, 'bin/.cache/dev-cli'), { recursive: true });
        writeFileSync(join(engine, 'bin/.cache/dev-cli/node-build.json'), JSON.stringify({ artifacts: `retry-${Date.now()}-${Math.random()}` }));
        const { classes, semanticsDigest } = realManifest();
        const cacheDir = process.env.COCOS_CACHE_DIR;
        process.env.COCOS_CACHE_DIR = cache;
        const extract = jest.spyOn(runtimeHost, 'runIsolatedRuntimeExtraction')
            .mockRejectedValueOnce(new Error('worker crashed'))
            .mockResolvedValueOnce({ builtinClasses: classes, userClasses: {}, semanticsDigest, failedModules: [], peakMemoryBytes: 0 });
        try {
            await expect(prepareFormatDefaults({ enginePath: engine })).rejects.toThrow('worker crashed');
            await expect(prepareFormatDefaults({ enginePath: engine })).rejects.toThrow('worker crashed');
            expect(extract).toHaveBeenCalledTimes(1);

            const defaults = await prepareFormatDefaults({ enginePath: engine }, { retryFailed: true });
            expect(extract).toHaveBeenCalledTimes(2);
            expect(extract).toHaveBeenLastCalledWith(expect.anything(), { bypassNegativeCache: true });
            expect(defaults.byShort.get('Sprite')).toBe('cc.Sprite');
            expect(loadFormatDefaults()).toBe(defaults);
        } finally {
            extract.mockRestore();
            if (cacheDir === undefined) delete process.env.COCOS_CACHE_DIR;
            else process.env.COCOS_CACHE_DIR = cacheDir;
        }
    });

    test('reports TSCENE_METADATA_NOT_READY instead of falling back to another table', () => {
        const engine = mkdtempSync(join(tmpdir(), 'cocos-defaults-engine-'));
        tempDirs.push(engine);
        writeFileSync(join(engine, 'package.json'), JSON.stringify({ version: '9.9.9' }));
        mkdirSync(join(engine, 'bin/.cache/dev-cli'), { recursive: true });
        writeFileSync(join(engine, 'bin/.cache/dev-cli/node-build.json'), JSON.stringify({ artifacts: `fixture-${Date.now()}-${Math.random()}` }));

        loadFormatDefaults();
        let thrown: unknown;
        try {
            ensureFormatDefaults({ enginePath: engine });
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toMatchObject({ code: TSCENE_METADATA_NOT_READY });
        expect((thrown as Error).message).toContain('9.9.9');
        expect((thrown as Error).message).toContain('prepareFormatDefaults');

        const missing = join(engine, 'missing');
        expect(() => ensureFormatDefaults({ enginePath: missing })).toThrow(TSCENE_METADATA_NOT_READY);
    });
});

describe('format configuration inspection', () => {
    let root: string;
    const paths = ['settings/cocos.config.json', 'settings/v2/packages/project.json', 'cocos.config.json'];
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'format-config-'));
        mkdirSync(join(root, 'settings/v2/packages'), { recursive: true });
    });
    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    function inspect() {
        const reads = jest.spyOn(require('node:fs'), 'readFileSync');
        const result = inspectProjectFormatConfig(root);
        expect(reads.mock.calls.map(([path]) => path)).toEqual(paths.map(path => join(root, path)));
        reads.mockRestore();
        expect(result.mode).toBe(resolveFreshProjectFormatMode(root));
        return result;
    }

    const text = '\uFEFF{"sceneFormat":"text"}';
    const json = '\uFEFF{"sceneFormat":"json"}';
    test.each([
        [[], 'missing', 'json', null, 'none', []],
        [[text], 'ok', 'text', 'text', paths[0], []],
        [['', json], 'ok', 'json', 'json', paths[1], []],
        [[json, '', text], 'conflict', 'json', 'json', paths[0], ['LEGACY_ROOT_PENDING', 'CONFLICTING_MODE']],
        [['{"sceneFormat":"text","project":{"sceneFormat":"json"}}'], 'conflict', 'text', 'text', paths[0], ['CONFLICTING_MODE']],
        [['{', text], 'corrupt', 'text', 'text', paths[1], ['INVALID_JSON']],
        [['{"sceneFormat":"TEXT"}', '[]'], 'invalid', 'json', null, 'none', ['INVALID_MODE', 'INVALID_ROOT']],
    ] as const)('reads each candidate once for %j', (contents, health, mode, explicitMode, source, codes) => {
        contents.forEach((body, i) => body && writeFileSync(join(root, paths[i]), body));
        const result = inspect();
        expect(result).toMatchObject({ health, mode, explicitMode, source });
        expect(result.diagnostics.map(d => d.code)).toEqual(codes);
    });

    test('reports failed reads and sees equal-stamp changes without polluting the cache', () => {
        const file = join(root, paths[0]);
        mkdirSync(file);
        expect(inspect()).toMatchObject({ health: 'corrupt', diagnostics: [{ code: 'READ_FAILED' }] });
        rmSync(file, { recursive: true });
        writeFileSync(file, json);
        const fs = require('node:fs');
        const stamp = fs.statSync(file);
        const stat = fs.statSync;
        jest.spyOn(fs, 'statSync').mockImplementation((path, ...args) => path === file ? stamp : stat(path, ...args));
        expect(inspect().mode).toBe('json');
        writeFileSync(file, text);
        expect(inspect().mode).toBe('text');
    });

    test('distinguishes pending legacy migration from the live mode', async () => {
        writeFileSync(join(root, paths[2]), text.slice(1));
        expect(inspect()).toMatchObject({ health: 'ok', mode: 'json', explicitMode: 'text', source: paths[2],
            diagnostics: [{ code: 'LEGACY_ROOT_PENDING' }] });
        await new ConfigurationManager().initialize(root);
        expect(inspect()).toMatchObject({ mode: 'text', source: paths[0], health: 'ok' });
    });
});
