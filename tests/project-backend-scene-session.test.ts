const mockOrder: string[] = [];
const mockLease = {
    descriptor: { project: '/project' },
    publish: jest.fn(async (state: Record<string, unknown>) => { mockOrder.push(`publish:${Object.keys(state).join(',')}=${Object.values(state).map(value => typeof value === 'object' && value ? 'session' : String(value)).join(',')}`); }),
};
const mockRpc = {
    isConnect: jest.fn((): boolean | undefined => undefined),
    canStartWorker: jest.fn(() => false),
    getSharedSession: jest.fn(() => ({ shared: true })),
};
const mockCreateServer = jest.fn();
const mockWorkerStop = jest.fn(async () => { mockOrder.push('worker stopped'); return true; });
const mockRelease = jest.fn(async () => { mockOrder.push('ownership released'); });

jest.mock('../src/core/project-backend/ownership', () => ({
    ensureProjectOwnership: jest.fn(async () => mockLease),
    currentProjectOwnership: jest.fn(async () => mockLease),
    releaseProjectOwnership: (...args: unknown[]) => mockRelease(...(args as [])),
}));
jest.mock('../src/core/scene/main-process/rpc', () => ({ Rpc: mockRpc }));
jest.mock('../src/core/scene/session/server', () => ({ createSceneSessionServer: (...args: unknown[]) => mockCreateServer(...args) }));
jest.mock('../src/core/scene/main-process/scene-worker', () => ({ sceneWorker: { stop: () => mockWorkerStop() } }));
jest.mock('../src/lib/server/server', () => ({ stop: jest.fn(async () => undefined) }));
jest.mock('../src/server', () => ({ stopServer: jest.fn(async () => undefined) }));
jest.mock('../src/core/assets', () => ({ stopAssetDB: jest.fn(async () => { mockOrder.push('assets stopped'); }) }));
jest.mock('../src/core/scripting', () => ({ __esModule: true, default: { close: jest.fn(async () => undefined) } }));
jest.mock('../src/core/project', () => ({ __esModule: true, default: { path: '', close: jest.fn(async () => undefined) } }));
jest.mock('../src/lib/mcp/mcp', () => ({ unregister: jest.fn(async () => undefined) }));

import { shutdownProjectResources } from '../src/core/project-backend/runtime';
import { closeOwnedSceneSession, ensureOwnedSceneSession, hasAttachedSceneEditor } from '../src/core/scene/session/owned-session';
import { getSceneWorkerLifecycle, SCENE_SESSION_LEASE_MS, setSceneWorkerLifecycle } from '../src/core/scene/main-process/lifecycle-registry';
import type { SceneSessionServerHooks } from '../src/core/scene/session/server';

