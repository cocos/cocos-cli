import { EventEmitter } from 'events';

const assetManager: any = new EventEmitter();
assetManager.changeOriginOf = jest.fn(() => undefined);
const scriptManager = new EventEmitter();
const assetAdded = jest.fn();
const assetChanged = jest.fn();
const assetDeleted = jest.fn();

jest.mock('../../assets', () => ({ assetManager }));
jest.mock('../../scripting', () => ({ __esModule: true, default: scriptManager }));
jest.mock('../scene-configs', () => ({ sceneConfigInstance: {} }));
jest.mock('../../base/i18n', () => ({ __esModule: true, default: {} }));
jest.mock('../main-process/scene-worker', () => ({ sceneWorker: {} }));
jest.mock('../main-process/proxy/asset-proxy', () => ({
    AssetProxy: { assetAdded, assetChanged, assetDeleted },
}));
jest.mock('../main-process/proxy/script-proxy', () => ({
    ScriptProxy: {
        investigatePackerDriver: jest.fn(),
        loadScript: jest.fn(),
        scriptChange: jest.fn(),
        removeScript: jest.fn(),
    },
}));

import { disposeModuleMessages, listenModuleMessages } from '../main-process/messages';
import { ScriptProxy } from '../main-process/proxy/script-proxy';
import { setSceneWorkerLifecycle } from '../main-process/lifecycle-registry';
import { SceneWorkerLifecycle } from '../main-process/lifecycle';
import { Rpc } from '../main-process/rpc';
import { FakeWorker, NOTHING_TO_LOSE, reclaimAfterIdle } from './helpers/fake-scene-worker';

function asset(uuid: string) {
    return { uuid, meta: { importer: 'unknown' } } as any;
}

