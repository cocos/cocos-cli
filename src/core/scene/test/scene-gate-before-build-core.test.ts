import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import Launcher from '../../launcher';

jest.mock('../../assets/manager/asset-db', () => {
    const { EventEmitter: EE } = require('events');
    const emitter = new EE();
    emitter.assetDBInfo = { internal: { state: 'startup' } };
    return {
        __esModule: true,
        default: emitter,
        onEarlyScriptPackSettled: jest.fn(),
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

async function flushMicrotasks(times = 6): Promise<void> {
    for (let i = 0; i < times; i++) {
        await new Promise(r => setTimeout(r, 0));
    }
}

describe('sceneGateBeforeBuildCore switch and launcher preScenePacks release ordering', () => {
    const envKey = 'COCOS_PERF_SCENE_GATE_BEFORE_BUILD_CORE';
    const twoStageKey = 'COCOS_PERF_SCENE_TWO_STAGE_GATE';
    const prewarmKey = 'COCOS_PERF_SCENE_PREWARM';
    let saved: Record<string, string | undefined> = {};

    beforeEach(() => {
        saved = {
            [envKey]: process.env[envKey],
            [twoStageKey]: process.env[twoStageKey],
            [prewarmKey]: process.env[prewarmKey],
        };
        delete process.env[envKey];
        process.env[twoStageKey] = '0';
        process.env[prewarmKey] = '1';
        refreshPerfSwitchCache();
        (require('../index').startScenePrewarm as jest.Mock).mockClear();
        (require('../index').releaseScenePrewarm as jest.Mock).mockClear();
        (require('../index').init as jest.Mock).mockClear();
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        for (const k of [envKey, twoStageKey, prewarmKey]) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
    });

    it('switch defaults to false and honors 0/false/off/no and 1', () => {
        expect(isPerfSwitchEnabled('sceneGateBeforeBuildCore')).toBe(false);
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('sceneGateBeforeBuildCore')).toBe(true);
        for (const f of ['0', 'false', 'OFF', 'No']) {
            process.env[envKey] = f;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('sceneGateBeforeBuildCore')).toBe(false);
        }
    });

    it('OFF runs startPacks(preScenePacks) before initScene and releaseScenePrewarm (original order)', async () => {
        const order: string[] = [];
        (require('../index').init as jest.Mock).mockImplementation(async () => { order.push('init'); });
        (require('../index').releaseScenePrewarm as jest.Mock).mockImplementation(async () => { order.push('release'); });

        const launcher = new Launcher('/tmp/proj');
        jest.spyOn(launcher as any, 'import').mockResolvedValue(undefined);
        (launcher as any).startPacks = jest.fn(async (names: string[]) => { order.push('startPacks:' + names.join(',')); });

        await launcher.startup(19601, { publishReady: false });
        await flushMicrotasks();
        expect(order).toEqual(['startPacks:builder-common', 'init', 'release', 'startPacks:builder-common,scene']);
    });

    it('ON runs initScene and releaseScenePrewarm before startPacks(preScenePacks) while keeping scene pack last and both idempotent', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        const order: string[] = [];
        (require('../index').init as jest.Mock).mockImplementation(async () => { order.push('init'); });
        (require('../index').releaseScenePrewarm as jest.Mock).mockImplementation(async () => { order.push('release'); });

        const launcher = new Launcher('/tmp/proj');
        jest.spyOn(launcher as any, 'import').mockResolvedValue(undefined);
        (launcher as any).startPacks = jest.fn(async (names: string[]) => { order.push('startPacks:' + names.join(',')); });

        await launcher.startup(19602, { publishReady: false });
        await flushMicrotasks();
        expect(order).toEqual(['init', 'release', 'startPacks:builder-common', 'startPacks:builder-common,scene']);
        expect(require('../index').releaseScenePrewarm).toHaveBeenCalledTimes(1);
        expect(require('../index').init).toHaveBeenCalledTimes(1);
    });

    it('is mutually exclusive with twoStageGate (twoStageGate takes precedence, no build-core early release path)', async () => {
        process.env[envKey] = '1';
        process.env[twoStageKey] = '1';
        refreshPerfSwitchCache();
        const order: string[] = [];
        (require('../index').init as jest.Mock).mockImplementation(async () => { order.push('init'); });
        (require('../index').releaseScenePrewarm as jest.Mock).mockImplementation(async () => { order.push('release'); });

        const launcher = new Launcher('/tmp/proj');
        jest.spyOn(launcher as any, 'import').mockResolvedValue(undefined);
        (launcher as any).startPacks = jest.fn(async (names: string[]) => { order.push('startPacks:' + names.join(',')); });

        await launcher.startup(19603, { publishReady: false });
        await flushMicrotasks();
        // With twoStageGate on, gateBeforeBuildCore branch is skipped; releaseGameRunGate path runs, and no mutual-exclusion conflict
        expect(order[0].startsWith('startPacks:builder-common')).toBe(true);
        expect(order[order.length - 1]).toBe('startPacks:builder-common,scene');
    });
});
