import { Worker } from 'worker_threads';
import path from 'path';
import { resolveStandaloneScriptPath } from '../../../../base/standalone-script-path';
import { existsSync } from 'fs';
import type { ParallelFbxConvertParams, ParallelFbxConvertResult } from './fbx-parallel-stack-converter';

export const OFFLOAD_WORKER_COUNT = 2;
const DEFAULT_SPAWN_TIMEOUT_MS = 120_000;
const DEFAULT_PARALLEL_TIMEOUT_MS = 90_000;

export class FbxOffloadTransportError extends Error {
    readonly isOffloadTransportError = true;
    constructor(message: string) {
        super(message);
        this.name = 'FbxOffloadTransportError';
    }
}

export function isOffloadTransportError(err: unknown): err is FbxOffloadTransportError {
    return !!err && typeof err === 'object' && (err as { isOffloadTransportError?: boolean }).isOffloadTransportError === true;
}

export interface WorkerLike {
    postMessage(msg: unknown): void;
    on(event: 'message' | 'error' | 'exit', cb: (arg: unknown) => void): void;
    ref(): void;
    unref(): void;
    terminate(): Promise<number> | void;
}

export type WorkerFactory = () => WorkerLike;

interface PendingTask {
    kind: 'spawn' | 'parallel-fbx';
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: NodeJS.Timeout;
}

interface OffloadSlot {
    index: number;
    worker: WorkerLike | null;
    pending: Map<number, PendingTask>;
    broken: boolean;
}

function defaultWorkerFactory(): WorkerLike {
    const candidates = [
        path.join(__dirname, 'fbx-main-offload-worker-entry.js'),
        path.resolve(process.cwd(), 'dist/core/assets/asset-handler/assets/utils/fbx-main-offload-worker-entry.js'),
    ];
    const entry = candidates.find(p => existsSync(p)) || candidates[0];
    return new Worker(resolveStandaloneScriptPath(entry)) as unknown as WorkerLike;
}

export class FbxMainOffloadPool {
    private slots: OffloadSlot[] = [];
    private nextId = 1;
    private factory: WorkerFactory;

    constructor(workerCount = OFFLOAD_WORKER_COUNT, factory: WorkerFactory = defaultWorkerFactory) {
        this.factory = factory;
        for (let i = 0; i < workerCount; i++) {
            this.slots.push({ index: i, worker: null, pending: new Map(), broken: false });
        }
    }

    private ensureWorker(slot: OffloadSlot): WorkerLike {
        if (slot.worker && !slot.broken) return slot.worker;
        const w = this.factory();
        slot.worker = w;
        slot.broken = false;
        w.unref();
        w.on('message', (raw: unknown) => {
            const msg = raw as { type?: string; id?: number; code?: number | null; output?: string; errOutput?: string; errorMessage?: string; result?: ParallelFbxConvertResult };
            if (!msg || typeof msg.id !== 'number') return;
            const task = slot.pending.get(msg.id);
            if (!task) return;
            if (msg.type === 'spawn-result') {
                clearTimeout(task.timer);
                slot.pending.delete(msg.id);
                this.updateRef(slot);
                task.resolve({ code: msg.code ?? null, output: msg.output || '', errOutput: msg.errOutput || '' });
            } else if (msg.type === 'spawn-error') {
                clearTimeout(task.timer);
                slot.pending.delete(msg.id);
                this.updateRef(slot);
                task.reject(new Error(msg.errorMessage || 'worker spawn error'));
            } else if (msg.type === 'parallel-result') {
                clearTimeout(task.timer);
                slot.pending.delete(msg.id);
                this.updateRef(slot);
                task.resolve(msg.result || { ok: false, reason: 'empty parallel result from worker' });
            }
        });
        const onDead = (reason: string) => {
            if (slot.broken) return;
            slot.broken = true;
            const tasks = [...slot.pending.values()];
            slot.pending.clear();
            this.updateRef(slot);
            slot.worker = null;
            for (const t of tasks) {
                clearTimeout(t.timer);
                t.reject(new FbxOffloadTransportError(reason));
            }
        };
        w.on('error', err => {
            onDead(`offload worker error: ${(err as Error)?.message || String(err)}`);
        });
        w.on('exit', code => {
            if (!slot.broken) {
                onDead(`offload worker exited unexpectedly with code ${String(code)}`);
            }
        });
        return w;
    }

