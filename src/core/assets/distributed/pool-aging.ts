export const DEFAULT_POOL_AGING_FACTOR = 0.2;

export function getPoolAgingFactor(raw: string | undefined = process.env.COCOS_PERF_POOL_AGING_FACTOR): number {
    if (raw === undefined || raw.trim() === '') return DEFAULT_POOL_AGING_FACTOR;
    const n = Number.parseFloat(raw);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_POOL_AGING_FACTOR;
    return Math.min(10, n);
}

export function baseJobScore(job: { estimatedMs?: number; size: number }): number {
    return typeof job.estimatedMs === 'number' && Number.isFinite(job.estimatedMs) ? job.estimatedMs : job.size;
}

export function computeAgingScore(baseScore: number, waitedMs: number, agingFactor: number): number {
    const w = Number.isFinite(waitedMs) && waitedMs > 0 ? waitedMs : 0;
    return baseScore + w * agingFactor;
}

/**
 * 从 FIFO 追加的中央队列中选出当前有效分最高的任务下标（同分按 seq 小者优先即先入队优先；空队列返回 -1）。
 * 只读扫描、无包装对象分配，队列规模 ~百级时开销可忽略。
 */
export function pickAgingQueueIndex(
    items: ReadonlyArray<{ job: { estimatedMs?: number; size: number }; enqueuedAt?: number; seq?: number }>,
    now: number,
    agingFactor: number,
): number {
    if (items.length === 0) return -1;
    let bestIdx = 0;
    let bestScore = -Infinity;
    let bestSeq = Infinity;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const enq = typeof it.enqueuedAt === 'number' && Number.isFinite(it.enqueuedAt) ? it.enqueuedAt : now;
        const seq = typeof it.seq === 'number' ? it.seq : i;
        const s = computeAgingScore(baseJobScore(it.job), now - enq, agingFactor);
        if (s > bestScore || (s === bestScore && seq < bestSeq)) {
            bestScore = s;
            bestSeq = seq;
            bestIdx = i;
        }
    }
    return bestIdx;
}