describe('owned scene session with an on-demand worker', () => {
    const descriptor = { protocol: 1, project: '/project', url: 'http://127.0.0.1:1', token: 'token' };

    beforeEach(() => {
        jest.clearAllMocks();
        mockOrder.length = 0;
        mockRpc.isConnect.mockReturnValue(undefined);
        mockRpc.canStartWorker.mockReturnValue(false);
        mockCreateServer.mockImplementation(async () => ({ descriptor, close: jest.fn(async () => { mockOrder.push('session closed'); }) }));
    });

    afterEach(async () => {
        await closeOwnedSceneSession();
        setSceneWorkerLifecycle(null);
    });

    it('refuses a session when no worker runs and none can be started', async () => {
        await expect(ensureOwnedSceneSession({ project: '/project' })).rejects.toThrow('Start the authoritative scene worker');
        expect(mockCreateServer).not.toHaveBeenCalled();
    });

    it('opens the endpoint for a worker that has not been started yet', async () => {
        mockRpc.canStartWorker.mockReturnValue(true);
        const server = await ensureOwnedSceneSession({ project: '/project', allowedOrigins: ['vscode-webview://editor'] });
        expect(server.descriptor).toBe(descriptor);
        expect(mockCreateServer).toHaveBeenCalledWith({ shared: true }, { project: '/project', allowedOrigins: ['vscode-webview://editor'] }, expect.any(Object));
        expect(mockLease.publish).toHaveBeenCalledWith({ sceneSession: descriptor });
        // One endpoint per owner.
        await expect(ensureOwnedSceneSession({ project: '/project' })).resolves.toBe(server);
        expect(mockCreateServer).toHaveBeenCalledTimes(1);
    });

    it('still opens it for a connected worker, as before', async () => {
        mockRpc.isConnect.mockReturnValue(true);
        await ensureOwnedSceneSession({ project: '/project' });
        expect(mockRpc.canStartWorker).not.toHaveBeenCalled();
        expect(mockCreateServer).toHaveBeenCalledTimes(1);
    });

    it('counts a client as attached only during an authenticated lease on the current endpoint', async () => {
        mockRpc.canStartWorker.mockReturnValue(true);
        const now = jest.spyOn(Date, 'now').mockReturnValue(100);
        try {
            const server = await ensureOwnedSceneSession({ project: '/project' });
            const hooks: SceneSessionServerHooks = mockCreateServer.mock.calls[0][2];
            expect(hasAttachedSceneEditor()).toBe(false);
            hooks.renewLease!();
            expect(hasAttachedSceneEditor()).toBe(true);
            now.mockReturnValue(100 + SCENE_SESSION_LEASE_MS);
            expect(hasAttachedSceneEditor()).toBe(false);
            hooks.renewLease!();
            await server.close();
            expect(hasAttachedSceneEditor()).toBe(false);
            await ensureOwnedSceneSession({ project: '/project' });
            hooks.renewLease!();
            expect(hasAttachedSceneEditor()).toBe(false);
        } finally {
            now.mockRestore();
        }
    });

    it('binds the lease hooks to whichever lifecycle exists when a request arrives', async () => {
        mockRpc.canStartWorker.mockReturnValue(true);
        await ensureOwnedSceneSession({ project: '/project' });
        const hooks: SceneSessionServerHooks = mockCreateServer.mock.calls[0][2];

        // No lifecycle (a host that started the worker itself): nothing to renew or hold.
        expect(() => hooks.renewLease!()).not.toThrow();
        expect(hooks.hold!()).toBeUndefined();
        await expect(hooks.prepareSnapshot!()).resolves.toBeUndefined();

        const release = jest.fn();
        const lifecycle = { renewLease: jest.fn(), hold: jest.fn(() => release), restorePending: jest.fn(async () => undefined) };
        setSceneWorkerLifecycle(lifecycle as any);
        hooks.renewLease!();
        expect(hooks.hold!()).toBe(release);
        await hooks.prepareSnapshot!();
        expect(lifecycle.renewLease).toHaveBeenCalledTimes(1);
        expect(lifecycle.hold).toHaveBeenCalledTimes(1);
        expect(lifecycle.restorePending).toHaveBeenCalledTimes(1);
    });
});

describe('project resource shutdown', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockOrder.length = 0;
    });
    afterEach(() => setSceneWorkerLifecycle(null));

    it('disposes the worker lifecycle before stopping the worker object, then the databases', async () => {
        setSceneWorkerLifecycle({ dispose: jest.fn(async () => { mockOrder.push('lifecycle disposed'); }) } as any);
        await shutdownProjectResources(mockLease as any);
        expect(mockOrder).toEqual(['publish:state=stopping', 'lifecycle disposed', 'worker stopped', 'assets stopped', 'ownership released']);
        expect(getSceneWorkerLifecycle()).toBeNull();
    });

    it('stops a worker that was started without a lifecycle', async () => {
        await shutdownProjectResources(mockLease as any);
        expect(mockOrder).toEqual(['publish:state=stopping', 'worker stopped', 'assets stopped', 'ownership released']);
    });

    it('retains ownership when the lifecycle cannot confirm that its worker stopped', async () => {
        setSceneWorkerLifecycle({ dispose: jest.fn(async () => { throw new Error('Scene worker stop could not confirm exit'); }) } as any);
        await expect(shutdownProjectResources(mockLease as any)).rejects.toThrow('ownership retained');
        expect(mockWorkerStop).not.toHaveBeenCalled();
        expect(mockRelease).not.toHaveBeenCalled();
        expect(mockOrder).toContain('publish:state=failed');
        expect(getSceneWorkerLifecycle()).toBeNull();
    });
});
