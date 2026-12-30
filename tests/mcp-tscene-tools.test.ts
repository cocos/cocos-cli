import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockHasOpen = jest.fn();
const mockRpcRequest = jest.fn();
const mockConvertAssets = jest.fn();
const mockRefreshAsset = jest.fn();

jest.mock('../src/core/scene', () => ({
    Scene: {
        hasOpen: (...args: unknown[]) => mockHasOpen(...args),
    },
}));

jest.mock('../src/core/scene/main-process/rpc', () => ({
    Rpc: {
        getInstance: () => ({
            request: (...args: unknown[]) => mockRpcRequest(...args),
        }),
    },
}));

jest.mock('../src/core/assets', () => ({
    assetManager: {
        refreshAsset: (...args: unknown[]) => mockRefreshAsset(...args),
    },
}));

jest.mock('../src/core/tscene', () => ({
    convertAssets: (...args: unknown[]) => mockConvertAssets(...args),
    validate: jest.fn(() => ({ status: 'ok', diagnostics: [], fixes: [] })),
    validateStrict: jest.fn(async () => ({ status: 'ok', diagnostics: [], fixes: [] })),
}));

jest.mock('../src/core/metadata', () => ({
    resolveEngineIdentity: () => ({ enginePath: '/fake/engine' }),
}));

import {
    LIVE_SCENE_AUTHORING_TOOLS,
    shouldExposeTsceneCustomTool,
} from '../src/mcp/project-mode';
import { createTsceneMcpTools } from '../src/mcp/tscene-tools';
import * as packs from '../src/core/packs';
import { setSceneWorkerLifecycle } from '../src/core/scene/main-process/lifecycle-registry';

