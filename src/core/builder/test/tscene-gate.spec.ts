import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');
const mockQueryAssets = jest.fn();
const mockQueryAsset = jest.fn();
const mockQueryAssetInfos = jest.fn();
const mockFlushCompilation = jest.fn();
const mockReimportAsset = jest.fn();
const mockReconcileStaleTsceneAssets = jest.fn();
const mockResolveLiveProjectPaths = jest.fn();
const mockSetLiveRuntimeMetadataOverlay = jest.fn();

jest.mock('../../assets/manager/asset', () => ({
    __esModule: true,
    default: {
        queryAssets: (...args: unknown[]) => mockQueryAssets(...args),
        queryAsset: (...args: unknown[]) => mockQueryAsset(...args),
        queryAssetInfos: (...args: unknown[]) => mockQueryAssetInfos(...args),
        reimportAsset: (...args: unknown[]) => mockReimportAsset(...args),
    },
}));

jest.mock('../../assets/manager/asset-db', () => ({
    reconcileStaleTsceneAssets: (...args: unknown[]) => mockReconcileStaleTsceneAssets(...args),
}));

jest.mock('../../assets/asset-handler/assets/scene/tscene', () => ({
    resolveLiveProjectPaths: (...args: unknown[]) => mockResolveLiveProjectPaths(...args),
    setLiveRuntimeMetadataOverlay: (...args: unknown[]) => mockSetLiveRuntimeMetadataOverlay(...args),
}));

jest.mock('../../scripting', () => ({
    __esModule: true,
    default: {
        flushCompilation: () => mockFlushCompilation(),
    },
}));

import { DiagnosticCode } from '../../tscene/codes';
import { MetadataProvider } from '../../metadata';
import * as runtimeHost from '../../metadata/runtime/host';
import * as validation from '../../tscene/validation';
import { validate } from '../../tscene/validation';
import {
    collectBuildClosureFiles,
    isBlockingDiagnostic,
    isUnderDirectory,
    runTsceneBuildGate,
} from '../tscene-gate';

const UUID_INNER = '11111111-1111-4111-8111-111111111111';
const UUID_OUTER = '22222222-2222-4222-8222-222222222222';
const UUID_MAIN = '33333333-3333-4333-8333-333333333333';

function writeMeta(file: string, uuid: string, importer: 'scene' | 'prefab', alias: string) {
    writeFileSync(
        `${file}.meta`,
        JSON.stringify({ ver: '1.0.0', importer, uuid, userData: { alias } }, null, 2),
        'utf8',
    );
}

