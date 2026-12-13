import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { alignPrefabDbUrl, validateCreatePrefabParams } from '../../scene/scene-process/service/prefab/validate-params';

const mockCreateAssetHandler = jest.fn();
const mockSaveAssetHandler = jest.fn();
const mockGetCreateMenuByName = jest.fn();
const mockRefreshAsset = jest.fn();
const mockReimport = jest.fn();
const mockQueryAsset = jest.fn();
const mockEncodeAsset = jest.fn();
const mockAddTask = jest.fn(async (fn: (...args: any[]) => any, args: any[]) => fn(...args));

jest.mock('@cocos/asset-db', () => ({
    refresh: jest.fn(),
    reimport: (...args: unknown[]) => mockReimport(...args),
    queryUrl: jest.fn(() => ''),
    Asset: class {},
}));

jest.mock('../manager/asset-db', () => ({
    __esModule: true,
    default: {
        assetDBInfo: { assets: { readonly: false, target: '' } },
        addTask: (...args: unknown[]) => (mockAddTask as any)(...args),
    },
}));

jest.mock('../manager/asset-handler', () => ({
    __esModule: true,
    default: {
        createAsset: (...args: unknown[]) => mockCreateAssetHandler(...args),
        saveAsset: (...args: unknown[]) => mockSaveAssetHandler(...args),
        getCreateMenuByName: (...args: unknown[]) => mockGetCreateMenuByName(...args),
    },
}));

jest.mock('../asset-config', () => ({
    __esModule: true,
    default: {
        _init: true,
        _assetConfig: { root: '', assetDBList: [] },
        get data() {
            return this._assetConfig;
        },
    },
}));

jest.mock('../manager/query', () => ({
    __esModule: true,
    ASSET_TREE_INFO_DATA_KEYS: [],
    default: {
        queryAsset: (...args: unknown[]) => mockQueryAsset(...args),
        queryUrl: jest.fn(() => ''),
        encodeAsset: (...args: unknown[]) => mockEncodeAsset(...args),
    },
}));

jest.mock('../utils', () => ({
    url2path: (u: string) => u,
    url2uuid: (u: string) => u,
    ensureOutputData: jest.fn(),
    pathToDbUrlIfAssetDBPath: (p: string) => `db://assets/${p.split('/').pop()}`,
    dirnameForDbUrlOrPath: (p: string) => p,
}));

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');
let mockProjectPath = '';

jest.mock('../asset-handler/assets/scene/tscene', () => {
    const actual = jest.requireActual('../asset-handler/assets/scene/tscene');
    return {
        ...actual,
        resolveLiveProjectPaths: () => ({ projectPath: mockProjectPath, enginePath: ENGINE_PATH }),
    };
});

import assetOperation from '../manager/operation';
import { textAssetHost } from '../../scene/main-process/text-asset-host';
import { clearAllLiveMetadataCaches, findImportSibling } from '../asset-handler/assets/scene/tscene';
import { SceneHandler } from '../asset-handler/assets/scene';
import { PrefabHandler } from '../asset-handler/assets/scene/prefab';
import { tsceneToSceneJson } from '../../tscene/decode';
import { semanticDifferences } from '../../tscene/equivalence';
import { clearProjectFormatModeCache } from '../../tscene/format-registry';

