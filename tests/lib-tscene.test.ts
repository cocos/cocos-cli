import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { DiagnosticCode } from '../src/core/tscene/codes';
import { convertAssets } from '../src/core/tscene/convert';
import { getEngineSelection } from '../src/global';
import { TScene } from '../src/lib/index';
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

function writeLegacySceneAndPrefab(projectPath: string): void {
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
        writeLegacySceneAndPrefab(projectPath);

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

    it('returns error for invalid/missing options.enginePath without mutating legacy assets', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeLegacySceneAndPrefab(projectPath);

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

    it('honors settings/cocos.config.json engineSdk.path when getEngineSelection() is undefined', () => {
        expect(getEngineSelection()).toBeUndefined();

        // Invalid engineSdk.path must fail fast instead of falling back to CLI default packages/engine
        const badConfigProject = createTempProject({
            engineSdk: { path: './missing-project-engine' },
        });
        tempDirs.push(badConfigProject);
        writeLegacySceneAndPrefab(badConfigProject);

        const failed = TScene.convertProject(badConfigProject);
        expect(failed.status).toBe('error');
        expect(failed.message).toContain('missing-project-engine');
        expect(existsSync(join(badConfigProject, 'assets/Main.scene'))).toBe(true);
        expect(existsSync(join(badConfigProject, 'assets/Main.tscene'))).toBe(false);

        // Valid relative engineSdk.path resolves relative to projectPath and converts cleanly
        const goodConfigProject = createTempProject();
        tempDirs.push(goodConfigProject);
        const relEnginePath = relative(goodConfigProject, ENGINE_PATH);
        mkdirSync(join(goodConfigProject, 'settings'), { recursive: true });
        writeFileSync(
            join(goodConfigProject, 'settings/cocos.config.json'),
            `${JSON.stringify({ engineSdk: { path: relEnginePath } }, null, 2)}\n`,
            'utf8',
        );
        writeLegacySceneAndPrefab(goodConfigProject);

        const ok = TScene.convertProject(goodConfigProject);
        expect(ok.status).toBe('ok');
        expect(existsSync(join(goodConfigProject, 'assets/Main.tscene'))).toBe(true);
        expect(existsSync(join(goodConfigProject, 'assets/Enemy.tprefab'))).toBe(true);
    });

    it('convertProject dryRun previews conversion without mutating disk files', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeLegacySceneAndPrefab(projectPath);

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

    it('convertProject converts a legacy project in place using only projectPath', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeLegacySceneAndPrefab(projectPath);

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

    it('convert converts a single file without passing enginePath', () => {
        const projectPath = createTempProject();
        tempDirs.push(projectPath);
        writeLegacySceneAndPrefab(projectPath);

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
