import { estimateCalibratedDistributedJobMs, estimateDistributedJobMs } from './estimate-job-ms';

export interface LptAdmissionTaskObject {
    source?: string;
    meta?: {
        importer?: string;
        userData?: {
            hasAlpha?: boolean;
            fixAlphaTransparencyArtifacts?: boolean;
            flipVertical?: boolean;
            flipGreenChannel?: boolean;
        };
    };
    task?: number;
}

export interface ScoredLptEntry {
    task: unknown;
    order: number;
    score: number;
}

export interface AddTaskTarget {
    addTask(taskObj: unknown): number;
}

export interface FlushLptStats {
    count: number;
    scoreMs: number;
    totalMs: number;
}

/**
 * 每个数据库独立按入队顺序打分。fbxImportFirst 已按大小排好模型，保留首个模型及前缀，
 * 仅把后面的首份 HDR 提至该模型之后。通过任务回放调整，不改 AssetDB 的元数据插入顺序。
 */
export function createHdrFbxAdmissionScore(): (task: unknown) => number {
    let seenFbx = false;
    let promoted = false;
    return (task) => {
        const source = (task as LptAdmissionTaskObject | null)?.source;
        if (!seenFbx) {
            if (typeof source === 'string' && /\.fbx$/i.test(source)) seenFbx = true;
            return 2;
        }
        if (!promoted && typeof source === 'string' && /\.hdr$/i.test(source)) {
            promoted = true;
            return 1;
        }
        return 0;
    };
}

export function computeAddFilesLptScore(task: LptAdmissionTaskObject, sizeBytes: number, calibrated: boolean): number {
    const importerName = task && typeof task.meta?.importer === 'string' ? task.meta.importer : '';
    const source = task && typeof task.source === 'string' ? task.source : '';
    const size = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0;
    const score = calibrated
        ? estimateCalibratedDistributedJobMs({ importerName, size, source })
        : estimateDistributedJobMs({ importerName, size, source });
    return Number.isFinite(score) ? score : 0;
}

/**
 * 按 LPT 预估耗时降序排序，同分（含非有限值归零后同分）按原入队序号升序保持稳定 FIFO；不修改入参数组。
 */
export function sortScoredLptEntries(entries: ReadonlyArray<ScoredLptEntry>): ScoredLptEntry[] {
    return entries
        .map((e) => ({
            task: e.task,
            order: e.order,
            score: Number.isFinite(e.score) ? e.score : 0,
        }))
        .sort((a, b) => (b.score - a.score) || (a.order - b.order));
}

/**
 * 在 afterPreImport 结束（preImport 已排空）到 afterGenerateMeta（addFiles 已全部生成任务但尚未 start）之间
 * 临时拦截 taskManager.addTask，把所有 addFiles 任务收进独立缓冲区，再按 LPT 排序调用原始 addTask 回放。
 * 完全不改变 _checkAssetsStatSync 内 path2asset / uuid2asset 的插入顺序（保证 library/.<dbName> 的 data.paths 字节不变），
 * 也不改 ParallelQueue 的 _execID/_incrementalID 键规则（回放后 taskObj.task 回填真实 ID）。
 */
export class AddFilesLptAdmissionBuffer {
    private readonly originalAddTask: AddTaskTarget['addTask'];
    private readonly buffered: Array<{ task: unknown; order: number }> = [];
    private installed = false;
    private finished = false;

    constructor(
        private readonly target: AddTaskTarget,
        private readonly scoreOf: (task: unknown) => number,
    ) {
        this.originalAddTask = target.addTask;
    }

    isBuffering(): boolean {
        return this.installed && !this.finished;
    }

    install(): void {
        if (this.installed || this.finished) return;
        this.installed = true;
        this.target.addTask = (taskObj: unknown): number => {
            if (!this.finished) {
                this.buffered.push({ task: taskObj, order: this.buffered.length });
                return -1;
            }
            return this.originalAddTask.call(this.target, taskObj);
        };
    }

    flushAndRestore(): FlushLptStats {
        if (this.finished) {
            return { count: 0, scoreMs: 0, totalMs: 0 };
        }
        this.finished = true;
        this.target.addTask = this.originalAddTask;
        const t0 = Date.now();
        const raw = this.buffered.splice(0);
        const scored = raw.map((entry) => {
            let score = 0;
            try {
                score = this.scoreOf(entry.task);
            } catch (err) {
                console.warn(`[add-files-lpt] scoreOf failed, fallback score 0: ${(err as Error)?.message || String(err)}`);
            }
            return { task: entry.task, order: entry.order, score };
        });
        const scoreMs = Date.now() - t0;
        const sorted = sortScoredLptEntries(scored);
        for (const item of sorted) {
            const id = this.originalAddTask.call(this.target, item.task);
            if (item.task && typeof item.task === 'object') {
                (item.task as LptAdmissionTaskObject).task = id;
            }
        }
        return { count: sorted.length, scoreMs, totalMs: Date.now() - t0 };
    }

    restoreMethodOnly(): void {
        this.target.addTask = this.originalAddTask;
        this.finished = true;
        this.buffered.splice(0);
    }
}

/**
 * Feed expensive unprepared RGBA images while there are still short jobs to
 * fill other lanes. Keep the existing age policy once admitted to the pool.
 */
export function imageAdmissionScore(
    task: LptAdmissionTaskObject, bytes: number, prepared: boolean,
): number {
    const base = computeAddFilesLptScore(task, bytes, true);
    if (task.meta?.importer !== 'image' || !task.source || !/\.png$/i.test(task.source)) return base;
    if (prepared) return 8 + Math.min(32, Math.max(0, bytes) / 131072);
    const data = task.meta.userData;
    // User metadata may be absent on first import. Treat it as a hint only.
    return base + (data?.fixAlphaTransparencyArtifacts && data.hasAlpha !== false ? 55 : 0)
        + (data?.flipVertical || data?.flipGreenChannel ? 30 : 0);
}
