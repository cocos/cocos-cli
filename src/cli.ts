#!/usr/bin/env node
require('./core/base/perf-compile-cache').enablePerfCompileCache();
require('./core/base/uv-pool-bootstrap').applyUvPoolBootstrap();
require('./core/base/heap-size-bootstrap').applyMaxOldSpaceSizeBootstrap();
require('./core/base/cjs-bundle-bootstrap').installCjsBundleBootstrap();
/**
 * 运行时的命令行：加载这个模块就解析并执行 process.argv 里的命令。
 * COCOS_PERF_STANDALONE_CJS_BUNDLE=1 时改加载 dist/standalone 下的自包含 split bundle 入口与运行时（.node 走 dist/native、.wasm 走 dist/wasm）；
 * 默认关闭时执行 ./cli-main（原运行主体原样保留在 src/cli-main.ts）。
 */
const { isPerfSwitchEnabled } = require('./core/base/perf-switches');
if (isPerfSwitchEnabled('standaloneCjsBundle')) {
    require('./standalone/runtime.cjs');
    require('./standalone/cli.js');
} else {
    require('./cli-main');
}