describe('Prefab.createPrefabFromNode .tprefab pipeline & build-gate reimport origin', () => {
    const tempDirs: string[] = [];

    beforeEach(() => {
        jest.clearAllMocks();
        clearAllLiveMetadataCaches();
    });

    afterAll(() => {
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('checks the physical model behind nested virtual prefabs, including paths with @', () => {
        const root = mkdtempSync(join(tmpdir(), 'model-prefab-'));
        tempDirs.push(root);
        const source = join(root, 'Hero@lod.fbx');
        const model = { source, url: 'db://assets/Hero@lod.fbx' };
        const child = { source: source + '@mesh@prefab', parent: { source: source + '@mesh', parent: model } };
        mockQueryAsset.mockReturnValueOnce(child).mockReturnValueOnce(child);
        expect(() => textAssetHost.assertSceneOpenTarget('uuid@mesh@prefab', true)).toThrow(/Missing scene or prefab/);
        writeFileSync(source, 'model');
        expect(() => textAssetHost.assertSceneOpenTarget('uuid@mesh@prefab', true)).not.toThrow();
    });

    test('validateCreatePrefabParams accepts .prefab and .tprefab and rejects invalid extensions/prefixes', () => {
        expect(() => validateCreatePrefabParams({ nodePath: 'Root/Hero', dbURL: 'db://assets/Hero.tprefab' })).not.toThrow();
        expect(() => validateCreatePrefabParams({ nodePath: 'Root/Hero', dbURL: 'db://assets/Hero.prefab' })).not.toThrow();
        expect(() => validateCreatePrefabParams({ nodePath: 'Root/Hero', dbURL: 'db://assets/Hero.txt' })).toThrow(/\.prefab.*\.tprefab/);
        expect(() => validateCreatePrefabParams({ nodePath: 'Root/Hero', dbURL: 'assets/Hero.tprefab' })).toThrow(/db:\/\//);
    });

    test('assetOperation.createAsset transcodes serialized prefab JSON into valid .tprefab, supports overwrite, and rejects invalid YAML before writing', async () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-create-tprefab-'));
        tempDirs.push(projectPath);
        mockProjectPath = projectPath;
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }, null, 2), 'utf8');

        const assetConfig = require('../asset-config').default;
        const prevInit = assetConfig._init;
        const prevData = assetConfig._assetConfig;
        assetConfig._init = true;
        assetConfig._assetConfig = {
            root: projectPath,
            assetDBList: [
                { name: 'assets', target: join(projectPath, 'assets') },
                { name: 'internal', target: join(ENGINE_PATH, 'editor', 'assets') },
            ],
        };

        const targetFile = join(projectPath, 'assets/Hero.tprefab');
        const assetDBManager = require('../manager/asset-db').default;
        assetDBManager.assetDBInfo.assets.target = join(projectPath, 'assets');

        const samplePrefabJson = JSON.stringify([
            { __type__: 'cc.Prefab', _name: 'Hero', _objFlags: 0, data: { __id__: 1 }, optimizationPolicy: 0, persistent: false },
            {
                __type__: 'cc.Node',
                _name: 'Hero',
                _objFlags: 0,
                _parent: null,
                _children: [{ __id__: 2 }],
                _active: true,
                _components: [],
                _prefab: { __id__: 4 },
                _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
            },
            {
                __type__: 'cc.Node',
                _name: 'Weapon',
                _objFlags: 0,
                _parent: { __id__: 1 },
                _children: [],
                _active: true,
                _components: [],
                _prefab: { __id__: 3 },
                _lpos: { __type__: 'cc.Vec3', x: 1, y: 2, z: 3 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _layer: 1073741824,
            },
            { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'hero_weapon_fid_01' },
            { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'hero_root_fid_01' },
        ]);

        try {
            jest.spyOn(assetOperation, 'checkValidUrl').mockReturnValue(true);
            jest.spyOn(assetOperation as any, '_refreshAsset').mockImplementation(mockRefreshAsset);
            jest.spyOn(assetOperation as any, '_resolveCreateAssetDir').mockImplementation((dir: unknown) => String(dir));
            mockCreateAssetHandler.mockImplementation(async (opts: any) => {
                writeFileSync(opts.target, opts.content, 'utf8');
                return opts.target;
            });
            mockQueryAsset.mockImplementation((p: string) => {
                if (p === targetFile && existsSync(targetFile) && readFileSync(targetFile, 'utf8').length > 0) {
                    return { uuid: 'uuid-hero', url: 'db://assets/Hero.tprefab', source: targetFile, imported: true, invalid: false };
                }
                return null;
            });
            mockEncodeAsset.mockImplementation((a: any) => ({ uuid: a.uuid, url: a.url, file: a.source, imported: true, invalid: false }));

            // First create from serialized JSON payload (as PrefabNodeService.createPrefabFromNode does)
            const first = await assetOperation.createAsset({ target: targetFile, content: samplePrefabJson, overwrite: true });
            expect(first.uuid).toBe('uuid-hero');
            const diskText = readFileSync(targetFile, 'utf8');
            expect(diskText.trimStart().startsWith('[')).toBe(false);
            expect(diskText).toContain('format: tprefab');
            expect(diskText).toContain('id: hero_weapon_fid_01');

            // Decoded JSON matches original input semantically with identical fileIds
            const decoded = tsceneToSceneJson(diskText, { kind: 'prefab', sceneUuid: 'uuid-hero', assetName: 'Hero' });
            expect(decoded.ok).toBe(true);
            if (decoded.ok) {
                expect(semanticDifferences(JSON.parse(samplePrefabJson), decoded.objects)).toEqual([]);
            }

            // Overwrite with JSON again succeeds without triggering Save conflict
            await expect(assetOperation.createAsset({ target: targetFile, content: samplePrefabJson, overwrite: true })).resolves.toMatchObject({ uuid: 'uuid-hero' });

            // Valid YAML passes directly
            const validYaml = 'format: tprefab\n\n.:\n  name: Hero\n';
            await expect(assetOperation.createAsset({ target: targetFile, content: validYaml, overwrite: true })).resolves.toMatchObject({ uuid: 'uuid-hero' });

            await expect(assetOperation.createAsset({
                target: targetFile, overwrite: true, content: samplePrefabJson, expectedDigest: 'stale',
            })).rejects.toMatchObject({ code: 'SAVE_CONFLICT', phase: 'opened' });
            expect(readFileSync(targetFile, 'utf8')).toBe(validYaml);

            // Invalid YAML throws and never writes to disk
            mockCreateAssetHandler.mockClear();
            await expect(assetOperation.createAsset({ target: targetFile, content: 'format: invalid_header\nfoo: [unclosed', overwrite: true })).rejects.toThrow();
            expect(mockCreateAssetHandler).not.toHaveBeenCalled();
        } finally {
            assetConfig._init = prevInit;
            assetConfig._assetConfig = prevData;
        }
    });

    test('reimportAsset records and cleans up build-gate change origin', async () => {
        let observedOrigin: string | undefined;
        mockQueryAsset.mockReturnValue({ uuid: 'uuid-scene-1', source: '/tmp/S.tscene', imported: true, invalid: false });
        mockReimport.mockImplementation(async (uuid: string) => {
            observedOrigin = assetOperation.changeOriginOf(uuid);
            return { uuid, source: '/tmp/S.tscene', imported: true, invalid: false };
        });
        mockEncodeAsset.mockImplementation((a: any) => ({ uuid: a.uuid, file: a.source }));

        await assetOperation.reimportAsset('uuid-scene-1', { origin: 'build-gate' });
        expect(observedOrigin).toBe('build-gate');
        expect(assetOperation.changeOriginOf('uuid-scene-1')).toBeUndefined();
    });

    test.each(['text', 'json'])('creates matching assets and blocks foreign formats in a %s project', async mode => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-create-tprefab-edge-'));
        tempDirs.push(projectPath);
        mockProjectPath = projectPath;
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: mode }, null, 2), 'utf8');

        const assetConfig = require('../asset-config').default;
        const prevInit = assetConfig._init;
        const prevData = assetConfig._assetConfig;
        assetConfig._init = true;
        assetConfig._assetConfig = {
            root: projectPath,
            assetDBList: [
                { name: 'assets', target: join(projectPath, 'assets') },
                { name: 'internal', target: join(ENGINE_PATH, 'editor', 'assets') },
            ],
        };
        const assetDBManager = require('../manager/asset-db').default;
        assetDBManager.assetDBInfo.assets.target = join(projectPath, 'assets');

        try {
            jest.spyOn(assetOperation, 'checkValidUrl').mockReturnValue(true);
            jest.spyOn(assetOperation as any, '_refreshAsset').mockImplementation(mockRefreshAsset);
            jest.spyOn(assetOperation as any, '_resolveCreateAssetDir').mockImplementation((dir: unknown) => String(dir));
            mockCreateAssetHandler.mockImplementation(async (opts: any) => {
                writeFileSync(opts.target, opts.content, 'utf8');
                return opts.target;
            });
            mockEncodeAsset.mockImplementation((a: any) => ({ uuid: a.uuid, url: a.url, file: a.source, imported: true, invalid: false }));

            const foreign = mode === 'text' ? 'Foreign.prefab' : 'Foreign.tprefab';
            const target = join(projectPath, 'assets', foreign);
            const source = join(projectPath, 'assets', 'Source.txt');
            writeFileSync(source, 'original');
            const asset = { uuid: 'uuid-source', source, url: 'db://assets/Source.txt', isDirectory: () => false, _assetDB: { options: {} } };
            mockQueryAsset.mockReturnValue(asset);
            await expect(assetOperation.createAsset({ target, content: '[]' })).rejects.toThrow(/ASSET_FORMAT_MISMATCH/);
            await expect(assetOperation.moveAsset(source, target)).rejects.toThrow(/ASSET_FORMAT_MISMATCH/);
            await expect(assetOperation.renameAsset(source, foreign)).rejects.toThrow(/ASSET_FORMAT_MISMATCH/);
            mockQueryAsset.mockReturnValue({ ...asset, source: target, url: 'db://assets/' + foreign });
            await expect(assetOperation.saveAsset(target, '[]')).rejects.toThrow(/ASSET_FORMAT_MISMATCH/);
            expect(readFileSync(source, 'utf8')).toBe('original');
            expect(existsSync(target)).toBe(false);
            if (mode === 'json') {
                // 3) Legacy .prefab JSON payload is written verbatim without tscene transcoding
                const legacyTarget = join(projectPath, 'assets/Legacy.prefab');
                const legacyJson = '[{"__type__":"cc.Prefab","_name":"Legacy"}]';
                mockQueryAsset.mockImplementation((p: string) => (
                    existsSync(p) ? { uuid: 'uuid-legacy', url: 'db://assets/Legacy.prefab', source: p, imported: true, invalid: false } : null
                ));
                await expect(assetOperation.createAsset({
                    target: legacyTarget,
                    content: legacyJson,
                    overwrite: true,
                })).resolves.toMatchObject({ uuid: 'uuid-legacy' });
                expect(readFileSync(legacyTarget, 'utf8')).toBe(legacyJson);

                await assetOperation.createAsset({
                    target: legacyTarget,
                    content: JSON.stringify([
                        { __type__: 'cc.Prefab', _name: 'Legacy' },
                        { __type__: 'Hero', speed: 5, __editorExtras__: { tscene: { explicitFields: ['speed'] }, mounted: true } },
                    ]),
                    overwrite: true,
                });
                const written = readFileSync(legacyTarget, 'utf8');
                expect(written).not.toContain('tscene');
                expect(JSON.parse(written)[1]).toEqual({ __type__: 'Hero', speed: 5, __editorExtras__: { mounted: true } });
                return;
            }

            // 1) Buffer YAML payload to .tprefab succeeds
            const bufTarget = join(projectPath, 'assets/FromBuf.tprefab');
            mockQueryAsset.mockImplementation((p: string) => (
                existsSync(p) ? { uuid: 'uuid-buf', url: 'db://assets/FromBuf.tprefab', source: p, imported: true, invalid: false } : null
            ));
            await expect(assetOperation.createAsset({
                target: bufTarget,
                content: Buffer.from('format: tprefab\n\n.:\n  name: FromBuf\n', 'utf8'),
                overwrite: true,
            })).resolves.toMatchObject({ uuid: 'uuid-buf' });
            expect(readFileSync(bufTarget, 'utf8')).toContain('format: tprefab');

            // 2) Sibling format collision (.prefab exists -> creating .tprefab throws before writing)
            const collidePrefab = join(projectPath, 'assets/Collide.prefab');
            const collideTprefab = join(projectPath, 'assets/Collide.tprefab');
            writeFileSync(collidePrefab, '[]', 'utf8');
            mockCreateAssetHandler.mockClear();
            await expect(assetOperation.createAsset({
                target: collideTprefab,
                content: 'format: tprefab\n\n.:\n  name: Collide\n',
                overwrite: true,
            })).rejects.toThrow(/ASSET_FORMAT_COLLISION|Conflicting/i);
            expect(mockCreateAssetHandler).not.toHaveBeenCalled();
        } finally {
            assetConfig._init = prevInit;
            assetConfig._assetConfig = prevData;
        }
    });

    test('renames a text scene by case only, yet still rejects another same-stem sibling', async () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-rename-case-'));
        tempDirs.push(projectPath);
        mockProjectPath = projectPath;
        const assets = join(projectPath, 'assets');
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(assets, { recursive: true });
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }), 'utf8');
        require('../manager/asset-db').default.assetDBInfo.assets.target = assets;
        jest.spyOn(assetOperation as any, '_refreshAsset').mockImplementation(mockRefreshAsset);
        const createSource = (name: string) => {
            const source = join(assets, name);
            writeFileSync(source, 'format: tscene\n');
            writeFileSync(`${source}.meta`, '{}');
            mockQueryAsset.mockReturnValue({ uuid: name, source, url: `db://assets/${name}`, isDirectory: () => false, _assetDB: { options: {} } });
            return source;
        };

        await assetOperation.renameAsset(createSource('main.tscene'), 'Main.tscene', { overwrite: true });
        expect(readdirSync(assets).sort()).toEqual(['Main.tscene', 'Main.tscene.meta']);

        writeFileSync(join(assets, 'Level.scene'), '[]');
        await expect(assetOperation.renameAsset(createSource('other.tscene'), 'level.tscene', { overwrite: true }))
            .rejects.toThrow(/ASSET_FORMAT_COLLISION/);
        expect(existsSync(join(assets, 'other.tscene'))).toBe(true);
    });

    test('scene and prefab imports keep the upstream cache version, and only a file in the other format reports its same-stem sibling', () => {
        expect(SceneHandler.importer).toMatchObject({ version: '1.1.50', versionCode: 2 });
        expect(PrefabHandler.importer).toMatchObject({ version: '1.1.50', versionCode: 2 });

        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-import-sibling-'));
        tempDirs.push(projectPath);
        const assets = join(projectPath, 'assets');
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(assets, { recursive: true });
        for (const name of ['Level.scene', 'Level.fire', 'Hero.prefab', 'Boss.prefab', 'Boss.tprefab']) {
            writeFileSync(join(assets, name), '');
        }
        const sibling = (name: string) => findImportSibling(join(assets, name), name.includes('prefab') ? 'prefab' : 'scene');
        const assetConfig = require('../asset-config').default;
        const prevData = assetConfig._assetConfig;
        assetConfig._assetConfig = { root: projectPath, assetDBList: [] };
        const listDirectory = jest.spyOn(require('node:fs'), 'readdirSync');
        try {
            expect(['Level.scene', 'Level.fire', 'Hero.prefab', 'Boss.prefab'].map(sibling)).toEqual([undefined, undefined, undefined, undefined]);
            expect(listDirectory).not.toHaveBeenCalled();
            expect(sibling('Boss.tprefab')).toBe(join(assets, 'Boss.prefab'));

            writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }), 'utf8');
            clearProjectFormatModeCache(projectPath);
            listDirectory.mockClear();
            expect(['Level.scene', 'Level.fire', 'Hero.prefab', 'Boss.tprefab'].map(sibling)).toEqual([undefined, undefined, undefined, undefined]);
            expect(listDirectory).not.toHaveBeenCalled();
            expect(sibling('Boss.prefab')).toBe(join(assets, 'Boss.tprefab'));
        } finally {
            listDirectory.mockRestore();
            assetConfig._assetConfig = prevData;
        }
    });

    test.each(['text', 'json'])('aligns createAssetByType to the %s project and returns text save receipts', async mode => {
        expect(alignPrefabDbUrl('db://assets/Hero.prefab', 'text')).toBe('db://assets/Hero.tprefab');
        expect(alignPrefabDbUrl('db://assets/Hero.tprefab', 'text')).toBe('db://assets/Hero.tprefab');
        expect(alignPrefabDbUrl('db://assets/Hero.tprefab', 'json')).toBe('db://assets/Hero.prefab');
        expect(alignPrefabDbUrl('db://assets/Hero.prefab', 'json')).toBe('db://assets/Hero.prefab');

        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-align-ext-'));
        tempDirs.push(projectPath);
        mockProjectPath = projectPath;
        mkdirSync(join(projectPath, 'settings'), { recursive: true });
        mkdirSync(join(projectPath, 'assets'), { recursive: true });
        writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: mode }, null, 2), 'utf8');

        const assetConfig = require('../asset-config').default;
        const prevInit = assetConfig._init;
        const prevData = assetConfig._assetConfig;
        assetConfig._init = true;
        assetConfig._assetConfig = {
            root: projectPath,
            assetDBList: [
                { name: 'assets', target: join(projectPath, 'assets') },
                { name: 'internal', target: join(ENGINE_PATH, 'editor', 'assets') },
            ],
        };
        const assetDBManager = require('../manager/asset-db').default;
        assetDBManager.assetDBInfo.assets.target = join(projectPath, 'assets');

        try {
            jest.spyOn(assetOperation, 'checkValidUrl').mockReturnValue(true);
            jest.spyOn(assetOperation as any, '_refreshAsset').mockImplementation(mockRefreshAsset);
            jest.spyOn(assetOperation as any, '_resolveCreateAssetDir').mockImplementation((dir: unknown) => String(dir));
            mockCreateAssetHandler.mockImplementation(async (opts: any) => {
                writeFileSync(opts.target, opts.content ?? '', 'utf8');
                return opts.target;
            });
            mockEncodeAsset.mockImplementation((a: any) => ({ uuid: a.uuid, url: a.url, file: a.source, imported: true, invalid: false }));
            mockQueryAsset.mockImplementation((p: string) => (
                existsSync(p) ? { uuid: `uuid-${p}`, url: `db://assets/${p.split('/').pop()}`, source: p, imported: true, invalid: false } : null
            ));

            if (mode === 'json') {
                // JSON mode: Level.tscene -> Level.scene (not Level.tscene.scene)
                mockGetCreateMenuByName.mockResolvedValueOnce([{
                    handler: 'scene',
                    name: 'scene',
                    fullFileName: 'scene.scene',
                }]);
                const jsonScene = await assetOperation.createAssetByType('scene', join(projectPath, 'assets'), 'Level.tscene', {
                    content: '[{"__type__":"cc.SceneAsset","_name":"Level"}]',
                });
                expect(jsonScene.file).toBe(join(projectPath, 'assets/Level.scene'));
                return;
            }

            // Text mode: Main.scene -> Main.tscene (not Main.scene.tscene)
            mockGetCreateMenuByName.mockResolvedValueOnce([{
                handler: 'scene',
                name: 'scene',
                fullFileName: 'scene.tscene',
            }]);
            const textScene = await assetOperation.createAssetByType('scene', join(projectPath, 'assets'), 'Main.scene', {
                content: 'format: tscene\n\n.:\n  name: Main\n',
            });
            expect(textScene.file).toBe(join(projectPath, 'assets/Main.tscene'));

            // Text mode: Enemy.prefab -> Enemy.tprefab
            mockGetCreateMenuByName.mockResolvedValueOnce([{
                handler: 'prefab',
                name: 'prefab',
                fullFileName: 'prefab.tprefab',
            }]);
            const textPrefab = await assetOperation.createAssetByType('prefab', join(projectPath, 'assets'), 'Enemy.prefab', {
                content: 'format: tprefab\n\n.:\n  name: Enemy\n',
            });
            expect(textPrefab.file).toBe(join(projectPath, 'assets/Enemy.tprefab'));

            // saveAsset returns sourceDigest for .tprefab
            const tprefabSource = join(projectPath, 'assets/Enemy.tprefab');
            let storedDigest = '';
            const fakeAsset: any = {
                uuid: 'uuid-enemy',
                url: 'db://assets/Enemy.tprefab',
                source: tprefabSource,
                imported: true,
                invalid: false,
                meta: { importer: 'prefab' },
                _assetDB: {
                    options: { readonly: false },
                    reimport: jest.fn(async () => {
                        const { computeSourceDigest } = require('../asset-handler/assets/scene/tscene');
                        storedDigest = computeSourceDigest(readFileSync(tprefabSource, 'utf8'));
                    }),
                },
                getData: (key: string) => (key === 'tsceneSourceDigest' ? storedDigest : undefined),
            };
            mockQueryAsset.mockReturnValueOnce(fakeAsset);
            mockSaveAssetHandler.mockImplementationOnce(async (asset: any, content: string) => {
                writeFileSync(asset.source, content, 'utf8');
                return true;
            });
            const saved = await assetOperation.saveAsset('uuid-enemy', 'format: tprefab\n\n.:\n  name: EnemyUpdated\n');
            expect(typeof saved.sourceDigest).toBe('string');
            expect(saved.sourceDigest).toBe(storedDigest);
            expect(saved.sourceDigest!.length).toBe(64);
        } finally {
            assetConfig._init = prevInit;
            assetConfig._assetConfig = prevData;
        }
    });
});
