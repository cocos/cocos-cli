import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { resolveStandaloneScriptPath } from '../../../../base/standalone-script-path';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { transformSingleFace, transformToCubeFaces } = require('./equirect-cubemap-pixels');

interface IData {
    height: number;
    width: number;
    data: Uint8Array;
}

interface FaceCall {
    inPixels: IData;
    sharedInData?: Uint8Array;
    faceSize: number;
    options: Record<string, unknown>;
    usePowLut: boolean;
    remaining: number;
    faces: IData[];
    resolve: (v: IData[]) => void;
    reject: (e: unknown) => void;
    finished: boolean;
}

interface FaceTask {
    call: FaceCall;
    faceIdx: number;
    jobId: number;
}

interface WorkerSlot {
    worker: Worker;
    busy: boolean;
    failed: boolean;
    task: FaceTask | null;
}

const MAX_WORKERS = 6;
const IDLE_DISPOSE_MS = 3000;

let slots: WorkerSlot[] = [];
let queue: FaceTask[] = [];
let nextJobId = 1;
let idleTimer: NodeJS.Timeout | null = null;
let createdWorkers = 0;
let completedWorkerJobs = 0;
let serialFallbacks = 0;

export function getCubemapFacePoolStats(): { createdWorkers: number; completedWorkerJobs: number; serialFallbacks: number; liveSlots: number } {
    return { createdWorkers, completedWorkerJobs, serialFallbacks, liveSlots: slots.filter(s => !s.failed).length };
}

function clearIdleTimer(): void {
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
}

function maybeScheduleIdleStop(): void {
    clearIdleTimer();
    if (queue.length === 0 && slots.every(s => !s.busy)) {
        idleTimer = setTimeout(() => {
            idleTimer = null;
            disposeCubemapFacePool().catch(err => console.error('[cubemap-face-pool] idle dispose failed:', err));
        }, IDLE_DISPOSE_MS);
        idleTimer.unref();
    }
}

function placeFaceResult(task: FaceTask, data: Uint8Array): void {
    if (task.call.finished) {
        return;
    }
    task.call.faces[task.faceIdx] = { width: task.call.faceSize, height: task.call.faceSize, data };
    task.call.remaining -= 1;
    if (task.call.remaining <= 0) {
        task.call.finished = true;
        task.call.resolve(task.call.faces);
    }
}

function completeFaceSerial(task: FaceTask): void {
    if (task.call.finished) {
        return;
    }
    serialFallbacks += 1;
    try {
        const faceData = new Uint8Array(task.call.faceSize * task.call.faceSize * 4);
        const facePixels = { width: task.call.faceSize, height: task.call.faceSize, data: faceData };
        transformSingleFace(task.call.inPixels, task.faceIdx, facePixels, task.call.options, task.call.usePowLut);
        placeFaceResult(task, faceData);
    } catch (err) {
        if (!task.call.finished) {
            task.call.finished = true;
            console.error('[cubemap-face-pool] serial fallback face transform failed:', err);
            task.call.reject(err);
        }
    }
}

function handleSlotMessage(slot: WorkerSlot, msg: { jobId?: number; faceIdx?: number; buffer?: ArrayBuffer; error?: string }): void {
    if (slot.failed || !slot.task || !msg || msg.jobId !== slot.task.jobId) {
        console.warn('[cubemap-face-pool] ignoring unmatched worker message');
        return;
    }
    const task = slot.task;
    slot.task = null;
    slot.busy = false;
    slot.worker.unref();
    if (msg.error) {
        console.error('[cubemap-face-pool] worker task failed, recomputing face on main thread:', msg.error);
        completeFaceSerial(task);
    } else if (msg.buffer) {
        completedWorkerJobs += 1;
        placeFaceResult(task, new Uint8Array(msg.buffer));
    } else {
        console.error('[cubemap-face-pool] worker reply missing buffer, recomputing face on main thread');
        completeFaceSerial(task);
    }
    dispatchQueue();
    maybeScheduleIdleStop();
}

function handleWorkerFailure(slot: WorkerSlot, err: unknown): void {
    if (slot.failed) {
        return;
    }
    slot.failed = true;
    slot.worker.unref();
    console.error('[cubemap-face-pool] worker failed; falling back unfinished faces to main thread:', err);
    slots = slots.filter(s => s !== slot);
    slot.worker.terminate().catch(termErr => console.error('[cubemap-face-pool] terminate failed worker failed:', termErr));
    const t = slot.task;
    slot.task = null;
    slot.busy = false;
    if (t) {
        completeFaceSerial(t);
    }
    dispatchQueue();
    maybeScheduleIdleStop();
}

