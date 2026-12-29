export interface EstimateJobInput {
    importerName: string;
    size: number;
    source?: string;
}

const MB = 1024 * 1024;

/**
 * 基于 importer 类型、文件扩展名与源文件字节数的静态先验耗时估算（单位 ms）。
 * 权重来自真实 cyberpunk worker 计时观测（纯函数、确定性；仅用于调度顺序，不改导入参数与产物字节）。
 */
export function estimateDistributedJobMs(job: EstimateJobInput): number {
    const size = Number.isFinite(job.size) && job.size > 0 ? job.size : 0;
    const mb = size / MB;
    const imp = job.importerName || '';
    const src = (job.source || '').toLowerCase();
    const extMatch = src.match(/\.[a-z0-9]+$/);
    const ext = extMatch ? extMatch[0] : '';

    if (ext === '.hdr' || ext === '.exr') {
        return 1500 + mb * 80;
    }
    if (imp === 'fbx' || imp === 'gltf') {
        return 40 + mb * 120;
    }
    if (imp === 'image' || imp === 'texture' || imp === 'render-texture' || imp === 'erp-texture-cube') {
        if (ext === '.tga') return 25 + mb * 60;
        return 20 + mb * 80;
    }
    if (imp === 'scene') {
        return 35 + mb * 40;
    }
    if (imp === 'prefab') {
        return 15 + mb * 30;
    }
    if (imp === 'audio-clip') {
        return 12 + mb * 25;
    }
    if (imp === 'material' || imp === 'physics-material') {
        return 8 + mb * 10;
    }
    if (imp === 'json') {
        return 3;
    }
    if (imp === 'directory') {
        return 2;
    }
    return 10 + mb * 40;
}

/**
 * 按真实 worker execMs 校准后的 LPT 预估耗时（纯函数、确定性；仅用于中央队列调度顺序）。
 * 原 estimateDistributedJobMs 高估 gltf（中位 47KB 估 ~46ms、实测均值 10.3ms）导致其插队到重负载 image 之前。
 */
export function estimateCalibratedDistributedJobMs(job: EstimateJobInput): number {
    const size = Number.isFinite(job.size) && job.size > 0 ? job.size : 0;
    const mb = size / MB;
    const imp = job.importerName || '';
    const src = (job.source || '').toLowerCase();
    const extMatch = src.match(/\.[a-z0-9]+$/);
    const ext = extMatch ? extMatch[0] : '';

    if (ext === '.hdr' || ext === '.exr') {
        return 2000 + mb * 100;
    }
    if (imp === 'image' || imp === 'texture' || imp === 'render-texture' || imp === 'erp-texture-cube') {
        if (ext === '.tga') return 50 + mb * 120;
        return 28 + mb * 70;
    }
    if (imp === 'scene') {
        return 20 + mb * 25;
    }
    if (imp === 'prefab') {
        return 12 + mb * 140;
    }
    if (imp === 'fbx' || imp === 'gltf') {
        if (imp === 'fbx') return 40 + mb * 120;
        return 8 + mb * 20;
    }
    if (imp === 'audio-clip') {
        return 6 + mb * 15;
    }
    if (imp === 'material' || imp === 'physics-material') {
        return 4;
    }
    if (imp === 'json') {
        return 3;
    }
    if (imp === 'directory') {
        return 1;
    }
    return 8 + mb * 30;
}
