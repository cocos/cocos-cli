import { readdirSync, statSync } from 'fs';
import { extname, join } from 'path';
import { readJson } from 'fs-extra';
import type * as assetdb from '@cocos/asset-db';
import { isPerfSwitchEnabled } from '../../base/perf-switches';

export const MIN_EARLIEST_FBX_BYTES = 4 * 1024 * 1024;

export function isEarliestFbxPreconvertActive(): boolean {
    return isPerfSwitchEnabled('fbxEarliestPreconvert') && !isPerfSwitchEnabled('distributedImport');
}

/**
 * 递归收集目录下 >= minBytes 的 .fbx 文件并按大小降序稳定排序（纯文件系统读取，不依赖 asset-db meta 内存态）。
 */
export function collectLargeFbxFiles(targetDir: string, minBytes: number): Array<{ file: string; size: number }> {
    const out: Array<{ file: string; size: number; index: number }> = [];
    let seq = 0;
    const walk = (dir: string) => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch (err) {
            console.warn(`[fbx-earliest-preconvert] readdir failed on ${dir}, skip directory: ${(err as Error)?.message || String(err)}`);
            return;
        }
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.fbx') {
                let size = 0;
                try {
                    size = statSync(full).size;
                } catch (err) {
                    console.warn(`[fbx-earliest-preconvert] stat failed on ${full}, fallback size 0: ${(err as Error)?.message || String(err)}`);
                }
                if (size >= minBytes) {
                    out.push({ file: full, size, index: seq++ });
                }
            }
        }
    };
    walk(targetDir);
    out.sort((a, b) => (b.size - a.size) || (a.index - b.index));
    return out.map(({ file, size }) => ({ file, size }));
}

const startedKeys = new Set<string>();

/**
 * 在 _startDB 调用 db.start() 之前的最早时刻，对超大 .fbx（>=4MB，串行 1）后台预跑与正常导入完全相同的 preConvertFbxAsset。
 * 与正常导入共享 modelConvertRoutine 的 in-flight Promise 去重和 status.json 缓存命中，不重复 spawn、不清空正常在途目录；
 * 正常导入在模型转换完成前不会结束，故不会把工作推迟到 ready 之后。失败仅 warn，正常导入回退原路径。
 */
export function startEarliestFbxPreconvertIfEnabled(db: assetdb.AssetDB): void {
    if (!isEarliestFbxPreconvertActive()) {
        return;
    }
    const target = db.options && db.options.target;
    const temp = db.options && db.options.temp;
    if (!target || !temp) {
        console.warn('[fbx-earliest-preconvert] skip: asset-db target/temp not initialized on options');
        return;
    }
    const key = `${temp}::${target}`;
    if (startedKeys.has(key)) {
        return;
    }
    startedKeys.add(key);

    const t0 = Date.now();
    let picked: Array<{ file: string; size: number }> = [];
    try {
        picked = collectLargeFbxFiles(target, MIN_EARLIEST_FBX_BYTES);
    } catch (err) {
        console.warn(`[fbx-earliest-preconvert] collect candidates failed on ${target}: ${(err as Error)?.message || String(err)}`);
        return;
    }
    if (picked.length === 0) {
        return;
    }

    console.log(`[fbx-earliest-preconvert] start pre-import kick for db=${db.options.name} count=${picked.length} serial=1 at t0=${t0}`);
    runEarliestPreconvertSerial(db, picked.map(p => p.file), t0).catch(err => {
        console.warn(`[fbx-earliest-preconvert] background task failed unexpectedly on db ${db.options.name}: ${(err as Error)?.message || String(err)}`);
    });
}

async function runEarliestPreconvertSerial(db: assetdb.AssetDB, files: string[], t0: number): Promise<void> {
    const { preConvertFbxAsset } = await import('../asset-handler/assets/gltf/reader-manager');
    let succeeded = 0;
    for (const file of files) {
        try {
            const meta: any = await readJson(file + '.meta');
            if (!meta || !meta.uuid) {
                console.warn(`[fbx-earliest-preconvert] skip ${file}: .meta missing uuid`);
                continue;
            }
            if (meta.userData && meta.userData.legacyFbxImporter) {
                continue;
            }
            const assetLike = {
                source: file,
                uuid: meta.uuid,
                userData: meta.userData || {},
                _assetDB: db,
            };
            await preConvertFbxAsset(assetLike, db, undefined);
            succeeded++;
        } catch (err) {
            console.warn(`[fbx-earliest-preconvert] preconvert failed for ${file}, normal import will run original path: ${(err as Error)?.message || String(err)}`);
        }
    }
    console.log(`[fbx-earliest-preconvert] db=${db.options.name} done: ${succeeded}/${files.length} ok, durationMs=${Date.now() - t0}`);
}

export function __resetEarliestFbxPreconvertStartedForTest(): void {
    startedKeys.clear();
}
