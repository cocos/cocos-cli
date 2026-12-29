import path from 'node:path';
import { isPerfSwitchEnabled } from './perf-switches';

/**
 * 子进程 / worker_threads 启动脚本的路径映射：键为原脚本路径规范化后的小写后缀，值为 dist/standalone 下的 bundle 入口相对路径。
 * 仅用于 COCOS_PERF_STANDALONE_CJS_BUNDLE 开启时的程序执行路径改写；数据/模板等非代码资源路径不在此列。
 */
const SCRIPT_SUFFIX_TO_BUNDLE_ENTRY: ReadonlyArray<readonly [string, string]> = [
    ['/dist/core/assets/distributed/worker-entry.js', 'distributed-worker.js'],
    ['/dist/core/scene/scene-process/main.js', 'scene-process.js'],
    ['/dist/core/project-backend/entry.js', 'helpers/project-backend.cjs'],
    ['/dist/core/scripting/compile-worker.js', 'helpers/scripting-compile-worker.cjs'],
    ['/dist/core/engine/compile-worker.js', 'helpers/engine-compile-worker.cjs'],
    ['/dist/core/builder/worker/worker-pools/sub-process.js', 'helpers/builder-sub-process.cjs'],
    ['/dist/core/assets/effect-compiler/shader-type-check-child.js', 'helpers/shader-type-check-child.cjs'],
    ['/dist/core/assets/effect-compiler/effect-build-child.js', 'helpers/effect-build-child.cjs'],
    ['/dist/core/assets/distributed/index-thread-entry.js', 'helpers/index-thread-entry.cjs'],
    ['/dist/core/assets/distributed/png-stage-entry.js', 'helpers/png-stage-entry.cjs'],
    ['/dist/core/assets/asset-handler/assets/gltf/validation-worker.js', 'helpers/validation-worker.cjs'],
    ['/dist/core/scripting/transform-worker.js', 'helpers/transform-worker.cjs'],
    ['/dist/core/scripting/programming/systemjs-build-worker.js', 'helpers/systemjs-build-worker.cjs'],
    ['/dist/core/assets/asset-handler/assets/utils/plugin-babel-worker.js', 'helpers/plugin-babel-worker.cjs'],
    ['/dist/core/assets/asset-handler/assets/utils/fbx-wasm-worker.js', 'helpers/fbx-wasm-worker.cjs'],
    ['/dist/core/assets/asset-handler/assets/utils/ccon-encode-worker.js', 'helpers/ccon-encode-worker.cjs'],
    ['/dist/core/assets/asset-handler/assets/utils/cubemap-face-worker-entry.js', 'helpers/cubemap-face-worker.cjs'],
    ['/dist/core/assets/asset-handler/assets/utils/animation-hash-worker.js', 'helpers/animation-hash-worker.cjs'],
    ['/dist/core/assets/asset-handler/assets/utils/fbx-main-offload-worker-entry.js', 'helpers/fbx-main-offload-worker.cjs'],
    ['/dist/core/assets/asset-handler/assets/utils/equirect-cubemap-pixels.js', 'helpers/equirect-cubemap-pixels.cjs'],
    ['/node_modules/gltfpack/bin/gltfpack.js', 'helpers/gltfpack-bin.cjs'],
    ['/node_modules/thread-stream/lib/worker.js', 'vendor/thread-stream-worker.cjs'],
];

function toForwardSlashLower(p: string): string {
    return p.replace(/\\/g, '/').toLowerCase();
}

/** 开关开启、或当前进程运行在 bundle 模式产物（runtime.cjs 设置 globalThis.__COCOS_STANDALONE_BUNDLE__）时为 true。 */
export function isStandaloneBundleModeEnabled(): boolean {
    return isPerfSwitchEnabled('standaloneCjsBundle')
        || (globalThis as { __COCOS_STANDALONE_BUNDLE__?: boolean }).__COCOS_STANDALONE_BUNDLE__ === true;
}

/** 开关关闭时原样返回 scriptPath（零行为差异）；开启或 bundle 模式下把可执行脚本入口映射到 dist/standalone 下的 bundle 产物。 */
export function resolveStandaloneScriptPath(scriptPath: string): string {
    if (!isStandaloneBundleModeEnabled()) {
        return scriptPath;
    }
    const resolved = toForwardSlashLower(path.resolve(scriptPath));
    const resolvedJs = resolved.endsWith('.js') ? resolved : `${resolved}.js`;
    for (const [suffix, targetRel] of SCRIPT_SUFFIX_TO_BUNDLE_ENTRY) {
        if (resolved.endsWith(suffix) || resolvedJs.endsWith(suffix)) {
            const cliDistDir = path.resolve(__dirname, '..', '..');
            return path.join(cliDistDir, 'standalone', ...targetRel.split('/'));
        }
    }
    return scriptPath;
}
