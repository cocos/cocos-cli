import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

describe('statsQueryLeafImport switch', () => {
    const key = 'COCOS_PERF_STATS_QUERY_LEAF_IMPORT';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[key];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = savedEnv;
        }
        refreshPerfSwitchCache();
    });

    it('is enabled by default and obeys unified falsy values', () => {
        for (const raw of [undefined, '', '1', 'true']) {
            if (raw === undefined) delete process.env[key];
            else process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('statsQueryLeafImport')).toBe(true);
        }
        for (const raw of ['0', 'false', 'off', 'no', ' NO ']) {
            process.env[key] = raw;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('statsQueryLeafImport')).toBe(false);
        }
    });

    it('leaf mode loads the exact same StatsQuery class without loading ccbuild root barrel or tfig', () => {
        const cliRoot = path.resolve(__dirname, '..', '..', '..', '..');
        const helperJs = path.join(cliRoot, 'dist', 'core', 'engine', 'stats-query.js');
        expect(fs.existsSync(helperJs)).toBe(true);

        const runChild = (val: string, simulateBuildArgv = false) => {
            const argvSetup = simulateBuildArgv
                ? `process.argv = [process.execPath, ${JSON.stringify(path.join(cliRoot, 'dist', 'cli.js'))}, 'build', '--project', 'dummy'];`
                : '';
            const script = `
                ${argvSetup}
                const helper = require(${JSON.stringify(helperJs)});
                const leafStats = helper.StatsQuery;
                const cacheFiles = Object.keys(require.cache);
                const loadedCcbuildRoot = cacheFiles.some(f => f.replace(/\\\\/g, '/').endsWith('/@cocos/ccbuild/lib/src/index.js'));
                const loadedTfig = cacheFiles.some(f => f.replace(/\\\\/g, '/').includes('/@cocos/tfig/'));
                const rootStats = require('@cocos/ccbuild').StatsQuery;
                process.stdout.write(JSON.stringify({
                    sameRef: leafStats === rootStats,
                    hasCreate: typeof leafStats.create === 'function',
                    loadedCcbuildRootBeforeRootRequire: loadedCcbuildRoot,
                    loadedTfigBeforeRootRequire: loadedTfig,
                }));
            `;
            const env: NodeJS.ProcessEnv = { ...process.env, [key]: val };
            delete env.NODE_OPTIONS;
            const res = spawnSync(process.execPath, ['-e', script], { cwd: cliRoot, env, encoding: 'utf8' });
            if (res.status !== 0) {
                throw new Error(`child failed: ${res.stderr}`);
            }
            return { ...JSON.parse(res.stdout.trim()), stderr: res.stderr };
        };

        const onRes = runChild('1');
        expect(onRes.sameRef).toBe(true);
        expect(onRes.hasCreate).toBe(true);
        expect(onRes.loadedCcbuildRootBeforeRootRequire).toBe(false);
        expect(onRes.loadedTfigBeforeRootRequire).toBe(false);

        const offRes = runChild('0');
        expect(offRes.sameRef).toBe(true);
        expect(offRes.hasCreate).toBe(true);
        expect(offRes.loadedCcbuildRootBeforeRootRequire).toBe(true);

        const buildRes = runChild('1', true);
        expect(buildRes.sameRef).toBe(true);
        expect(buildRes.loadedCcbuildRootBeforeRootRequire).toBe(true);
        expect(buildRes.stderr).toContain('statsQueryLeafImport');
    });
});
