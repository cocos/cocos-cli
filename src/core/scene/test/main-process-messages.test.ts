import { EventEmitter } from 'events';

const assetManager = new EventEmitter();
const scriptManager = new EventEmitter();
const assetAdded = jest.fn();
const assetChanged = jest.fn();
const assetDeleted = jest.fn();

jest.mock('../../assets', () => ({ assetManager }));
jest.mock('../../scripting', () => ({ __esModule: true, default: scriptManager }));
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
    });

    afterEach(() => {
        disposeModuleMessages();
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
});
