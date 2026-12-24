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
            releaseGameRunGate: jest.fn().mockReturnValue(true),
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
    let savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        savedEnv = { [envKey]: process.env[envKey], [prewarmKey]: process.env[prewarmKey] };
        delete process.env[envKey];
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
        (require('../main-process/scene-worker').sceneWorker.releaseGameRunGate as jest.Mock).mockReset().mockReturnValue(true);
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        for (const k of [envKey, prewarmKey]) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    it('switch defaults to false and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('sceneTwoStageGate')).toBe(false);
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

    it('sceneWorker.releaseGameRunGate sends resume-game-run once, handles null process safely and retries after spawn', () => {
        const w = new SceneWorker();
        expect(w.releaseGameRunGate()).toBe(false);
        const send = jest.fn(() => true);
        (w as unknown as { _process: { send: jest.Mock } })._process = { send };
        expect(w.releaseGameRunGate()).toBe(true);
        expect(w.releaseGameRunGate()).toBe(true);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith('scene-process:resume-game-run');
    });

    it('OFF keeps single-gate behavior: no early release and no game-run gate messages', async () => {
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
});
