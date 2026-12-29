import { cachedBake } from './import-cas';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { imageSourceStamp as stamp } from '../asset-handler/assets/utils/cubemap-publish';
import { imageStageTimer } from '../asset-handler/assets/utils/image-stage';
import { basename, dirname, join } from 'node:path';
import type { DistributedImportJob } from './types';

export interface HdrBake {
    prefix: string;
    source: string;
    stamp: string;
    uuid: string;
}

const prepared = new WeakMap<object, HdrBake>();
let busy = false;

function complete(prefix: string): boolean {
    for (let i = 0; i < 6; ++i) {
        const face = statSync(prefix + '_' + i + '.png', { throwIfNoEntry: false });
        if (!face?.isFile() || face.size === 0) return false;
    }
    return true;
}

export function setHdrBake(parent: object, bake: HdrBake): void {
    prepared.set(parent, bake);
}

export function getHdrBake(parent: object, file: string, uuid: string): string | undefined {
    const bake = prepared.get(parent);
    if (!bake || bake.source !== file || bake.uuid !== uuid) return;
    try {
        if (stamp(file) === bake.stamp && complete(bake.prefix)) return bake.prefix;
    } catch (error) {
        console.warn('[hdr-early] cannot validate input, baking locally', error);
    }
    return;
}

export function disposeHdrBake(bake: HdrBake): void {
    try {
        rmSync(dirname(bake.prefix), { recursive: true, force: true });
    } catch (error) {
        console.warn('[hdr-early] temporary directory cleanup failed', error);
    }
}

export function cmftBakeParams(file: string, prefix: string, rgbe: boolean, ext: string): string[] {
    const args = [
        '--srcFaceSize', '768', '--mipatlas', '--filter', 'radiance', '--lightingModel', 'ggx',
        '--excludeBase', 'true', '--output0params', rgbe ? 'png,rgbm,facelist' : 'png,bgra8,facelist',
        '--input', file, '--output0', prefix,
    ];
    if (rgbe && !['.hdr', '.exr'].includes(ext)) args.unshift('--rgbm');
    // Restrict only the external bake. Leave CMFT's own selection intact by default.
    const threads = process.env.COCOS_PERF_CMFT_THREADS;
    if (threads && /^[1-9]\d?$/.test(threads) && Number(threads) <= cpus().length) {
        args.push('--numCpuProcessingThreads', threads);
    }
    return args;
}

export function cmftPath(staticDir: string): string {
    const tool = join(staticDir, 'tools/cmft/cmftRelease64');
    if (process.platform === 'win32') return tool + '.exe';
    const fallback = join(staticDir, 'tools/cmft/cmft');
    return !existsSync(tool) && existsSync(fallback) ? fallback : tool;
}

// A short sample is advisory. Under load or without usable counters, leave the
// job to its ordinary worker instead of competing with worker initialization.
export function hasBakeCapacity(before: ReturnType<typeof cpus>, after: ReturnType<typeof cpus>): boolean {
    if (before.length < 3 || before.length !== after.length) return false;
    let idle = 0;
    let total = 0;
    for (let i = 0; i < before.length; i++) {
        for (const key of ['user', 'nice', 'sys', 'idle', 'irq'] as const) {
            const delta = after[i].times[key] - before[i].times[key];
            if (delta < 0) return false;
            if (key === 'idle') idle += delta;
            total += delta;
        }
    }
    return total > 0 && idle / total >= Math.max(0.25, 2 / before.length);
}

// Run at most one speculative CPU-heavy bake while the worker pool boots. Only its
// originating job owns the temporary files. The worker still publishes every asset.
export async function prepareHdrBake(job: Pick<DistributedImportJob, 'source' | 'meta'>, staticDir: string): Promise<HdrBake | undefined> {
    if (busy || !job.source.endsWith('.hdr')) return;
    const meta = job.meta as {
        uuid?: string;
        userData?: { type?: string };
        subMetas?: Record<string, { importer?: string; uuid?: string; userData?: { imageDatabaseUri?: string; isRGBE?: boolean; mipBakeMode?: number } }>;
    };
    if (!meta.uuid || meta.userData?.type !== 'texture cube') return;
    const cube = Object.values(meta.subMetas || {}).find((item) => item?.importer === 'erp-texture-cube');
    const data = cube?.userData;
    if (!cube?.uuid || data?.imageDatabaseUri !== meta.uuid || data?.mipBakeMode !== 2 || data.isRGBE !== true) return;
    const file = job.source;
    let bake: HdrBake | undefined;
    busy = true;
    try {
        if (complete(join(dirname(file), basename(file, '.hdr') + '_convolution', 'mipmap'))) return;
        const tick = imageStageTimer(cube.uuid);
        if (isPerfSwitchEnabled('hdrIdleOnly')) {
            const before = cpus();
            await delay(40);
            const allow = hasBakeCapacity(before, cpus());
            tick?.(allow ? 'hdr-idle-accepted' : 'hdr-idle-deferred');
            if (!allow) {
                console.log('[hdr-early] insufficient idle CPU, using ordinary import');
                return;
            }
        }
        const start = Date.now();
        const identity = stamp(file);
        const { quickSpawn } = await import('../../base/utils/process');
        const prefix = join(mkdtempSync(join(tmpdir(), 'cocos-hdr-')), 'mipmap');
        bake = { source: file, prefix, uuid: cube.uuid, stamp: identity };
        const tool = cmftPath(staticDir);
        const params = cmftBakeParams(file, prefix, true, '.hdr');
        await cachedBake(tool, params, () => quickSpawn(tool, params, { stdio: 'inherit' }));
        tick?.('cmft-early-process');
        if (!complete(prefix) || stamp(file) !== identity) throw new Error('Incomplete bake or modified source');
        console.log(`[hdr-early] baked ${cube.uuid} in ${Date.now() - start}ms`);
        return bake;
    } catch (error) {
        if (bake) disposeHdrBake(bake);
        console.warn('[hdr-early] falling back to ordinary import', error);
        return;
    } finally {
        busy = false;
    }
}
