import { statSync } from 'fs';
import { extname } from 'path';
import type * as assetdb from '@cocos/asset-db';
import { isPerfSwitchEnabled } from '../../base/perf-switches';

const MIN_LARGE_FBX_BYTES = 4 * 1024 * 1024;

export function isLargeFbxPreconvertActive(): boolean {
    return isPerfSwitchEnabled('fbxLargePreconvert') && !isPerfSwitchEnabled('distributedImport');
}

/**
 * 从候选文件中筛出 >= minBytes 的 .fbx（大小写不敏感），按大小降序稳定排序。
 */
export function pickLargeFbxFiles(files: string[], minBytes: number, sizeOf: (file: string) => number): Array<{ file: string; size: number }> {
    const out: Array<{ file: string; size: number; index: number }> = [];
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (extname(file).toLowerCase() !== '.fbx') {
            continue;
        }
        const size = sizeOf(file);
        if (size >= minBytes) {
            out.push({ file, size, index: i });
        }
    }
    out.sort((a, b) => (b.size - a.size) || (a.index - b.index));
    return out.map(({ file, size }) => ({ file, size }));
}

/**
 * 包装 afterScan：在原始 afterScan 前立刻把 >=4MB 的超大 .fbx 后台提前预转换（并发 1 串行），不阻塞扫描/预导入。
 * 正常导入经 modelConvertRoutine 的 in-flight 去重或 isCacheAvailable 缓存命中复用同一次转换。
 */
export function attachLargeFbxPreconvertHooks(hooks: Record<string, Function>, db: assetdb.AssetDB): void {
    if (!isLargeFbxPreconvertActive()) {
        return;
    }
    const originalAfterScan = hooks.afterScan;
    let kicked = false;
    hooks.afterScan = async function (this: unknown, files: string[], ...rest: unknown[]) {
        if (!kicked && Array.isArray(files)) {
            kicked = true;
            const candidates = files.filter(f => extname(f).toLowerCase() === '.fbx');
            if (candidates.length > 0) {
                runLargeFbxPreconvert(db, candidates).catch(err => {
                    console.warn(`[fbx-large-preconvert] background task failed unexpectedly on db ${db.options.name}: ${(err as Error)?.message || String(err)}`);
                });
            }
        }
        if (typeof originalAfterScan === 'function') {
            return originalAfterScan.apply(this, [files, ...rest]);
        }
    };
}

export async function runLargeFbxPreconvert(db: assetdb.AssetDB, candidateFbxFiles: string[]): Promise<{ matched: number; succeeded: number; durationMs: number }> {
    const t0 = Date.now();
    const large = pickLargeFbxFiles(candidateFbxFiles, MIN_LARGE_FBX_BYTES, (file) => {
        try {
            return statSync(file).size;
        } catch (err) {
            console.warn(`[fbx-large-preconvert] stat failed on ${file}, fallback size to 0: ${(err as Error)?.message || String(err)}`);
            return 0;
        }
    });
    if (large.length === 0) {
        return { matched: 0, succeeded: 0, durationMs: Date.now() - t0 };
    }

    const { preConvertFbxAsset } = await import('../asset-handler/assets/gltf/reader-manager');
    let succeeded = 0;
    // 严格串行（并发 1）：只让超大模型原生转换进程单独占用核心，避免多个原生转换器互相争抢拉长墙钟。
    for (const { file } of large) {
        try {
            const metaInfo = await db.metaManager.get(file + '.meta');
            const metaJson: any = metaInfo && metaInfo.json;
            if (!metaJson || !metaJson.uuid) {
                console.warn(`[fbx-large-preconvert] skip preconvert for ${file}: meta missing uuid`);
                continue;
            }
            if (metaJson.userData && metaJson.userData.legacyFbxImporter) {
                continue;
            }
            const assetLike = {
                source: file,
                uuid: metaJson.uuid,
                userData: metaJson.userData || {},
                _assetDB: db,
            };
            await preConvertFbxAsset(assetLike, db, undefined);
            succeeded++;
        } catch (err) {
            console.warn(`[fbx-large-preconvert] early preconvert failed for ${file}, normal import will run original path: ${(err as Error)?.message || String(err)}`);
        }
    }
    const durationMs = Date.now() - t0;
    console.log(`[fbx-large-preconvert] db=${db.options.name} large preconvert done: ${succeeded}/${large.length} ok, thresholdMb=4, serial=1, durationMs=${durationMs}`);
    return { matched: large.length, succeeded, durationMs };
}
