import { EventEmitter } from 'events';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { waitForPrewarmGate } from '../common/prewarm-gate';
import { SceneWorker } from '../main-process/scene-worker';
import Launcher from '../../launcher';

jest.mock('../../assets/manager/asset-db', () => {
    const { EventEmitter: EE } = require('events');
    const emitter = new EE();
    emitter.assetDBInfo = { internal: { state: 'none' } };
    return {
        __esModule: true,
        default: emitter,
        onEarlyScriptPackSettled: jest.fn((cb: () => void) => {
            (globalThis as any).__w81EarlyScriptCbs.push(cb);
        }),
    };
});

jest.mock('../index', () => ({
    __esModule: true,
    startScenePrewarm: jest.fn(),
    releaseScenePrewarm: jest.fn().mockResolvedValue(undefined),
    init: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../main-process/scene-worker', () => {
    const actual = jest.requireActual('../main-process/scene-worker');
    return {
        ...actual,
        sceneWorker: {
            releaseGameRunGate: jest.fn(),
            waitForPrewarmGateWaiting: jest.fn().mockResolvedValue(true),
            isPrewarmGateWaiting: jest.fn(() => true),
            releasePrewarmGate: jest.fn(),
        },
    };
});

jest.mock('../../../server', () => ({
    __esModule: true,
    startServer: jest.fn().mockResolvedValue(undefined),
    getServerUrl: jest.fn(() => 'http://127.0.0.1:9999'),
}));

jest.mock('../../packs', () => ({
    __esModule: true,
    importPackModule: jest.fn(),
    loadPack: jest.fn().mockResolvedValue(null),
    packEngineParts: jest.fn(() => []),
    resolvePackOrder: jest.fn((names: string[]) => names),
}));

jest.mock('../../engine/parts', () => ({
    __esModule: true,
    ensureEngineParts: jest.fn().mockResolvedValue(undefined),
}));

class FakeGateProc extends EventEmitter {
    sent: string[] = [];
    send(msg: string): boolean {
        this.sent.push(msg);
        return true;
    }
}

async function flushMicrotasks(times = 5): Promise<void> {
    for (let i = 0; i < times; i++) {
        await new Promise(r => setTimeout(r, 0));
    }
}

describe('sceneTwoStageGate switch and two-stage scene prewarm orchestration', () => {
    const envKey = 'COCOS_PERF_SCENE_TWO_STAGE_GATE';
    const prewarmKey = 'COCOS_PERF_SCENE_PREWARM';
    const longWaitKey = 'COCOS_PERF_STAGE_ONE_SCRIPTS_LONG_WAIT';
    let savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        savedEnv = { [envKey]: process.env[envKey], [prewarmKey]: process.env[prewarmKey], [longWaitKey]: process.env[longWaitKey] };
        delete process.env[envKey];
        delete process.env[longWaitKey];
        process.env[prewarmKey] = '1';
        refreshPerfSwitchCache();
        (globalThis as any).__w81EarlyScriptCbs = [];

        const assetDbMock = require('../../assets/manager/asset-db').default;
        assetDbMock.removeAllListeners('db-started');
        assetDbMock.assetDBInfo = { internal: { state: 'none' } };
        (require('../../assets/manager/asset-db').onEarlyScriptPackSettled as jest.Mock).mockClear();
        (require('../index').startScenePrewarm as jest.Mock).mockClear();
        (require('../index').releaseScenePrewarm as jest.Mock).mockClear();
        (require('../index').init as jest.Mock).mockClear();
        (require('../main-process/scene-worker').sceneWorker.releaseGameRunGate as jest.Mock).mockReset();
        (require('../main-process/scene-worker').sceneWorker.waitForPrewarmGateWaiting as jest.Mock).mockReset().mockResolvedValue(true);
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.useRealTimers();
        for (const k of [envKey, prewarmKey, longWaitKey]) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    it('switch defaults to true from Wave 100 and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('sceneTwoStageGate')).toBe(true);
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('sceneTwoStageGate')).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('sceneTwoStageGate')).toBe(false);
        }
    });

    it('second gate waits only for scene-process:resume-game-run and removes listener after release', async () => {
        const proc = new FakeGateProc();
        let released = false;
        const p = waitForPrewarmGate(proc, 10000, 'scene-process:resume-game-run').then(() => { released = true; });
        expect(proc.sent).toContain('scene-process:prewarm-waiting');
        proc.emit('message', 'scene-process:resume-prewarm');
        await new Promise(r => setTimeout(r, 10));
        expect(released).toBe(false);
        proc.emit('message', 'scene-process:resume-game-run');
        await p;
        expect(released).toBe(true);
        expect(proc.listenerCount('message')).toBe(0);
    });

    it('sceneWorker.releaseGameRunGate handshake delivery is lossless in both arrival orders and idempotent', () => {
        const setupWorker = () => {
            const w = new SceneWorker();
            const send = jest.fn(() => true);
            const child = new EventEmitter() as EventEmitter & { send: jest.Mock };
            child.send = send;
            (w as unknown as { _process: unknown })._process = child;
            // mirror the exact message dispatch registered in SceneWorker.start's onGateSignal
            child.on('message', (msg: unknown) => {
                if (msg === 'scene-process:prewarm-waiting') {
                    (w as unknown as { prewarmGateWaiting: boolean }).prewarmGateWaiting = true;
                    (w as unknown as { eventEmitter: EventEmitter }).eventEmitter.emit('prewarm-gate-waiting');
                } else if (msg === 'scene-process:game-run-gate-waiting') {
                    (w as unknown as { gameRunGateArrived: boolean }).gameRunGateArrived = true;
                    (w as unknown as { tryDeliverGameRunGateResume: () => void }).tryDeliverGameRunGateResume();
                }
            });
            return { w, send, child };
        };

        // Order A: parent release request arrives before child reaches gate 2
        const a = setupWorker();
        a.w.releaseGameRunGate();
        expect(a.send).not.toHaveBeenCalled();
        a.child.emit('message', 'scene-process:game-run-gate-waiting');
        expect(a.send).toHaveBeenCalledTimes(1);
        expect(a.send).toHaveBeenCalledWith('scene-process:resume-game-run');
        a.w.releaseGameRunGate();
        expect(a.send).toHaveBeenCalledTimes(1);

        // Order B: child reaches gate 2 before parent release request
        const b = setupWorker();
        b.child.emit('message', 'scene-process:game-run-gate-waiting');
        expect(b.send).not.toHaveBeenCalled();
        b.w.releaseGameRunGate();
        expect(b.send).toHaveBeenCalledTimes(1);

        // Gate 1 waiting signal works via the same handler and waitForPrewarmGateWaiting
        const c = setupWorker();
        expect(c.w.isPrewarmGateWaiting()).toBe(false);
        c.child.emit('message', 'scene-process:prewarm-waiting');
        expect(c.w.isPrewarmGateWaiting()).toBe(true);
    });

    it('waitForPrewarmGateWaiting resolves true on prewarm-waiting handshake and false on timeout without leaking listeners', async () => {
        jest.useFakeTimers();
        try {
            const w = new SceneWorker();
            const child = new EventEmitter();
            (w as unknown as { _process: unknown })._process = child;
            child.on('message', (msg: unknown) => {
                if (msg === 'scene-process:prewarm-waiting') {
                    (w as unknown as { prewarmGateWaiting: boolean }).prewarmGateWaiting = true;
                    (w as unknown as { eventEmitter: EventEmitter }).eventEmitter.emit('prewarm-gate-waiting');
                }
            });
            const pTrue = w.waitForPrewarmGateWaiting(5000);
            child.emit('message', 'scene-process:prewarm-waiting');
            await expect(pTrue).resolves.toBe(true);
            await expect(w.waitForPrewarmGateWaiting(1)).resolves.toBe(true);

            const w2 = new SceneWorker();
            const pTimeout = w2.waitForPrewarmGateWaiting(100);
            jest.advanceTimersByTime(150);
            await expect(pTimeout).resolves.toBe(false);
            expect((w2 as unknown as { eventEmitter: EventEmitter }).eventEmitter.listenerCount('prewarm-gate-waiting')).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    it('OFF keeps single-gate behavior: no early release and no game-run gate messages', async () => {
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        const launcher = new Launcher('/tmp/proj');
        let resolveImport!: () => void;
        const importP = new Promise<void>(r => { resolveImport = r; });
        jest.spyOn(launcher as any, 'import').mockReturnValue(importP);
        (launcher as any).startPacks = jest.fn().mockResolvedValue(undefined);

        const p = launcher.startup(19501, { publishReady: false });
        await flushMicrotasks();

        expect(require('../index').startScenePrewarm).toHaveBeenCalledTimes(1);
        expect(require('../index').releaseScenePrewarm).not.toHaveBeenCalled();
        for (const cb of (globalThis as any).__w81EarlyScriptCbs as Array<() => void>) cb();
        await flushMicrotasks();
        expect(require('../index').releaseScenePrewarm).not.toHaveBeenCalled();

        resolveImport();
        await p;
        expect(require('../index').releaseScenePrewarm).toHaveBeenCalledTimes(1);
        expect(require('../main-process/scene-worker').sceneWorker.releaseGameRunGate).not.toHaveBeenCalled();
    });

    it('ON releases stage-1 early when script pack settled and internal db started, and stage-2 right after importP (both idempotent)', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const assetDbMock = require('../../assets/manager/asset-db').default;

        const launcher = new Launcher('/tmp/proj');
        let resolveImport!: () => void;
        const importP = new Promise<void>(r => { resolveImport = r; });
        jest.spyOn(launcher as any, 'import').mockReturnValue(importP);
        const packOrder: string[] = [];
        (launcher as any).startPacks = jest.fn(async (names: string[]) => { packOrder.push(...names); });

        const p = launcher.startup(19502, { publishReady: false });
        await flushMicrotasks();

        // Script pack settles BEFORE internal db starts -> must not release yet
        for (const cb of (globalThis as any).__w81EarlyScriptCbs as Array<() => void>) cb();
        await flushMicrotasks();
        expect(require('../index').releaseScenePrewarm).not.toHaveBeenCalled();

        // Internal db starts -> early stage-1 release fires even though importP is still pending
        assetDbMock.assetDBInfo.internal.state = 'startup';
        assetDbMock.emit('db-started', { options: { name: 'internal' } });
        await flushMicrotasks();
        expect(require('../index').init).toHaveBeenCalledTimes(1);
        expect(require('../index').releaseScenePrewarm).toHaveBeenCalledTimes(1);
        expect(require('../main-process/scene-worker').sceneWorker.releaseGameRunGate).not.toHaveBeenCalled();

        // importP finishes -> stage-2 released immediately and startup completes without duplicate releases
        resolveImport();
        await p;
        expect(require('../main-process/scene-worker').sceneWorker.releaseGameRunGate).toHaveBeenCalledTimes(1);
        expect(require('../index').releaseScenePrewarm).toHaveBeenCalledTimes(1);
        expect(packOrder).toContain('scene');
    });

    it('stageOneScriptsLongWait defaults to true after Wave 115 default-on commit and honors falsy/truthy values with cache refresh', () => {
        expect(isPerfSwitchEnabled('stageOneScriptsLongWait')).toBe(true);
        expect(require('../../launcher').getStageOneScriptsBudgetMs()).toBe(20000);
        process.env[longWaitKey] = '0';
        expect(isPerfSwitchEnabled('stageOneScriptsLongWait')).toBe(true);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('stageOneScriptsLongWait')).toBe(false);
        expect(require('../../launcher').getStageOneScriptsBudgetMs()).toBe(8000);
        process.env[longWaitKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('stageOneScriptsLongWait')).toBe(true);
        expect(require('../../launcher').getStageOneScriptsBudgetMs()).toBe(20000);
        for (const f of ['0', 'false', 'OFF', 'No']) {
            process.env[longWaitKey] = f;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('stageOneScriptsLongWait')).toBe(false);
            expect(require('../../launcher').getStageOneScriptsBudgetMs()).toBe(8000);
        }
    });

    async function runLongWaitScenario(longWaitOn: boolean): Promise<{ earlyReleasedAt: number | null; skipWarns: string[]; budgetLogs: string[] }> {
        process.env[envKey] = '1';
        process.env[longWaitKey] = longWaitOn ? '1' : '0';
        refreshPerfSwitchCache();
        const assetDbMock = require('../../assets/manager/asset-db').default;
        assetDbMock.assetDBInfo = { internal: { state: 'startup' } };

        jest.useFakeTimers();
        const launcher = new Launcher('/tmp/proj');
        let resolveImport!: () => void;
        const importP = new Promise<void>(r => { resolveImport = r; });
        jest.spyOn(launcher as any, 'import').mockReturnValue(importP);
        (launcher as any).startPacks = jest.fn().mockResolvedValue(undefined);

        const logSpy = (console.log as jest.Mock);
        const warnSpy = (console.warn as jest.Mock);
        logSpy.mockClear();
        warnSpy.mockClear();

        const p = launcher.startup(19531, { publishReady: false });
        for (let i = 0; i < 20; i++) await Promise.resolve();
        await jest.advanceTimersByTimeAsync(0);

        const releasedMock = require('../index').releaseScenePrewarm as jest.Mock;
        const callsBefore = releasedMock.mock.calls.length;
        let earlyReleasedAt: number | null = null;
        let pDone = false;
        p.then(() => { pDone = true; });

        await jest.advanceTimersByTimeAsync(8100);
        const releasedAt8100 = releasedMock.mock.calls.length > callsBefore;
        if (releasedAt8100) earlyReleasedAt = 8100;

        if (longWaitOn && !releasedAt8100) {
            await jest.advanceTimersByTimeAsync(1400);
            for (const cb of (globalThis as any).__w81EarlyScriptCbs as Array<() => void>) cb();
            for (let i = 0; i < 30; i++) await Promise.resolve();
            if (releasedMock.mock.calls.length > callsBefore) earlyReleasedAt = 9500;
        }

        resolveImport();
        for (let i = 0; i < 10; i++) {
            await jest.advanceTimersByTimeAsync(0);
            if (pDone) break;
        }
        await p;
        jest.useRealTimers();

        const allLogs = (console.log as jest.Mock).mock.calls.map(c => String(c[0]));
        const allWarns = (console.warn as jest.Mock).mock.calls.map(c => String(c[0]));
        return {
            earlyReleasedAt,
            skipWarns: allWarns.filter(s => s.includes('skip early stage-1 release')),
            budgetLogs: allLogs.filter(s => s.includes('[stage-one-gate] scripts budget=')),
        };
    }

    it('OFF (stageOneScriptsLongWait=0) times out scripts at 8s and skips early stage-1 release when scripts settle after 8s', async () => {
        const r = await runLongWaitScenario(false);
        expect(r.budgetLogs.some(s => s.includes('budget=8000 ms'))).toBe(true);
        expect(r.earlyReleasedAt).toBeNull();
        expect(r.skipWarns.some(s => s.includes('scripts=timeout'))).toBe(true);
    });

    it('ON (stageOneScriptsLongWait=1) does NOT time out at 8s and releases early when scripts settle at 9.5s before importP finishes', async () => {
        const r = await runLongWaitScenario(true);
        expect(r.budgetLogs.some(s => s.includes('budget=20000 ms'))).toBe(true);
        expect(r.earlyReleasedAt).toBe(9500);
        expect(r.skipWarns.length).toBe(0);
        expect(require('../index').releaseScenePrewarm).toHaveBeenCalledTimes(1);
    });
});