function spawnSlot(): WorkerSlot | null {
    try {
        const entryPath = path.join(__dirname, 'cubemap-face-worker-entry.js');
        const pixelsModulePath = resolveStandaloneScriptPath(path.join(__dirname, 'equirect-cubemap-pixels.js'));
        const worker = new Worker(resolveStandaloneScriptPath(entryPath), { workerData: { pixelsModulePath } });
        const slot: WorkerSlot = { worker, busy: false, failed: false, task: null };
        createdWorkers += 1;
        worker.on('message', msg => handleSlotMessage(slot, msg));
        worker.on('error', err => handleWorkerFailure(slot, err));
        worker.on('exit', code => {
            if (code !== 0 && !slot.failed) {
                handleWorkerFailure(slot, new Error(`cubemap face worker exited with code ${code}`));
            }
        });
        worker.unref();
        return slot;
    } catch (err) {
        console.error('[cubemap-face-pool] failed to spawn worker:', err);
        return null;
    }
}

function dispatchQueue(): void {
    while (queue.length > 0) {
        let freeSlot = slots.find(s => !s.failed && !s.busy);
        if (!freeSlot) {
            const liveCount = slots.filter(s => !s.failed).length;
            if (liveCount < MAX_WORKERS) {
                const created = spawnSlot();
                if (created) {
                    slots.push(created);
                    freeSlot = created;
                }
            }
        }
        if (!freeSlot) {
            if (slots.every(s => s.failed) || slots.length === 0) {
                console.warn('[cubemap-face-pool] no worker slots available; draining queued faces serially on main thread');
                const rest = queue.splice(0);
                for (const t of rest) {
                    completeFaceSerial(t);
                }
            }
            return;
        }
        const task = queue.shift()!;
        freeSlot.busy = true;
        freeSlot.task = task;
        freeSlot.worker.ref();
        try {
            freeSlot.worker.postMessage({
                jobId: task.jobId,
                faceIdx: task.faceIdx,
                inWidth: task.call.inPixels.width,
                inHeight: task.call.inPixels.height,
                inData: task.call.sharedInData ?? task.call.inPixels.data,
                faceSize: task.call.faceSize,
                opts: {
                    interpolation: task.call.options.interpolation,
                    isRGBE: task.call.options.isRGBE,
                    flipTheta: task.call.options.flipTheta,
                },
                usePowLut: task.call.usePowLut,
            });
        } catch (err) {
            console.error('[cubemap-face-pool] postMessage failed, running task serially:', err);
            freeSlot.task = null;
            freeSlot.busy = false;
            completeFaceSerial(task);
        }
    }
    maybeScheduleIdleStop();
}

/**
 * 把只读的输入像素放入 SharedArrayBuffer 视图：postMessage 发送时结构化克隆只共享 SAB 句柄，
 * 避免 6 个面任务各自完整拷贝数 MB 的 panorama 像素；失败时返回 undefined 走原克隆路径。
 */
export function buildSharedInDataView(inData: Uint8Array): Uint8Array | undefined {
    try {
        const sab = new SharedArrayBuffer(inData.byteLength);
        const view = new Uint8Array(sab);
        view.set(inData);
        return view;
    } catch (err) {
        console.warn('[cubemap-face-pool] SharedArrayBuffer init failed, fallback to per-message clone:', err);
        return undefined;
    }
}

export function runCubemapFacesInWorkers(inPixels: IData, faceSize: number, options: Record<string, unknown>, usePowLut: boolean): Promise<IData[]> {
    return new Promise<IData[]>((resolve, reject) => {
        const call: FaceCall = {
            inPixels,
            sharedInData: isPerfSwitchEnabled('cubemapFaceParallel') ? buildSharedInDataView(inPixels.data) : undefined,
            faceSize,
            options,
            usePowLut,
            remaining: 6,
            faces: new Array(6),
            resolve,
            reject,
            finished: false,
        };
        clearIdleTimer();
        for (let i = 0; i < 6; i++) {
            queue.push({ call, faceIdx: i, jobId: nextJobId++ });
        }
        dispatchQueue();
    });
}

export async function disposeCubemapFacePool(): Promise<void> {
    clearIdleTimer();
    const rest = queue.splice(0);
    for (const t of rest) {
        completeFaceSerial(t);
    }
    const allSlots = slots.splice(0);
    for (const s of allSlots) {
        const t = s.task;
        s.task = null;
        s.busy = false;
        if (t) {
            completeFaceSerial(t);
        }
        s.failed = true;
        s.worker.removeAllListeners('message');
        s.worker.removeAllListeners('error');
        s.worker.removeAllListeners('exit');
        s.worker.unref();
    }
    await Promise.all(allSlots.map(s => s.worker.terminate().catch(err => console.error('[cubemap-face-pool] terminate on dispose failed:', err))));
}