    private updateRef(slot: OffloadSlot): void {
        if (!slot.worker) return;
        if (slot.pending.size > 0) slot.worker.ref();
        else slot.worker.unref();
    }

    private pickSlot(preferParallel = false): OffloadSlot {
        // Prefer slots with fewest pending tasks; for heavy parallel-fbx jobs prefer an idle slot (0 pending)
        let best = this.slots[0];
        for (const s of this.slots) {
            const curCount = s.pending.size;
            const bestCount = best.pending.size;
            if (preferParallel && bestCount === 0) break;
            if (curCount < bestCount || (preferParallel && curCount === 0 && bestCount > 0)) {
                best = s;
            }
        }
        return best;
    }

    private enqueue(slot: OffloadSlot, kind: 'spawn' | 'parallel-fbx', payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
        const w = this.ensureWorker(slot);
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const task = slot.pending.get(id);
                if (!task) return;
                slot.pending.delete(id);
                this.updateRef(slot);
                try {
                    w.postMessage({ type: 'cancel', id });
                } catch (cancelErr) {
                    console.warn(`[fbx-main-offload] send cancel to worker failed for job ${id}: ${(cancelErr as Error)?.message || String(cancelErr)}`);
                }
                task.reject(new FbxOffloadTransportError(`${kind} job ${id} timed out after ${timeoutMs}ms in offload worker`));
            }, timeoutMs);
            timer.unref();
            slot.pending.set(id, { kind, resolve, reject, timer });
            this.updateRef(slot);
            try {
                w.postMessage({ ...payload, id, type: kind });
            } catch (err) {
                clearTimeout(timer);
                slot.pending.delete(id);
                this.updateRef(slot);
                reject(new FbxOffloadTransportError(`postMessage to offload worker failed: ${(err as Error)?.message || String(err)}`));
            }
        });
    }

    spawnInWorker(tool: string, args: string[], cwd: string, highPriority: boolean, timeoutMs = DEFAULT_SPAWN_TIMEOUT_MS): Promise<{ code: number | null; output: string; errOutput: string }> {
        const slot = this.pickSlot(false);
        return this.enqueue(slot, 'spawn', { tool, args, cwd, highPriority }, timeoutMs) as Promise<{ code: number | null; output: string; errOutput: string }>;
    }

    parallelFbxInWorker(params: ParallelFbxConvertParams, timeoutMs = DEFAULT_PARALLEL_TIMEOUT_MS): Promise<ParallelFbxConvertResult> {
        const slot = this.pickSlot(true);
        return this.enqueue(slot, 'parallel-fbx', { params }, timeoutMs) as Promise<ParallelFbxConvertResult>;
    }

    dispose(): void {
        for (const slot of this.slots) {
            const tasks = [...slot.pending.values()];
            slot.pending.clear();
            for (const t of tasks) {
                clearTimeout(t.timer);
                t.reject(new FbxOffloadTransportError('offload pool disposed'));
            }
            if (slot.worker) {
                slot.broken = true;
                try {
                    const p = slot.worker.terminate();
                    if (p && typeof (p as Promise<number>).catch === 'function') (p as Promise<number>).catch(err => console.warn(`[fbx-main-offload] worker terminate warn: ${(err as Error)?.message || String(err)}`));
                } catch (err) {
                    console.warn(`[fbx-main-offload] worker terminate threw: ${(err as Error)?.message || String(err)}`);
                }
                slot.worker = null;
            }
        }
    }
}

let sharedPool: FbxMainOffloadPool | null = null;
let customFactoryForTest: WorkerFactory | null = null;

export function getSharedFbxMainOffloadPool(): FbxMainOffloadPool {
    if (!sharedPool) {
        sharedPool = new FbxMainOffloadPool(OFFLOAD_WORKER_COUNT, customFactoryForTest || defaultWorkerFactory);
    }
    return sharedPool;
}

export function __setFbxMainOffloadWorkerFactoryForTest(factory: WorkerFactory | null): void {
    if (sharedPool) {
        sharedPool.dispose();
        sharedPool = null;
    }
    customFactoryForTest = factory;
}

export function __resetSharedFbxMainOffloadPoolForTest(): void {
    if (sharedPool) {
        sharedPool.dispose();
        sharedPool = null;
    }
}
