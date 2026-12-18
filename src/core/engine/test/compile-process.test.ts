import { EventEmitter } from 'events';

const mockEnsureEngineParts = jest.fn(async (_names: readonly string[], _options?: { enginePath?: string }) => [] as string[]);
const mockFork = jest.fn();

jest.mock('../parts', () => ({ ensureEngineParts: mockEnsureEngineParts }));
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), fork: mockFork }));
jest.mock('../../../global', () => ({ GlobalPaths: { enginePath: '/engines/selected' } }));

import { startCompileEngineProcess } from '../compile-process';

describe('compiling an engine assembled from parts', () => {
    let log: jest.SpyInstance;
    beforeEach(() => {
        mockEnsureEngineParts.mockClear();
        mockFork.mockReset();
        log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => { log.mockRestore(); });

    // Engine.startEngineCompilation 不经过构建任务，也不经过 Launcher：源码分包在这里装
    it('installs the engine source, with what it needs, before the compile process is started', async () => {
        mockFork.mockImplementation(() => {
            const worker = Object.assign(new EventEmitter(), { send: () => setImmediate(() => worker.emit('message', { type: 'done' })) });
            return worker;
        });
        await startCompileEngineProcess(false, '/engines/4.0.0');
        expect(mockEnsureEngineParts.mock.calls).toEqual([[['source'], { enginePath: '/engines/4.0.0' }]]);
        expect(mockFork).toHaveBeenCalledTimes(1);
        expect(mockEnsureEngineParts.mock.invocationCallOrder[0]).toBeLessThan(mockFork.mock.invocationCallOrder[0]);

        await startCompileEngineProcess();
        expect(mockEnsureEngineParts.mock.calls[1]).toEqual([['source'], { enginePath: '/engines/selected' }]);
    });

    it('does not start the compile process when the source cannot be installed', async () => {
        mockEnsureEngineParts.mockRejectedValueOnce(new Error('no engine registry is configured'));
        await expect(startCompileEngineProcess(false, '/engines/4.0.0')).rejects.toThrow('no engine registry is configured');
        expect(mockFork).not.toHaveBeenCalled();
    });
});
