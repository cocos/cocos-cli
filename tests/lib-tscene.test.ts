import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assetDBManager, assetManager } from '../src/core/assets';
import { assertProjectFormatAllowsPath, resolveFreshProjectFormatMode } from '../src/core/tscene/format-registry';
import { DiagnosticCode } from '../src/core/tscene/codes';
import { convertAssets } from '../src/core/tscene/convert';
import { withProjectConversionAccess } from '../src/core/project-backend/ownership';
import * as runtimeHost from '../src/core/metadata/runtime/host';
import { getEngineSelection } from '../src/global';
import { Configuration, TScene } from '../src/lib/index';
import { configurationManager, configurationRegistry } from '../src/core/configuration';
import * as TSceneDirect from '../src/lib/tscene/tscene';

const ENGINE_PATH = resolve(__dirname, '../packages/engine');
const SCENE_UUID = '8f9f621e-600f-4ec4-b854-dfdbaa77e54b';
const PREFAB_UUID = '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d';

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
    const dir = mkdtempSync(join(tmpdir(), 'cocos-lib-tscene-'));
    mkdirSync(join(dir, 'assets'), { recursive: true });
    if (config !== undefined) {
        mkdirSync(join(dir, 'settings'), { recursive: true });
        writeFileSync(join(dir, 'settings/cocos.config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    }
    return dir;
}

function writeJsonSceneAndPrefab(projectPath: string): void {
    writeFileSync(join(projectPath, 'assets/Main.scene'), EMPTY_SCENE_JSON('Main'), 'utf8');
    writeFileSync(
        join(projectPath, 'assets/Main.scene.meta'),
        JSON.stringify({ ver: '1.1.50', importer: 'scene', uuid: SCENE_UUID, userData: {} }, null, 2),
        'utf8',
    );
    writeFileSync(join(projectPath, 'assets/Enemy.prefab'), SIMPLE_PREFAB_JSON('Enemy'), 'utf8');
    writeFileSync(
        join(projectPath, 'assets/Enemy.prefab.meta'),
        JSON.stringify({ ver: '1.1.50', importer: 'prefab', uuid: PREFAB_UUID, userData: {} }, null, 2),
        'utf8',
    );
}

describe('TScene SDK facade (src/lib/tscene)', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        jest.restoreAllMocks();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            TScene.clearProjectFormatModeCache(dir);
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('is exported from src/lib/index with expected functions, runtime DiagnosticCode, and error helpers', () => {
        expect(TScene.convertProject).toBe(TSceneDirect.convertProject);
        expect(TScene.convert).toBe(TSceneDirect.convert);
        expect(TScene.readExplicitProjectFormatMode).toBe(TSceneDirect.readExplicitProjectFormatMode);
        expect(TScene.resolveProjectFormatMode).toBe(TSceneDirect.resolveProjectFormatMode);
        expect(TScene.clearProjectFormatModeCache).toBe(TSceneDirect.clearProjectFormatModeCache);
        expect(TScene.DiagnosticCode).toBe(DiagnosticCode);
        expect(TScene.DiagnosticCode.FORMAT_HEADER_INVALID).toBe('FORMAT_HEADER_INVALID');
        expect(TScene.SAVE_CONFLICT).toBe('SAVE_CONFLICT');
        expect(TScene.isSaveConflictError({ code: TScene.SAVE_CONFLICT })).toBe(true);
        expect(TScene.isSaveConflictError(new Error('other'))).toBe(false);
    });

    it.each(['text', 'json'] as const)('exposes the project format predicate for %s hosts', mode => {
        const project = createTempProject();
        tempDirs.push(project);
        for (const kind of ['scene', 'prefab']) {
            expect(TScene.isPathAllowedByProjectFormat(mode, project, join(project, 'assets', 'Hero.' + kind))).toBe(mode === 'json');
            expect(TScene.isPathAllowedByProjectFormat(mode, project, 'db://assets/Hero.t' + kind)).toBe(mode === 'text');
            expect(TScene.isPathAllowedByProjectFormat(mode, project, 'db://internal/Hero.' + kind)).toBe(true);
        }
    });

    it('distinguishes unconfigured, explicit json, and explicit text format modes', () => {
        const unconfigured = createTempProject();
        tempDirs.push(unconfigured);
        expect(TScene.readExplicitProjectFormatMode(unconfigured)).toBeUndefined();
        expect(TScene.resolveProjectFormatMode(unconfigured)).toBe('json');

        const explicitJson = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(explicitJson);
        expect(TScene.readExplicitProjectFormatMode(explicitJson)).toBe('json');
        expect(TScene.resolveProjectFormatMode(explicitJson)).toBe('json');

        const explicitText = createTempProject({ sceneFormat: 'text' });
        tempDirs.push(explicitText);
        expect(TScene.readExplicitProjectFormatMode(explicitText)).toBe('text');
        expect(TScene.resolveProjectFormatMode(explicitText)).toBe('text');
    });

    it('returns not-found for a non-existent projectPath without creating stray directories', () => {
        const base = mkdtempSync(join(tmpdir(), 'cocos-lib-tscene-missing-'));
        tempDirs.push(base);
        const missingPath = join(base, 'does-not-exist');

        const sdkRes = TScene.convertProject(missingPath);
        expect(sdkRes.status).toBe('not-found');
        expect(existsSync(missingPath)).toBe(false);

        const coreRes = convertAssets({ projectPath: missingPath, enginePath: ENGINE_PATH }, { inPlace: true, to: 'text' });
        expect(coreRes.status).toBe('not-found');
        expect(existsSync(missingPath)).toBe(false);

        const emptyDir = join(base, 'no-assets-dir');
        mkdirSync(emptyDir, { recursive: true });
        const noAssetsRes = convertAssets({ projectPath: emptyDir, enginePath: ENGINE_PATH }, { inPlace: true, to: 'text' });
        expect(noAssetsRes.status).toBe('not-found');
        expect(existsSync(join(emptyDir, 'temp'))).toBe(false);
    });

    it('returns error for invalid options.to without touching disk', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeJsonSceneAndPrefab(projectPath);

        const res = TScene.convertProject(projectPath, { to: 'yaml' as unknown as TScene.ConvertFormat });
        expect(res.status).toBe('error');
        expect(res.message).toContain('Invalid conversion target format');
        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(false);
        expect(existsSync(join(projectPath, 'temp'))).toBe(false);

        const singleRes = TScene.convert(projectPath, {
            target: 'assets/Main.scene',
            to: 'invalid' as unknown as TScene.ConvertFormat,
        });
        expect(singleRes.status).toBe('error');
        expect(singleRes.message).toContain('Invalid conversion target format');
    });

    it('returns error for invalid/missing options.enginePath without mutating JSON assets', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeJsonSceneAndPrefab(projectPath);

        const missingEngine = join(projectPath, 'nonexistent-engine');
        const res = TScene.convertProject(projectPath, { enginePath: missingEngine });
        expect(res.status).toBe('error');
        expect(res.message).toBeTruthy();
        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(false);
        expect(existsSync(join(projectPath, 'assets/Enemy.prefab'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Enemy.tprefab'))).toBe(false);
        expect(TScene.readExplicitProjectFormatMode(projectPath)).toBeUndefined();

        const singleRes = TScene.convert(projectPath, {
            target: 'assets/Main.scene',
            to: 'text',
            enginePath: missingEngine,
        });
        expect(singleRes.status).toBe('error');
        expect(singleRes.message).toBeTruthy();
    });

    it('resolves package.json engineSdk.selection against registered custom engines before conversion', () => {
        expect(getEngineSelection()).toBeUndefined();
        const store = createTempProject();
        tempDirs.push(store);
        jest.replaceProperty(process, 'env', { ...process.env, COCOS_ENGINE_STORE: store });
        writeFileSync(join(store, 'config.json'), JSON.stringify({ engineSdk: { customEngines: [ENGINE_PATH] } }));
        const { version } = JSON.parse(readFileSync(join(ENGINE_PATH, 'package.json'), 'utf8'));
        const createBoundProject = (dirName: string) => {
            const project = createTempProject();
            tempDirs.push(project);
            writeFileSync(join(project, 'package.json'), JSON.stringify({
                engineSdk: { selection: { type: 'custom', dirName, version } },
            }));
            writeJsonSceneAndPrefab(project);
            return project;
        };
        const badConfigProject = createBoundProject('missing-project-engine');

        const failed = TScene.convertProject(badConfigProject);
        expect(failed.status).toBe('error');
        expect(failed.message).toContain('missing-project-engine');
        expect(existsSync(join(badConfigProject, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(badConfigProject, 'assets/Main.tscene'))).toBe(false);

        const goodConfigProject = createBoundProject('engine');

        const ok = TScene.convertProject(goodConfigProject);
        expect(ok.status).toBe('ok');
        expect(existsSync(join(goodConfigProject, 'assets/Main.tscene'))).toBe(true);
        expect(existsSync(join(goodConfigProject, 'assets/Enemy.tprefab'))).toBe(true);
    });

    it('prepareTsceneMetadata readies the synchronous codec, and a missing manifest is reported instead of thrown', async () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeJsonSceneAndPrefab(projectPath);

        expect(TScene.prepareTsceneMetadata).toBe(TSceneDirect.prepareTsceneMetadata);
        await expect(TScene.prepareTsceneMetadata(projectPath, { enginePath: ENGINE_PATH })).resolves.toBeUndefined();
        expect(TScene.convertProject(projectPath, { dryRun: true, enginePath: ENGINE_PATH }).status).toBe('ok');

        const bareEngine = mkdtempSync(join(tmpdir(), 'cocos-lib-tscene-engine-'));
        tempDirs.push(bareEngine);
        writeFileSync(join(bareEngine, 'package.json'), JSON.stringify({ version: '4.0.0' }));
        const { requiredFiles } = JSON.parse(readFileSync(join(__dirname, '../engine-compatibility.json'), 'utf8'));
        for (const file of requiredFiles.source) {
            mkdirSync(dirname(join(bareEngine, file)), { recursive: true });
            writeFileSync(join(bareEngine, file), '{}');
        }
        mkdirSync(join(bareEngine, 'bin/.cache/dev-cli'), { recursive: true });
        writeFileSync(join(bareEngine, 'bin/.cache/dev-cli/node-build.json'), JSON.stringify({ artifacts: `lib-${Date.now()}-${Math.random()}` }));
        const notReady = TScene.convertProject(projectPath, { dryRun: true, enginePath: bareEngine });
        expect(notReady.status).toBe('error');
        expect(notReady.message).toContain('TSCENE_METADATA_NOT_READY');
        expect(TScene.convertProject(projectPath, { dryRun: true, enginePath: ENGINE_PATH }).status).toBe('ok');
    });

    it('convertProject dryRun previews conversion without mutating disk files', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeJsonSceneAndPrefab(projectPath);

        const preview = TScene.convertProject(projectPath, { dryRun: true });
        expect(preview.status).toBe('ok');
        expect(preview.migration?.scope).toBe('project');
        expect(preview.migration?.dryRun).toBe(true);
        expect(preview.files).toHaveLength(2);

        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(false);
        expect(existsSync(join(projectPath, 'assets/Enemy.prefab'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Enemy.tprefab'))).toBe(false);
        expect(TScene.readExplicitProjectFormatMode(projectPath)).toBeUndefined();
    });

    it.each(['backend', 'conversion'])('rejects synchronous writes beside a live %s marker but allows dry runs', mode => {
        const root = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(root);
        writeJsonSceneAndPrefab(root);
        const dir = join(root, 'temp/.cocos-cli-project-access');
        mkdirSync(dir, { recursive: true });
        const peer = `${mode}-${process.pid}-deadbeef`;
        writeFileSync(join(dir, peer), '');
        expect(TScene.convertProject(root)).toMatchObject({
            committed: false, status: 'error', message: expect.stringContaining('Project is busy (PROJECT_BUSY)'),
        });
        expect(TScene.convert(root, { inPlace: true, dryRun: true })).toMatchObject({ status: 'ok', committed: false });
        expect(readdirSync(dir)).toEqual([peer]);
        expect(existsSync(join(root, 'assets/Main.scene'))).toBe(true);
        expect(TScene.readExplicitProjectFormatMode(root)).toBe('json');
    });

    it('publishes a synchronous conversion marker during writes and releases it afterwards', () => {
        const root = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(root);
        const dir = join(root, 'temp/.cocos-cli-project-access');
        mkdirSync(dir, { recursive: true });
        const markers: string[] = [];
        const result = TScene.convert(root, {
            inPlace: true,
            onProgress(event) {
                if (event.phase === 'committing' && event.completed === 0) markers.push(...readdirSync(dir));
            },
        });
        expect(result.committed).toBe(true);
        expect(markers).toEqual([expect.stringMatching(new RegExp(`^conversion-${process.pid}-`))]);
        expect(readdirSync(dir)).toEqual([]);
    });

    it('only lets the caller holding async conversion access reuse it synchronously', async () => {
        const root = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(root);
        const applying = withProjectConversionAccess(root, async () => {
            await Promise.resolve();
            return TScene.convertProject(root);
        });
        expect(TScene.convertProject(root)).toMatchObject({
            committed: false, status: 'error', message: expect.stringContaining('PROJECT_BUSY'),
        });
        await expect(applying).resolves.toMatchObject({ committed: true, status: 'ok' });
    });

    it('stops before writing if a long progress callback loses the conversion marker', () => {
        const root = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(root);
        const dir = join(root, 'temp/.cocos-cli-project-access');
        jest.useFakeTimers();
        try {
            const result = TScene.convertProject(root, {
                onProgress(event) {
                    if (event.phase !== 'committing' || event.completed !== 0) return;
                    // Simulate a blocked event loop and a peer reclaiming the expired marker.
                    jest.setSystemTime(Date.now() + 31_000);
                    rmSync(join(dir, readdirSync(dir)[0]));
                },
            });
            expect(result).toMatchObject({ committed: false, status: 'error' });
            expect(TScene.readExplicitProjectFormatMode(root)).toBe('json');
        } finally {
            jest.useRealTimers();
        }
    });

    it.each([true, false])('reports ordered project conversion progress (dryRun=%s)', dryRun => {
        const root = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(root);
        writeJsonSceneAndPrefab(root);
        writeFileSync(join(root, 'assets/Retained.tscene'), 'format: tscene\n');
        const events: TScene.ConvertProgressEvent[] = [];
        const result = TScene.convertProject(root, { dryRun, requireComplete: true, onProgress: event => events.push(event) });
        expect(result.status).toBe('ok');
        expect(result.committed).toBe(!dryRun);
        expect(result.alreadySatisfied).not.toBe(true);
        expect(events[0]).toEqual({ phase: 'scanning' });
        expect(events.slice(1, 6)).toEqual([
            { phase: 'preflight', relativePath: 'assets/Retained.tscene', completed: 1, total: 3 },
            { phase: 'preflight', relativePath: 'assets/Enemy.prefab', completed: 2, total: 3 },
            { phase: 'preflight', relativePath: 'assets/Main.scene', completed: 3, total: 3 },
            { phase: 'converting', relativePath: 'assets/Enemy.prefab', completed: 1, total: 2 },
            { phase: 'converting', relativePath: 'assets/Main.scene', completed: 2, total: 2 },
        ]);
        const writes = events.slice(6, -1);
        if (dryRun) expect(writes).toEqual([]);
        else {
            expect(writes.every(event => event.phase === 'committing')).toBe(true);
            expect(writes.at(-1)).toMatchObject({ relativePath: 'settings/cocos.config.json', completed: 3, total: 3 });
        }
        expect(events.at(-1)).toEqual({ phase: 'complete' });
    });

    it('distinguishes an empty project configuration commit from an already satisfied request', () => {
        const root = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(root);
        const preview = TScene.convertProject(root, { to: 'text', dryRun: true });
        expect(preview).toMatchObject({ committed: false, alreadySatisfied: false, files: [] });
        expect(TScene.convertProject(root, { to: 'text' })).toMatchObject({
            status: 'ok', committed: true, files: [], alreadySatisfied: false,
            migration: { updatedFiles: ['settings/cocos.config.json'] },
        });
        expect(TScene.resolveProjectFormatMode(root)).toBe('text');
        expect(TScene.convertProject(root, { to: 'text' })).toMatchObject({
            status: 'ok', committed: false, files: [], alreadySatisfied: true,
            migration: { updatedFiles: [] },
        });
    });

    it('keeps committing and reporting progress if the listener throws during a write', () => {
        const root = createTempProject();
        tempDirs.push(root);
        writeJsonSceneAndPrefab(root);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const onProgress = jest.fn((event: TScene.ConvertProgressEvent) => {
            if (event.phase === 'committing' && event.completed === 1) throw new Error('listener failed');
        });
        try {
            expect(TScene.convert(root, { inPlace: true, onProgress })).toMatchObject({ status: 'ok', committed: true });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('progress'), expect.any(Error));
            expect(onProgress).toHaveBeenLastCalledWith({ phase: 'complete' });
            expect(existsSync(join(root, 'assets/Main.tscene'))).toBe(true);
            expect(TScene.resolveProjectFormatMode(root)).toBe('text');
        } finally {
            warn.mockRestore();
        }
    });

    describe('conversion with an initialized Configuration', () => {
        const originalUrl = 'db://assets/Main.scene';
        let root: string;

        beforeEach(async () => {
            root = createTempProject({
                version: '1.0.0',
                sceneFormat: 'json',
                project: { sceneFormat: 'json' },
                builder: { common: { scenes: [{ url: originalUrl, uuid: SCENE_UUID }], startScene: originalUrl } },
            });
            tempDirs.push(root);
            writeJsonSceneAndPrefab(root);
            // Initialize the same singleton without starting a project backend listener.
            await configurationManager.initialize(root);
            configurationManager['projectConfig'].unsaved = {
                label: 'edited', url: 'db://assets/Unrelated.scene', subAsset: originalUrl + '@nested@part',
            };
            configurationManager['localConfig'].unsaved = { url: originalUrl };
        });

        afterEach(() => configurationManager.reset());

        async function checkAfterSave(mode: TScene.ConvertFormat, url: string): Promise<void> {
            await Configuration.save(true, 'project');
            expect(TScene.resolveProjectFormatMode(root)).toBe(mode);
            expect(JSON.parse(readFileSync(join(root, 'settings/cocos.config.json'), 'utf8'))).toMatchObject({
                sceneFormat: mode,
                project: { sceneFormat: mode },
                builder: { common: { scenes: [{ url, uuid: SCENE_UUID }], startScene: url } },
                unsaved: { label: 'edited', url: 'db://assets/Unrelated.scene', subAsset: url + '@nested@part' },
            });
            expect(configurationManager['localConfig'].unsaved).toEqual({ url: originalUrl });
        }

        it.each(['convertProject', 'convert', 'symlink'] as const)('preserves committed %s changes in both directions after save', async entry => {
            let target = root;
            if (entry === 'symlink') {
                const parent = mkdtempSync(join(tmpdir(), 'cocos-lib-link-'));
                tempDirs.push(parent);
                target = join(parent, 'project');
                symlinkSync(root, target, 'junction');
            }
            for (const to of ['text', 'json'] as const) {
                const result = entry === 'convert'
                    ? TScene.convert(target, { to, inPlace: true, requireComplete: true })
                    : TScene.convertProject(target, { to, requireComplete: true });
                expect(result).toMatchObject({ committed: true, status: 'ok' });
                const file = to === 'text' ? 'Main.tscene' : 'Main.scene';
                expect(JSON.parse(readFileSync(join(root, 'assets', file + '.meta'), 'utf8')).uuid).toBe(SCENE_UUID);
                await checkAfterSave(to, 'db://assets/' + file);
            }
        });

        it('rewrites only converted URLs on partial conversion, including registered module copies', async () => {
            const builder = await configurationRegistry.register('builder');
            try {
                const settings = builder.getAll('project')!;
                settings.common = { ...settings.common, unsaved: true };
                const result = TScene.convert(root, { target: 'assets/Main.scene', to: 'text', inPlace: true });
                expect(result).toMatchObject({ committed: true, migration: { scope: 'partial' } });
                expect(settings.common).toMatchObject({ startScene: 'db://assets/Main.tscene', unsaved: true });
                await checkAfterSave('json', 'db://assets/Main.tscene');
            } finally {
                await configurationRegistry.unregister('builder');
            }
        });

        it('syncs a config-only conversion without guessing URL changes', async () => {
            rmSync(join(root, 'assets'), { recursive: true });
            mkdirSync(join(root, 'assets'));
            expect(TScene.convert(root, { inPlace: true, to: 'text' })).toMatchObject({ committed: true, files: [] });
            await checkAfterSave('text', originalUrl);
        });

        it('leaves Configuration alone for other projects, dry runs and rollbacks', async () => {
            const other = createTempProject({ sceneFormat: 'json' });
            tempDirs.push(other);
            writeJsonSceneAndPrefab(other);
            expect(TScene.convertProject(other, { to: 'text' }).committed).toBe(true);
            expect(TScene.convertProject(root, { to: 'text', dryRun: true }).committed).toBe(false);
            await checkAfterSave('json', originalUrl);
            const fs = require('node:fs');
            const rename = fs.renameSync;
            const move = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
                // Fail while setting aside the source, after the config has been rewritten.
                if (String(from).endsWith('Main.scene')) throw new Error('simulated rename failure');
                return rename(from, to);
            });
            try {
                expect(TScene.convert(root, { inPlace: true, to: 'text' })).toMatchObject({
                    committed: false, status: 'error', message: expect.stringContaining('simulated rename failure'),
                });
            } finally {
                move.mockRestore();
            }
            await checkAfterSave('json', originalUrl);
        });
    });

    it('convertProject converts a JSON project in place using only projectPath', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeJsonSceneAndPrefab(projectPath);

        const result = TScene.convertProject(projectPath);
        expect(result.status).toBe('ok');
        expect(result.migration?.scope).toBe('project');
        expect(result.migration?.dryRun).toBe(false);
        expect(result.files).toHaveLength(2);

        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(false);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Enemy.prefab'))).toBe(false);
        expect(existsSync(join(projectPath, 'assets/Enemy.tprefab'))).toBe(true);

        const sceneMeta = JSON.parse(readFileSync(join(projectPath, 'assets/Main.tscene.meta'), 'utf8')) as { uuid: string };
        const prefabMeta = JSON.parse(readFileSync(join(projectPath, 'assets/Enemy.tprefab.meta'), 'utf8')) as { uuid: string };
        expect(sceneMeta.uuid).toBe(SCENE_UUID);
        expect(prefabMeta.uuid).toBe(PREFAB_UUID);

        const config = JSON.parse(readFileSync(join(projectPath, 'settings/cocos.config.json'), 'utf8')) as { sceneFormat?: string };
        expect(config.sceneFormat).toBe('text');
        expect(TScene.readExplicitProjectFormatMode(projectPath)).toBe('text');
        expect(TScene.resolveProjectFormatMode(projectPath)).toBe('text');
    });

    it('converts a whole text project back to JSON even under format isolation', () => {
        const project = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(project);
        writeJsonSceneAndPrefab(project);
        expect(TScene.convertProject(project, { to: 'text' }).status).toBe('ok');
        expect(TScene.convertProject(project, { to: 'json' }).status).toBe('ok');
        expect(TScene.resolveProjectFormatMode(project)).toBe('json');
        expect(existsSync(join(project, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(project, 'assets/Enemy.prefab'))).toBe(true);
    });

    it('isolates both project modes, respects internal resources and detects same-size config edits', () => {
        const project = createTempProject();
        tempDirs.push(project);
        mkdirSync(join(project, 'settings'));
        const config = join(project, 'settings/cocos.config.json');
        for (const mode of ['json', 'text']) {
            writeFileSync(config, JSON.stringify({ sceneFormat: mode }));
            expect(resolveFreshProjectFormatMode(project)).toBe(mode);
            for (const ext of (mode === 'text' ? ['scene', 'fire', 'prefab'] : ['tscene', 'tprefab'])) {
                const file = join(project, 'assets', 'Other.' + ext);
                expect(() => assertProjectFormatAllowsPath(project, file)).toThrow(/ASSET_FORMAT_MISMATCH/);
                expect(() => assertProjectFormatAllowsPath(project, file, 'db://internal/Other.' + ext)).not.toThrow();
            }
        }
    });

    it('checks live format even when the config stamp is unchanged', () => {
        const project = createTempProject({ sceneFormat: 'json' });
        tempDirs.push(project);
        const config = join(project, 'settings/cocos.config.json');
        const fs = require('node:fs');
        const stat = fs.statSync;
        const stamp = stat(config);
        const spy = jest.spyOn(fs, 'statSync').mockImplementation((path, ...args) => path === config ? stamp : stat(path, ...args));
        try {
            expect(resolveFreshProjectFormatMode(project)).toBe('json');
            writeFileSync(config, JSON.stringify({ sceneFormat: 'text' }, null, 2) + '\n');
            expect(() => assertProjectFormatAllowsPath(project, 'assets/Old.scene')).toThrow(/ASSET_FORMAT_MISMATCH/);
            writeFileSync(config, JSON.stringify({ sceneFormat: 'json' }, null, 2) + '\n');
            expect(resolveFreshProjectFormatMode(project)).toBe('json');
        } finally {
            spy.mockRestore();
        }
    });

    it('skips config I/O for unrelated paths and extension databases', () => {
        const fs = require('node:fs');
        const reads = jest.spyOn(fs, 'readFileSync');
        const stats = jest.spyOn(fs, 'statSync');
        try {
            assertProjectFormatAllowsPath('/project', 'assets/icon.png');
            assertProjectFormatAllowsPath('/project', 'db://internal/a.tscene');
            assertProjectFormatAllowsPath('/project', '/ext/assets/a.prefab');
            expect([reads.mock.calls.length, stats.mock.calls.length]).toEqual([0, 0]);
        } finally {
            reads.mockRestore();
            stats.mockRestore();
        }
    });

    it.each(['settings/cocos.config.json', 'settings/v2/packages/project.json'])('preserves BOM and unchanged bytes in %s', config => {
        const project = createTempProject();
        tempDirs.push(project);
        mkdirSync(join(project, 'settings/v2/packages'), { recursive: true });
        const path = join(project, config);
        const before = '\uFEFF{"sceneFormat":"text","tscene":{"maxUnpackedFoldChainLength":11}}';
        writeFileSync(path, before);
        expect(TScene.resolveProjectFormatMode(project)).toBe('text');
        expect(TScene.inspectProjectFormatConfig(project).mode).toBe('text');
        expect(TScene.convertProject(project, { requireComplete: true }).committed).toBe(false);
        expect(readFileSync(path, 'utf8')).toBe(before);
        expect(TScene.convertProject(project, { to: 'json' }).committed).toBe(true);
        const after = readFileSync(path, 'utf8');
        expect(after[0]).toBe('\uFEFF');
        expect(JSON.parse(after.slice(1))).toEqual({ sceneFormat: 'json', tscene: { maxUnpackedFoldChainLength: 11 } });
        writeFileSync(join(project, 'assets/bad.tscene'), 'format: tprefab');
        expect(TScene.convertProject(project, { requireComplete: true })).toMatchObject({ committed: false, status: 'error' });
    });

    describe('validateProject', () => {
        let project: string;
        const file = 'assets/Main.tscene';
        const meta = 'assets/hero.png.meta';
        const config = 'settings/cocos.config.json';
        const bytes = () => [file, meta, config].map(path => readFileSync(join(project, path), 'utf8'));
        beforeEach(() => {
            project = createTempProject({ sceneFormat: 'text' });
            tempDirs.push(project);
            writeFileSync(join(project, 'assets/hero.png'), 'image');
            writeFileSync(join(project, meta), JSON.stringify({
                importer: 'image', uuid: PREFAB_UUID, userData: {},
                subMetas: { f9941: { id: 'f9941', name: 'spriteFrame', uuid: PREFAB_UUID + '@f9941', importer: 'sprite-frame', userData: {} } },
            }));
            writeFileSync(join(project, file), [
                'format: tscene', '.: {name: Main}', 'Icon:', '  UITransform: {contentSize: [100, 100]}',
                '  Sprite: {spriteFrame: db://assets/hero.png@spriteFrame}', '',
            ].join('\n'));
        });

        it.each([true, false])('tracks UUID-only main and sprite-frame repairs exactly once (matching DB %s)', async matching => {
            const image = join(project, 'assets/x.png');
            const sidecar = 'assets/x.png.meta';
            writeFileSync(image, 'image');
            writeFileSync(join(project, 'assets/Holder.ts'), [
                "import { _decorator, Component, ImageAsset } from 'cc';",
                'const { ccclass, property } = _decorator;',
                "@ccclass('Holder') export class Holder extends Component {",
                '    @property(ImageAsset) image: ImageAsset | null = null;',
                '}',
            ].join('\n'));
            writeFileSync(join(project, 'assets/Holder.ts.meta'), JSON.stringify({ importer: 'typescript', uuid: '17e32aef-6e10-4804-b44c-ececfe50d7da' }));
            writeFileSync(image + '.meta', JSON.stringify({
                importer: 'image', uuid: SCENE_UUID, userData: {},
                subMetas: { spriteFrame: { id: 'spriteFrame', name: 'spriteFrame', importer: 'sprite-frame', uuid: SCENE_UUID + '@spriteFrame' } },
            }));
            writeFileSync(join(project, file), [
                'format: tscene', '.: {name: Main}', 'Icon:', '  UITransform: {contentSize: [100, 100]}',
                '  Sprite: {spriteFrame: uuid://' + SCENE_UUID + '@spriteFrame}',
                '  Holder: {image: uuid://' + SCENE_UUID + '}', '',
            ].join('\n'));
            const oldReady = assetDBManager.ready;
            const oldMount = assetDBManager.assetDBInfo.assets;
            const refresh = jest.spyOn(assetManager, 'refreshAsset').mockResolvedValue(1);
            assetDBManager.ready = true;
            assetDBManager.assetDBInfo.assets = { target: join(project, matching ? 'assets' : 'other') } as any;
            const fix = () => TScene.validateProject(project, { files: [file], fix: true, enginePath: ENGINE_PATH });
            try {
                const result = await fix();
                expect(result.writtenFiles.sort()).toEqual([file, sidecar]);
                expect(result.touchedMetas).toEqual([sidecar]);
                const alias = JSON.parse(readFileSync(image + '.meta', 'utf8')).userData.alias;
                expect(alias).toBeTruthy();
                const text = readFileSync(join(project, file), 'utf8');
                expect(text).toContain('asset://' + alias + '@spriteFrame');
                expect(text).toContain('image: asset://' + alias);
                expect(text).not.toContain('uuid://');
                expect(refresh.mock.calls.map(([path]) => path).sort()).toEqual(matching ? [join(project, file), image].sort() : []);
                refresh.mockClear();
                const second = await fix();
                expect(readFileSync(join(project, file), 'utf8')).toEqual(text);
                expect(second).toMatchObject({ writtenFiles: [], touchedMetas: [] });
                expect(refresh).not.toHaveBeenCalled();
            } finally {
                refresh.mockRestore();
                assetDBManager.ready = oldReady;
                if (oldMount) assetDBManager.assetDBInfo.assets = oldMount;
                else delete assetDBManager.assetDBInfo.assets;
            }
        });

        it('reads only text assets and returns early for a filtered empty list', async () => {
            const before = bytes();
            const read = await TScene.validateProject(project, { enginePath: ENGINE_PATH, fix: false });
            expect(read.files.map(report => report.file)).toEqual([file]);
            expect(read.writtenFiles).toEqual([]);
            expect(read.touchedMetas).toEqual([]);
            for (const files of [[], ['assets/a.scene', 'assets/b.anim']]) {
                const empty = await TScene.validateProject(project, { files, enginePath: 'nonexistent-engine' });
                expect(empty).toMatchObject({ status: 'valid', files: [], writtenFiles: [] });
            }
            expect(bytes()).toEqual(before);
        });

        it('rejects an empty, non-text or escaping fix list before making any change', async () => {
            const before = bytes();
            for (const files of [undefined, [], [file, 'assets/../outside.tscene'], [file, 'assets/other.scene'], [file, 'assets2/b.tprefab']]) {
                const result = await TScene.validateProject(project, { fix: true, files });
                expect(result).toMatchObject({ status: 'error', writtenFiles: [], touchedMetas: [] });
                expect(result.diagnostics).toHaveLength(1);
            }
            expect(bytes()).toEqual(before);
        });

        it('repairs once under strict validation, reports related metas and refreshes the live DB', async () => {
            const oldReady = assetDBManager.ready;
            const oldMount = assetDBManager.assetDBInfo.assets;
            const refresh = jest.spyOn(assetManager, 'refreshAsset').mockResolvedValue(1);
            assetDBManager.ready = true;
            assetDBManager.assetDBInfo.assets = { target: join(project, 'assets') } as any;
            try {
                const result = await TScene.validateProject(project, { files: [file, file], strict: true, fix: true, enginePath: ENGINE_PATH });
                expect(result.runtimeResolved).toBe(true);
                expect(result.status).not.toBe('error');
                expect(result.writtenFiles.sort()).toEqual([file, meta].sort());
                expect(result.touchedMetas).toEqual([meta]);
                expect(bytes()[0]).toContain('asset://hero@spriteFrame');
                expect(refresh).toHaveBeenCalledTimes(2);
                expect(refresh).toHaveBeenCalledWith(join(project, file));
                expect(refresh).toHaveBeenCalledWith(join(project, 'assets/hero.png'));
            } finally {
                refresh.mockRestore();
                assetDBManager.ready = oldReady;
                if (oldMount) assetDBManager.assetDBInfo.assets = oldMount;
                else delete assetDBManager.assetDBInfo.assets;
            }
        });

        it('reports runtime resolution only when the host supplies a complete overlay for strict checks', async () => {
            const script = join(project, 'assets/Dynamic.ts');
            writeFileSync(script, [
                "import { _decorator, Component } from 'cc';",
                'const decorator = _decorator.ccclass;',
                "@decorator('Dynamic') export class Dynamic extends Component {}",
            ].join('\n'));
            writeFileSync(script + '.meta', JSON.stringify({ ver: '4.0.0', importer: 'typescript', uuid: SCENE_UUID, userData: {} }));
            writeFileSync(join(project, file), 'format: tscene\n\n.:\n  name: Main\n\nIcon:\n  Dynamic: {}\n');
            const runtimeContext = { loaderContext: {}, cceModuleMap: {}, modules: [] };
            const options = { files: [file], enginePath: ENGINE_PATH, strict: true };
            const runtime = jest.spyOn(runtimeHost, 'runIsolatedRuntimeExtraction').mockResolvedValue({
                builtinClasses: {}, userClasses: {}, failedModules: [], semanticsDigest: '', peakMemoryBytes: 0,
            });
            try {
                expect((await TScene.validateProject(project, options)).runtimeResolved).toBe(false);
                expect(runtime).not.toHaveBeenCalled();
                const resolved = await TScene.validateProject(project, { ...options, runtimeContext });
                expect(runtime).toHaveBeenCalledWith(expect.objectContaining({ context: runtimeContext }));
                expect(resolved.runtimeResolved).toBe(true);
                runtime.mockResolvedValueOnce({
                    builtinClasses: {}, userClasses: {}, failedModules: [{ file: script, error: 'failed' }], semanticsDigest: '', peakMemoryBytes: 0,
                });
                expect((await TScene.validateProject(project, { ...options, runtimeContext })).runtimeResolved).toBe(false);
            } finally {
                runtime.mockRestore();
            }
        });

        it('reports successful writes alongside a later missing file', async () => {
            const files = [file, 'assets/missing.tprefab'];
            const result = await TScene.validateProject(project, { files, fix: true, enginePath: ENGINE_PATH });
            expect(result.status).toBe('error');
            expect(result.writtenFiles.sort()).toEqual([file, meta].sort());
            expect(result.diagnostics).toContainEqual(expect.objectContaining({ file: files[1], severity: 'error' }));
        });

        it('preserves ASSET_FORMAT_COLLISION on the text file when JSON and text siblings coexist', async () => {
            const tprefab = 'assets/Hero.tprefab';
            writeFileSync(join(project, tprefab), 'format: tprefab\n\n.:\n  name: Hero\n');
            writeFileSync(join(project, 'assets/Hero.prefab'), '[{"__type__":"cc.Prefab","_name":"Hero"}]');

            const targeted = await TScene.validateProject(project, { files: [tprefab], enginePath: ENGINE_PATH });
            expect(targeted.status).toBe('invalid');
            expect(targeted.diagnostics).toContainEqual(expect.objectContaining({
                code: TScene.DiagnosticCode.ASSET_FORMAT_COLLISION,
                file: tprefab,
                severity: 'error',
            }));

            const wholeProject = await TScene.validateProject(project, { enginePath: ENGINE_PATH });
            expect(wholeProject.status).toBe('invalid');
            expect(wholeProject.diagnostics).toContainEqual(expect.objectContaining({
                code: TScene.DiagnosticCode.ASSET_FORMAT_COLLISION,
                file: tprefab,
                severity: 'error',
            }));
        });
    });

    it('convert converts a single file without passing enginePath', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeJsonSceneAndPrefab(projectPath);

        const result = TScene.convert(projectPath, {
            target: 'assets/Main.scene',
            to: 'text',
        });
        expect(result.status).toBe('ok');
        expect(result.text).toBeDefined();
        expect(result.text).toContain('format: tscene');
        expect(existsSync(join(projectPath, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(projectPath, 'assets/Main.tscene'))).toBe(false);
    });
});