describe('MCP tscene tool surface & tscene-convert dirty-scene guard', () => {
    const tempDirs: string[] = [];

    beforeEach(() => {
        jest.clearAllMocks();
        mockHasOpen.mockResolvedValue(false);
        mockRpcRequest.mockResolvedValue(false);
        mockConvertAssets.mockReturnValue({ status: 'ok', files: [], diagnostics: [] });
        mockRefreshAsset.mockResolvedValue(undefined);
    });

    afterEach(() => {
        setSceneWorkerLifecycle(null);
    });

    afterAll(() => {
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('tscene-validate write receipts', () => {
        type WriteOptions = { onWrite: (path: string) => void };
        const { validate, validateStrict } = jest.requireMock('../src/core/tscene');
        const assets = jest.requireMock('../src/core/assets');
        const scene = 'assets/Scenes/Main.tscene';
        const prefab = 'assets/Prefabs/Card.tprefab';
        const texture = 'assets/Textures/hero.png';
        const meta = texture + '.meta';
        let projectPath: string;
        let run: ReturnType<typeof createTsceneMcpTools>[number]['handler'];

        beforeEach(() => {
            projectPath = mkdtempSync(join(tmpdir(), 'cocos-mcp-validate-'));
            tempDirs.push(projectPath);
            mkdirSync(join(projectPath, 'assets'));
            assets.assetDBManager = { ready: true, assetDBInfo: { assets: { target: join(projectPath, 'assets') } } };
            run = createTsceneMcpTools(projectPath).find(tool => tool.name === 'tscene-validate')!.handler;
        });

        afterEach(() => {
            delete assets.assetDBManager;
        });

        test('refreshes assets before prefabs before scenes, independent of write order and fixes', async () => {
            validate.mockImplementationOnce(({ onWrite }: WriteOptions) => {
                onWrite(join(projectPath, scene));
                onWrite(prefab);
                onWrite(meta);
                onWrite(scene);
                onWrite(prefab + '.meta');
                return { status: 'valid', fixes: [] };
            });
            expect(await run({ fix: true })).toEqual({
                status: 'valid', fixes: [], refreshStatus: 'refreshed',
                writtenFiles: [scene, prefab, meta, prefab + '.meta'],
                touchedMetas: [meta, prefab + '.meta'],
            });
            expect(mockRefreshAsset.mock.calls).toEqual(
                [texture, prefab, scene].map(path => [join(projectPath, path)]),
            );
        });

        test('reports writes on strict validation failure and continues after a refresh error', async () => {
            validateStrict.mockImplementationOnce(async ({ onWrite }: WriteOptions) => {
                onWrite(scene);
                onWrite(join(projectPath, meta));
                throw new Error('validation interrupted');
            });
            mockRefreshAsset.mockRejectedValueOnce(new Error('refresh interrupted'));
            expect(await run({ strict: true, fix: true })).toEqual({
                status: 'error', message: 'validation interrupted', files: [], diagnostics: [], fixes: [],
                writtenFiles: [scene, meta], touchedMetas: [meta],
                refreshStatus: 'skipped', refreshReason: expect.stringContaining('failed'),
                refreshFailures: [{ file: texture, message: 'refresh interrupted' }],
            });
            expect(mockRefreshAsset.mock.calls).toEqual([[join(projectPath, texture)], [join(projectPath, scene)]]);
        });

        test('retains the validation result when the asset pipeline cannot load', async () => {
            const load = packs.importPackModule;
            const spy = jest.spyOn(packs, 'importPackModule').mockImplementation((pack, name) =>
                pack === 'asset-pipeline' ? Promise.reject(new Error('pack unavailable')) : load(pack, name));
            validate.mockImplementationOnce(({ onWrite }: WriteOptions) => {
                onWrite(meta);
                return { status: 'invalid' };
            });
            try {
                expect(await run({ fix: true })).toEqual({
                    status: 'invalid', writtenFiles: [meta], touchedMetas: [meta],
                    refreshStatus: 'skipped', refreshReason: expect.stringContaining('unavailable'),
                    refreshFailures: [{ file: texture, message: 'pack unavailable' }],
                });
                expect(mockRefreshAsset).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });

        test.each(['different', 'unready', 'symlink'])('checks AssetDB mount before refreshing (%s)', async kind => {
            const target = join(projectPath, 'mount');
            if (kind === 'different') mkdirSync(target);
            else symlinkSync(join(projectPath, 'assets'), target, process.platform === 'win32' ? 'junction' : 'dir');
            assets.assetDBManager = { ready: kind !== 'unready', assetDBInfo: { assets: { target } } };
            validate.mockImplementationOnce(({ onWrite }: WriteOptions) => {
                onWrite(meta);
                return { status: 'valid' };
            });
            const result = await run({ fix: true });
            expect(result).toMatchObject({
                writtenFiles: [meta], touchedMetas: [meta], refreshStatus: kind === 'symlink' ? 'refreshed' : 'skipped',
            });
            if (kind !== 'symlink') expect(result.refreshReason).toMatch(/AssetDB/);
            expect(mockRefreshAsset.mock.calls).toEqual(kind === 'symlink' ? [[join(projectPath, texture)]] : []);
        });

        test('reports a missing refresh function without losing written files', async () => {
            const manager = assets.assetManager;
            assets.assetManager = {};
            validate.mockImplementationOnce(({ onWrite }: WriteOptions) => {
                onWrite(scene);
                return { status: 'valid' };
            });
            try {
                expect(await run({ fix: true })).toMatchObject({
                    writtenFiles: [scene], refreshStatus: 'skipped', refreshReason: expect.stringContaining('refreshAsset'),
                });
            } finally {
                assets.assetManager = manager;
            }
        });

        test('compares Windows mounts case-insensitively and normalizes drive-qualified write receipts', async () => {
            const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
            const project = 'C:\\Games\\Demo';
            const written = project + '\\assets\\Textures\\hero.png.meta';
            assets.assetDBManager = { ready: true, assetDBInfo: { assets: { target: 'c:\\games\\DEMO\\ASSETS' } } };
            validate.mockImplementationOnce(({ onWrite }: WriteOptions) => {
                onWrite(written);
                return { status: 'valid' };
            });
            try {
                // Use Windows path rules even when Jest runs on macOS.
                Object.defineProperty(process, 'platform', { value: 'win32' });
                jest.doMock('node:path', () => jest.requireActual('node:path').win32);
                jest.doMock('../src/core/packs', () => ({
                    importPackModule: async (_pack: string, name: string) =>
                        name === 'core/assets' ? assets : { validate, prepareFormatDefaults: jest.fn() },
                }));
                jest.doMock('../src/global', () => ({ GlobalPaths: { enginePath: 'C:\\Engine' } }));
                await jest.isolateModulesAsync(async () => {
                    const tools: typeof import('../src/mcp/tscene-tools') = require('../src/mcp/tscene-tools');
                    const validateTool = tools.createTsceneMcpTools(project).find(tool => tool.name === 'tscene-validate')!;
                    expect(await validateTool.handler({ fix: true })).toMatchObject({ writtenFiles: [meta], touchedMetas: [meta] });
                    expect(mockRefreshAsset.mock.calls).toEqual([[written.slice(0, -5)]]);
                });
            } finally {
                Object.defineProperty(process, 'platform', platform);
                jest.dontMock('node:path');
                jest.dontMock('../src/core/packs');
                jest.dontMock('../src/global');
            }
        });

        test('reports no refresh for read-only validation and rethrows errors before the first write', async () => {
            const report = { status: 'valid', files: [] };
            validate.mockReturnValueOnce(report);
            expect(await run({})).toEqual({ ...report, refreshStatus: 'not-needed' });
            validateStrict.mockRejectedValueOnce(new Error('validation failed'));
            await expect(run({ fix: true, strict: true })).rejects.toThrow('validation failed');
            expect(await run({ fix: true })).toMatchObject({ writtenFiles: [], touchedMetas: [], refreshStatus: 'not-needed' });
            expect(mockRefreshAsset).not.toHaveBeenCalled();
        });

        test('rejects explicit empty files: [] in both schema and handler without scanning or writing (NEW-1a)', async () => {
            const tool = createTsceneMcpTools(projectPath).find(t => t.name === 'tscene-validate')!;
            expect(tool.inputSchema.files.safeParse([]).success).toBe(false);
            expect(tool.inputSchema.files.safeParse(undefined).success).toBe(true);
            expect(tool.inputSchema.files.safeParse([scene]).success).toBe(true);

            const res = await tool.handler({ files: [], fix: true });
            expect(res).toMatchObject({ status: 'error', refreshStatus: 'not-needed' });
            expect(validate).not.toHaveBeenCalled();
            expect(validateStrict).not.toHaveBeenCalled();
            expect(mockRefreshAsset).not.toHaveBeenCalled();
        });

        test('refreshes .meta-only .tprefab alias writes in tier 0 before dependent .tprefab source writes (C-Fmt-6)', async () => {
            const enemy = 'assets/Prefabs/Enemy.tprefab';
            const weapon = 'assets/Prefabs/Weapon.tprefab';
            validate.mockImplementationOnce(({ onWrite }: WriteOptions) => {
                onWrite(enemy);
                onWrite(weapon + '.meta');
                return { status: 'valid', fixes: [] };
            });
            const res = await run({ fix: true });
            expect(res).toMatchObject({
                status: 'valid',
                refreshStatus: 'refreshed',
                writtenFiles: [enemy, weapon + '.meta'],
                touchedMetas: [weapon + '.meta'],
            });
            expect(mockRefreshAsset.mock.calls).toEqual([
                [join(projectPath, weapon)],
                [join(projectPath, enemy)],
            ]);
        });
    });

    test('project-mode classifies scene queries separately from authoring and restricts custom tools to tscene-validate', () => {
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-query-current')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-query-all-component')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.size).toBe(21);

        expect(shouldExposeTsceneCustomTool('tscene-validate', 'text')).toBe(true);
        expect(shouldExposeTsceneCustomTool('tscene-convert', 'text')).toBe(false);
        expect(shouldExposeTsceneCustomTool('tscene-validate', 'json')).toBe(false);
        expect(shouldExposeTsceneCustomTool('tscene-convert', 'json')).toBe(false);
    });

    test('tscene-convert refuses inPlace when open scene is dirty, allows dryRun, allows clean open scene, and proceeds when RPC unavailable', async () => {
        const proj = mkdtempSync(join(tmpdir(), 'cocos-mcp-convert-'));
        tempDirs.push(proj);
        mkdirSync(join(proj, 'assets'), { recursive: true });
        writeFileSync(join(proj, 'assets/Main.scene'), '[]', 'utf8');

        const tools = createTsceneMcpTools(proj);
        const convertTool = tools.find((t) => t.name === 'tscene-convert');
        expect(convertTool).toBeDefined();

        // 1) Open + dirty + inPlace + !dryRun -> refused before convertAssets runs
        mockHasOpen.mockResolvedValueOnce(true);
        mockRpcRequest.mockResolvedValueOnce(true);
        const blocked = await convertTool!.handler({ inPlace: true, dryRun: false, to: 'text' });
        expect(blocked.status).toBe('error');
        expect(String(blocked.message)).toMatch(/unsaved changes/i);
        expect(mockConvertAssets).not.toHaveBeenCalled();

        // 2) Open + dirty + inPlace + dryRun: true -> skips dirty guard and calls convertAssets
        const dryRes = await convertTool!.handler({ inPlace: true, dryRun: true, to: 'text' });
        expect(dryRes.status).toBe('ok');
        expect(mockHasOpen).toHaveBeenCalledTimes(1); // still only from the first call
        expect(mockConvertAssets).toHaveBeenCalledTimes(1);
        expect(mockRefreshAsset).not.toHaveBeenCalled();

        // 3) Open + clean + inPlace -> proceeds and refreshes assets if mutated
        mockHasOpen.mockResolvedValueOnce(true);
        mockRpcRequest.mockResolvedValueOnce(false);
        mockConvertAssets.mockReturnValueOnce({
            status: 'ok',
            files: [{ from: 'assets/Main.scene', to: 'assets/Main.tscene' }],
            diagnostics: [],
        });
        const cleanRes = await convertTool!.handler({ inPlace: true, dryRun: false, to: 'text' });
        expect(cleanRes.status).toBe('ok');
        expect(mockRefreshAsset).toHaveBeenCalledTimes(1);

        // 4) Standalone context (Scene.hasOpen throws) -> falls through cleanly
        mockHasOpen.mockRejectedValueOnce(new Error('Scene process not running'));
        const standaloneRes = await convertTool!.handler({ inPlace: true, dryRun: false, to: 'text' });
        expect(standaloneRes.status).toBe('ok');
        expect(mockConvertAssets).toHaveBeenCalledTimes(3);
    });

    test('an aborted in-place conversion skips asset refresh and preserves the scene to reopen', async () => {
        const proj = mkdtempSync(join(tmpdir(), 'cocos-mcp-convert-'));
        tempDirs.push(proj);
        mkdirSync(join(proj, 'assets'));
        const clearReopenOnStart = jest.fn();
        setSceneWorkerLifecycle({ clearReopenOnStart } as any);
        const convertTool = createTsceneMcpTools(proj).find(tool => tool.name === 'tscene-convert')!;
        const report = { status: 'incomplete', committed: false, files: [{ target: 'assets/Main.scene' }] };
        mockConvertAssets.mockReturnValueOnce(report);

        await expect(convertTool.handler({ inPlace: true, dryRun: false, to: 'json' })).resolves.toEqual(report);
        expect(mockRefreshAsset).not.toHaveBeenCalled();
        expect(clearReopenOnStart).not.toHaveBeenCalled();
    });

    test('retains the in-place conversion report when the scene pack cannot load', async () => {
        const proj = mkdtempSync(join(tmpdir(), 'cocos-mcp-convert-'));
        tempDirs.push(proj);
        mkdirSync(join(proj, 'assets'));
        const convertTool = createTsceneMcpTools(proj).find(tool => tool.name === 'tscene-convert')!;
        const report = { status: 'ok', files: [{ from: 'assets/Main.scene', to: 'assets/Main.tscene' }], diagnostics: [] };
        mockConvertAssets.mockReturnValueOnce(report);
        const load = packs.importPackModule;
        const spy = jest.spyOn(packs, 'importPackModule').mockImplementation((pack, name) =>
            pack === 'scene' ? Promise.reject(new Error('pack unavailable')) : load(pack, name));
        try {
            await expect(convertTool.handler({ inPlace: true, to: 'text' })).resolves.toEqual(report);
            expect(mockRefreshAsset).toHaveBeenCalledTimes(1);
            expect(spy).toHaveBeenCalledWith('scene', 'core/scene/main-process/lifecycle-registry');
        } finally {
            spy.mockRestore();
        }
    });

    test('an in-place conversion forgets the document a stopped scene worker would have reopened', async () => {
        const proj = mkdtempSync(join(tmpdir(), 'cocos-mcp-convert-'));
        tempDirs.push(proj);
        mkdirSync(join(proj, 'assets'), { recursive: true });
        const clearReopenOnStart = jest.fn();
        setSceneWorkerLifecycle({ clearReopenOnStart } as any);
        const convertTool = createTsceneMcpTools(proj).find((t) => t.name === 'tscene-convert')!;
        const converted = { status: 'ok', files: [{ from: 'assets/Main.scene', to: 'assets/Main.tscene' }], diagnostics: [] };

        // Previews, refusals, failures and conversions that change nothing leave it alone.
        mockConvertAssets.mockReturnValueOnce(converted);
        await convertTool.handler({ inPlace: true, dryRun: true, to: 'text' });
        mockConvertAssets.mockReturnValueOnce(converted);
        await convertTool.handler({ inPlace: false, to: 'text' });
        mockConvertAssets.mockReturnValueOnce({ status: 'error', files: [], diagnostics: [] });
        await convertTool.handler({ inPlace: true, to: 'text' });
        mockConvertAssets.mockReturnValueOnce({ status: 'ok', files: [], diagnostics: [] });
        await convertTool.handler({ inPlace: true, to: 'text' });
        mockHasOpen.mockResolvedValueOnce(true);
        mockRpcRequest.mockResolvedValueOnce(true);
        await convertTool.handler({ inPlace: true, to: 'text' });
        expect(clearReopenOnStart).not.toHaveBeenCalled();

        mockConvertAssets.mockReturnValueOnce(converted);
        await convertTool.handler({ inPlace: true, to: 'text' });
        expect(mockRefreshAsset).toHaveBeenCalledTimes(1);
        expect(clearReopenOnStart).toHaveBeenCalledTimes(1);
        expect(mockRefreshAsset.mock.invocationCallOrder[0]).toBeLessThan(clearReopenOnStart.mock.invocationCallOrder[0]);
    });
});
