const mockStartup = jest.fn(async (..._args: unknown[]) => undefined);
const mockClose = jest.fn(async () => undefined);
const mockFormatDefaultsPrepare = jest.fn(async () => undefined);
jest.mock('../src/api', () => ({ CocosAPI: { create: async () => ({ startup: mockStartup, close: mockClose }) } }));
jest.mock('../src/server', () => ({ register: jest.fn() }));
jest.mock('../src/server/server', () => ({ serverService: { url: 'http://127.0.0.1:9527' } }));
jest.mock('../src/mcp/mcp.middleware', () => ({ McpMiddleware: class { getMiddlewareContribution() { return {}; } } }));
jest.mock('../src/core/project-backend/runtime', () => ({ publishMcpEndpoint: jest.fn(async () => undefined) }));
jest.mock('../src/core/tscene/defaults', () => ({ prepareFormatDefaults: mockFormatDefaultsPrepare }));
import { startServer } from '../src/mcp/start-server';

describe('MCP server startup', () => {
    it('leaves text scene metadata preparation to the project launcher', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            const server = await startServer('/project', 9527);
            expect(mockStartup).toHaveBeenCalledWith('/project', 9527, { allowedOrigins: undefined, publishReady: false });
            expect(mockFormatDefaultsPrepare).not.toHaveBeenCalled();
            await server.close();
            expect(mockClose).toHaveBeenCalledTimes(1);
        } finally {
            log.mockRestore();
        }
    });

    it('passes the scene worker policy on and marks a session with a named origin as shared', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            mockStartup.mockClear();
            await startServer('/project', 9527, { sceneWorker: 'lazy', sceneIdleMs: '2000' });
            expect(mockStartup).toHaveBeenLastCalledWith('/project', 9527, { allowedOrigins: undefined, publishReady: false, sceneWorker: 'lazy', sceneIdleMs: '2000' });
            expect(mockStartup.mock.calls[0][2]).not.toHaveProperty('sharedSession', true);

            await startServer('/project', 9527, { sceneSessionOrigin: 'vscode-webview://editor' });
            expect(mockStartup).toHaveBeenLastCalledWith('/project', 9527, { allowedOrigins: ['vscode-webview://editor'], publishReady: false });

            await startServer('/project', 9527, { sceneSessionOrigins: [], sceneWorker: 'eager' });
            expect(mockStartup).toHaveBeenLastCalledWith('/project', 9527, { allowedOrigins: [], publishReady: false, sceneWorker: 'eager' });
        } finally {
            log.mockRestore();
        }
    });

    it('marks a session written to a descriptor file as shared even without an origin', async () => {
        const { mkdtemp, readFile, rm } = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const directory = await mkdtemp(join(tmpdir(), 'cocos-mcp-session-'));
        const descriptor = { protocol: 1, project: '/project', url: 'http://127.0.0.1:1', token: 'token' };
        const close = jest.fn(async () => undefined);
        jest.doMock('../src/lib/scene/scene', () => ({ startSessionServer: jest.fn(async () => ({ descriptor, close })) }));
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            mockStartup.mockClear();
            const file = join(directory, 'session.json');
            await startServer('/project', 9527, { sceneSessionFile: file });
            expect(mockStartup).toHaveBeenLastCalledWith('/project', 9527, { allowedOrigins: undefined, publishReady: false, sharedSession: true });
            expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(descriptor);
        } finally {
            log.mockRestore();
            jest.dontMock('../src/lib/scene/scene');
            await rm(directory, { recursive: true, force: true });
        }
    });
});
