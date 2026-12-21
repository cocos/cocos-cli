const mockEnsureEngineParts = jest.fn(async (_names: readonly string[], _options?: { enginePath?: string }) => [] as string[]);
const mockFork = jest.fn((..._args: unknown[]): never => { throw new Error('fork refused by the test'); });

jest.mock('../../engine/parts', () => ({ ensureEngineParts: mockEnsureEngineParts }));
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), fork: mockFork }));
jest.mock('../../../server', () => ({ getServerUrl: () => 'http://127.0.0.1:0' }));
jest.mock('../../../server/utils', () => ({ getAvailablePort: async (port: number) => port }));
jest.mock('../main-process/rpc', () => ({ Rpc: class { } }));
jest.mock('../main-process/messages', () => ({ disposeModuleMessages: jest.fn(), listenModuleMessages: jest.fn() }));

import { SceneWorker } from '../main-process/scene-worker';

describe('starting the scene process on an engine assembled from parts', () => {
    let log: jest.SpyInstance;
    let error: jest.SpyInstance;
    beforeEach(() => {
        mockEnsureEngineParts.mockClear();
        mockFork.mockClear();
        log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => { log.mockRestore(); error.mockRestore(); });

    // Scene.startupWorker 直接调 sceneWorker.start，不经过 Launcher：分包的检查在 start 里，哪条路进来都过它
    it('installs the parts the scene and the packs it depends on read, in the engine it was given, before the process is started', async () => {
        expect(await new SceneWorker().start('/engines/4.0.0', '/project')).toBe(false);
        expect(mockEnsureEngineParts).toHaveBeenCalledTimes(1);
        const [names, options] = mockEnsureEngineParts.mock.calls[0];
        expect([...names].sort()).toEqual(['browser-engine', 'core']);
        expect(options).toEqual({ enginePath: '/engines/4.0.0' });
        expect(mockFork).toHaveBeenCalledTimes(1);
        expect(mockEnsureEngineParts.mock.invocationCallOrder[0]).toBeLessThan(mockFork.mock.invocationCallOrder[0]);
    });

    it('does not start the process when a part cannot be installed', async () => {
        mockEnsureEngineParts.mockRejectedValueOnce(new Error('Engine registry has no part browser-engine of engine 4.0.0'));
        await expect(new SceneWorker().start('/engines/4.0.0', '/project')).rejects.toThrow('has no part browser-engine');
        expect(mockFork).not.toHaveBeenCalled();
    });
});
