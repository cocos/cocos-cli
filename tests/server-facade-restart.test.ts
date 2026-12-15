import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { middlewareService } from '../src/server/middleware';
import * as serverFacade from '../src/lib/server/server';

jest.mock('../src/server/console-log', () => ({ consoleLogService: {
    startup: jest.fn(),
    disconnect: jest.fn(),
    injectMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
} }));

function waitForSocketIo(socket: ClientSocket): Promise<void> {
    if (socket.connected) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('connect_error', (error) => reject(error));
    });
}

describe('server facade restart after a failed stop', () => {
    afterEach(async () => {
        middlewareService.middlewareSocket.delete('throwing-disconnect');
        await serverFacade.stop().catch(() => undefined);
    });

    it('reports the teardown error, then starts a new listener instead of returning the old URL', async () => {
        middlewareService.register('throwing-disconnect', {
            socket: {
                connection() {},
                disconnect() {
                    throw new Error('disconnect boom');
                },
            },
        });

        const firstUrl = await serverFacade.start(0);
        const client = ioClient(firstUrl, { transports: ['websocket'], forceNew: true });
        try {
            await waitForSocketIo(client);
            await expect(serverFacade.stop()).rejects.toThrow(/disconnect boom/);
        } finally {
            client.close();
        }
        expect(serverFacade.getStatus()).toEqual({ running: false, url: undefined });
        expect(serverFacade.getUrl()).toBeUndefined();

        middlewareService.middlewareSocket.delete('throwing-disconnect');
        const secondUrl = await serverFacade.start(0);
        expect(serverFacade.getStatus()).toEqual({ running: true, url: secondUrl });

        // 新地址背后必须有真的监听器在接请求
        const response = await fetch(`${secondUrl}/__facade_restart_probe__`);
        expect(response.status).toBe(404);
    });
});
