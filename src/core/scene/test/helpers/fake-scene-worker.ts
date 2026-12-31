import { EventEmitter } from 'events';
import type { ISceneReclaimBlockers } from '../../common';
import type { ISceneWorkerDriver, SceneWorkerLifecycle } from '../../main-process/lifecycle';
import type { RpcProxy, SceneCommandProviderRegistration } from '../../main-process/rpc';
import type { ISceneWorkerExit } from '../../main-process/scene-worker';

/** Simulate a full idle period without firing the scheduled timer before the test can observe the reclaim. */
export async function reclaimAfterIdle(lifecycle: SceneWorkerLifecycle): Promise<boolean> {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + lifecycle.status().idleMs);
    try {
        return await lifecycle.maybeReclaim();
    } finally {
        now.mockRestore();
    }
}

export type FakeWorkerHandler = (module: string, method: string, args: any[]) => unknown;

export const NOTHING_TO_LOSE: ISceneReclaimBlockers = {
    dirty: false, history: false, busy: false, inPreview: false, particlesPlaying: false,
    animationSession: false, bakeRunning: false, current: null, generation: 0,
};

/** Stands in for the worker process: records what it is sent and answers requests through `handler`. */
export class FakeProcess extends EventEmitter {
    connected = true;
    sent: any[] = [];

    constructor(public handler: FakeWorkerHandler | null = () => undefined) {
        super();
    }

    send(message: any) {
        this.sent.push(message);
        const handler = this.handler;
        if (message?.type === 'request' && handler) {
            setImmediate(async () => {
                try {
                    this.emit('message', { id: message.id, type: 'response', result: await handler(message.module, message.method, message.args) });
                } catch (error) {
                    this.emit('message', { id: message.id, type: 'response', error: (error as Error).message });
                }
            });
        }
        return true;
    }

    requests(): string[] {
        return this.sent.filter(message => message.type === 'request').map(message => `${message.module}.${message.method}`);
    }
}

/** A worker driver that attaches a fake process to the Rpc under test, as SceneWorker does on fork. */
export class FakeWorker implements ISceneWorkerDriver {
    pid: number | null = null;
    restarting = false;
    autoRestart = true;
    exitHook: ((exit: ISceneWorkerExit) => void) | null = null;
    startCalls = 0;
    stopCalls = 0;
    restartCalls = 0;
    process: FakeProcess | null = null;
    handler: FakeWorkerHandler = () => undefined;
    private registration: SceneCommandProviderRegistration | null = null;

    constructor(private readonly rpc: RpcProxy) {}

    async start(): Promise<boolean> {
        this.startCalls++;
        this.process = new FakeProcess((module, method, args) => this.handler(module, method, args));
        this.registration = this.rpc.attachWorker(this.process as any);
        this.pid = 4000 + this.startCalls;
        return true;
    }

    async stop(): Promise<boolean> {
        this.stopCalls++;
        this.exit(0, false);
        return true;
    }

    /** The process is gone: SceneWorker releases its registration, then reports the exit. */
    exit(code: number, crash: boolean): void {
        this.registration?.dispose();
        this.registration = null;
        this.pid = null;
        this.exitHook?.({ code, signal: null, crash, willRestart: false });
    }

    /** The process crashed and SceneWorker restarts it by itself (autoRestart): the exit announces the restart. */
    crashForRestart(): void {
        this.registration?.dispose();
        this.registration = null;
        this.pid = null;
        this.restarting = true;
        this.exitHook?.({ code: 1, signal: null, crash: true, willRestart: true });
    }

    /** The replacement process is up: SceneWorker attaches it as a restarted worker. */
    finishRestart(): void {
        this.process = new FakeProcess((module, method, args) => this.handler(module, method, args));
        this.registration = this.rpc.attachWorker(this.process as any, true);
        this.pid = 5000 + ++this.restartCalls;
        this.restarting = false;
    }
}
