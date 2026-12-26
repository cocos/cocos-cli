import { applyMaxOldSpaceSizeBootstrap, buildHeapNodeOptions, HEAP_LIMIT_MB } from '../heap-size-bootstrap';
import { PERF_SWITCH_DEFINITIONS, refreshPerfSwitchCache } from '../perf-switches';

describe('heap-size bootstrap', () => {
    const origEnv = { ...process.env };
    const origArgv = [...process.argv];

    afterEach(() => {
        process.env = { ...origEnv };
        process.argv = [...origArgv];
        refreshPerfSwitchCache();
    });

    it('appends flag to NODE_OPTIONS without duplicating or clobbering existing options', () => {
        const flag = `--max-old-space-size=${HEAP_LIMIT_MB}`;
        expect(buildHeapNodeOptions(undefined, flag)).toBe(flag);
        expect(buildHeapNodeOptions('--require foo.js', flag)).toBe(`--require foo.js ${flag}`);
        expect(buildHeapNodeOptions('--max-old-space-size=4096 --require x.js', flag)).toBe('--max-old-space-size=4096 --require x.js');
    });

    it('sets NODE_OPTIONS when enabled and does not touch non-cli entry argv (no self re-exec)', () => {
        process.env.COCOS_PERF_MAX_OLD_SPACE_3072 = '1';
        delete process.env.NODE_OPTIONS;
        process.argv = ['/usr/bin/node', '/some/jest/runner.js', 'start'];
        refreshPerfSwitchCache();
        applyMaxOldSpaceSizeBootstrap();
        expect(process.env.NODE_OPTIONS).toContain('--max-old-space-size=3072');
    });

    it('leaves environment untouched when switch disabled', () => {
        process.env.COCOS_PERF_MAX_OLD_SPACE_3072 = '0';
        process.env.NODE_OPTIONS = '--max-old-space-size=1024';
        process.argv = ['/usr/bin/node', '/some/jest/runner.js'];
        refreshPerfSwitchCache();
        applyMaxOldSpaceSizeBootstrap();
        expect(process.env.NODE_OPTIONS).toBe('--max-old-space-size=1024');
    });

    it('defaults to false after Wave 121 so unset env leaves NODE_OPTIONS untouched even on cli.js entry', () => {
        expect(PERF_SWITCH_DEFINITIONS.maxOldSpace3072.defaultEnabled).toBe(false);
        delete process.env.COCOS_PERF_MAX_OLD_SPACE_3072;
        process.env.NODE_OPTIONS = '--max-old-space-size=1024';
        process.argv = ['node', '/cli/dist/cli.js', 'start-mcp-server'];
        refreshPerfSwitchCache();
        applyMaxOldSpaceSizeBootstrap();
        expect(process.env.NODE_OPTIONS).toBe('--max-old-space-size=1024');
    });
});
