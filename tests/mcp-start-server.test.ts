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
});
