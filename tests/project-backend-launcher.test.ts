import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockConfiguration = jest.fn(async () => undefined);
const mockProjectOpen = jest.fn(async () => true);
const mockProjectClose = jest.fn(async () => true);
const mockScriptInit = jest.fn(async () => undefined);
const mockScriptClose = jest.fn(async () => undefined);
const mockAssetsInit = jest.fn(async () => undefined);
const mockAssetsStart = jest.fn(async () => undefined);
const mockAssetsStop = jest.fn(async () => undefined);
const mockServerStart = jest.fn(async () => undefined);
const mockServerStop = jest.fn(async () => undefined);
const mockSceneStart = jest.fn(async () => undefined);
const mockSceneStop = jest.fn(async () => true);
const mockEngineInit = jest.fn(async () => undefined);
const mockBuildCoreInit = jest.fn(async (_platforms?: string[]) => undefined);
const mockBuildMiddleware = jest.fn();
const mockSessionEnsure = jest.fn(async (_options: { project: string; allowedOrigins?: string[] }) => undefined);
const mockSessionClose = jest.fn(async () => undefined);
const mockMcpUnregister = jest.fn(async () => undefined);
const mockLibServerStop = jest.fn(async () => undefined);
const mockEnsureEngineParts = jest.fn(async (_names: readonly string[]) => [] as string[]);
const callOrder = (...mocks: jest.Mock[]) => mocks.map(mock => mock.mock.invocationCallOrder[0]);
const ascending = (order: number[]) => [...order].sort((a, b) => a - b);
const mockMetadataPrepare = jest.fn(async (_input: unknown) => undefined);
const mockFormatDefaultsPrepare = jest.fn(async (_input: unknown) => undefined);
jest.mock('../src/core/base/utils', () => ({ __esModule: true, default: { Path: { register: jest.fn() } } }));
jest.mock('../src/core/base/console', () => ({ newConsole: { init: jest.fn(), record: jest.fn() } }));
jest.mock('../src/global', () => ({ GlobalPaths: { enginePath: 'engine' }, GlobalConfig: {} }));
jest.mock('../src/server', () => ({ startServer: mockServerStart, stopServer: mockServerStop }));
jest.mock('../src/core/engine/selection', () => ({ selectProjectEngine: jest.fn(async () => ({ path: 'engine', version: '4.0.0-beta.0' })) }));
jest.mock('../workflow/engine-compatibility', () => ({ checkEngineCompatibility: jest.fn() }));
jest.mock('../src/core/engine/parts', () => ({ ensureEngineParts: mockEnsureEngineParts, describeEngineParts: () => ({ managed: false }) }));
jest.mock('../src/core/configuration', () => ({ configurationManager: { initialize: mockConfiguration } }));
jest.mock('../src/core/project', () => ({ __esModule: true, default: { open: mockProjectOpen, close: mockProjectClose } }));
jest.mock('../src/core/engine', () => ({ initEngine: mockEngineInit, Engine: { getConfig: () => ({ includeModules: [] }), getInfo: () => ({ typescript: { path: 'ts' } }) } }));
jest.mock('../src/core/scripting', () => ({ __esModule: true, default: { initialize: mockScriptInit, close: mockScriptClose, projectPath: 'project' } }));
jest.mock('../src/core/scripting/programming/FacetInstance', () => ({ createProgrammingFacet: jest.fn(async () => undefined) }));
jest.mock('../src/core/assets', () => ({ initAssetDB: mockAssetsInit, startAssetDB: mockAssetsStart, stopAssetDB: mockAssetsStop }));
jest.mock('../src/core/builder/core', () => ({ initBuildCore: mockBuildCoreInit }));
jest.mock('../src/core/builder', () => ({ registerBuildMiddleware: mockBuildMiddleware }));
jest.mock('../src/core/scene', () => ({ startupScene: mockSceneStart }));
jest.mock('../src/core/scene/main-process/scene-worker', () => ({ sceneWorker: { stop: mockSceneStop } }));
jest.mock('../src/core/scene/session/owned-session', () => ({ ensureOwnedSceneSession: mockSessionEnsure, closeOwnedSceneSession: mockSessionClose }));
jest.mock('../src/lib/mcp/mcp', () => ({ unregister: mockMcpUnregister }));
jest.mock('../src/lib/server/server', () => ({ stop: mockLibServerStop }));
jest.mock('../src/core/metadata', () => ({ MetadataProvider: { prepare: mockMetadataPrepare } }));
jest.mock('../src/core/tscene/defaults', () => ({ prepareFormatDefaults: mockFormatDefaultsPrepare }));
import Launcher from '../src/core/launcher';
import { ProjectBackendLease, discoverProjectBackend, ensureProjectOwnership, queryProjectBackend, releaseProjectOwnership } from '../src/core/project-backend/ownership';
import { getSceneWorkerLifecycle, setSceneWorkerLifecycle } from '../src/core/scene/main-process/lifecycle-registry';

