import { createHash, randomUUID } from 'node:crypto';
import type { ISceneCommandProvider, SceneCommandRequestOptions } from '../main-process/scene-command-provider';
import { SceneSessionError, type SceneVersion, type SceneSessionCommand, type SceneSessionEvent, type SceneEventBatch, type SceneCommandResult } from './protocol';

/** What the owner of a scene worker that is started on demand tells its shared session about it. */
export interface SceneSessionWorkerHooks {
    /** The stop in progress, if any. It ends the session, so commands and reads that arrive meanwhile wait for it. */
    stopping?(): Promise<void> | null;
    /** Where a state probe reads: the running worker itself, past its gate, so the probe is no use of it and never starts it. */
    probeProvider?(): ISceneCommandProvider | null;
}

/** One queue for MCP, SDK and editor commands. Only the owner holds an engine instance. */
export class SceneSessionCoordinator {
    private epoch = randomUUID();
    private revision = 0;
    private sequence = 0;
    private tail: Promise<unknown> = Promise.resolve();
    private active: { source?: string; operationId?: string; events: Set<string> } | null = null;
    private history: SceneSessionEvent[] = [];
    private operations = new Map<string, { fingerprint: string; promise: Promise<SceneCommandResult>; settled: boolean }>();
    private listeners = new Set<() => void>();
    private resourceNotifications = new Set<Promise<void>>();
    constructor(provider: () => ISceneCommandProvider | null);
    /**
     * `workerIdle` reports an on-demand worker that is not running, so state probes can answer without starting it.
     * `worker` is what else the owner of such a worker tells the session about it.
     */
    constructor(provider: () => ISceneCommandProvider | null, workerIdle?: () => boolean, worker?: SceneSessionWorkerHooks);
    constructor(
        private readonly provider: () => ISceneCommandProvider | null,
        private readonly workerIdle: () => boolean = () => false,
        private readonly worker: SceneSessionWorkerHooks = {},
    ) {}
    /** True when reading editor state would start a stopped worker. Such a worker holds no unsaved changes. */
    isWorkerIdle(): boolean { return this.workerIdle(); }
    get version(): SceneVersion { return { epoch: this.epoch, revision: this.revision }; }
    get cursor(): number { return this.sequence; }

    reset(): void {
        this.epoch = randomUUID();
        this.revision = 0;
        this.operations.clear();
        this.resourceNotifications.clear();
        this.active = null;
        this.publish(['session:reset']);
    }

