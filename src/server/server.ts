import express, { Express } from 'express';
import compression from 'compression';
import { existsSync, readFileSync } from 'fs-extra';
import { createServer as createHTTPServer, Server as HTTPServer } from 'http';
import { createServer as createHTTPSServer, Server as HTTPSServer } from 'https';
import { getAvailablePort } from './utils';

import { socketService } from './socket';
import { consoleLogService } from './console-log';
import { middlewareService } from './middleware';
import { cors } from './utils/cors';
import { createRequestGuard, isAllowedHostHeader, RequestGuardConfig } from './utils/request-guard';
import { buildResourceRoute, clearBuildPaths, serveBuildResource } from './build-resources';
import path from 'path';
import { IMiddlewareContribution } from './interfaces';

interface ServerOptions {
    port: number,// 端口
    host?: string,// 绑定/对外地址(ip 或 host);省略则只绑定 127.0.0.1，局域网访问需显式传 0.0.0.0 或网卡 IP
    useHttps: boolean;// 是否启动 HTTPS
    keyFile?: string; // HTTPS 私钥文件路径
    certFile?: string;// HTTPS 证书文件路径
    caFile?: string;// 证书的签发请求文件 csr
}

export class ServerService {
    private app: Express = express();
    private server: HTTPServer | HTTPSServer | undefined;
    private _port = 9527;
    private _host = '127.0.0.1';// Match the default IPv4-only listener; do not depend on localhost DNS.
    private useHttps = false;
    private httpsConfig = {
        key: '',// HTTPS 私钥文件路径
        cert: '',// HTTPS 证书文件路径
        ca: '',// 证书的签发请求文件 csr ，没有可省略
    };

    public get isRunning() {
        return !!this.server?.listening;
    }

    public get url() {
        if (this.server && this.server.listening) {
            const httpRoot = this.useHttps ? 'https' : 'http';
            return `${httpRoot}://${this._host}:${this._port}`;
        }
        return '服务器未启动';
    }

    public get host() {
        return this._host;
    }

    public get port() {
        return this._port;
    }

    public get requestGuardConfig(): RequestGuardConfig {
        return { configuredHost: this._host };
    }

    async start(port?: number, host?: string) {
        console.log('🚀 开始启动服务器...');
        this.init();
        this._host = host || '127.0.0.1';
        const preferredPort = await getAvailablePort(port || this._port);
        const { server, port: actualPort } = await this.createServerWithRetry(preferredPort, host);
        this._port = actualPort;
        this.server = server;
        socketService.startup(this.server, () => this.requestGuardConfig);
        consoleLogService.startup(this.server);
        // 打印服务器地址
        this.printServerUrls();
    }

