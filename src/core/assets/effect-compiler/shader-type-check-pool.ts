'use strict';

import { ChildProcess, fork } from 'child_process';
import path from 'path';
import { resolveStandaloneScriptPath } from '../../base/standalone-script-path';

export interface ShaderTypeCheckJobInput {
    vertFull: string;
    fragFull: string;
}

export interface ShaderTypeCheckJobResult {
    ok: boolean;
    workerOk: boolean;
    msg: string;
    shaderRole: string;
}

interface QueuedJob {
    jobId: number;
    input: ShaderTypeCheckJobInput;
    resolve: (r: ShaderTypeCheckJobResult | null) => void;
    timer?: NodeJS.Timeout;
}

interface PoolSlot {
    id: number;
    child: ChildProcess;
    busy: boolean;
    failed: boolean;
    queue: QueuedJob[];
    current: QueuedJob | null;
}

const MAX_POOL_CHILDREN = 4;
const HEAP_LIMIT_FLAG = '--max-old-space-size=1024';
const JOB_TIMEOUT_MS = 30000;
const IDLE_DISPOSE_MS = 2000;

const slots: PoolSlot[] = [];
let nextSlotId = 1;
let nextJobSeq = 1;
let idleTimer: NodeJS.Timeout | null = null;
let exitHookInstalled = false;
let prewarmHold = false;
let prewarmHoldTimer: NodeJS.Timeout | null = null;
const PREWARM_HOLD_MAX_MS = 20000;

function releasePrewarmHold(): void {
    prewarmHold = false;
    if (prewarmHoldTimer) {
        clearTimeout(prewarmHoldTimer);
        prewarmHoldTimer = null;
    }
}

const poolStats = {
    createdChildren: 0,
    completedChildJobs: 0,
    inlineFallbacks: 0,
    disposedPools: 0,
};

export function getShaderTypeCheckPoolStats() {
    return { ...poolStats, liveChildren: slots.filter(s => !s.failed).length };
}

function clearJobTimer(item: { timer?: NodeJS.Timeout } | null | undefined): void {
    if (item && item.timer) {
        clearTimeout(item.timer);
        item.timer = undefined;
    }
}

function fallbackJobInline(item: { resolve: (r: null) => void; timer?: NodeJS.Timeout } | null | undefined): void {
    if (!item) return;
    clearJobTimer(item);
    poolStats.inlineFallbacks += 1;
    item.resolve(null);
}

function disposeSlots(targets: PoolSlot[], reason: string): void {
    for (const slot of targets) {
        slot.failed = true;
        clearJobTimer(slot.current);
        const cur = slot.current;
        slot.current = null;
        const rest = slot.queue.splice(0);
        slot.busy = false;
        for (const q of rest) {
            fallbackJobInline(q);
        }
        fallbackJobInline(cur);
        slot.child.removeAllListeners('message');
        slot.child.removeAllListeners('exit');
        slot.child.removeAllListeners('error');
        try {
            slot.child.kill();
        } catch (err) {
            console.error(`[shader-type-check-pool] failed to kill child (${reason}):`, err);
        }
    }
}

function removeSlotsFromRegistry(targets: PoolSlot[]): void {
    for (const slot of targets) {
        const idx = slots.indexOf(slot);
        if (idx !== -1) slots.splice(idx, 1);
    }
}

function killSlotAndCleanRegistry(slot: PoolSlot, reason: string): void {
    const wasActive = slots.includes(slot);
    disposeSlots([slot], reason);
    removeSlotsFromRegistry([slot]);
    if (wasActive) {
        scheduleIdleDispose();
    }
}

export function disposeShaderTypeCheckPool(): void {
    releasePrewarmHold();
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
    const all = slots.slice();
    removeSlotsFromRegistry(all);
    disposeSlots(all, 'pool dispose');
    if (all.length > 0) {
        poolStats.disposedPools += 1;
    }
}

function scheduleIdleDispose(): void {
    if (prewarmHold) {
        return;
    }
    const hasLiveWork = slots.some(s => !s.failed && (s.busy || s.queue.length > 0));
    if (hasLiveWork || slots.length === 0) {
        return;
    }
    if (idleTimer) {
        clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
        idleTimer = null;
        disposeShaderTypeCheckPool();
    }, IDLE_DISPOSE_MS);
    idleTimer.unref?.();
}

function installExitHook(): void {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    process.on('exit', () => {
        for (const slot of slots) {
            try {
                slot.child.kill();
            } catch (err) {
                console.error('[shader-type-check-pool] best-effort kill on process exit failed:', err);
            }
        }
    });
}

export function buildShaderPoolNodeOptions(existing: string | undefined): string {
    const preserved = (existing || '').replace(/--max-old-space-size=\S+/g, '').replace(/\s+/g, ' ').trim();
    return preserved ? `${preserved} ${HEAP_LIMIT_FLAG}` : HEAP_LIMIT_FLAG;
}

