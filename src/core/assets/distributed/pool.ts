import { InternalSources, isEarlyInternalDirectory } from './early-internal-db';
import { markStartup } from './startup-trace';
import { ChildProcess, fork } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { DistributedImportJob, DistributedImportResult, DistributedWorkerInitPayload, WorkerTimingSnapshot } from './types';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { resolveStandaloneScriptPath } from '../../base/standalone-script-path';
import { getPoolAgingFactor, pickAgingQueueIndex } from './pool-aging';

interface PendingJob {
    job: DistributedImportJob;
    resolve: (value: DistributedImportResult) => void;
    reject: (reason: Error) => void;
    seq?: number;
    enqueuedAt?: number;
}

interface ActiveJob extends PendingJob {
    timer: NodeJS.Timeout;
    sentAt: number;
}

interface WorkerSlot {
    index: number;
    child: ChildProcess;
    ready: Promise<void>;
    active: Map<number, ActiveJob>;
    broken: boolean;
    bootReady?: boolean;
    internalReady?: boolean;
}

const JOB_TIMEOUT_MS = 240000;

export const PREIMPORT_DIRECTORY_SCHEDULE_SCORE = 1_000_000;

export function getPreImportDirectoryScheduleScore(): number {
    return PREIMPORT_DIRECTORY_SCHEDULE_SCORE;
}

export function getSerialPipelineInflightDepth(raw: string | undefined = process.env.COCOS_PERF_FAST_DISTRIBUTED_SERIAL_PIPELINE_DEPTH): number {
    if (raw === undefined || raw.trim() === '') return 4;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1) return 4;
    return Math.min(16, n);
}

export class DistributedImportPool {
    private slots: WorkerSlot[] = [];
    private queue: PendingJob[] = [];
    private internalSources?: InternalSources;
    private earlyWindow?: NodeJS.Timeout;
    private pumpCursor = 0;
    private nextQueueSeq = 1;
    private agingDispatchCount = 0;
    private agingMaxWaitMs = 0;

    constructor(
        private readonly workerCount: number,
        private readonly maxInFlightPerWorker = 4,
        private readonly jobTimeoutMs = JOB_TIMEOUT_MS,
    ) {}

    public onLazyUuidIndexBuilt?: (msg: { path?: string; ms?: number; error?: string }) => void;

    start(payload: DistributedWorkerInitPayload): void {
        if (this.slots.length > 0) return;
        const workerCandidates = [
            path.join(__dirname, 'worker-entry.js'),
            path.resolve(__dirname, '../../../../dist/core/assets/distributed/worker-entry.js'),
            path.resolve(process.cwd(), 'dist/core/assets/distributed/worker-entry.js'),
        ];
        const workerPath = resolveStandaloneScriptPath(workerCandidates.find(p => existsSync(p)) || workerCandidates[0]);
        if (!existsSync(workerPath)) {
            console.warn(`[distributed-import] worker entry not found at expected candidates, attempting path ${workerPath}`);
        }
        const execArgv = process.execArgv.filter(a => !a.startsWith('--cpu-prof'));
        for (let i = 0; i < this.workerCount; i++) {
            const child = fork(workerPath, [], {
                execArgv,
                stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
                serialization: 'advanced',
                env: { ...process.env, COCOS_DISTRIBUTED_IMPORT_WORKER: '1' },
            });
            const slot: WorkerSlot = {
                index: i,
                child,
                ready: Promise.resolve(),
                active: new Map(),
                broken: false,
                bootReady: false,
            };
            slot.ready = new Promise<void>((resolve, reject) => {
                child.on('message', (msg: { type?: string; id?: number; error?: string; result?: DistributedImportResult; path?: string; ms?: number }) => {
                    if (msg.type === 'internal-ready' && this.earlyWindow && this.internalSources) {
                        slot.internalReady = true;
                        this.pump();
                    } else if (msg.type === 'ready') {
                        slot.bootReady = true;
                        resolve();
                        this.pump();
                    } else if (msg.type === 'boot-error') {
                        const firstBroken = !slot.broken;
                        slot.broken = true;
                        if (firstBroken) {
                            const err = new Error('Worker boot error: ' + msg.error);
                            console.warn(`[distributed-import] worker ${slot.index} boot failed: ${msg.error}`);
                            reject(err);
                            this.failSlotActive(slot, err);
                            this.failAllIfExhausted(err);
                        }
                    } else if (msg.type === 'result' && typeof msg.id === 'number') {
                        const active = slot.active.get(msg.id);
                        if (active) {
                            clearTimeout(active.timer);
                            slot.active.delete(msg.id);
                            const r = msg.result || { ok: false, error: 'empty result' };
                            r.ipcMs = Date.now() - active.sentAt;
                            r.workerIndex = slot.index;
                            active.resolve(r);
                            this.pump();
                        }
                    } else if (msg.type === 'lazy-uuid-index-built') {
                        if (this.onLazyUuidIndexBuilt) {
                            try {
                                this.onLazyUuidIndexBuilt({ path: msg.path, ms: msg.ms, error: msg.error });
                            } catch (cbErr) {
                                console.warn(`[distributed-import] onLazyUuidIndexBuilt callback threw: ${(cbErr as Error)?.message || String(cbErr)}`);
                            }
                        }
                    }
                });
                child.on('exit', (code) => {
                    const wasBroken = slot.broken;
                    slot.broken = true;
                    if (!wasBroken) {
                        const err = new Error(`Import worker exited with code ${code}`);
                        reject(err);
                        this.failSlotActive(slot, err);
                        this.failAllIfExhausted(err);
                    }
                });
            });
            // Mark lifecycle promise rejection as handled even when no job is ever dispatched to this slot;
            // individual callers in sendToSlot still attach their own .catch handler on slot.ready.
            slot.ready.catch(() => {});
            slot.child.on('error', (err) => {
                const wasBroken = slot.broken;
                slot.broken = true;
                if (!wasBroken) {
                    console.warn(`[distributed-import] worker ${slot.index} child process error: ${err.message || String(err)}`);
                    const e = err instanceof Error ? err : new Error(String(err));
                    this.failSlotActive(slot, e);
                    this.failAllIfExhausted(e);
                }
            });
            child.send({ type: 'init', payload }, (err) => {
                if (err) {
                    slot.broken = true;
                    this.failAllIfExhausted(new Error('Failed to send init payload to import worker'));
                }
            });
            this.slots.push(slot);
        }
    }

