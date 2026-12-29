'use strict';

import { Worker } from 'worker_threads';
import { existsSync } from 'fs';
import * as path from 'path';
import { isStandaloneBundleModeEnabled, resolveStandaloneScriptPath } from '../../../../base/standalone-script-path';

export interface CconEncodePayload {
    document: unknown;
    chunks: Uint8Array[];
}

interface QueuedJob {
    id: number;
    payload: CconEncodePayload;
    resolve: (bytes: Uint8Array) => void;
    reject: (err: Error) => void;
}

interface Slot {
    worker: Worker;
    busy: boolean;
    current?: QueuedJob;
    cleanupCurrent?: () => void;
    timer?: ReturnType<typeof setTimeout>;
}

const WORKER_POOL_SIZE = 4;
const IDLE_DISPOSE_MS = 2000;
const JOB_TIMEOUT_MS = 30000;

let slots: Slot[] = [];
let queue: QueuedJob[] = [];
let nextJobId = 1;
let generation = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let activeWorkerCount = 0;

function resolveWorkerScriptPath(): string {
    if (isStandaloneBundleModeEnabled()) return resolveStandaloneScriptPath(path.join(__dirname, 'ccon-encode-worker.js'));
    const local = path.join(__dirname, 'ccon-encode-worker.js');
    if (existsSync(local)) return local;
    const dist = path.resolve(process.cwd(), 'dist/core/assets/asset-handler/assets/utils/ccon-encode-worker.js');
    if (existsSync(dist)) return dist;
    throw new Error(`[ccon-encode-worker] worker script not found at ${local} or ${dist}`);
}

function clearIdleTimer(): void {
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
}

function updateIdleState(): void {
    const anyBusy = slots.some(s => s.busy) || queue.length > 0;
    if (anyBusy) {
        clearIdleTimer();
        for (const s of slots) s.worker.ref();
        return;
    }
    for (const s of slots) s.worker.unref();
    if (!idleTimer && slots.length > 0) {
        const gen = generation;
        idleTimer = setTimeout(() => {
            idleTimer = null;
            if (gen === generation && !slots.some(s => s.busy) && queue.length === 0) {
                void disposeCconEncodeWorkerPool().catch(err => console.error('[ccon-encode-worker] idle dispose failed:', err));
            }
        }, IDLE_DISPOSE_MS);
        idleTimer.unref?.();
    }
}

function failSlot(slot: Slot, error: Error, gen: number): void {
    if (gen !== generation) return;
    const idx = slots.indexOf(slot);
    if (idx < 0) return;
    slots.splice(idx, 1);
    activeWorkerCount = Math.max(0, activeWorkerCount - 1);
    slot.cleanupCurrent?.();
    const cur = slot.current;
    delete slot.current;
    slot.busy = false;
    if (cur) {
        cur.reject(error);
    }
    try {
        void slot.worker.terminate().catch(err => console.warn('[ccon-encode-worker] terminate failed slot:', err));
    } catch (termErr) {
        console.warn('[ccon-encode-worker] terminate threw:', termErr);
    }
    drain();
}

function runOnSlot(slot: Slot, job: QueuedJob, gen: number): void {
    slot.busy = true;
    slot.current = job;
    const cleanup = () => {
        slot.worker.off('message', onMsg);
        if (slot.timer) {
            clearTimeout(slot.timer);
            slot.timer = undefined;
        }
        slot.cleanupCurrent = undefined;
    };
    const onMsg = (msg: { id: number; buffer?: ArrayBuffer; error?: string }) => {
        if (!msg || msg.id !== job.id) return;
        cleanup();
        delete slot.current;
        slot.busy = false;
        if (msg.buffer instanceof ArrayBuffer) {
            job.resolve(new Uint8Array(msg.buffer));
        } else {
            job.reject(new Error(msg.error || 'ccon encode worker returned invalid reply'));
        }
        drain();
    };
    slot.cleanupCurrent = cleanup;
    slot.worker.on('message', onMsg);
    slot.timer = setTimeout(() => {
        if (slot.current !== job) return;
        console.warn(`[ccon-encode-worker] job ${job.id} timed out after ${JOB_TIMEOUT_MS}ms, dropping slot`);
        failSlot(slot, new Error(`ccon encode worker job ${job.id} timed out`), gen);
    }, JOB_TIMEOUT_MS);
    slot.timer.unref?.();
    try {
        slot.worker.postMessage({ id: job.id, document: job.payload.document, chunks: job.payload.chunks });
    } catch (err) {
        cleanup();
        delete slot.current;
        slot.busy = false;
        job.reject(err instanceof Error ? err : new Error(String(err)));
        drain();
    }
}

function drain(): void {
    if (queue.length > 0 && slots.length < WORKER_POOL_SIZE) {
        while (slots.length < WORKER_POOL_SIZE && queue.length > 0) {
            const gen = generation;
            let worker: Worker;
            try {
                worker = new Worker(resolveStandaloneScriptPath(resolveWorkerScriptPath()), { execArgv: [] });
            } catch (err) {
                const pending = queue.splice(0);
                for (const j of pending) j.reject(err instanceof Error ? err : new Error(String(err)));
                throw err;
            }
            const slot: Slot = { worker, busy: false };
            worker.on('error', (err) => {
                failSlot(slot, err instanceof Error ? err : new Error(String(err)), gen);
            });
            worker.on('exit', (code) => {
                if (gen !== generation || !slots.includes(slot)) return;
                failSlot(slot, new Error(`ccon encode worker exited unexpectedly code=${code}`), gen);
            });
            slots.push(slot);
            activeWorkerCount++;
        }
    }
    for (const slot of slots) {
        if (queue.length === 0) break;
        if (!slot.busy) {
            const job = queue.shift()!;
            runOnSlot(slot, job, generation);
        }
    }
    updateIdleState();
}

/** 在 worker 线程池中编码 CCON 二进制；失败时 reject（由调用方回退本地 encodeCCONBinary）。 */
export function encodeCconBinaryInWorkers(payload: CconEncodePayload): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
        queue.push({ id: nextJobId++, payload, resolve, reject });
        try {
            drain();
        } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
        }
    });
}

export async function disposeCconEncodeWorkerPool(): Promise<void> {
    generation++;
    clearIdleTimer();
    const oldSlots = slots;
    slots = [];
    const oldQueue = queue;
    queue = [];
    activeWorkerCount = 0;
    const err = new Error('ccon encode worker pool disposed');
    for (const j of oldQueue) j.reject(err);
    for (const s of oldSlots) {
        s.cleanupCurrent?.();
        const cur = s.current;
        delete s.current;
        if (cur) cur.reject(err);
        await s.worker.terminate().catch(termErr => console.warn('[ccon-encode-worker] terminate failed on dispose:', termErr));
    }
}

export function getCconEncodeWorkerCountForTest(): number {
    return activeWorkerCount;
}
