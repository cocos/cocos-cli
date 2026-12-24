import { statSync } from 'fs';
import { extname } from 'path';
import type * as assetdb from '@cocos/asset-db';
import { isPerfSwitchEnabled } from '../../base/perf-switches';

const EARLY_PRECONVERT_CONCURRENCY = 8;

export function sortFbxBySizeDesc(files: string[], sizeOf: (file: string) => number): string[] {
    return files
        .map((file, index) => ({ file, size: sizeOf(file), index }))
        .sort((a, b) => (b.size - a.size) || (a.index - b.index))
        .map(entry => entry.file);
}

/**
 * distributedImport 开启时子进程池也会并发导入同一批 FBX，与主进程早跑预转换跨进程争抢同一 temp workspace
 * （全开实测复现 wasmRuns=98、wasmFallback=1 与 library 缺文件），因此两者互斥。
 */
export function shouldRunEarlyFbxPreconvert(): boolean {
    return isPerfSwitchEnabled('fbxEarlyPreconvert') && !isPerfSwitchEnabled('distributedImport');
}

/**
 * 与正常 asset-db refresh 的 afterScan/afterPreImport 挂钩并行触发 FBX 提前转换（fire-and-forget，不阻塞预导入批次）。
 */
export function attachEarlyFbxPreconvertHooks(hooks: Record<string, Function>, db: assetdb.AssetDB): void {
    if (!shouldRunEarlyFbxPreconvert()) {
        return;
    }
    const originalAfterScan = hooks.afterScan;
    const originalAfterPreImport = hooks.afterPreImport;
    if (typeof originalAfterPreImport !== 'function') {
        return;
    }

    let scannedFbxFiles: string[] = [];
    if (typeof originalAfterScan === 'function') {
        hooks.afterScan = async function (this: unknown, files: string[], ...rest: unknown[]) {
            await originalAfterScan.apply(this, [files, ...rest]);
            scannedFbxFiles = files.filter(file => extname(file).toLowerCase() === '.fbx');
        };
    }

    let preconvertStarted = false;
    hooks.afterPreImport = async function (this: unknown, ...args: unknown[]) {
        if (!preconvertStarted && scannedFbxFiles.length > 0) {
            preconvertStarted = true;
            const files = scannedFbxFiles.slice();
            runEarlyFbxPreconvert(db, files).catch(err => {
                console.warn(`[fbx-early-preconvert] background task failed unexpectedly on db ${db.options.name}: ${(err as Error)?.message || String(err)}`);
            });
        }
        return originalAfterPreImport.apply(this, args);
    };
}

export async function runEarlyFbxPreconvert(db: assetdb.AssetDB, fbxFiles: string[]): Promise<{ total: number; succeeded: number; durationMs: number }> {
    const t0 = Date.now();
    if (fbxFiles.length === 0) {
        return { total: 0, succeeded: 0, durationMs: 0 };
    }

    const ordered = sortFbxBySizeDesc(fbxFiles, (file) => {
        try {
            return statSync(file).size;
        } catch (err) {
            console.warn(`[fbx-early-preconvert] stat failed on ${file}, fallback size to 0: ${(err as Error)?.message || String(err)}`);
            return 0;
        }
    });

    const { preConvertFbxAsset } = await import('../asset-handler/assets/gltf/reader-manager');

    let cursor = 0;
    let succeeded = 0;
    const workerCount = Math.max(1, Math.min(EARLY_PRECONVERT_CONCURRENCY, ordered.length));

    const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
            const i = cursor++;
            if (i >= ordered.length) {
                return;
            }
            const file = ordered[i];
            try {
                const metaInfo = await db.metaManager.get(file + '.meta');
                const metaJson: any = metaInfo && metaInfo.json;
                if (!metaJson || !metaJson.uuid) {
                    console.warn(`[fbx-early-preconvert] skip preconvert for ${file}: meta missing uuid`);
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
                // 正常 CustomImporter 中 ImportAsset.call(assetHandler, asset) 绑定 this 为顶层无 version 字段的 handler，
                // 因此 importerVersion 实参为 undefined（与现有 status.json 不含 version 键一致）。
                await preConvertFbxAsset(assetLike, db, undefined);
                succeeded++;
            } catch (err) {
                console.warn(`[fbx-early-preconvert] early preconvert failed for ${file}, normal import will run original path: ${(err as Error)?.message || String(err)}`);
            }
        }
    });

    await Promise.all(workers);
    const durationMs = Date.now() - t0;
    console.log(`[fbx-early-preconvert] db=${db.options.name} early preconvert done: ${succeeded}/${ordered.length} ok, concurrency=${workerCount}, durationMs=${durationMs}`);
    return { total: ordered.length, succeeded, durationMs };
}
