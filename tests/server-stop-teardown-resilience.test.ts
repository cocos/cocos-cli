import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import WebSocket from 'ws';
import { ServerService } from '../src/server/server';
import { middlewareService } from '../src/server/middleware';
import { getAvailablePort } from '../src/server/utils';

function waitForSocketIo(socket: ClientSocket): Promise<void> {
    if (socket.connected) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('connect_error', (error) => reject(error));
    });
}

function waitForWs(socket: WebSocket): Promise<void> {
    if (socket.readyState === WebSocket.OPEN) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        socket.once('open', () => resolve());
        socket.once('error', (error) => reject(error));
    });
}

describe('server stop teardown resilience', () => {
    afterEach(() => {
        middlewareService.middlewareSocket.delete('throwing-disconnect');
    });

    it('runs remaining teardown when a disconnect hook throws and still closes an open console-log socket', async () => {
        middlewareService.register('throwing-disconnect', {
            socket: {
                connection() {},
                disconnect() {
                    throw new Error('disconnect boom');
                },
            },
        });

        const service = new ServerService();
        let client: ClientSocket | undefined;
        let logSocket: WebSocket | undefined;
        try {
            await service.start(await getAvailablePort(0));
            const base = `http://127.0.0.1:${service.port}`;

            client = ioClient(base, { transports: ['websocket'], forceNew: true });
            await waitForSocketIo(client);

            logSocket = new WebSocket(`ws://127.0.0.1:${service.port}/console-log`);
            await waitForWs(logSocket);
            expect(logSocket.readyState).toBe(WebSocket.OPEN);

            await expect(service.stop()).rejects.toThrow(/disconnect boom/);

            await new Promise((resolve) => setTimeout(resolve, 50));
            expect([WebSocket.CLOSING, WebSocket.CLOSED]).toContain(logSocket.readyState);
        } finally {
            client?.close();
            try {
                logSocket?.terminate();
            } catch {
                // already closed
            }
            await service.stop().catch(() => undefined);
        }
    });
});
