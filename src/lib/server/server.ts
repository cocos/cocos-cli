/**
 * Server Facade Module
 *
 * Provides a simplified interface for managing the Express HTTP server.
 * Wraps the core server service with startup guards and status tracking.
 */

let serverUrl: string | undefined;
let isRunning = false;

/**
 * Initialize and start the Express HTTP server.
 *
 * @param port  Preferred port number. Auto-selected if omitted (retried on conflict).
 * @param host  Bind address / base-URL host. Defaults to localhost.
 * @returns The server base URL (e.g. http://localhost:9527), reflecting the
 *          actual bound port and the configured host.
 */
export async function start(port?: number, host?: string): Promise<string> {
    if (isRunning && serverUrl) {
        return serverUrl;
    }

    const { serverService } = await import('../../server/server');
    await serverService.start(port, host);

    serverUrl = serverService.url;
    isRunning = true;
    return serverUrl;
}

/**
 * Stop the Express HTTP server.
 */
export async function stop(): Promise<void> {
    if (!isRunning) {
        return;
    }

    const { serverService } = await import('../../server/server');
    try {
        await serverService.stop();
    } finally {
        // stop() 即使报错，监听器也已经关了。状态要跟着清掉，否则下一次 start() 会直接返回旧地址。
        isRunning = false;
        serverUrl = undefined;
    }
}

/**
 * Get the current server base URL.
 * Returns undefined if the server is not running.
 */
export function getUrl(): string | undefined {
    return serverUrl;
}

/**
 * Register a middleware contribution (routes, static files, sockets)
 * on the running server.
 *
 * @param name   Middleware identifier
 * @param module Middleware contribution config
 */
export async function register(
    name: string,
    module: import('../../server/interfaces').IMiddlewareContribution,
): Promise<void> {
    const { serverService } = await import('../../server/server');
    serverService.register(name, module);
}

/**
 * Get the server running status.
 */
export function getStatus(): { running: boolean; url?: string } {
    return { running: isRunning, url: serverUrl };
}