    /**
     * A one-shot gate for local Effect imports only. Index publication and worker
     * dispatch never wait on it. A late or broken child must not stall AssetDB.
     */
    createEffectBootGate(): () => Promise<void> {
        const pending = this.slots.filter(slot => !slot.broken && !slot.bootReady);
        let gate: Promise<void> | undefined;
        return () => {
            if (gate) return gate;
            const workers = pending.filter(slot => !slot.broken && !slot.bootReady);
            if (workers.length === 0) {
                gate = Promise.resolve();
                return gate;
            }
            const started = Date.now();
            gate = new Promise<void>((resolve) => {
                let completed = false;
                const finish = (reason: string) => {
                    if (completed) return;
                    completed = true;
                    clearTimeout(timer);
                    console.log(`[effect-worker-ready] ${reason} waitMs=${Date.now() - started} workers=${workers.length}`);
                    resolve();
                };
                const timer = setTimeout(() => finish('timeout'), 650);
                Promise.all(workers.map(slot => slot.ready)).then(() => finish('ready'), () => finish('boot-error'));
            });
            return gate;
        };
    }

    runJob(job: DistributedImportJob): Promise<DistributedImportResult> {
        if (this.slots.every(s => s.broken)) {
            return Promise.reject(new Error('No healthy distributed import workers available'));
        }
        return new Promise<DistributedImportResult>((resolve, reject) => {
            const now = Date.now();
            if (isPerfSwitchEnabled('startupTrace')) markStartup('queue', job.id, job.dbName);
            const item: PendingJob = { job, resolve, reject, seq: this.nextQueueSeq++, enqueuedAt: now };
            if (isPerfSwitchEnabled('poolAging')) {
                this.queue.push(item);
                this.pump();
                return;
            }
            const scoreOf = (j: DistributedImportJob) => (typeof j.estimatedMs === 'number' && Number.isFinite(j.estimatedMs) ? j.estimatedMs : j.size);
            const targetScore = scoreOf(job);
            // Descending estimated duration (LPT longest first); FIFO among equal scores (insert after existing equals).
            let lo = 0;
            let hi = this.queue.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (scoreOf(this.queue[mid].job) >= targetScore) lo = mid + 1;
                else hi = mid;
            }
            this.queue.splice(lo, 0, item);
            this.pump();
        });
    }

    private leanPumpCalls = 0;
    private leanEmptyPumpWithFreeSlot = 0;
    private leanSyncDispatchCount = 0;
    private leanQueueLenSum = 0;

    getLeanStats(): { pumpCalls: number; emptyPumpWithFreeSlot: number; queueLenMean: number; syncDispatchCount: number } {
        return {
            pumpCalls: this.leanPumpCalls,
            emptyPumpWithFreeSlot: this.leanEmptyPumpWithFreeSlot,
            queueLenMean: this.leanPumpCalls > 0 ? Math.round((this.leanQueueLenSum / this.leanPumpCalls) * 100) / 100 : 0,
            syncDispatchCount: this.leanSyncDispatchCount,
        };
    }

    private effectiveMaxInFlight(): number {
        return isPerfSwitchEnabled('fastDistributedSerialPipeline') ? getSerialPipelineInflightDepth() : this.maxInFlightPerWorker;
    }

    /** One pool owns exactly one launch. Never let an unresolved partial notification block the full gate. */
    beginEarlyInternal(): (name: string, map: Record<string, string>) => void {
        this.earlyWindow = setTimeout(() => this.endEarlyInternal(), 15000);
        this.earlyWindow.unref();
        return (name, map) => {
            if (name !== 'internal' || !this.earlyWindow || this.internalSources) return;
            this.internalSources = Object.freeze({ ...map });
            markStartup('early-db-publish', name);
            this.sendControlToAll({ type: 'early-internal', sources: this.internalSources });
        };
    }

    endEarlyInternal(): void {
        if (!this.earlyWindow) return;
        clearTimeout(this.earlyWindow);
        this.earlyWindow = undefined;
        this.internalSources = undefined;
        this.pump();
    }

    private pump(): void {
        const maxInFlight = this.effectiveMaxInFlight();
        if (isPerfSwitchEnabled('distributedIpcLean')) {
            this.leanPumpCalls++;
            this.leanQueueLenSum += this.queue.length;
            let hasFree = false;
            for (let i = 0; i < this.slots.length; i++) {
                const s = this.slots[i];
                if (!s.broken && s.active.size < maxInFlight) { hasFree = true; break; }
            }
            if (hasFree && this.queue.length === 0) this.leanEmptyPumpWithFreeSlot++;
        }
        if (this.queue.length === 0) return;
        const n = this.slots.length;
        const useAging = isPerfSwitchEnabled('poolAging');
        const agingFactor = useAging ? getPoolAgingFactor() : 0;
        for (let k = 0; k < n; k++) {
            if (this.queue.length === 0) break;
            const idx = (this.pumpCursor + k) % n;
            const slot = this.slots[idx];
            if (slot.broken) continue;
            while (slot.active.size < maxInFlight && this.queue.length > 0) {
                let next: PendingJob;
                if (this.earlyWindow && !slot.bootReady) {
                    // Reserving a slot for an unready DB would head-of-line block all early jobs.
                    const sources = this.internalSources;
                    if (!slot.internalReady || !sources) break;
                    const pick = this.queue.findIndex(item => isEarlyInternalDirectory(item.job, sources));
                    if (pick < 0) break;
                    next = this.queue.splice(pick, 1)[0];
                    this.sendToSlot(slot, next, true);
                    this.pumpCursor = (idx + 1) % n;
                    continue;
                } else if (useAging) {
                    const now = Date.now();
                    const pick = pickAgingQueueIndex(this.queue, now, agingFactor);
                    next = this.queue.splice(pick, 1)[0];
                    this.agingDispatchCount++;
                    const waited = now - (next.enqueuedAt || now);
                    if (waited > this.agingMaxWaitMs) this.agingMaxWaitMs = waited;
                } else {
                    next = this.queue.shift()!;
                }
                this.sendToSlot(slot, next);
                this.pumpCursor = (idx + 1) % n;
            }
        }
    }

    private sendToSlot(slot: WorkerSlot, pending: PendingJob, early = false): void {
        const timer = setTimeout(() => {
            const active = slot.active.get(pending.job.id);
            if (active) {
                slot.active.delete(pending.job.id);
                active.reject(new Error(`Import worker job ${active.job.id} timed out`));
                this.pump();
            }
        }, this.jobTimeoutMs);
        const active: ActiveJob = { ...pending, timer, sentAt: Date.now() };
        slot.active.set(pending.job.id, active);
        const doSend = () => {
            if (slot.broken) {
                throw new Error('Assigned worker is broken');
            }
            active.sentAt = Date.now();
            if (isPerfSwitchEnabled('startupTrace')) markStartup('send', pending.job.id, slot.child.pid);
            slot.child.send({ type: early ? 'early-directory' : 'job', job: pending.job }, (err) => {
                if (err) {
                    clearTimeout(timer);
                    if (slot.active.delete(pending.job.id)) {
                        this.pump();
                    }
                    active.reject(err);
                }
            });
        };
        const onSendError = (error: unknown) => {
            slot.broken = true;
            this.failSlotActive(slot, error instanceof Error ? error : new Error(String(error)));
            this.failAllIfExhausted(error instanceof Error ? error : new Error(String(error)));
        };
        if (early || ((isPerfSwitchEnabled('distributedIpcLean') || isPerfSwitchEnabled('fastDistributedSerialPipeline')) && slot.bootReady)) {
            if (isPerfSwitchEnabled('distributedIpcLean')) this.leanSyncDispatchCount++;
            try {
                doSend();
            } catch (error) {
                onSendError(error);
            }
            return;
        }
        slot.ready.then(doSend).catch(onSendError);
    }

    private failSlotActive(slot: WorkerSlot, error: Error): void {
        for (const [, active] of slot.active) {
            clearTimeout(active.timer);
            active.reject(error);
        }
        slot.active.clear();
    }

    private failAllIfExhausted(error: Error): void {
        if (!this.slots.every(s => s.broken)) return;
        const remaining = this.queue.splice(0);
        for (const pending of remaining) {
            pending.reject(error);
        }
    }

    requestTimings(timeoutMs = 2000): Promise<Map<number, WorkerTimingSnapshot>> {
        const out = new Map<number, WorkerTimingSnapshot>();
        const promises: Promise<void>[] = [];
        for (const slot of this.slots) {
            if (slot.broken) continue;
            promises.push(new Promise<void>((resolve) => {
                let done = false;
                let timer: NodeJS.Timeout | null = null;
                const finish = () => {
                    if (done) return;
                    done = true;
                    if (timer) clearTimeout(timer);
                    slot.child.off('message', onMsg);
                    slot.child.off('exit', onExit);
                    resolve();
                };
                const onExit = () => {
                    console.warn(`[distributed-import] worker ${slot.index} exited before timing-report`);
                    finish();
                };
                const onMsg = (msg: { type?: string; timing?: WorkerTimingSnapshot }) => {
                    if (msg && msg.type === 'timing-report' && msg.timing) {
                        out.set(slot.index, msg.timing);
                        finish();
                    }
                };
                timer = setTimeout(() => {
                    console.warn(`[distributed-import] timing-report timed out from worker ${slot.index} after ${timeoutMs}ms`);
                    finish();
                }, timeoutMs);
                slot.child.on('message', onMsg);
                slot.child.once('exit', onExit);
                try {
                    slot.child.send({ type: 'get-timing' }, (err) => {
                        if (err) {
                            console.warn(`[distributed-import] send get-timing failed on worker ${slot.index}: ${err.message || err}`);
                            finish();
                        }
                    });
                } catch (sendErr) {
                    console.warn(`[distributed-import] send get-timing threw on worker ${slot.index}: ${(sendErr as Error)?.message || sendErr}`);
                    finish();
                }
            }));
        }
        return Promise.all(promises).then(() => out);
    }

    sendControlToAll(message: unknown): void {
        for (const slot of this.slots) {
            if (slot.broken) continue;
            try {
                slot.child.send(message as never, (err) => {
                    if (err) {
                        console.warn(`[distributed-import] control message send failed on worker ${slot.index}: ${err.message || err}`);
                    }
                });
            } catch (err) {
                console.warn(`[distributed-import] control message send threw on worker ${slot.index}: ${(err as Error)?.message || err}`);
            }
        }
    }

    sendControlToSlot(index: number, message: unknown): boolean {
        const slot = this.slots[index];
        if (!slot || slot.broken) {
            console.warn(`[distributed-import] sendControlToSlot target slot ${index} unavailable or broken`);
            return false;
        }
        try {
            slot.child.send(message as never, (err) => {
                if (err) {
                    console.warn(`[distributed-import] slot control message send failed on slot ${index}: ${err.message || err}`);
                }
            });
            return true;
        } catch (err) {
            console.warn(`[distributed-import] slot control message send threw on slot ${index}: ${(err as Error)?.message || err}`);
            return false;
        }
    }

    async dispose(): Promise<void> {
        const slots = this.slots;
        this.slots = [];
        this.endEarlyInternal();
        if (isPerfSwitchEnabled('poolAging')) {
            console.log('[pool-aging] ' + JSON.stringify({ dispatched: this.agingDispatchCount, maxWaitMs: this.agingMaxWaitMs, remainingQueued: this.queue.length }));
        }
        const remaining = this.queue.splice(0);
        for (const pending of remaining) {
            pending.reject(new Error('pool disposed'));
        }
        await Promise.all(slots.map(slot => new Promise<void>((resolve) => {
            slot.broken = true;
            for (const [, active] of slot.active) {
                clearTimeout(active.timer);
                active.resolve({ ok: false, error: 'pool disposed' });
            }
            slot.active.clear();
            const timer = setTimeout(() => {
                try { slot.child.kill('SIGKILL'); } catch (killErr) { console.warn('[distributed-import] failed to kill worker process: ' + String(killErr)); }
                resolve();
            }, 200);
            slot.child.once('exit', () => { clearTimeout(timer); resolve(); });
            try {
                slot.child.kill('SIGKILL');
            } catch (killErr) {
                console.warn('[distributed-import] error disposing worker child: ' + String(killErr));
                clearTimeout(timer);
                resolve();
            }
        })));
    }
}
