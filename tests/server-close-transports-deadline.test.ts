import { createServer } from 'http';
import { connect, type AddressInfo, type Socket } from 'net';
import { ServerService } from '../src/server/server';
import { SocketService } from '../src/server/socket';
import { getAvailablePort } from '../src/server/utils';

jest.mock('../src/server/console-log', () => ({ consoleLogService: {
    startup: jest.fn(),
    disconnect: jest.fn(),
    injectMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
} }));

/**
 * 连上真实的 Engine.IO 并完成 WebSocket 升级，之后只读不回：
 * 不确认服务端发来的 close 帧，也不主动断开。
 */
function openUnresponsiveWebSocket(port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
            socket.write([
                'GET /socket.io/?EIO=4&transport=websocket HTTP/1.1',
                `Host: 127.0.0.1:${port}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version: 13',
                '',
                '',
            ].join('\r\n'));
        });
        let head = '';
        const onData = (chunk: Buffer) => {
            head += chunk.toString('latin1');
            if (!head.includes('\r\n\r\n')) {
                return;
            }
            socket.off('data', onData);
            socket.on('data', () => undefined);
            if (head.startsWith('HTTP/1.1 101')) {
                resolve(socket);
            } else {
                reject(new Error(`WebSocket upgrade failed: ${head.split('\r\n')[0]}`));
            }
        };
        socket.on('data', onData);
        socket.once('error', reject);
    });
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms}ms`)), ms);
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

describe('socket closeTransports deadline', () => {
    async function listenWithUnresponsivePeer() {
        const server = createServer();
        const service = new SocketService();
        service.startup(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const peer = await openUnresponsiveWebSocket((server.address() as AddressInfo).port);
        const peerClosed = new Promise<void>((resolve) => peer.once('close', () => resolve()));
        const listenerClosed = () => new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
        });
        return { server, service, peer, peerClosed, listenerClosed };
    }

    it('destroys an upgraded connection whose peer never acknowledges close, once the deadline passes', async () => {
        const { server, service, peer, peerClosed, listenerClosed } = await listenWithUnresponsivePeer();
        try {
            const closed = listenerClosed();
            service.closeTransports(100);

            // 时限之内还在等对端确认
            await new Promise((resolve) => setTimeout(resolve, 30));
            expect(peer.destroyed).toBe(false);

            await within(Promise.all([peerClosed, closed]), 3_000, 'closing the connection and the listener');
            expect(server.listening).toBe(false);
        } finally {
            peer.destroy();
        }
    });

    it('destroys upgraded connections immediately when forceAfterMs is 0', async () => {
        const { server, service, peer, peerClosed, listenerClosed } = await listenWithUnresponsivePeer();
        try {
            const closed = listenerClosed();
            service.closeTransports(0);

            await within(Promise.all([peerClosed, closed]), 1_000, 'closing the connection and the listener');
            expect(server.listening).toBe(false);
        } finally {
            peer.destroy();
        }
    });

    it('lets ServerService.stop() finish without its timeout error when a peer never acknowledges close', async () => {
        const service = new ServerService();
        let peer: Socket | undefined;
        try {
            await service.start(await getAvailablePort(0));
            peer = await openUnresponsiveWebSocket(service.port);
            const peerClosed = new Promise<void>((resolve) => peer!.once('close', () => resolve()));

            // stop() 自己的兜底超时是 5 秒；这里必须在那之前正常结束
            await within(service.stop(), 4_000, 'stop()');
            await within(peerClosed, 1_000, 'closing the connection');
        } finally {
            peer?.destroy();
            await service.stop().catch(() => undefined);
        }
    });
});
