import { Server } from 'node:http';
import { newConsole } from '../../src/core/base/console';
import * as packs from '../../src/core/packs';

// Keep the real ownership, configuration and project opening code, without binding
// a port, starting AssetDB or installing a process-wide console recorder.
jest.mock('../../src/server', () => ({ startServer: jest.fn(), stopServer: jest.fn() }));

export function mockOfflineProjectServices(startAssets = jest.fn(async () => undefined)) {
    jest.spyOn(newConsole, 'init').mockImplementation(() => undefined);
    jest.spyOn(newConsole, 'record').mockImplementation(() => undefined);
    jest.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
        const ready = args.at(-1);
        if (typeof ready === 'function') ready();
        return this;
    });
    jest.spyOn(Server.prototype, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 12345 });
    jest.spyOn(packs, 'loadPack').mockImplementation(async name => name === 'asset-pipeline' ? { start: startAssets } : undefined);
}