function spawnSlot(): PoolSlot | null {
    try {
        const workerPath = resolveStandaloneScriptPath(path.join(__dirname, 'shader-type-check-child.js'));
        const env: NodeJS.ProcessEnv = { ...process.env };
        env.NODE_OPTIONS = buildShaderPoolNodeOptions(env.NODE_OPTIONS);
        const child = fork(workerPath, [], {
            cwd: process.cwd(),
            env,
            execPath: process.execPath,
            execArgv: [],
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        const slot: PoolSlot = {
            id: nextSlotId++,
            child,
            busy: false,
            failed: false,
            queue: [],
            current: null,
        };
        poolStats.createdChildren += 1;
        child.on('message', (m: any) => {
            if (slot.failed || !slot.current || !m || m.id !== slot.current.jobId) {
                return;
            }
            const done = slot.current;
            slot.current = null;
            slot.busy = false;
            clearJobTimer(done);
            if (m.workerOk !== false) {
                poolStats.completedChildJobs += 1;
                done.resolve({
                    ok: !!m.ok,
                    workerOk: true,
                    msg: typeof m.msg === 'string' ? m.msg : '',
                    shaderRole: typeof m.shaderRole === 'string' ? m.shaderRole : 'link',
                });
            } else {
                console.error('[shader-type-check-pool] child reported internal failure, running inline for job:', m.msg);
                fallbackJobInline(done);
            }
            drainSlot(slot);
            scheduleIdleDispose();
        });
        child.on('error', (err) => {
            console.error('[shader-type-check-pool] child process error, falling back inline:', err);
            killSlotAndCleanRegistry(slot, 'child error');
        });
        child.on('exit', (code, signal) => {
            if (slots.includes(slot)) {
                console.error(`[shader-type-check-pool] child exited unexpectedly code=${code} signal=${signal}; falling back inline`);
                killSlotAndCleanRegistry(slot, 'child exit');
            }
        });
        child.unref();
        if (child.channel) {
            (child.channel as any).unref?.();
        }
        return slot;
    } catch (err) {
        console.error('[shader-type-check-pool] failed to fork shader check child:', err);
        return null;
    }
}

function drainSlot(slot: PoolSlot): void {
    if (slot.failed || slot.busy) return;
    const next = slot.queue.shift();
    if (!next) {
        slot.busy = false;
        scheduleIdleDispose();
        return;
    }
    slot.busy = true;
    slot.current = next;
    next.timer = setTimeout(() => {
        if (slot.current === next) {
            console.error(`[shader-type-check-pool] job ${next.jobId} timed out after ${JOB_TIMEOUT_MS}ms; killing child and falling back inline`);
            killSlotAndCleanRegistry(slot, 'job timeout');
        }
    }, JOB_TIMEOUT_MS);
    next.timer.unref?.();
    try {
        slot.child.send({ id: next.jobId, vertFull: next.input.vertFull, fragFull: next.input.fragFull }, (err) => {
            if (err && slot.current === next) {
                console.error('[shader-type-check-pool] failed to send job to child, falling back inline:', err);
                killSlotAndCleanRegistry(slot, 'send failed');
            }
        });
    } catch (err) {
        console.error('[shader-type-check-pool] child.send threw, falling back inline:', err);
        killSlotAndCleanRegistry(slot, 'send threw');
    }
}

function pickSlotForJob(): PoolSlot | null {
    const live = slots.filter(s => !s.failed);
    const idle = live.find(s => !s.busy && s.queue.length === 0);
    if (idle) return idle;
    if (live.length < MAX_POOL_CHILDREN) {
        const created = spawnSlot();
        if (created) {
            slots.push(created);
            return created;
        }
    }
    if (live.length === 0) return null;
    return live.slice().sort((a, b) => (a.queue.length + (a.busy ? 1 : 0)) - (b.queue.length + (b.busy ? 1 : 0)))[0];
}

/**
 * 预创建池子进程（子进程在各自进程内提前建 GL 上下文与开启扩展），并通过 prewarmHold 防止 2s 空闲回收，
 * 直到首次真实 runTypeChecksInPool 任务或最长 20s 兜底超时后恢复常规空闲回收。返回本次新创建的子进程数。
 */
export function prewarmShaderTypeCheckPool(): number {
    installExitHook();
    const live = slots.filter(s => !s.failed);
    const toCreate = Math.max(0, MAX_POOL_CHILDREN - live.length);
    if (toCreate === 0) {
        return 0;
    }
    prewarmHold = true;
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
    if (prewarmHoldTimer) {
        clearTimeout(prewarmHoldTimer);
        prewarmHoldTimer = null;
    }
    let createdCount = 0;
    for (let i = 0; i < toCreate; i++) {
        const slot = spawnSlot();
        if (slot) {
            slots.push(slot);
            createdCount++;
        }
    }
    if (slots.some(s => !s.failed)) {
        prewarmHoldTimer = setTimeout(() => {
            prewarmHoldTimer = null;
            prewarmHold = false;
            scheduleIdleDispose();
        }, PREWARM_HOLD_MAX_MS);
        prewarmHoldTimer.unref?.();
    } else {
        releasePrewarmHold();
    }
    return createdCount;
}

export function runTypeChecksInPool(jobs: ShaderTypeCheckJobInput[]): Promise<Array<ShaderTypeCheckJobResult | null>> {
    installExitHook();
    releasePrewarmHold();
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
    const promises = jobs.map((input) => {
        return new Promise<ShaderTypeCheckJobResult | null>((resolve) => {
            const slot = pickSlotForJob();
            if (!slot || slot.failed) {
                poolStats.inlineFallbacks += 1;
                resolve(null);
                return;
            }
            slot.queue.push({ jobId: nextJobSeq++, input, resolve });
            drainSlot(slot);
        });
    });
    return Promise.all(promises);
}
