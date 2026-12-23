import path from 'node:path';
import type { StatsQuery as StatsQueryClass } from '@cocos/ccbuild';
import { isPerfSwitchEnabled } from '../base/perf-switches';

function loadStatsQuery(): typeof StatsQueryClass {
    if (!isPerfSwitchEnabled('statsQueryLeafImport')) {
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
