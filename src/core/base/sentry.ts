import type * as SentryTypes from '@sentry/node';
import { newConsole } from './console';
import { isPerfSwitchEnabled } from './perf-switches';

export interface SentryConfig {
    /** Sentry DSN */
    dsn?: string;
    /** 环境名称 */
    environment?: string;
    /** 发布版本 */
    release?: string;
    /** 是否启用调试模式 */
    debug?: boolean;
    /** 采样率 (0.0 - 1.0) */
    tracesSampleRate?: number;
    /** 用户信息 */
    user?: {
        id?: string;
        username?: string;
        email?: string;
    };
    /** 标签 */
    tags?: Record<string, string>;
    /** 额外上下文 */
    extra?: Record<string, any>;
}

type SentryModule = typeof SentryTypes;

let errorHandlersInstalled = false;

const SENTRY_DSN = 'https://4d4b6f03b83b47a4aad50674eedd087e@sentry.cocos.org/12';

class SentryInitializer {
    private static initialized = false;

    private static loadModule(): SentryModule {
        // 懒加载：避免正常冷启动加载 @sentry/node 及其 OpenTelemetry require-in-the-middle 钩子
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return require('@sentry/node') as SentryModule;
    }

    private static doInitWithModule(Sentry: SentryModule): void {
        const sentryConfig = {
            dsn: SENTRY_DSN,
            environment: 'development',
            release: require('../../../package.json').version,
            debug: false,
            tracesSampleRate: 0.2,
            sampleRate: 0.5,
            user: {
                id: 'cli-alpha-test',
            },
        };
        Sentry.init({
            ...sentryConfig,
            beforeSend(event) {
                if (event.request?.cookies) {
                    delete event.request.cookies;
                }
                if (event.request?.headers) {
                    const sensitiveHeaders = ['authorization', 'cookie', 'x-api-key'];
                    sensitiveHeaders.forEach(header => {
                        delete event.request!.headers![header];
                    });
                }
                return event;
            },
        });
        Sentry.setContext('app', {
            name: 'cocos-cli',
            version: process.env.npm_package_version || '1.0.0',
            node_version: process.version,
            platform: process.platform,
            arch: process.arch,
        });
        this.initialized = true;
    }

    public static init(): void {
        if (this.initialized) {
            return;
        }
        if (isPerfSwitchEnabled('sentryLazyInit')) {
            // 正常启动仅注册轻量错误日志与延迟上报监听，不加载 Sentry SDK、不开启遥测钩子与网络连接。
            setupGlobalErrorHandlers();
            return;
        }
        try {
            if (!SENTRY_DSN) {
                return;
            }
            const Sentry = this.loadModule();
            this.doInitWithModule(Sentry);
            setupGlobalErrorHandlers();
        } catch (error) {
            console.warn(`[sentry] eager init failed: ${(error as Error)?.message || error}`);
        }
    }

    public static captureException(error: Error, context?: Record<string, any>): void {
        try {
            if (!this.initialized) {
                this.doInitWithModule(this.loadModule());
            }
            const Sentry = this.loadModule();
            if (context) {
                Sentry.withScope(scope => {
                    Object.entries(context).forEach(([key, value]) => {
                        scope.setContext(key, value);
                    });
                    Sentry.captureException(error);
                });
            } else {
                Sentry.captureException(error);
            }
        } catch (e) {
            console.error(`[sentry] failed to capture exception: ${(e as Error)?.message || e}`);
        }
    }

    public static get isInitialized(): boolean {
        return this.initialized;
    }

}

function setupGlobalErrorHandlers(): void {
    if (errorHandlersInstalled) {
        return;
    }
    errorHandlersInstalled = true;
    let isHandlingError = false;

    process.on('uncaughtException', (error) => {
        if (isHandlingError) {
            return;
        }
        isHandlingError = true;
        try {
            newConsole.error(`[Global] 未捕获的异常: ${error instanceof Error ? error.message : String(error)}`);
            SentryInitializer.captureException(error, {
                type: 'uncaughtException',
                timestamp: new Date().toISOString(),
            });
        } finally {
            isHandlingError = false;
        }
    });

    process.on('unhandledRejection', (reason, promise) => {
        if (isHandlingError) {
            return;
        }
        isHandlingError = true;
        try {
            newConsole.error(`[Global] 未处理的 Promise 拒绝: ${reason instanceof Error ? reason.message : String(reason)}`);
            SentryInitializer.captureException(
                reason instanceof Error ? reason : new Error(String(reason)),
                {
                    type: 'unhandledRejection',
                    promise: promise.toString(),
                    timestamp: new Date().toISOString(),
                },
            );
        } finally {
            isHandlingError = false;
        }
    });
}

export function initSentry(): void {
    try {
        SentryInitializer.init();
    } catch (error) {
        console.warn(`[sentry] initSentry failed: ${(error as Error)?.message || error}`);
    }
}

export function captureException(error: Error, context?: Record<string, any>): void {
    SentryInitializer.captureException(error, context);
}
