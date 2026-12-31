import { ensureProjectOwnership } from '../../project-backend/ownership';
import { getSceneWorkerLifecycle, SCENE_SESSION_LEASE_MS } from '../main-process/lifecycle-registry';
import type { SceneSessionServer, SceneSessionServerOptions } from './server';

let session: Promise<SceneSessionServer> | undefined;
let sessionOptions: SceneSessionServerOptions | undefined;
let attachedUntil = 0;

/** Headless projects also publish an endpoint. Only a live client renews the session lease. */
export function hasAttachedSceneEditor(): boolean {
    return !!session && Date.now() < attachedUntil;
}

/** One shared scene endpoint per owner, even if several SDK consumers request it concurrently. */
export async function ensureOwnedSceneSession(options: SceneSessionServerOptions): Promise<SceneSessionServer> {
    const lease = await ensureProjectOwnership(options.project);
    if (session) {
        if (options.port && sessionOptions?.port !== options.port) throw new Error('The project already has a shared scene endpoint on another port');
        if (options.allowedOrigins) {
            sessionOptions!.allowedOrigins = [...new Set([...(sessionOptions!.allowedOrigins ?? []), ...options.allowedOrigins])];
        }
        return session;
    }
    sessionOptions = { ...options, project: lease.descriptor.project };
    attachedUntil = 0;
    const pending = (async () => {
        const { Rpc } = await import('../main-process/rpc');
        if (!Rpc.isConnect() && !Rpc.canStartWorker()) throw new Error('Start the authoritative scene worker before starting a shared scene session');
        const { createSceneSessionServer } = await import('./server');
        // Resolved per request: the lifecycle may be created, promoted or disposed after the endpoint opens.
        const server = await createSceneSessionServer(Rpc.getSharedSession(), sessionOptions!, {
            renewLease: () => {
                if (session !== pending) return;
                attachedUntil = Date.now() + SCENE_SESSION_LEASE_MS;
                getSceneWorkerLifecycle()?.renewLease();
            },
            hold: () => getSceneWorkerLifecycle()?.hold(),
            prepareSnapshot: async () => { await getSceneWorkerLifecycle()?.restorePending(); },
        });
        const close = server.close.bind(server);
        let closed = false;
        server.close = async () => {
            if (closed) return;
            closed = true;
            await close();
            if (session === pending) { session = undefined; sessionOptions = undefined; }
            await lease.publish({ sceneSession: undefined });
        };
        try { await lease.publish({ sceneSession: server.descriptor }); }
        catch (error) { await close(); throw error; }
        return server;
    })();
    session = pending;
    void pending.catch(() => { if (session === pending) { session = undefined; sessionOptions = undefined; } });
    return pending;
}

export async function closeOwnedSceneSession(): Promise<void> { if (session) await (await session).close(); }