    async stop(): Promise<void> {
        clearBuildPaths();
        const server = this.server;
        if (!server) return;

        // 各 teardown 彼此独立：disconnectSockets 会同步跑 middleware disconnect，
        // 任一抛错也不能跳过 Engine.IO / console-log / HTTP 连接清理。
        const teardownErrors: unknown[] = [];
        const runTeardown = (fn: () => void) => {
            try {
                fn();
            } catch (err) {
                teardownErrors.push(err);
            }
        };

        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (closeErr?: Error) => {
                if (settled) {
                    return;
                }
                settled = true;
                this.server = undefined;
                if (!closeErr && teardownErrors.length === 0) {
                    console.log('关闭服务器');
                }
                const firstTeardown = teardownErrors[0];
                const err = firstTeardown instanceof Error
                    ? firstTeardown
                    : firstTeardown
                        ? new Error(String(firstTeardown))
                        : closeErr;
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            };

            // 无响应的已升级 WebSocket 可能拖到 close 握手超时；限定在后端关停预算内强拆。
            const FORCE_STOP_MS = 5_000;
            const forceTimer = setTimeout(() => {
                runTeardown(() => socketService.closeTransports(0));
                runTeardown(() => consoleLogService.disconnect());
                runTeardown(() => server.closeAllConnections());
                finish(new Error(`Server stop timed out after ${FORCE_STOP_MS}ms`));
            }, FORCE_STOP_MS);
            forceTimer.unref?.();

            server.close((err?: Error) => {
                clearTimeout(forceTimer);
                finish(err);
            });
            // close 只是不再接受新连接，要等已有的连接都断开才回调。
            // 浏览器页面的 keep-alive、socket.io 和日志转发的长连接不会自己断，这里主动断开。
            // disconnectSockets 只覆盖已进入 namespace 的客户端；握手未完成的已升级 WebSocket
            // 要靠 Engine.IO close，closeAllConnections 也会跳过它们。
            runTeardown(() => socketService.io?.disconnectSockets(true));
            runTeardown(() => socketService.closeTransports());
            runTeardown(() => consoleLogService.disconnect());
            runTeardown(() => server.closeAllConnections());
        });

    }

    /**
     * 创建 HTTP 或 HTTPS 服务器并等待启动
     * @param options 配置对象
     * @param requestHandler
     * @returns Promise<http.Server | https.Server>
     */
    async createServer(options: ServerOptions, requestHandler: Express): Promise<HTTPServer | HTTPSServer> {
        const { port, host, useHttps, keyFile, certFile, caFile } = options;

        let server: HTTPServer | HTTPSServer;

        if (useHttps) {
            if (!keyFile || !certFile) {
                return Promise.reject(new Error('HTTPS requires keyFile and certFile'));
            }
            const options: { key?: Buffer, cert?: Buffer, ca?: Buffer, } = {
                key: undefined,
                cert: undefined,
                ca: undefined,
            };
            if (existsSync(keyFile)) {
                options.key = readFileSync(path.resolve(keyFile));
            }
            if (existsSync(certFile)) {
                options.cert = readFileSync(certFile);
            }
            if (caFile && existsSync(caFile)) {
                options.ca = readFileSync(caFile);
            }
            server = createHTTPSServer(options, requestHandler);
        } else {
            server = createHTTPServer(requestHandler);
        }

        return new Promise((resolve, reject) => {
            server.once('listening', () => {
                resolve(server);
            });

            server.once('error', (err: NodeJS.ErrnoException) => {
                if (err.code === 'EADDRINUSE') {
                    console.error(`❌ 端口 ${port} 已被占用`);
                } else {
                    console.error(`❌ ${useHttps ? 'HTTPS' : 'HTTP'} 服务器启动失败:`, err);
                }
                reject(err);
            });

            // The server has no authentication; never expose it beyond loopback unless asked to.
            server.listen(port, host || '127.0.0.1');
        });
    }

    private async createServerWithRetry(port: number, host?: string): Promise<{ server: HTTPServer | HTTPSServer; port: number }> {
        try {
            const server = await this.createServer({
                port,
                host,
                useHttps: this.useHttps,
                keyFile: this.httpsConfig.key,
                certFile: this.httpsConfig.cert,
                caFile: this.httpsConfig.ca,
            }, this.app);
            return { server, port };
        } catch (err: any) {
            if (err.code === 'EADDRINUSE') {
                return this.createServerWithRetry(port + 1, host);
            }
            throw err;
        }
    }

    private printServerUrls() {
        const hasListening = !!(this.server && this.server.listening);
        if (!hasListening) {
            console.warn('⚠️ 服务器未开启或未监听端口');
            return;
        }
        console.log(`\n🚀 服务器已启动: ${this.url}`);
    }

    init() {
        // Registered build files support device origins; control routes retain their guard.
        this.app.get(buildResourceRoute, (req, res) => {
            if (!isAllowedHostHeader(req.headers.host, this.requestGuardConfig)) {
                res.status(403).send('403 - Host not allowed');
                return;
            }
            res.setHeader('Access-Control-Allow-Origin', '*');
            void serveBuildResource(req, res);
        });
        this.app.use(createRequestGuard(() => this.requestGuardConfig));
        this.app.use(cors);
        this.app.use(compression());
        this.app.use(express.json({ limit: '50mb' }));
        this.app.use(consoleLogService.injectMiddleware);
        this.app.use(middlewareService.router);
        this.app.use(middlewareService.staticRouter);

        // 未能正常响应的接口
        this.app.use((req: any, res: any) => {
            res.status(404);
            res.send('404 - Not Found');
        });

        // 出现错误的接口
        this.app.use((err: any, req: any, res: any, next: any) => {
            console.error(err);
            res.status(500);
            res.send('500 - Server Error');
        });
    }

    register(name: string, module: IMiddlewareContribution) {
        middlewareService.register(name, module);
        this.app.use(middlewareService.router);
    }
}

export const serverService = new ServerService();
