import { createServer, globalAgent, type Agent } from 'node:http';
import { installSceneHttpAgent } from './scene-http-agent';

const XHR = require('xhr2') as new () => XMLHttpRequest & { nodejsHttpAgent: Agent };

describe('Node scene worker HTTP transport', () => {
    it('bounds concurrent asset connections, serves enqueued requests and restores the original agent', async () => {
        const previous = new XHR().nodejsHttpAgent;
        const dispose = installSceneHttpAgent(XHR);
        const agent = new XHR().nodejsHttpAgent;
        const sockets = new Set();
        const server = createServer((req, res) => {
            sockets.add(req.socket);
            res.end(req.url);
        });
        try {
            expect(agent).not.toBe(previous);
            expect(agent).not.toBe(globalAgent);
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', resolve);
            });
            const address = server.address();
            if (!address || typeof address === 'string') throw new Error('No local HTTP port');
            const paths = Array.from({ length: 128 }, (_, n) => '/asset-' + n + '.json');
            const result = await Promise.all(paths.map(path => new Promise<string>((resolve, reject) => {
                const xhr = new XHR();
                xhr.open('GET', 'http://127.0.0.1:' + address.port + path);
                xhr.onload = () => resolve(xhr.responseText);
                xhr.onerror = () => reject(new Error('Asset request failed: ' + path));
                xhr.send();
            })));
            expect(result).toEqual(paths);
            expect(sockets.size).toBeLessThanOrEqual(32);
        } finally {
            dispose();
            server.close();
        }
        expect(new XHR().nodejsHttpAgent).toBe(previous);
    });

    it.each([['16', 16], ['64', 32], ['invalid', 32]] as const)('bounds startup socket budget for %s', (value, expected) => {
        const previous = process.env.COLDSTART_SCENE_HTTP_SOCKETS;
        process.env.COLDSTART_SCENE_HTTP_SOCKETS = value;
        const dispose = installSceneHttpAgent(XHR);
        try {
            expect(new XHR().nodejsHttpAgent.maxSockets).toBe(expected);
        } finally {
            dispose();
            if (previous === undefined) delete process.env.COLDSTART_SCENE_HTTP_SOCKETS;
            else process.env.COLDSTART_SCENE_HTTP_SOCKETS = previous;
        }
    });

    it('reports incompatible transports instead of silently allowing unlimited requests', () => {
        expect(() => installSceneHttpAgent(class {})).toThrow('xhr2-compatible');
    });
});
