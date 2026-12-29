import { Agent } from 'node:http';

interface NodeXHR {
    prototype: { nodejsHttpAgent: Agent };
    nodejsSet(options: { httpAgent: Agent }): void;
}

/**
 * In editor mode the engine bypasses its download queue. A large scene can then
 * exceed the local asset server's accept backlog. Bound xhr2 connections in this
 * worker only, leaving HTTP clients in the CLI host and browser runtime intact.
 */
export function installSceneHttpAgent(xhr: unknown): () => void {
    if (typeof xhr !== 'function' || !('nodejsSet' in xhr) || typeof xhr.nodejsSet !== 'function') {
        throw new Error('The Node scene worker requires an xhr2-compatible HTTP transport.');
    }
    const transport = xhr as unknown as NodeXHR;
    const previous = transport.prototype.nodejsHttpAgent;
    // A/B only in the standalone worker. Never exceed the original server backlog budget.
    const maxSockets = process.env.COLDSTART_SCENE_HTTP_SOCKETS === '16' ? 16 : 32;
    if (process.env.COLDSTART_SCENE_TIMING === '1') console.log('[scene-rpc] sockets', maxSockets);
    const httpAgent = new Agent({ keepAlive: true, maxSockets, timeout: 5000 });
    transport.nodejsSet({ httpAgent });
    return () => {
        if (transport.prototype.nodejsHttpAgent === httpAgent) {
            transport.nodejsSet({ httpAgent: previous });
        }
        httpAgent.destroy();
    };
}
