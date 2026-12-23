jest.mock('../console', () => ({
    newConsole: {
        error: jest.fn(),
        warn: jest.fn(),
        log: jest.fn(),
    },
}));

describe('Sentry lazy initialization switch', () => {
    const envKey = 'COCOS_PERF_SENTRY_LAZY_INIT';
    let savedEnv: string | undefined;
    let initMock: jest.Mock;
    let captureMock: jest.Mock;
    let withScopeMock: jest.Mock;
    let baselineListeners: Record<string, number>;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        initMock = jest.fn();
        captureMock = jest.fn();
        withScopeMock = jest.fn((cb: (scope: any) => void) => cb({ setContext: jest.fn() }));
        jest.resetModules();
        jest.doMock('@sentry/node', () => ({
            init: initMock,
            captureException: captureMock,
            withScope: withScopeMock,
            setContext: jest.fn(),
        }), { virtual: true });
        baselineListeners = {
            uncaughtException: process.listenerCount('uncaughtException'),
            unhandledRejection: process.listenerCount('unhandledRejection'),
        };
    });

    afterEach(() => {
        const uncaught = process.listeners('uncaughtException');
        for (const listener of uncaught.slice(baselineListeners.uncaughtException)) {
            process.removeListener('uncaughtException', listener as NodeJS.UncaughtExceptionListener);
        }
        const unhandled = process.listeners('unhandledRejection');
        for (const listener of unhandled.slice(baselineListeners.unhandledRejection)) {
            process.removeListener('unhandledRejection', listener as NodeJS.UnhandledRejectionListener);
        }
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
    });

    it('defaults to lazy init enabled when env is unset', () => {
        delete process.env[envKey];
        jest.isolateModules(() => {
            const ps = require('../perf-switches');
            ps.refreshPerfSwitchCache();
            expect(ps.isPerfSwitchEnabled('sentryLazyInit')).toBe(true);
        });
    });

    it('switch enabled: initSentry skips loading @sentry/node and installs global error handlers', () => {
        process.env[envKey] = '1';
        let sentry: typeof import('../sentry');
        jest.isolateModules(() => {
            sentry = require('../sentry');
        });
        sentry!.initSentry();
        expect(initMock).not.toHaveBeenCalled();
        expect(process.listenerCount('uncaughtException')).toBe(baselineListeners.uncaughtException + 1);
        expect(process.listenerCount('unhandledRejection')).toBe(baselineListeners.unhandledRejection + 1);
        sentry!.initSentry();
        expect(process.listenerCount('uncaughtException')).toBe(baselineListeners.uncaughtException + 1);
    });

    it('switch enabled: captureException lazily initializes Sentry once and forwards context', () => {
        process.env[envKey] = '1';
        let sentry: typeof import('../sentry');
        jest.isolateModules(() => {
            sentry = require('../sentry');
        });
        sentry!.initSentry();
        expect(initMock).not.toHaveBeenCalled();
        const err = new Error('boom');
        sentry!.captureException(err, { tag: 'unit' });
        expect(initMock).toHaveBeenCalledTimes(1);
        expect(captureMock).toHaveBeenCalledTimes(1);
        expect(captureMock.mock.calls[0][0]).toBe(err);
        sentry!.captureException(err);
        expect(initMock).toHaveBeenCalledTimes(1);
        expect(captureMock).toHaveBeenCalledTimes(2);
    });

    it('switch disabled: initSentry eagerly initializes @sentry/node', () => {
        process.env[envKey] = '0';
        let sentry: typeof import('../sentry');
        jest.isolateModules(() => {
            sentry = require('../sentry');
        });
        sentry!.initSentry();
        expect(initMock).toHaveBeenCalledTimes(1);
    });
});
