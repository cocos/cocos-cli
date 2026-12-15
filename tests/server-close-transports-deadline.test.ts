import { SocketService } from '../src/server/socket';

describe('socket closeTransports deadline', () => {
    it('force-closes remaining Engine.IO clients after the close deadline', async () => {
        const service = new SocketService();
        const forcedClose = jest.fn();
        const softClose = jest.fn();
        service.io = {
            engine: {
                close: softClose,
                clients: new Map([
                    ['pending', { close: forcedClose }],
                ]),
            },
        } as any;

        service.closeTransports(20);
        expect(softClose).toHaveBeenCalledTimes(1);
        expect(forcedClose).not.toHaveBeenCalled();

        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(forcedClose).toHaveBeenCalledWith(true);
    });

    it('force-closes immediately when forceAfterMs is 0', () => {
        const service = new SocketService();
        const forcedClose = jest.fn();
        service.io = {
            engine: {
                close: jest.fn(),
                clients: new Map([
                    ['pending', { close: forcedClose }],
                ]),
            },
        } as any;

        service.closeTransports(0);
        expect(forcedClose).toHaveBeenCalledWith(true);
    });
});
