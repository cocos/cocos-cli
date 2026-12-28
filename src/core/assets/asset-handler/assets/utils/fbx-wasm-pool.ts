import { modelStart, modelEnd } from './model-profile';
import { Worker } from 'node:worker_threads';
import os from 'node:os';
import path from 'node:path';
import { isStandaloneBundleModeEnabled, resolveStandaloneScriptPath } from '../../../../base/standalone-script-path';
import { existsSync } from 'node:fs';
import type { FbxWasmWorkerOptions } from './fbx-wasm-worker';

interface QueuedJob {
    queuedAt?: number;
    sentAt?: number;
    id: number;
    options: FbxWasmWorkerOptions;
    resolve: (value: boolean) => void;
    reject: (reason: Error) => void;
}

interface PoolSlot {
    worker: Worker;
    busy: boolean;
    current: QueuedJob | null;
}

interface WorkerReply {
    workerMs?: number;
    cpuUs?: number;
    id: number;
    ok: boolean;
    error?: string;
}

export function getDefaultFbxWasmWorkerCount(): number {
    const cpus = typeof os.cpus === 'function' ? os.cpus().length : 4;
    return Math.min(4, Math.max(1, cpus - 2));
}

function resolveWorkerScriptPath(): string {
    if (isStandaloneBundleModeEnabled()) return resolveStandaloneScriptPath(path.join(__dirname, 'fbx-wasm-worker.js'));
    const local = path.join(__dirname, 'fbx-wasm-worker.js');
    if (existsSync(local)) return local;
    const dist = path.resolve(process.cwd(), 'dist/core/assets/asset-handler/assets/utils/fbx-wasm-worker.js');
    if (existsSync(dist)) return dist;
    throw new Error(`[fbx-wasm-pool] worker script not found at ${local} or ${dist}`);
}

export class FbxWasmWorkerPool {
    private slots: PoolSlot[] = [];
    private queue: QueuedJob[] = [];
    private nextJobId = 1;
    private closed = false;

    constructor(
        private readonly modulePath: string,
        private readonly workerCount: number = getDefaultFbxWasmWorkerCount(),
        private readonly workerScriptPath: string = resolveWorkerScriptPath(),
    ) {}

    private createSlot(): PoolSlot {
        const worker = new Worker(resolveStandaloneScriptPath(this.workerScriptPath), {
            workerData: { modulePath: this.modulePath },
        });
        const slot: PoolSlot = { worker, busy: false, current: null };
        worker.unref();
        worker.on('message', (msg: WorkerReply) => {
            const job = slot.current;
            if (!job || msg.id !== job.id) {
                console.warn(`[fbx-wasm-pool] ignoring unmatched worker reply id=${msg?.id}`);
                return;
            }
            slot.current = null;
            slot.busy = false;
            if (job.sentAt !== undefined && job.queuedAt !== undefined) {
                const { source, outputDir: _outputDir, ...options } = job.options;
                modelEnd(job.sentAt, 'wasmRoundTrip', source, undefined, {
                    queueMs: job.sentAt - job.queuedAt, workerMs: msg.workerMs, cpuUs: msg.cpuUs,
                    id: job.id, ok: msg.ok, options,
                });
            }
            if (msg.ok) {
                job.resolve(true);
            } else {
                job.reject(new Error(msg.error || 'FBX WASM worker failed without message'));
            }
            this.drain();
        });
        worker.on('error', (err) => {
            console.error(`[fbx-wasm-pool] worker error: ${err?.message || String(err)}`);
            this.handleSlotFailure(slot, err instanceof Error ? err : new Error(String(err)));
        });
        worker.on('exit', (code) => {
            if (this.closed || slot.current === null && !this.slots.includes(slot)) return;
            // Worker exited (unexpectedly during startup or due to fatal error): fail in-flight job and replace slot.
            this.handleSlotFailure(slot, new Error(`[fbx-wasm-pool] worker exited unexpectedly with code ${code}`));
        });
        return slot;
    }

    private handleSlotFailure(slot: PoolSlot, error: Error): void {
        if (!this.slots.includes(slot)) return;
        this.slots = this.slots.filter(s => s !== slot);
        const job = slot.current;
        slot.current = null;
        slot.busy = false;
        void slot.worker.terminate().catch(err => console.error('[fbx-wasm-pool] terminate failed worker failed:', err));
        if (job) {
            job.reject(error);
        }
        if (!this.closed) {
            try {
                this.slots.push(this.createSlot());
            } catch (spawnErr) {
                console.error('[fbx-wasm-pool] failed to respawn worker slot:', spawnErr);
            }
        }
        this.drain();
    }

    private drain(): void {
        if (this.closed) return;
        if (this.slots.length < this.workerCount && this.queue.length > 0) {
            while (this.slots.length < this.workerCount) {
                try {
                    this.slots.push(this.createSlot());
                } catch (err) {
                    console.error('[fbx-wasm-pool] failed to create worker slot:', err);
                    break;
                }
            }
        }
        for (const slot of this.slots) {
            if (this.queue.length === 0) break;
            if (slot.busy) continue;
            const job = this.queue.shift()!;
            slot.busy = true;
            slot.current = job;
            slot.worker.ref();
            job.sentAt = modelStart();
            slot.worker.postMessage({ id: job.id, options: job.options, profile: job.sentAt !== undefined });
        }
        for (const slot of this.slots) {
            if (!slot.busy) slot.worker.unref();
        }
    }

    run(options: FbxWasmWorkerOptions): Promise<boolean> {
        if (this.closed) {
            return Promise.reject(new Error('[fbx-wasm-pool] pool is closed'));
        }
        return new Promise<boolean>((resolve, reject) => {
            this.queue.push({ id: this.nextJobId++, options, resolve, reject, queuedAt: modelStart() });
            this.drain();
        });
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        const pendingErr = new Error('[fbx-wasm-pool] pool closed');
        const queued = this.queue.splice(0);
        for (const j of queued) j.reject(pendingErr);
        const slots = this.slots.splice(0);
        for (const s of slots) {
            if (s.current) {
                s.current.reject(pendingErr);
                s.current = null;
            }
            try { await s.worker.terminate(); } catch (err) { console.error('[fbx-wasm-pool] close terminate error:', err); }
        }
    }
}

let sharedPool: FbxWasmWorkerPool | null = null;
let sharedPoolModulePath = '';

export function runFbxWasmInWorker(modulePath: string, options: FbxWasmWorkerOptions): Promise<boolean> {
    if (!sharedPool || sharedPoolModulePath !== modulePath) {
        if (sharedPool) void sharedPool.close().catch(err => console.error('[fbx-wasm-pool] closing old pool failed:', err));
        sharedPool = new FbxWasmWorkerPool(modulePath);
        sharedPoolModulePath = modulePath;
    }
    return sharedPool.run(options);
}
