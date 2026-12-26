'use strict';

import { Worker } from 'worker_threads';
import { existsSync } from 'fs';
import * as path from 'path';
import { isStandaloneBundleModeEnabled, resolveStandaloneScriptPath } from '../../../../base/standalone-script-path';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';

export interface TrackHashInput {
    times: Float32Array | number[];
    values: Float32Array | number[];
}

export interface NodeHashInput {
    path: string;
    position: TrackHashInput | null;
    scale: TrackHashInput | null;
    rotation: TrackHashInput | null;
}

export interface AnimationHashWorkerRequest {
    id: number;
    payload: { nodes: NodeHashInput[] };
}

interface QueuedJob {
    id: number;
    payload: AnimationHashWorkerRequest['payload'];
    resolve: (hash: number) => void;
    reject: (err: Error) => void;
}

interface Slot {
    worker: Worker;
    busy: boolean;
    current?: QueuedJob;
    cleanupCurrent?: () => void;
}

const WORKER_POOL_SIZE = 2;
const IDLE_DISPOSE_MS = 2000;

let slots: Slot[] = [];
let queue: QueuedJob[] = [];
let nextJobId = 1;
let generation = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let activeWorkerCount = 0;

interface ExoticClipInternal {
    _hash?: number;
    _exoticAnimation?: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null;
}

function toFloatArray(value: unknown): Float32Array | number[] | null {
    if (value instanceof Float32Array) {
        return value;
    }
    if (Array.isArray(value) && value.every((x) => typeof x === 'number')) {
        return value;
    }
    return null;
}

function buildTrackInput(track: unknown): TrackHashInput | null | undefined {
    if (track === null || track === undefined) {
        return null;
    }
    if (!isRecord(track)) {
        return undefined;
    }
    const valuesObj = track.values;
    if (!isRecord(valuesObj) || valuesObj._isQuantized !== false) {
        return undefined;
    }
    const times = toFloatArray(track.times);
    const values = toFloatArray(valuesObj._values);
    if (!times || !values) {
        return undefined;
    }
    return { times, values };
}

/**
 * 从 AnimationClip 提取 worker 可计算的纯数据负载。
 * 返回 undefined 表示不需要计算（已有缓存 _hash）；返回 null 表示形状不支持，应回退原 getter。
 */
export function buildAnimationHashPayload(clip: unknown): AnimationHashWorkerRequest['payload'] | null | undefined {
    if (!isRecord(clip)) return null;
    const internal = clip as ExoticClipInternal;
    if (internal._hash) {
        return undefined;
    }
    const exotic = internal._exoticAnimation;
    if (!isRecord(exotic) || !Array.isArray(exotic._nodeAnimations)) {
        return null;
    }
    const nodes: NodeHashInput[] = [];
    for (const node of exotic._nodeAnimations) {
        if (!isRecord(node) || typeof node._path !== 'string') {
            return null;
        }
        const position = buildTrackInput(node._position);
        const scale = buildTrackInput(node._scale);
        const rotation = buildTrackInput(node._rotation);
        if (position === undefined || scale === undefined || rotation === undefined) {
            return null;
        }
        nodes.push({ path: node._path, position, scale, rotation });
    }
    return { nodes };
}

function resolveWorkerScriptPath(): string {
    if (isStandaloneBundleModeEnabled()) return resolveStandaloneScriptPath(path.join(__dirname, 'animation-hash-worker.js'));
    const local = path.join(__dirname, 'animation-hash-worker.js');
    if (existsSync(local)) return local;
    const dist = path.resolve(process.cwd(), 'dist/core/assets/asset-handler/assets/utils/animation-hash-worker.js');
    if (existsSync(dist)) return dist;
    throw new Error(`[animation-hash-worker] worker script not found at ${local} or ${dist}`);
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
                void disposeAnimationHashWorkerPool().catch(err => console.error('[animation-hash-worker] idle dispose failed:', err));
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
        void slot.worker.terminate().catch(err => console.warn('[animation-hash-worker] terminate failed slot:', err));
    } catch (termErr) {
        console.warn('[animation-hash-worker] terminate threw:', termErr);
    }
    drain();
}

function runOnSlot(slot: Slot, job: QueuedJob, gen: number): void {
    slot.busy = true;
    slot.current = job;
    const cleanup = () => {
        slot.worker.off('message', onMsg);
        slot.cleanupCurrent = undefined;
    };
    const onMsg = (msg: { id: number; hash?: number; error?: string }) => {
        if (!msg || msg.id !== job.id) return;
        cleanup();
        delete slot.current;
        slot.busy = false;
        if (typeof msg.hash === 'number') {
            job.resolve(msg.hash);
        } else {
            job.reject(new Error(msg.error || 'animation hash worker returned error reply'));
        }
        drain();
    };
    slot.cleanupCurrent = cleanup;
    slot.worker.on('message', onMsg);
    try {
        slot.worker.postMessage({ id: job.id, payload: job.payload } as AnimationHashWorkerRequest);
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
                if (slots.includes(slot)) {
                    failSlot(slot, new Error(`animation hash worker exited unexpectedly code=${code}`), gen);
                }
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

function runHashJob(payload: AnimationHashWorkerRequest['payload']): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        queue.push({ id: nextJobId++, payload, resolve, reject });
        drain();
    });
}

/**
 * 尝试在 worker 中预计算 clip 的 _hash。
 * 返回 true 表示 _hash 已就绪（刚算好或原本已有缓存）；返回 false 表示调用方需执行原 void animationClip.hash。
 */
export async function computeAnimationClipHashInWorker(clip: unknown): Promise<boolean> {
    if (!isPerfSwitchEnabled('animationHashWorkers')) {
        return false;
    }
    const payload = buildAnimationHashPayload(clip);
    if (payload === undefined) {
        return true;
    }
    if (payload === null) {
        return false;
    }
    try {
        const hash = await runHashJob(payload);
        (clip as ExoticClipInternal)._hash = hash;
        return true;
    } catch (error) {
        console.warn('[animation-hash-worker] worker hash failed, fallback to main thread getter:', error instanceof Error ? error.message : String(error));
        return false;
    }
}

export async function disposeAnimationHashWorkerPool(): Promise<void> {
    generation++;
    clearIdleTimer();
    const oldSlots = slots;
    slots = [];
    const oldQueue = queue;
    queue = [];
    activeWorkerCount = 0;
    const err = new Error('animation hash worker pool disposed');
    for (const j of oldQueue) j.reject(err);
    for (const s of oldSlots) {
        s.cleanupCurrent?.();
        const cur = s.current;
        delete s.current;
        if (cur) cur.reject(err);
        await s.worker.terminate().catch(termErr => console.warn('[animation-hash-worker] terminate failed on dispose:', termErr));
    }
}

export function getAnimationHashWorkerCountForTest(): number {
    return activeWorkerCount;
}