describe('tscene build gate diagnostics alignment & path closure', () => {
    const tempDirs: string[] = [];

    beforeAll(async () => {
        await MetadataProvider.prepare({ enginePath: ENGINE_PATH });
    });

    const makeProject = (): string => {
        const dir = mkdtempSync(join(tmpdir(), 'cocos-tscene-gate-'));
        tempDirs.push(dir);
        mkdirSync(join(dir, 'settings'), { recursive: true });
        mkdirSync(join(dir, 'assets'), { recursive: true });
        writeFileSync(join(dir, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');
        return dir;
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockQueryAssets.mockReturnValue([]);
        mockQueryAssetInfos.mockReturnValue([]);
        mockFlushCompilation.mockResolvedValue({ loaderContext: null, cceModuleMap: {} });
        mockQueryAsset.mockReturnValue(undefined);
        mockReconcileStaleTsceneAssets.mockResolvedValue(undefined);
    });

    test('pipeline metadata passes the build gate without runtime extraction and blocks invalid settings', async () => {
        const projectPath = makeProject();
        const scene = join(projectPath, 'assets/Main.tscene');
        const source = `format: tscene
.: {name: Main}
Cam:
  Camera: {}
  BuiltinPipelineSettings:
    _settings: {bloom: {enabled: true, iterations: 2}}
  BuiltinDepthOfFieldPass: {_material: null, _focusPos: [0, 1, 2]}
`;
        mockResolveLiveProjectPaths.mockReturnValue({ projectPath, enginePath: ENGINE_PATH });
        writeMeta(scene, UUID_MAIN, 'scene', 'scene_main');
        writeFileSync(scene, source);
        const warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            (await runTsceneBuildGate()).releaseOverlay();
            expect(warnings).toHaveBeenCalledWith(expect.stringContaining('PIPELINE_SETTINGS_LEGACY'));
            expect(warnings).toHaveBeenCalledWith(expect.stringContaining('PIPELINE_MATERIAL_MISSING'));
            writeFileSync(scene, source.replace('iterations: 2', 'iterations: 7'));
            await expect(runTsceneBuildGate()).rejects.toThrow('bloom.iterations');
            expect(mockFlushCompilation).not.toHaveBeenCalled();
        } finally {
            warnings.mockRestore();
        }
    });

    test('the build gate sends internal pipeline identity to the runtime worker without making it an entry', async () => {
        const projectPath = makeProject();
        const scene = join(projectPath, 'assets/Main.tscene');
        writeFileSync(scene, 'format: tscene\n\n.:\n  name: Main\n\nCamera:\n  Camera: {}\n');
        writeMeta(scene, UUID_MAIN, 'scene', 'scene_main');
        mockResolveLiveProjectPaths.mockReturnValue({ projectPath, enginePath: ENGINE_PATH });
        const pipeline = {
            file: join(projectPath, 'internal/default_renderpipeline/builtin-pipeline.ts'),
            url: 'db://internal/default_renderpipeline/builtin-pipeline.ts', uuid: 'pipeline',
        };
        const user = { file: join(projectPath, 'assets/User Script.ts'), url: 'db://assets/User Script.ts', uuid: 'user' };
        mockQueryAssetInfos.mockReturnValue([pipeline, user]);
        const needsRuntime = jest.spyOn(validation, 'needsRuntimeResolution').mockReturnValue(true);
        const extract = jest.spyOn(runtimeHost, 'runIsolatedRuntimeExtraction').mockResolvedValue({
            builtinClasses: {}, userClasses: {}, semanticsDigest: '', failedModules: [], peakMemoryBytes: 0,
        });
        try {
            mockFlushCompilation.mockResolvedValue({ loaderContext: {}, cceModuleMap: {} });
            (await runTsceneBuildGate()).releaseOverlay();
            expect(extract).toHaveBeenCalledTimes(1);
            expect(extract.mock.calls[0][0].context).toMatchObject({
                modules: [pipeline, user].map(({ file, url, uuid }) => ({ file, path: url, uuid })),
                entryUrls: [pathToFileURL(user.file).href],
            });
            mockQueryAssetInfos.mockReturnValue([pipeline]);
            (await runTsceneBuildGate()).releaseOverlay();
            expect(extract).toHaveBeenCalledTimes(1);
        } finally {
            needsRuntime.mockRestore();
            extract.mockRestore();
        }
    });

    afterAll(() => {
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('nested prefab Unpack downgrades OVERRIDE_TARGET_MISSING & prefab-internal REF_BROKEN to warning and passes build gate; local dangling REF_BROKEN still blocks', async () => {
        const projectPath = makeProject();
        const innerFile = join(projectPath, 'assets/Inner.tprefab');
        const outerFile = join(projectPath, 'assets/Outer.tprefab');
        const mainFile = join(projectPath, 'assets/Main.tscene');

        writeFileSync(innerFile, `format: tprefab

.:
  name: Inner

Leaf:
  id: f_leaf_01
  Label:
    id: f_lbl_01
    string: "inner"
`, 'utf8');
        writeMeta(innerFile, UUID_INNER, 'prefab', 'prefab_inner');

        // Simulate Outer after Inner was unpacked into normal nodes with fresh fileIds.
        writeFileSync(outerFile, `format: tprefab

.:
  name: Outer

InstInner:
  id: f_unpacked_root

InstInner/Leaf:
  id: f_unpacked_leaf
  Label:
    id: f_unpacked_lbl
    string: "unpacked"
`, 'utf8');
        writeMeta(outerFile, UUID_OUTER, 'prefab', 'prefab_outer');

        writeFileSync(mainFile, `format: tscene

.:
  name: Main

Holder:
  Button:
    target: {$ref: {node: InstOuter/InstInner/Leaf, id: [f_inst_inner, f_leaf_01]}}

InstOuter:
  instance: asset://prefab_outer

InstOuter/InstInner/Leaf:
  id: [f_inst_inner, f_leaf_01]
  active: false
`, 'utf8');
        writeMeta(mainFile, UUID_MAIN, 'scene', 'scene_main');

        // validate() still flags OVERRIDE_TARGET_MISSING and prefab-internal REF_BROKEN as errors.
        const val = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(val.status).toBe('invalid');
        if (val.status === 'error') return;
        const diags = val.files[0].diagnostics;
        expect(diags.some(d => d.code === DiagnosticCode.OVERRIDE_TARGET_MISSING && d.severity === 'error')).toBe(true);
        const refBroken = diags.find(d => d.code === DiagnosticCode.REF_BROKEN);
        expect(refBroken).toBeDefined();
        expect(refBroken?.severity).toBe('error');
        expect(refBroken?.prefabInternal).toBe(true);
        expect(diags.some(d => d.code === DiagnosticCode.SCENE_NO_CAMERA)).toBe(true);
        expect(diags.some(d => d.code === DiagnosticCode.SCENE_2D_NO_CANVAS)).toBe(true);
        expect(diags.every(d => !isBlockingDiagnostic(d))).toBe(true);

        // Build gate passes with non-blocking warnings.
        mockResolveLiveProjectPaths.mockReturnValue({ projectPath, enginePath: ENGINE_PATH });
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const handle = await runTsceneBuildGate();
            handle.releaseOverlay();
            const warnText = warnSpy.mock.calls.map(args => args.join(' ')).join('\n');
            expect(warnText).toContain('OVERRIDE_TARGET_MISSING');
            expect(warnText).toContain('REF_BROKEN');
        } finally {
            warnSpy.mockRestore();
        }

        // Combined regression A: OVERRIDE_TARGET_MISSING + local dangling $ref in the SAME file
        // (strict decode fails early in buildTree; merged tolerant diagnostics MUST preserve error severity and block build).
        writeFileSync(mainFile, `format: tscene

.:
  name: Main

Holder:
  Button:
    target: {$ref: {node: NonExistentLocalNode}}

InstOuter:
  instance: asset://prefab_outer

InstOuter/InstInner/Leaf:
  id: [f_inst_inner, f_leaf_01]
  active: false
`, 'utf8');
        const combinedLocalVal = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(combinedLocalVal.status).toBe('invalid');
        if (combinedLocalVal.status !== 'error') {
            const localRefBroken = combinedLocalVal.files[0].diagnostics.find(d => d.code === DiagnosticCode.REF_BROKEN);
            expect(localRefBroken).toBeDefined();
            expect(localRefBroken?.severity).toBe('error');
            expect(localRefBroken?.prefabInternal).toBeUndefined();
            expect(isBlockingDiagnostic(localRefBroken!)).toBe(true);
        }
        await expect(runTsceneBuildGate()).rejects.toThrow(/REF_BROKEN/);

        // Combined regression B: path-only typo $ref into prefab (no id chain) is NOT marked prefabInternal and MUST block build.
        writeFileSync(mainFile, `format: tscene

.:
  name: Main

Holder:
  Button:
    target: {$ref: {node: InstOuter/TypoNodeName}}

InstOuter:
  instance: asset://prefab_outer
`, 'utf8');
        const typoVal = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(typoVal.status).toBe('invalid');
        if (typoVal.status !== 'error') {
            const typoRef = typoVal.files[0].diagnostics.find(d => d.code === DiagnosticCode.REF_BROKEN);
            expect(typoRef?.severity).toBe('error');
            expect(typoRef?.prefabInternal).toBeUndefined();
            expect(isBlockingDiagnostic(typoRef!)).toBe(true);
        }
        await expect(runTsceneBuildGate()).rejects.toThrow(/REF_BROKEN/);

        // Combined regression C: OVERRIDE_TARGET_MISSING + mounted inherited FILE_ID_DUPLICATE in same prefab -> error & blocks build.
        const combinedPrefabFile = join(projectPath, 'assets/Combined.tprefab');
        writeFileSync(combinedPrefabFile, `format: tprefab

.:
  name: Combined

InstOuter:
  id: f_comb_inst
  instance: asset://prefab_outer

InstOuter/InstInner/Leaf:
  id: [f_inst_inner, f_leaf_01]
  active: false

+InstOuter/MountedDup:
  id: f_unpacked_leaf
`, 'utf8');
        writeMeta(combinedPrefabFile, '44444444-4444-4444-8444-444444444444', 'prefab', 'prefab_combined');
        const combPrefabVal = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Combined.tprefab'] });
        expect(combPrefabVal.status).toBe('invalid');
        if (combPrefabVal.status !== 'error') {
            const fidDup = combPrefabVal.files[0].diagnostics.find(d => d.code === DiagnosticCode.FILE_ID_DUPLICATE);
            expect(fidDup).toBeDefined();
            expect(fidDup?.severity).toBe('error');
            expect(isBlockingDiagnostic(fidDup!)).toBe(true);
        }
        await expect(runTsceneBuildGate()).rejects.toThrow(/FILE_ID_DUPLICATE/);
    });

    test('bundle-only seeds resolve DB roots, ignore launch scenes and never fall back outside explicit roots', async () => {
        const projectPath = makeProject();
        const root = join(projectPath, 'assets/pack');
        mkdirSync(root);
        const main = join(projectPath, 'assets/Bad.tscene');
        const prefab = join(root, 'Child.tprefab');
        writeFileSync(main, 'format: [');
        writeFileSync(prefab, 'format: tprefab');
        const assets = [
            { uuid: 'start', source: main }, { uuid: 'item', source: prefab }, { uuid: 'db://assets/pack', source: root },
        ];
        mockQueryAssets.mockReturnValue(assets);
        mockQueryAsset.mockImplementation(key => assets.find(asset => asset.uuid === key));
        const options = { bundleOnly: true, startScene: 'start', scenes: ['start'], bundleRoots: ['db://assets/pack'] };
        expect(collectBuildClosureFiles(projectPath, options)).toEqual([prefab]);
        options.bundleRoots = [join(projectPath, 'assets/empty')];
        expect(collectBuildClosureFiles(projectPath, options)).toEqual([]);
        mockResolveLiveProjectPaths.mockReturnValue({ projectPath, enginePath: ENGINE_PATH });
        const gate = await runTsceneBuildGate(options);
        gate.releaseOverlay();
        expect(mockReconcileStaleTsceneAssets).not.toHaveBeenCalled();
    });

    test.each(['text', 'json'])('checks selected dependencies before implicit roots in %s mode', format => {
        const projectPath = makeProject();
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: format }));
        mkdirSync(join(projectPath, 'assets/resources'));
        mkdirSync(join(projectPath, 'assets/pack'));
        const active = format === 'text' ? 't' : '';
        const other = format === 'text' ? '' : 't';
        function item(uuid: string, file: string, depends: string[] = []) {
            const source = join(projectPath, 'assets', file);
            writeFileSync(source, '');
            return { uuid, url: 'db://assets/' + file, source, getData: () => depends };
        }
        const indirect: string[] = [];
        const selected = item('selected', 'Selected.' + active + 'scene', ['branch']);
        const branch = item('branch', 'resources/Branch.' + active + 'prefab', indirect);
        const bad = item('bad', 'pack/Bad.' + other + 'prefab');
        const old = item('old', 'resources/Old.' + other + 'scene');
        const assets = [branch, bad, old, selected, {
            uuid: 'pack', source: join(projectPath, 'assets/pack'), meta: { userData: { isBundle: true } },
        }];
        mockQueryAssets.mockReturnValue(assets);
        mockQueryAsset.mockImplementation(key => assets.find(asset => asset.uuid === key));
        const options = { startScene: selected.uuid };
        expect(collectBuildClosureFiles(projectPath, options)).toEqual([branch.source, selected.source].sort());
        expect(() => collectBuildClosureFiles(projectPath, { scenes: [old] })).toThrow(old.url);
        indirect.push('selected', 'bad');
        expect(() => collectBuildClosureFiles(projectPath, options)).toThrow(/ASSET_FORMAT_MISMATCH.*pack\/Bad.*Selected/);
        mockQueryAssets.mockImplementation(() => { throw new Error('standalone'); });
        expect(collectBuildClosureFiles(projectPath, { bundleOnly: true, bundleRoots: [join(projectPath, 'assets/pack')] })).toEqual([]);
    });

    test('checks unpacked dependencies recorded only in compiler facts, including alias resolutions', () => {
        const projectPath = makeProject();
        const selected = {
            uuid: UUID_MAIN, url: 'db://assets/B.tscene', source: join(projectPath, 'assets/B.tscene'),
            getData: (key: string) => key === 'tsceneConsumedFacts' ? {
                observedPrefabs: [{ key: 'asset://legacy', state: UUID_INNER + ':digest' }],
            } : [],
        };
        const legacy = { uuid: UUID_INNER, url: 'db://assets/Old.prefab', source: join(projectPath, 'assets/Old.prefab') };
        mockQueryAsset.mockImplementation(key => [selected, legacy].find(item => item.uuid === key));
        expect(() => collectBuildClosureFiles(projectPath, { startScene: UUID_MAIN }))
            .toThrow(/ASSET_FORMAT_MISMATCH.*Old\.prefab.*B\.tscene/);
    });

    test('Windows cross-drive isUnderDirectory and db://internal exclusion in collectBuildClosureFiles', () => {
        // Cross-drive paths on Windows must NOT be treated as under parentDir.
        expect(isUnderDirectory('C:\\proj\\assets\\resources', 'D:\\other\\a.tscene', path.win32)).toBe(false);
        expect(isUnderDirectory('C:\\proj\\assets\\resources', 'C:\\proj\\assets\\resources\\sub\\a.tscene', path.win32)).toBe(true);
        expect(isUnderDirectory('C:\\proj\\assets\\resources', 'C:\\proj\\assets\\resources\\..foo\\a.tscene', path.win32)).toBe(true);
        expect(isUnderDirectory('C:\\proj\\assets\\resources', 'C:\\proj\\assets\\resources2\\a.tscene', path.win32)).toBe(false);
        expect(isUnderDirectory('C:\\proj\\assets\\resources', 'C:\\proj\\assets\\other.tscene', path.win32)).toBe(false);

        const projectPath = makeProject();
        const resDir = join(projectPath, 'assets/resources');
        mkdirSync(resDir, { recursive: true });
        const goodScene = join(resDir, 'Good.tscene');
        const internalScene = join(projectPath, 'internal-fake/Internal.tscene');
        mkdirSync(join(projectPath, 'internal-fake'), { recursive: true });
        writeFileSync(goodScene, 'format: tscene\n\n.:\n  name: Good\n', 'utf8');
        writeFileSync(internalScene, 'format: tscene\n\n.:\n  name: Internal\n', 'utf8');

        const assetsByKey = new Map<string, any>([
            ['uuid-good', { uuid: 'uuid-good', url: 'db://assets/resources/Good.tscene', source: goodScene, getData: () => ['uuid-internal'] }],
            ['uuid-internal', { uuid: 'uuid-internal', url: 'db://internal/default_file_content/Internal.tscene', source: internalScene, getData: () => [] }],
        ]);
        mockQueryAssets.mockReturnValue([...assetsByKey.values()]);
        mockQueryAsset.mockImplementation((key: string) => assetsByKey.get(key));

        const closure = collectBuildClosureFiles(projectPath, { startScene: 'uuid-good' });
        expect(closure).toEqual([goodScene]);
    });

    test('Edge cases: UUID_UNPINNED passes build gate, PENDING_IMPORT still blocks, and OVERRIDE_TARGET_MISSING + TYPE_MISMATCH still blocks', async () => {
        const projectPath = makeProject();
        const outerFile = join(projectPath, 'assets/Outer.tprefab');
        const mainFile = join(projectPath, 'assets/Main.tscene');
        const pendingScript = join(projectPath, 'assets/PendingComp.ts');

        writeFileSync(outerFile, `format: tprefab

.:
  name: Outer

Leaf:
  id: f_leaf_live
`, 'utf8');
        writeMeta(outerFile, UUID_OUTER, 'prefab', 'prefab_outer');

        // 1) Unpinned db:// asset ref (UUID_UNPINNED) is non-blocking in build gate
        writeFileSync(mainFile, `format: tscene

.:
  name: Main

InstOuter:
  instance: db://assets/Outer.tprefab
`, 'utf8');
        writeMeta(mainFile, UUID_MAIN, 'scene', 'scene_main');
        mockResolveLiveProjectPaths.mockReturnValue({ projectPath, enginePath: ENGINE_PATH });
        const unpinnedVal = validate({ projectPath, enginePath: ENGINE_PATH, files: ['assets/Main.tscene'] });
        expect(unpinnedVal.status).not.toBe('error');
        if (unpinnedVal.status !== 'error') {
            expect(unpinnedVal.files[0].diagnostics.some(d => d.code === DiagnosticCode.UUID_UNPINNED)).toBe(true);
        }
        const handle = await runTsceneBuildGate();
        handle.releaseOverlay();

        // 2) OVERRIDE_TARGET_MISSING + TYPE_MISMATCH in the same file MUST block build
        writeFileSync(mainFile, `format: tscene

.:
  name: Main

BadNode:
  active: "not-a-boolean"

InstOuter:
  instance: asset://prefab_outer

InstOuter/MissingNode:
  active: false
`, 'utf8');
        await expect(runTsceneBuildGate()).rejects.toThrow(/TYPE_MISMATCH/);

        // 3) PENDING_IMPORT (asset file on disk with no .meta) MUST still block build
        writeFileSync(pendingScript, 'export class PendingComp {}\n', 'utf8');
        writeFileSync(mainFile, `format: tscene

.:
  name: Main

RefHolder:
  position: [0, 0, 0]
`, 'utf8');
        // Reference an unimported .tprefab without .meta via db://
        const pendingPrefab = join(projectPath, 'assets/Pending.tprefab');
        writeFileSync(pendingPrefab, 'format: tprefab\n\n.:\n  name: Pending\n', 'utf8');
        writeFileSync(mainFile, `format: tscene

.:
  name: Main

InstPending:
  instance: db://assets/Pending.tprefab
`, 'utf8');
        await expect(runTsceneBuildGate()).rejects.toThrow(/PENDING_IMPORT|PREFAB_UNEXPANDED/);
    });

    test('recomputes build closure after reconcileStaleTsceneAssets so newly resolved dependencies are checked', async () => {
        const projectPath = makeProject();
        const mainFile = join(projectPath, 'assets/Main.tscene');
        const badPrefabFile = join(projectPath, 'assets/BadLegacy.prefab');
        writeFileSync(mainFile, 'format: tscene\n\n.:\n  name: Main\n', 'utf8');
        writeFileSync(badPrefabFile, '[]', 'utf8');
        writeMeta(mainFile, UUID_MAIN, 'scene', 'scene_main');
        writeMeta(badPrefabFile, UUID_INNER, 'prefab', 'prefab_bad');

        let reconciled = false;
        const mainAsset = {
            uuid: UUID_MAIN,
            url: 'db://assets/Main.tscene',
            source: mainFile,
            getData: (key: string) => {
                if (key === 'depends') return reconciled ? [UUID_INNER] : [];
                return undefined;
            },
        };
        const badPrefabAsset = {
            uuid: UUID_INNER,
            url: 'db://assets/BadLegacy.prefab',
            source: badPrefabFile,
            getData: () => [],
        };
        const assets = [mainAsset, badPrefabAsset];
        mockQueryAssets.mockReturnValue(assets);
        mockQueryAsset.mockImplementation((key: string) => assets.find((a) => a.uuid === key));
        mockResolveLiveProjectPaths.mockReturnValue({ projectPath, enginePath: ENGINE_PATH });
        mockReconcileStaleTsceneAssets.mockImplementationOnce(async () => {
            reconciled = true;
            return { checked: 1, reimported: 1, failed: 0 };
        });

        await expect(runTsceneBuildGate({ startScene: UUID_MAIN })).rejects.toThrow(/ASSET_FORMAT_MISMATCH.*BadLegacy\.prefab.*Main\.tscene/);
    });
});
