import path from 'node:path';
import type { StatsQuery as StatsQueryClass } from '@cocos/ccbuild';
import { isPerfSwitchEnabled } from '../base/perf-switches';

function isBuildCommandInvocation(): boolean {
    return process.argv.slice(2).includes('build');
}

function loadStatsQuery(): typeof StatsQueryClass {
    // In build command contexts, skipping ccbuild root preload changes native addon load order across builder
    // workers (@swc native copies, webgl.node, sharp/libvips) and caused reproducible 0xC0000374 heap corruption
    // on Windows (3/3 runs). Force root barrel in build commands regardless of the leaf switch value.
    if (!isPerfSwitchEnabled('statsQueryLeafImport') || isBuildCommandInvocation()) {
        if (isBuildCommandInvocation() && isPerfSwitchEnabled('statsQueryLeafImport')) {
            console.warn('[stats-query] build 命令下 statsQueryLeafImport 自动回退 @cocos/ccbuild 根 barrel 以避免构建原生模块加载冲突');
        }
        return require('@cocos/ccbuild').StatsQuery;
    }
    // Resolve package root via main entry to stay robust to exports map, then load StatsQuery's own published file.
    // This avoids executing the full @cocos/ccbuild barrel (dts-bundler, tfig and nested TypeScript copies).
    const ccbuildEntry = require.resolve('@cocos/ccbuild');
    const leafPath = path.resolve(path.dirname(ccbuildEntry), '..', '..', 'modules', 'stats-query', 'lib', 'index.js');
    return require(leafPath).StatsQuery;
}

export type StatsQuery = StatsQueryClass;
export const StatsQuery: typeof StatsQueryClass = loadStatsQuery();
