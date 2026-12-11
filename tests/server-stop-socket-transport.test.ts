import { Socket as EngineSocket } from 'engine.io-client';
import { ServerService } from '../src/server/server';
import { getAvailablePort } from '../src/server/utils';

jest.mock('../src/server/console-log', () => ({ consoleLogService: {
    startup: jest.fn(),
    disconnect: jest.fn(),
    injectMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
} }));

function waitForEngineOpen(transport: EngineSocket): Promise<void> {
    if (transport.readyState === 'open') {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        transport.once('open', () => resolve());
        transport.once('error', (error) => reject(error));
    });
}

describe('server stop with pending Socket.IO transport', () => {
    it('finishes stop while an Engine.IO websocket is open before the Socket.IO handshake', async () => {
        const service = new ServerService();
        let transport: EngineSocket | undefined;
        try {
            await service.start(await getAvailablePort(0));
            transport = new EngineSocket(`http://127.0.0.1:${service.port}`, {
                path: '/socket.io/',
                transports: ['websocket'],
            });
            await waitForEngineOpen(transport);

            await Promise.race([
                service.stop(),
                new Promise((_, reject) => {
                    setTimeout(() => reject(new Error('stop() did not finish within 1s with an open Engine.IO transport')), 1000);
                }),
            ]);
        } finally {
            transport?.close();
            await service.stop().catch(() => undefined);
        }
    });
});