describe('Launcher ownership boundary', () => {
    let project: string;
    let launcher: Launcher;
    beforeEach(async () => { jest.clearAllMocks(); project = await mkdtemp(join(tmpdir(), 'cocos-launcher-owner-')); launcher = new Launcher(project); });
    afterEach(async () => { await launcher.close(); setSceneWorkerLifecycle(null); await rm(project, { recursive: true, force: true }); });

    it('starts with a fresh control endpoint even when another backend exists for the project', async () => {
        const existing = await ProjectBackendLease.acquire(project);
        try {
            await launcher.startup();
            expect(mockConfiguration).toHaveBeenCalledTimes(1);
            expect(mockAssetsInit).toHaveBeenCalledTimes(1);
            expect(mockScriptInit).toHaveBeenCalledTimes(1);
            expect(mockSceneStart).toHaveBeenCalledTimes(1);
            expect(mockProjectClose).not.toHaveBeenCalled();
            expect((await discoverProjectBackend(project))?.url).not.toBe(existing.descriptor.url);
            expect((await queryProjectBackend(existing.descriptor))?.ownerId).toBe(existing.descriptor.ownerId);
        } finally { await existing.release(); }
    });

    it('classifies configuration failures and preserves specific startup codes', async () => {
        mockConfiguration.mockRejectedValueOnce(new Error('invalid configuration'));
        await expect(launcher.startup()).rejects.toMatchObject({ code: 'PROJECT_CONFIG_INVALID' });
        launcher = new Launcher(project);
        mockServerStart.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EADDRINUSE' }));
        await expect(launcher.startup()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    });

    it('shares concurrent startup calls and releases only after writer cleanup', async () => {
        await Promise.all([launcher.startup(), launcher.startup()]);
        expect(mockAssetsStart).toHaveBeenCalledTimes(1);
        expect(mockSceneStart).toHaveBeenCalledTimes(1);
        expect((await discoverProjectBackend(project))?.state).toBe('ready');
        mockAssetsStop.mockImplementationOnce(async () => {
            expect((await discoverProjectBackend(project))?.state).toBe('stopping');
        });
        await launcher.close();
        expect(mockSceneStop).toHaveBeenCalledTimes(1);
        expect(mockScriptClose).toHaveBeenCalledTimes(1);
        expect(await discoverProjectBackend(project)).toBeNull();
        await expect(launcher.startup()).rejects.toThrow('closed');
    });

    it('starts packs in dependency order and stops them in reverse around the server', async () => {
        await launcher.startup(undefined, { allowedOrigins: ['vscode-webview://editor'] });
        const started = [mockConfiguration, mockProjectOpen, mockEngineInit, mockScriptInit, mockAssetsInit, mockAssetsStart, mockServerStart, mockBuildCoreInit, mockBuildMiddleware, mockSceneStart, mockSessionEnsure];
        expect(callOrder(...started)).toEqual(ascending(callOrder(...started)));
        expect(mockBuildCoreInit).toHaveBeenCalledWith(undefined);
        expect(mockSessionEnsure).toHaveBeenCalledWith(expect.objectContaining({ allowedOrigins: ['vscode-webview://editor'] }));
        await launcher.close();
        const stopped = [mockSessionClose, mockSceneStop, mockServerStop, mockAssetsStop, mockScriptClose, mockProjectClose];
        expect(callOrder(...stopped)).toEqual(ascending(callOrder(...stopped)));
        for (const mock of [...started, ...stopped]) expect(mock).toHaveBeenCalledTimes(1);
    });

    it('installs the engine parts of the packs it is about to start', async () => {
        await launcher.import();
        expect(mockEnsureEngineParts.mock.calls.map(([names]) => names)).toEqual([['core']]);
        expect(mockEnsureEngineParts.mock.invocationCallOrder[0]).toBeLessThan(mockEngineInit.mock.invocationCallOrder[0]);
        await launcher.close();

        jest.clearAllMocks();
        launcher = new Launcher(project);
        await launcher.startup();
        // 浏览器用的那份编辑器引擎到启动预览和场景时才要
        expect(mockEnsureEngineParts.mock.calls.map(([names]) => names)).toEqual([['core'], ['core', 'browser-engine']]);
        expect(mockEnsureEngineParts.mock.invocationCallOrder[1]).toBeGreaterThan(mockAssetsStart.mock.invocationCallOrder[0]);
        expect(mockEnsureEngineParts.mock.invocationCallOrder[1]).toBeLessThan(mockSceneStart.mock.invocationCallOrder[0]);
    });

    it('stops only the packs it started', async () => {
        await launcher.import();
        await launcher.close();
        expect(mockAssetsStop).toHaveBeenCalledTimes(1);
        expect(mockScriptClose).toHaveBeenCalledTimes(1);
        expect(mockProjectClose).toHaveBeenCalledTimes(1);
        for (const mock of [mockServerStart, mockBuildCoreInit, mockBuildMiddleware, mockSceneStart, mockSessionClose, mockSceneStop, mockServerStop]) expect(mock).not.toHaveBeenCalled();
    });

    it('keeps stopping the remaining packs and retains ownership when one fails', async () => {
        await launcher.startup();
        mockSceneStop.mockResolvedValueOnce(false);
        await expect(launcher.close()).rejects.toThrow('Scene worker did not stop');
        expect(mockAssetsStop).toHaveBeenCalledTimes(1);
        expect(mockScriptClose).toHaveBeenCalledTimes(1);
        expect((await discoverProjectBackend(project))?.state).toBe('failed');
        // 关闭失败后这个进程按设计不再能接管别的工程；这里手动还原，后面的用例才能继续
        await releaseProjectOwnership(await ensureProjectOwnership(project));
        (Launcher as unknown as { active?: Launcher }).active = undefined;
        launcher = new Launcher(project);
    });

    it('prepares text scene metadata only for a text-format project, after the engine and before scripts and assets', async () => {
        await launcher.import();
        expect(mockMetadataPrepare).not.toHaveBeenCalled();
        expect(mockFormatDefaultsPrepare).not.toHaveBeenCalled();
        await launcher.close();

        jest.clearAllMocks();
        await mkdir(join(project, 'settings'));
        await writeFile(join(project, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat: 'text' }));
        launcher = new Launcher(project);
        await launcher.import();
        expect(mockMetadataPrepare).toHaveBeenCalledTimes(1);
        expect(mockFormatDefaultsPrepare).toHaveBeenCalledTimes(1);
        expect(mockFormatDefaultsPrepare).toHaveBeenCalledWith(expect.objectContaining({ enginePath: 'engine' }));
        const prepared = [mockEngineInit, mockMetadataPrepare, mockFormatDefaultsPrepare, mockScriptInit, mockAssetsInit];
        expect(callOrder(...prepared)).toEqual(ascending(callOrder(...prepared)));
    });

    it('leaves the scene worker policy to auto and reports no shared session by default', async () => {
        await launcher.startup();
        expect(mockSceneStart).toHaveBeenCalledWith('engine', expect.any(String), { mode: undefined, idleMs: undefined, sharedSession: false });
    });

    it('passes an explicit scene worker policy through to the scene startup', async () => {
        await launcher.startup(undefined, { sceneWorker: 'lazy', sceneIdleMs: 2000 });
        expect(mockSceneStart).toHaveBeenCalledWith('engine', expect.any(String), { mode: 'lazy', idleMs: 2000, sharedSession: false });
    });

    it.each<[string, { allowedOrigins?: string[]; sharedSession?: boolean }, boolean]>([
        ['allowed origins', { allowedOrigins: ['vscode-webview://editor'] }, true],
        ['an explicit flag', { sharedSession: true }, true],
        ['an empty origin list', { allowedOrigins: [] }, false],
    ])('treats %s as a shared session: %o', async (_name, options, shared) => {
        await launcher.startup(undefined, options);
        expect(mockSceneStart).toHaveBeenCalledWith('engine', expect.any(String), { mode: undefined, idleMs: undefined, sharedSession: shared });
    });

    it('disposes the worker lifecycle before stopping the worker object, and forgets it', async () => {
        await launcher.startup();
        const order: string[] = [];
        const dispose = jest.fn(async () => { order.push('lifecycle'); });
        setSceneWorkerLifecycle({ dispose } as any);
        mockSceneStop.mockImplementationOnce(async () => { order.push('worker'); return true; });
        await launcher.close();
        expect(order).toEqual(['lifecycle', 'worker']);
        expect(getSceneWorkerLifecycle()).toBeNull();
        expect(await discoverProjectBackend(project)).toBeNull();
    });

    it('keeps ownership when the lifecycle cannot confirm that its worker stopped', async () => {
        await launcher.startup();
        setSceneWorkerLifecycle({ dispose: jest.fn(async () => { throw new Error('Scene worker stop could not confirm exit'); }) } as any);
        try {
            await expect(launcher.close()).rejects.toThrow('could not confirm exit');
            // A worker that may still be writing is not stopped a second way, and the project stays owned.
            expect(mockSceneStop).not.toHaveBeenCalled();
            expect((await discoverProjectBackend(project))?.state).toBe('failed');
        } finally {
            // This owner cannot finish its shutdown any more: release what it holds so later tests can start.
            const lease = (launcher as unknown as { ownership?: ProjectBackendLease }).ownership;
            if (lease) await releaseProjectOwnership(lease);
            (Launcher as unknown as { active?: Launcher }).active = undefined;
            launcher = new Launcher(project);
        }
    });

    it('cleans partial initialization and allows a replacement owner after failure', async () => {
        mockScriptInit.mockRejectedValueOnce(new Error('script startup failed'));
        await expect(launcher.startup()).rejects.toThrow('script startup failed');
        expect(mockScriptClose).toHaveBeenCalledTimes(1);
        expect(mockProjectClose).toHaveBeenCalledTimes(1);
        expect(mockAssetsInit).not.toHaveBeenCalled();
        const next = await ProjectBackendLease.acquire(project);
        await next.release();
    });
});