    /** Events carry invalidations, never live engine objects or a second authoritative state. */
    invalidate(event: string): void {
        if (this.active) { this.active.events.add(event); return; }
        this.revision++;
        this.publish([event]);
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    events(epoch: string, after: number): SceneEventBatch {
        const oldest = this.history[0]?.sequence ?? this.sequence + 1;
        const resync = epoch !== this.epoch || after < oldest - 1 || after > this.sequence;
        return { version: this.version, sequence: this.sequence, resync,
            events: resync ? [] : this.history.filter(event => event.sequence > after) };
    }

    /** Reads share the queue so a snapshot cannot observe half of an editor command. */
    read<T>(read: (provider: ISceneCommandProvider) => Promise<T>): Promise<T>;
    /**
     * `prepare` runs in the queue before the read captures its revision.
     * A `probe` skips preparation, leaves a stopped worker alone and does not count as worker use.
     */
    read<T>(read: (provider: ISceneCommandProvider) => Promise<T>, options?: { probe?: boolean; prepare?: () => Promise<void> }): Promise<T>;
    read<T>(read: (provider: ISceneCommandProvider) => Promise<T>, options: { probe?: boolean; prepare?: () => Promise<void> } = {}): Promise<T> {
        const stopping = this.worker.stopping?.();
        if (stopping) return stopping.then(() => this.read(read, options));
        const epoch = this.epoch;
        return this.enqueue(async () => {
            const stopped = this.worker.stopping?.();
            if (stopped) await stopped;
            this.assertEpoch(epoch);
            // Reopening can publish events. Serialize it with commands before capturing the read revision.
            if (!options.probe && options.prepare) {
                await options.prepare();
                const stoppedDuringPrepare = this.worker.stopping?.();
                if (stoppedDuringPrepare) await stoppedDuringPrepare;
                this.assertEpoch(epoch);
            }
            if (this.resourceNotifications.size) await this.waitForResourceNotifications(epoch);
            const revision = this.revision;
            const value = await read(this.getProvider(options.probe));
            if (this.resourceNotifications.size) await this.waitForResourceNotifications(epoch);
            this.assertEpoch(epoch);
            if (revision !== this.revision) throw new SceneSessionError('CONFLICT', 'Scene changed during the read; request a fresh snapshot');
            return value;
        });
    }

    request(module: string, method: string, args: any[], options?: SceneCommandRequestOptions): Promise<any> {
        // Apply can wait for a reload triggered by these internal Asset DB callbacks.
        // They must reach the worker while Apply owns the command queue. Network
        // commands still use execute(), and cannot enter this notification path.
        if (module === 'Asset' && (method === 'assetAdded' || method === 'assetChanged' || method === 'assetDeleted')) {
            return this.requestResourceNotification(method, args, options);
        }
        // Bake jobs may wait for a renderer. Their status/cancel must remain reachable.
        if (/^(LightmapBake|LightProbeBake|ReflectionProbe)$/.test(module)
            && /^(cancel|query|get)/.test(method)) {
            return this.getProvider().request(module, method, args, options);
        }
        return this.execute(module, method, args, options).then(result => result.value);
    }

    command(command: SceneSessionCommand): Promise<SceneCommandResult> {
        if (!command.source || !command.operationId || command.source.length > 128 || command.operationId.length > 128) {
            return Promise.reject(new SceneSessionError('INVALID_COMMAND', 'source and operationId are required (max 128 characters)'));
        }
        const key = JSON.stringify([command.source, command.operationId]);
        const fingerprint = createHash('sha256').update(JSON.stringify(command)).digest('hex');
        const existing = this.operations.get(key);
        if (existing) {
            return existing.fingerprint === fingerprint ? existing.promise
                : Promise.reject(new SceneSessionError('OPERATION_REUSED', 'An operationId cannot identify different commands'));
        }
        if (this.operations.size >= 1024) {
            const expired = [...this.operations].find(([, entry]) => entry.settled);
            if (!expired) return Promise.reject(new SceneSessionError('BUSY', 'Too many outstanding commands'));
            this.operations.delete(expired[0]);
        }
        const promise = this.execute(command.module, command.method, command.args ?? [], undefined, command);
        const entry = { fingerprint, promise, settled: false };
        this.operations.set(key, entry);
        void promise.then(() => { entry.settled = true; }, () => { entry.settled = true; });
        return promise;
    }

    private execute(module: string, method: string, args: any[], options?: SceneCommandRequestOptions, command?: SceneSessionCommand): Promise<SceneCommandResult> {
        // A worker stop in progress ends this session. The command waits and runs in the session that follows;
        // sent now, it would run on the next worker and then be rejected for the session it was captured in.
        const stopping = this.worker.stopping?.();
        if (stopping) return stopping.then(() => this.execute(module, method, args, options, command));
        const epoch = this.epoch;
        return this.enqueue(async () => {
            // The stop may also begin while the command is queued: its session is over before the provider is reached.
            const stopped = this.worker.stopping?.();
            if (stopped) await stopped;
            this.assertEpoch(epoch);
            if (this.resourceNotifications.size) await this.waitForResourceNotifications(epoch);
            if (command && (command.expected?.epoch !== this.epoch || command.expected?.revision !== this.revision)) {
                throw new SceneSessionError('CONFLICT', 'Scene changed; refresh before submitting a new operation');
            }
            const provider = this.getProvider();
            const active = { source: command?.source, operationId: command?.operationId, events: new Set<string>() };
            this.active = active;
            // Unknown methods are conservatively considered writes. Public network methods use a separate allowlist.
            const mutation = !/^(query|get|has|is|can)/.test(method);
            try {
                const value = await provider.request(module, method, args, options);
                if (this.resourceNotifications.size) await this.waitForResourceNotifications(epoch);
                this.assertEpoch(epoch);
                return { value, version: { epoch, revision: this.revision + (mutation || active.events.size ? 1 : 0) } };
            } finally {
                try {
                    // A failed command may also have started asynchronous resource work.
                    if (epoch === this.epoch && this.resourceNotifications.size) {
                        await this.waitForResourceNotifications(epoch);
                    }
                } finally {
                    this.active = null;
                    // Failed engine commands may have made partial changes: invalidate even on failure.
                    if (epoch === this.epoch && (mutation || active.events.size)) {
                        this.revision++;
                        this.publish([...active.events, `${module}:${method}`], active);
                    }
                }
            }
        });
    }

    private async requestResourceNotification(method: string, args: any[], options?: SceneCommandRequestOptions): Promise<any> {
        const epoch = this.epoch;
        const provider = this.getProvider();
        const request = (async () => {
            try {
                const value = await provider.request('Asset', method, args, options);
                this.assertEpoch(epoch);
                return value;
            } finally {
                // Failed notifications may have partially updated resource references.
                if (epoch === this.epoch) this.invalidate(`Asset:${method}`);
            }
        })();
        // Keep the original rejection for the notification caller, while barriers
        // wait for completion without leaving the command queue permanently blocked.
        const settled = request.then(() => undefined, () => undefined);
        this.resourceNotifications.add(settled);
        void settled.then(() => this.resourceNotifications.delete(settled));
        return request;
    }

    private async waitForResourceNotifications(epoch: string): Promise<void> {
        while (this.resourceNotifications.size) {
            await Promise.all(this.resourceNotifications);
            this.assertEpoch(epoch);
        }
    }

    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.tail.then(operation);
        this.tail = result.catch(() => undefined);
        return result;
    }
    private getProvider(probe = false): ISceneCommandProvider {
        const provider = probe && this.worker.probeProvider ? this.worker.probeProvider() : this.provider();
        if (!provider) throw new SceneSessionError('UNAVAILABLE', 'Scene backend is not running');
        return provider;
    }
    private assertEpoch(epoch: string): void {
        if (epoch !== this.epoch) throw new SceneSessionError('SESSION_REPLACED', 'Scene backend was replaced; reconnect and refresh');
    }
    private publish(events: string[], origin?: { source?: string; operationId?: string }): void {
        this.history.push({ sequence: ++this.sequence, version: this.version, ...origin, events });
        if (this.history.length > 256) this.history.shift();
        for (const listener of this.listeners) { try { listener(); } catch { /* A subscriber cannot stop the owner. */ } }
    }
}
