import { Worker } from 'node:worker_threads';
import os from 'node:os';
import path from 'node:path';
import { resolveStandaloneScriptPath } from '../base/standalone-script-path';
import { existsSync } from 'node:fs';
import {
    ModLoWorkerInitConfig,
    PrecompiledModuleItem,
    TransformWorkerBatchJob,
    TransformWorkerBatchReply,
} from './transform-worker';

interface PendingRequest {
    resolve: (value: TransformWorkerBatchReply) => void;
}

interface WorkerSlot {
    worker: Worker;
    pending: Map<number, PendingRequest>;
}

const BATCH_SIZE = 8;

export function getDefaultTransformWorkerCount(): number {
    const cpus = typeof os.cpus === 'function' ? os.cpus().length : 4;
    return Math.min(6, Math.max(2, cpus - 4));
}

export class ScriptTransformPool {
    private workers: WorkerSlot[] | null = null;
    private nextJobId = 1;

    constructor(
        private readonly configs: Record<string, ModLoWorkerInitConfig>,
        private readonly workerCount: number = getDefaultTransformWorkerCount(),
    ) {}

    private ensureWorkers(): WorkerSlot[] {
        if (this.workers) {
            return this.workers;
        }
        const localWorker = path.join(__dirname, 'transform-worker.js');
        const distWorker = path.resolve(__dirname, '../../../dist/core/scripting/transform-worker.js');
        const workerPath = existsSync(localWorker) ? localWorker : distWorker;
        const slots: WorkerSlot[] = [];
        for (let i = 0; i < this.workerCount; i++) {
            const worker = new Worker(resolveStandaloneScriptPath(workerPath), {
                workerData: { configs: this.configs },
            });
            const slot: WorkerSlot = { worker, pending: new Map() };
            worker.on('message', (msg: TransformWorkerBatchReply) => {
                const p = slot.pending.get(msg.id);
                if (p) {
                    slot.pending.delete(msg.id);
                    p.resolve(msg);
                }
            });
            worker.on('error', () => {
                const pending = [...slot.pending.values()];
                slot.pending.clear();
                for (const p of pending) p.resolve({ id: -1, configKey: '', items: [], failed: [] });
            });
            worker.on('exit', () => {
                const pending = [...slot.pending.values()];
                slot.pending.clear();
                for (const p of pending) p.resolve({ id: -1, configKey: '', items: [], failed: [] });
            });
            worker.unref();
            slots.push(slot);
        }
        this.workers = slots;
        return slots;
    }

    private runJobOnSlot(slot: WorkerSlot, job: TransformWorkerBatchJob): Promise<TransformWorkerBatchReply> {
        return new Promise((resolve) => {
            slot.pending.set(job.id, { resolve });
            slot.worker.ref();
            slot.worker.postMessage(job);
        });
    }

    async precompile(
        configKey: string,
        urls: string[],
        uuidEntries: Array<[string, string]>,
        assetPrefixes: string[],
        memoryModules: Array<[string, string]>,
        resolveMetaUuid = false,
    ): Promise<Map<string, PrecompiledModuleItem>> {
        const result = new Map<string, PrecompiledModuleItem>();
        if (urls.length === 0 || this.workerCount <= 0) {
            return result;
        }
        const batches: string[][] = [];
        for (let i = 0; i < urls.length; i += BATCH_SIZE) {
            batches.push(urls.slice(i, i + BATCH_SIZE));
        }
        const slots = this.ensureWorkers();
        let nextIndex = 0;

        const runner = async (slot: WorkerSlot) => {
            while (true) {
                const idx = nextIndex++;
                if (idx >= batches.length) break;
                const batch = batches[idx];
                try {
                    const reply = await this.runJobOnSlot(slot, {
                        id: this.nextJobId++,
                        configKey,
                        urls: batch,
                        uuidEntries,
                        assetPrefixes,
                        memoryModules,
                        resolveMetaUuid,
                    });
                    for (const [k, v] of reply.items) {
                        result.set(k, v);
                    }
                } catch {
                    // Failed batch stays uncached; quick-pack compiles it on the main thread.
                }
            }
        };

        try {
            await Promise.all(slots.map(slot => runner(slot)));
        } finally {
            for (const slot of slots) {
                slot.worker.unref();
            }
        }
        return result;
    }

    async dispose(): Promise<void> {
        if (!this.workers) return;
        const workers = this.workers;
        this.workers = null;
        await Promise.all(workers.map(slot => slot.worker.terminate().catch(() => 0)));
    }
}