describe('Low-level SDK ownership shutdown', () => {
    let project: string;
    beforeEach(async () => { jest.clearAllMocks(); project = await mkdtemp(join(tmpdir(), 'cocos-sdk-owner-')); });
    afterEach(async () => { await rm(project, { recursive: true, force: true }); });

    it('stops every pack in reverse order around the server and releases ownership', async () => {
        const lease = await ensureProjectOwnership(project);
        await lease.requestShutdown();
        const stopped = [mockSessionClose, mockSceneStop, mockMcpUnregister, mockLibServerStop, mockServerStop, mockAssetsStop, mockScriptClose];
        expect(callOrder(...stopped)).toEqual(ascending(callOrder(...stopped)));
        for (const mock of stopped) expect(mock).toHaveBeenCalledTimes(1);
        expect(mockProjectClose).not.toHaveBeenCalled();
        expect(await discoverProjectBackend(project)).toBeNull();
    });

    it('reports every failure and retains ownership', async () => {
        const lease = await ensureProjectOwnership(project);
        mockSessionClose.mockRejectedValueOnce(new Error('session stuck'));
        mockAssetsStop.mockRejectedValueOnce(new Error('assets stuck'));
        const failure = await lease.requestShutdown().catch(error => error);
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors.map((error: Error) => error.message)).toEqual(['session stuck', 'assets stuck']);
        expect(mockSceneStop).toHaveBeenCalledTimes(1);
        expect(mockScriptClose).toHaveBeenCalledTimes(1);
        expect((await discoverProjectBackend(project))?.state).toBe('failed');
        await releaseProjectOwnership(lease);
    });
});
