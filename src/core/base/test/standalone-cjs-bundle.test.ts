import { isPerfSwitchEnabled, refreshPerfSwitchCache, PERF_SWITCH_DEFINITIONS } from '../perf-switches';
import { resolveStandaloneScriptPath } from '../standalone-script-path';
import { lookupStandalonePackModule, dynRequireFromBundle } from '../standalone-bundle-runtime';

const ENV_KEY = 'COCOS_PERF_STANDALONE_CJS_BUNDLE';
const cliDistDir = require('node:path').join(require('node:path').resolve(__dirname, '..', '..', '..', '..'), 'dist');

describe('standaloneCjsBundle switch and bundle path resolution', () => {
    const savedEnv = process.env[ENV_KEY];

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[ENV_KEY];
        } else {
            process.env[ENV_KEY] = savedEnv;
        }
        refreshPerfSwitchCache();
    });

    test('central definition is registered with defaultEnabled false', () => {
        expect(PERF_SWITCH_DEFINITIONS.standaloneCjsBundle.key).toBe(ENV_KEY);
        expect(PERF_SWITCH_DEFINITIONS.standaloneCjsBundle.defaultEnabled).toBe(false);
    });

    test('default off when env is missing and falsy strings turn it off', () => {
        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('standaloneCjsBundle')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'No']) {
            process.env[ENV_KEY] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('standaloneCjsBundle')).toBe(false);
        }
    });

    test('truthy strings turn it on', () => {
        for (const truthy of ['1', 'true', 'on']) {
            process.env[ENV_KEY] = truthy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('standaloneCjsBundle')).toBe(true);
        }
    });

    test('resolveStandaloneScriptPath returns original path untouched when OFF', () => {
        process.env[ENV_KEY] = '0';
        refreshPerfSwitchCache();
        const origWorker = require('node:path').join(cliDistDir, 'core', 'assets', 'distributed', 'worker-entry.js');
        const origScene = require('node:path').join(cliDistDir, 'core', 'scene', 'scene-process', 'main.js');
        expect(resolveStandaloneScriptPath(origWorker)).toBe(origWorker);
        expect(resolveStandaloneScriptPath(origScene)).toBe(origScene);
    });

    test('resolveStandaloneScriptPath routes fork/spawn/worker entries to dist/standalone bundle entries when ON', () => {
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        const p = require('node:path');
        const cases: Array<[string, string]> = [
            [p.join(cliDistDir, 'core', 'assets', 'distributed', 'worker-entry.js'), 'distributed-worker.js'],
            [p.join(cliDistDir, 'core', 'scene', 'scene-process', 'main.js'), 'scene-process.js'],
            [p.join(cliDistDir, 'core', 'project-backend', 'entry.js'), p.join('helpers', 'project-backend.cjs')],
            [p.join(cliDistDir, 'core', 'assets', 'effect-compiler', 'shader-type-check-child.js'), p.join('helpers', 'shader-type-check-child.cjs')],
            [p.join(cliDistDir, 'core', 'assets', 'effect-compiler', 'effect-build-child.js'), p.join('helpers', 'effect-build-child.cjs')],
            [p.join(cliDistDir, 'core', 'assets', 'distributed', 'index-thread-entry.js'), p.join('helpers', 'index-thread-entry.cjs')],
            [p.join(cliDistDir, 'core', 'assets', 'distributed', 'png-stage-entry.js'), p.join('helpers', 'png-stage-entry.cjs')],
            [p.join(cliDistDir, 'core', 'scripting', 'transform-worker.js'), p.join('helpers', 'transform-worker.cjs')],
            [p.join(cliDistDir, 'core', 'assets', 'asset-handler', 'assets', 'utils', 'cubemap-face-worker-entry.js'), p.join('helpers', 'cubemap-face-worker.cjs')],
            [p.join(cliDistDir, 'core', 'builder', 'worker', 'worker-pools', 'sub-process'), p.join('helpers', 'builder-sub-process.cjs')],
            [p.join(cliDistDir, '..', 'node_modules', 'gltfpack', 'bin', 'gltfpack.js'), p.join('helpers', 'gltfpack-bin.cjs')],
        ];
        for (const [orig, relTarget] of cases) {
            const got = resolveStandaloneScriptPath(orig);
            expect(got).not.toBe(orig);
            expect(got.endsWith(p.join('standalone', relTarget))).toBe(true);
        }
        const unknownScript = p.join(cliDistDir, 'some-unmapped-script.js');
        expect(resolveStandaloneScriptPath(unknownScript)).toBe(unknownScript);
    });

    test('lookupStandalonePackModule misses cleanly with placeholder empty registry and dynRequireFromBundle resolves builtins', () => {
        const miss = lookupStandalonePackModule('engine', 'core/engine/pack');
        expect(miss.found).toBe(false);
        const pathMod = dynRequireFromBundle(__filename, 'node:path') as typeof import('node:path');
        expect(typeof pathMod.join).toBe('function');
        expect(pathMod.join('a', 'b')).toBe(require('node:path').join('a', 'b'));
    });
});