async function flushNotifications(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('main-process Asset DB notifications', () => {
    beforeEach(() => {
        disposeModuleMessages();
        assetManager.removeAllListeners();
        scriptManager.removeAllListeners();
        assetAdded.mockReset().mockResolvedValue(undefined);
        assetChanged.mockReset().mockResolvedValue(undefined);
        assetDeleted.mockReset().mockResolvedValue(undefined);
        assetManager.changeOriginOf.mockReset().mockReturnValue(undefined);
    });

    afterEach(() => {
        disposeModuleMessages();
        setSceneWorkerLifecycle(null);
    });

    it('handles script RPC rejection and drops pending script work after disposal', async () => {
        const investigate = ScriptProxy.investigatePackerDriver as jest.Mock;
        const load = ScriptProxy.loadScript as jest.Mock;
        let reject!: (error: Error) => void;
        investigate.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
        load.mockClear();
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await listenModuleMessages();
            scriptManager.emit('pack-build-end', 'editor');
            assetManager.emit('asset-add', { uuid: 'script-id', meta: { importer: 'typescript' } });
            await flushNotifications();
            disposeModuleMessages();
            reject(new Error('RPC connection disposed'));
            await flushNotifications();
            expect(report).toHaveBeenCalled();
            expect(load).not.toHaveBeenCalled();
        } finally { report.mockRestore(); }
    });

    it('does not register a listener after its session has been disposed during module loading', async () => {
        const listening = listenModuleMessages();
        disposeModuleMessages();
        await listening;

        expect(assetManager.listenerCount('asset-add')).toBe(0);
        expect(assetManager.listenerCount('asset-change')).toBe(0);
        expect(assetManager.listenerCount('asset-delete')).toBe(0);
    });

    it('forwards additions without rewriting them as changes and orders them after deletion', async () => {
        await listenModuleMessages();
        const clip = { uuid: 'walk', meta: { importer: 'animation-clip' } };
        assetManager.emit('asset-delete', clip);
        assetManager.emit('asset-add', { ...clip, uuid: 'new' });
        assetManager.emit('asset-add', clip);
        assetManager.emit('asset-add', clip);
        await flushNotifications();
        expect(assetChanged).not.toHaveBeenCalled();
        expect(assetAdded).toHaveBeenCalledWith('new');
        expect(assetAdded.mock.calls.filter(([uuid]) => uuid === 'walk')).toHaveLength(2);
        const firstWalk = assetAdded.mock.calls.findIndex(([uuid]) => uuid === 'walk');
        expect(assetDeleted.mock.invocationCallOrder[0]).toBeLessThan(assetAdded.mock.invocationCallOrder[firstWalk]);
    });

    it('serializes related events by UUID without globally blocking other assets', async () => {
        let resolveChanged!: () => void;
        assetChanged.mockReturnValueOnce(new Promise<void>((resolve) => {
            resolveChanged = resolve;
        }));
        await listenModuleMessages();

        assetManager.emit('asset-change', asset('same-uuid'));
        assetManager.emit('asset-delete', asset('same-uuid'));
        await flushNotifications();

        expect(assetChanged).toHaveBeenCalledWith('same-uuid');
        expect(assetDeleted).not.toHaveBeenCalled();

        resolveChanged();
        await flushNotifications();
        expect(assetDeleted).toHaveBeenCalledWith('same-uuid');
    });

    it('binds one listener set per Scene worker session and drops stale queued notifications on dispose', async () => {
        let resolveChanged!: () => void;
        assetChanged.mockReturnValueOnce(new Promise<void>((resolve) => {
            resolveChanged = resolve;
        }));

        await listenModuleMessages();
        await listenModuleMessages();
        expect(assetManager.listenerCount('asset-add')).toBe(1);
        expect(assetManager.listenerCount('asset-change')).toBe(1);
        expect(assetManager.listenerCount('asset-delete')).toBe(1);

        assetManager.emit('asset-change', asset('source-uuid'));
        assetManager.emit('asset-delete', asset('source-uuid'));
        await flushNotifications();
        expect(assetChanged).toHaveBeenCalledTimes(1);

        disposeModuleMessages();
        resolveChanged();
        await flushNotifications();

        expect(assetDeleted).not.toHaveBeenCalled();
        expect(assetManager.listenerCount('asset-add')).toBe(0);
        expect(assetManager.listenerCount('asset-change')).toBe(0);
        expect(assetManager.listenerCount('asset-delete')).toBe(0);
    });

    it('suppresses AssetProxy.assetChanged for build-gate internal reimports', async () => {
        await listenModuleMessages();
        assetManager.changeOriginOf.mockImplementation((uuid: string) => (uuid === 'gate-uuid' ? 'build-gate' : undefined));

        assetManager.emit('asset-change', asset('gate-uuid'));
        assetManager.emit('asset-change', asset('normal-uuid'));
        await flushNotifications();

        expect(assetChanged).toHaveBeenCalledTimes(1);
        expect(assetChanged).toHaveBeenCalledWith('normal-uuid');
    });

    it('drops AssetDB and script notifications unless the lifecycle has a running or starting worker', async () => {
        let accepts = false;
        setSceneWorkerLifecycle({ acceptsNotifications: () => accepts } as any);
        const scripts = ScriptProxy as unknown as Record<string, jest.Mock>;
        for (const name of Object.keys(scripts)) scripts[name].mockReset().mockResolvedValue(undefined);
        await listenModuleMessages();

        const script = { uuid: 'script-uuid', meta: { importer: 'typescript' } };
        assetManager.emit('asset-add', script);
        assetManager.emit('asset-change', script);
        assetManager.emit('asset-change', asset('idle-uuid'));
        assetManager.emit('asset-delete', asset('idle-uuid'));
        assetManager.emit('asset-delete', script);
        scriptManager.emit('pack-build-end', 'editor');
        await flushNotifications();
        expect(assetAdded).not.toHaveBeenCalled();
        expect(assetChanged).not.toHaveBeenCalled();
        expect(assetDeleted).not.toHaveBeenCalled();
        for (const name of Object.keys(scripts)) expect(scripts[name]).not.toHaveBeenCalled();

        accepts = true;
        assetManager.emit('asset-add', asset('added-uuid'));
        assetManager.emit('asset-change', asset('ready-uuid'));
        scriptManager.emit('pack-build-end', 'editor');
        await flushNotifications();
        expect(assetAdded.mock.calls).toEqual([['added-uuid']]);
        expect(assetChanged.mock.calls).toEqual([['ready-uuid']]);
        expect(scripts.investigatePackerDriver).toHaveBeenCalledTimes(1);
    });

    it('decides when a queued notification runs, not when it was queued', async () => {
        let accepts = true;
        setSceneWorkerLifecycle({ acceptsNotifications: () => accepts } as any);
        let resolveChanged!: () => void;
        assetChanged.mockReturnValueOnce(new Promise<void>((resolve) => {
            resolveChanged = resolve;
        }));
        await listenModuleMessages();

        assetManager.emit('asset-change', asset('same-uuid'));
        assetManager.emit('asset-delete', asset('same-uuid'));
        await flushNotifications();
        expect(assetChanged).toHaveBeenCalledTimes(1);

        // The worker starts being reclaimed while the first notification is still in flight.
        accepts = false;
        resolveChanged();
        await flushNotifications();
        expect(assetDeleted).not.toHaveBeenCalled();
    });

    it('keeps the build-gate filter in front of the lifecycle check', async () => {
        const acceptsNotifications = jest.fn(() => true);
        setSceneWorkerLifecycle({ acceptsNotifications } as any);
        await listenModuleMessages();
        assetManager.changeOriginOf.mockReturnValue('build-gate');

        assetManager.emit('asset-change', asset('gate-uuid'));
        await flushNotifications();

        expect(assetChanged).not.toHaveBeenCalled();
        expect(acceptsNotifications).not.toHaveBeenCalled();
    });

    it.each(['before first start', 'after idle reclaim'])('forwards notifications to a host provider %s', async (phase) => {
        const worker = new FakeWorker(Rpc);
        const lifecycle = new SceneWorkerLifecycle({
            enginePath: '/engine', projectPath: '/project', mode: 'lazy', idleMs: 180000,
        }, worker, Rpc);
        setSceneWorkerLifecycle(lifecycle);
        const { AssetProxy } = jest.requireActual<typeof import('../main-process/proxy/asset-proxy')>('../main-process/proxy/asset-proxy');
        const { ScriptProxy: scripts } = jest.requireActual<typeof import('../main-process/proxy/script-proxy')>('../main-process/proxy/script-proxy');
        assetChanged.mockImplementation(AssetProxy.assetChanged);
        const investigate = jest.mocked(ScriptProxy.investigatePackerDriver).mockImplementation(scripts.investigatePackerDriver);
        try {
            if (phase === 'after idle reclaim') {
                worker.handler = () => NOTHING_TO_LOSE;
                await lifecycle.use(async () => undefined);
                // FakeWorker handles RPC only. Simulate SceneWorker's listener setup and teardown.
                await listenModuleMessages();
                await expect(reclaimAfterIdle(lifecycle)).resolves.toBe(true);
                disposeModuleMessages();
            }
            expect(lifecycle.state).toBe('stopped');
            const hostProvider = { request: jest.fn(async () => undefined) };
            const registration = Rpc.setCommandProvider(hostProvider);
            await flushNotifications();
            expect(assetManager.listenerCount('asset-change')).toBe(1);
            expect(scriptManager.listenerCount('pack-build-end')).toBe(1);
            assetManager.emit('asset-change', asset('host-asset'));
            scriptManager.emit('pack-build-end', 'editor');
            await flushNotifications();
            expect(hostProvider.request).toHaveBeenCalledWith('Asset', 'assetChanged', ['host-asset'], undefined);
            expect(hostProvider.request).toHaveBeenCalledWith('Script', 'investigatePackerDriver', [], undefined);

            registration.dispose();
            await flushNotifications();
            expect(assetManager.listenerCount('asset-change')).toBe(0);
            expect(scriptManager.listenerCount('pack-build-end')).toBe(0);
            assetManager.emit('asset-change', asset('later'));
            scriptManager.emit('pack-build-end', 'editor');
            await flushNotifications();
            expect(hostProvider.request).toHaveBeenCalledTimes(2);
            expect(worker.startCalls).toBe(phase === 'after idle reclaim' ? 1 : 0);
        } finally {
            investigate.mockReset();
            await lifecycle.dispose();
            Rpc.dispose();
        }
    });
});
